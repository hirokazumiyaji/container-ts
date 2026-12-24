import { spawn } from "node:child_process";
import { Agent, request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { type Duplex, PassThrough, type Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { ContainerError } from "../errors.ts";
import { mergeLines } from "../lines.ts";
import {
  type ApiCall,
  commandName,
  type ExecRequest,
  type FollowRequest,
  ProcessRunner,
  type Runner,
  type RunRequest,
  type RunResult,
} from "../runner.ts";
import { Collector, DEFAULT_MAX_BYTES, feed, transfer } from "../streams.ts";
import { demultiplex } from "./frames.ts";

type ApiRequest = Extract<RunRequest, { readonly api: ApiCall }>;

type Reply = {
  readonly status: number;
  /** The connection itself, if the request asked for one to write input to. */
  readonly body: Readable;
  readonly socket: Duplex;
};

/** That of Docker 25. Without a version, each daemon would answer as its latest. */
const API_VERSION = "v1.44";
/** Gives the CLI one socket as both stdin and stdout, which HTTP can use. */
const DIAL_SCRIPT = `exec "$@" <&3 >&3 3>&-`;
/** Each idle connection may be a process. */
const MAX_IDLE_CONNECTIONS = 4;
const EXPLAIN_TIMEOUT_MS = 10_000;

/**
 * Connects to the daemon: directly if it has a socket on this machine, else
 * through the CLI, as the CLI itself does for `ssh://`. That leaves contexts,
 * TLS, and SSH to it, but costs only one process for many calls. Such a
 * process ends with this one, however that ends.
 */
class DaemonAgent extends Agent {
  readonly #socketPath: string | undefined;
  readonly #dial: readonly string[];

  constructor(socketPath: string | undefined, dial: readonly string[]) {
    super({ keepAlive: true, maxFreeSockets: MAX_IDLE_CONNECTIONS });
    this.#socketPath = socketPath;
    this.#dial = dial;
  }

  override createConnection(): Duplex {
    if (this.#socketPath !== undefined) {
      return connect(this.#socketPath);
    }
    const child = spawn("/bin/sh", ["-c", DIAL_SCRIPT, "sh", ...this.#dial], {
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    const socket = child.stdio[3] as Socket;
    child.once("error", (error) => socket.destroy(error));
    // Only a request in progress keeps this process alive, by its socket.
    child.unref();
    return socket;
  }
}

/** The daemon did not answer, or not to the end. */
class LostConnection extends Error {}

/** Runs CLI commands, and API calls without a CLI process for each of them. */
export class DockerRunner implements Runner {
  readonly #binary: string;
  readonly #cli: ProcessRunner;
  readonly #agent: DaemonAgent;

  constructor(binary: string, globalArgs: readonly string[], socketPath?: string) {
    this.#binary = binary;
    this.#cli = new ProcessRunner(binary, globalArgs);
    this.#agent = new DaemonAgent(socketPath, [binary, ...globalArgs, "system", "dial-stdio"]);
  }

  async run(request: RunRequest): Promise<RunResult> {
    if ("args" in request) {
      return this.#cli.run(request);
    }
    request.signal?.throwIfAborted();
    const timeout =
      request.timeoutMs === undefined ? undefined : AbortSignal.timeout(request.timeoutMs);
    const signals = [request.signal, timeout].filter((signal) => signal !== undefined);
    try {
      return await this.#exchange(request, AbortSignal.any(signals));
    } catch (error) {
      request.signal?.throwIfAborted();
      if (timeout?.aborted === true) {
        const what = `${commandName(this.#binary, request)} did not finish`;
        throw new ContainerError("TIMEOUT", `${what} within ${request.timeoutMs}ms`);
      }
      throw await this.#explained(error);
    }
  }

  async exec(request: ExecRequest): Promise<RunResult> {
    const { container, command, env, user, workDir, signal, timeoutMs, ...streams } = request;
    const limits = { ...(signal && { signal }), ...(timeoutMs !== undefined && { timeoutMs }) };
    const created = await this.run({
      ...limits,
      api: {
        method: "POST",
        path: `/containers/${container}/exec`,
        body: {
          AttachStdin: streams.stdin !== undefined,
          AttachStdout: true,
          AttachStderr: true,
          Cmd: command,
          Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
          User: user,
          WorkingDir: workDir,
        },
      },
    });
    if (created.exitCode !== 0) {
      return created;
    }
    const { Id: id } = JSON.parse(created.stdout.toString("utf8")) as { Id: string };
    const output = await this.run({
      ...limits,
      ...streams,
      api: {
        method: "POST",
        path: `/exec/${id}/start`,
        body: { Detach: false, Tty: false },
        multiplexed: true,
      },
    });
    if (output.exitCode !== 0) {
      return output;
    }
    const ended = await this.run({
      ...limits,
      api: { method: "GET", path: `/exec/${id}/json` },
    });
    const { ExitCode: exitCode } = JSON.parse(ended.stdout.toString("utf8")) as {
      ExitCode: number | null;
    };
    if (exitCode === null) {
      // The output ends by closing the connection, which looks like losing it.
      throw await this.#explained(new LostConnection("the command is still running"));
    }
    return { ...output, exitCode };
  }

  async *follow(request: FollowRequest): AsyncGenerator<string, void, undefined> {
    if ("args" in request) {
      yield* this.#cli.follow(request);
      return;
    }
    request.signal?.throwIfAborted();
    const { status, body, socket } = await this.#send(request.api, false, request.signal).catch(
      async (error: unknown) => {
        request.signal?.throwIfAborted();
        throw await this.#explained(error);
      },
    );
    if (status >= 300) {
      const name = commandName(this.#binary, request);
      const reason = messageOf(await text(body));
      throw new ContainerError("CLI_FAILED", `${name} failed with code ${status}: ${reason}`);
    }
    if (request.background === true) {
      (socket as Socket).unref();
    }
    const outputs = [new PassThrough(), new PassThrough()] as const;
    const stop = (): void => {
      body.destroy();
      outputs.forEach((output) => output.destroy());
    };
    const received = receive(body, (source) => demultiplex(source, ...outputs));
    // Awaited below; a consumer that stops early never gets there.
    received.catch(stop);
    try {
      for await (const line of mergeLines(outputs)) {
        request.signal?.throwIfAborted();
        yield line as string;
      }
      request.signal?.throwIfAborted();
      await received;
    } catch (error) {
      throw await this.#explained(error);
    } finally {
      stop();
    }
  }

  async #exchange(request: ApiRequest, signal: AbortSignal): Promise<RunResult> {
    const { api, stdin } = request;
    const { status, body } = await this.#send(api, stdin !== undefined, signal);
    const out = new PassThrough();
    const err = request.mergeStderr === true ? out : new PassThrough();
    let over = false;
    try {
      if (status >= 300) {
        const stderr = Buffer.from(messageOf(await text(body)));
        return { exitCode: status, stdout: Buffer.alloc(0), stderr, truncated: false };
      }
      const limit = request.maxBytes ?? DEFAULT_MAX_BYTES;
      const stdout = new Collector(limit);
      const stderr = new Collector(limit);
      if (api.multiplexed === true) {
        await Promise.all([
          receive(body, (source) => demultiplex(source, out, err)).then(() => {
            over = true;
            body.destroy();
          }),
          transfer(out, request.stdout, stdout),
          err !== out && transfer(err, request.stderr, stderr),
          stdin !== undefined &&
            feed(stdin, body as Duplex).catch((error: unknown) => {
              // The command may end without reading all of its input.
              if (!over) {
                throw error;
              }
            }),
        ]);
      } else {
        await receive(body, async (source) => {
          for await (const chunk of source) {
            stdout.add(chunk);
          }
        });
      }
      // Closing the connection may have looked like the regular end.
      signal.throwIfAborted();
      return {
        exitCode: 0,
        stdout: stdout.bytes(),
        stderr: stderr.bytes(),
        truncated: stdout.truncated || stderr.truncated,
      };
    } finally {
      body.destroy();
      out.destroy();
      err.destroy();
    }
  }

  /** The CLI knows better than "socket hang up" why there is no connection. */
  async #explained(error: unknown): Promise<unknown> {
    if (!(error instanceof LostConnection)) {
      return error;
    }
    const { stderr } = await this.#cli.run({ args: ["version"], timeoutMs: EXPLAIN_TIMEOUT_MS });
    const reason = stderr.toString("utf8").trim() || error.message;
    return new ContainerError("BACKEND_UNAVAILABLE", `cannot reach the Docker daemon: ${reason}`, {
      cause: error,
    });
  }

  /** With `upgrade`, the connection stays open for input after the request. */
  #send(
    { method, path, body }: ApiCall,
    upgrade: boolean,
    signal: AbortSignal | undefined,
  ): Promise<Reply> {
    const payload = body && JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        agent: this.#agent,
        host: "docker",
        method,
        path: `/${API_VERSION}${path}`,
        ...(signal && { signal }),
        headers: {
          ...(payload && {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          }),
          ...(upgrade && { Connection: "Upgrade", Upgrade: "tcp" }),
        },
      });
      request.once("response", (response) => {
        resolve({ status: response.statusCode!, body: response, socket: response.socket });
      });
      request.once("upgrade", (response, socket, head) => {
        socket.unshift(head);
        // The request is over for the HTTP client, which ignores the signal now.
        signal?.addEventListener("abort", () => socket.destroy(signal.reason as Error), {
          once: true,
        });
        resolve({ status: response.statusCode!, body: socket, socket });
      });
      request.on("error", (cause) => reject(new LostConnection(cause.message, { cause })));
      request.end(payload);
    });
  }
}

/** Tells a connection that broke from a reader that failed. */
async function receive(
  body: Readable,
  read: (source: AsyncIterable<Buffer>) => Promise<void>,
): Promise<void> {
  try {
    await pipeline(body, read);
  } catch (cause) {
    throw new LostConnection((cause as Error).message, { cause });
  }
}

/** The daemon answers in JSON, but a proxy in front of it may not. */
function messageOf(body: string): string {
  try {
    return (JSON.parse(body) as { message: string }).message;
  } catch {
    return body;
  }
}
