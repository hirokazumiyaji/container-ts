import { spawn } from "node:child_process";
import { Agent, request as httpRequest } from "node:http";
import { connect, type Socket } from "node:net";
import { type Duplex, PassThrough, type Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { ContainerError } from "../errors.ts";
import {
  type ApiCall,
  commandName,
  ProcessRunner,
  type RunRequest,
  type RunResult,
} from "../runner.ts";
import { Collector, DEFAULT_MAX_BYTES, transfer } from "../streams.ts";
import { demultiplex } from "./frames.ts";

type ApiRequest = Extract<RunRequest, { readonly api: ApiCall }>;

type Reply = {
  readonly status: number;
  readonly body: Readable;
};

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
export class DockerRunner {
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

  async #exchange(request: ApiRequest, signal: AbortSignal): Promise<RunResult> {
    const { api } = request;
    const { status, body } = await this.#send(api, signal);
    const out = new PassThrough();
    const err = request.mergeStderr === true ? out : new PassThrough();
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
          receive(body, (source) => demultiplex(source, out, err)),
          transfer(out, request.stdout, stdout),
          err !== out && transfer(err, request.stderr, stderr),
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

  #send({ method, path, body }: ApiCall, signal: AbortSignal): Promise<Reply> {
    const payload = body && JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const request = httpRequest({
        agent: this.#agent,
        host: "docker",
        method,
        path,
        signal,
        headers: {
          ...(payload && {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          }),
        },
      });
      request.once("response", (response) => {
        resolve({ status: response.statusCode!, body: response });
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
