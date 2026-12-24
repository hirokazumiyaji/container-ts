import { type ChildProcess, spawn } from "node:child_process";
import type { Socket } from "node:net";
import { basename } from "node:path";
import type { Readable, Writable } from "node:stream";
import { ContainerError } from "./errors.ts";
import { mergeLines } from "./lines.ts";
import { Collector, DEFAULT_MAX_BYTES, feed, transfer } from "./streams.ts";
import { withEnvFile } from "./temp.ts";

/** One request to the Docker API. */
export type ApiCall = {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly body?: object;
  /** The response interleaves stdout and stderr of a container. */
  readonly multiplexed?: boolean;
};

/** What to ask a backend for: a command of its CLI, or an API call. */
export type Operation = { readonly args: readonly string[] } | { readonly api: ApiCall };

/** One finite operation. */
export type RunRequest = Operation & {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly stdin?: string | Uint8Array | Readable;
  /** Stream stdout here instead of collecting it. */
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  /** Collect stderr into stdout, in arrival order. */
  readonly mergeStderr?: boolean;
  /** Collect at most this many bytes per stream; the rest is discarded. */
  readonly maxBytes?: number;
  /**
   * A descriptor the child keeps open for as long as it lives, even when this
   * process is killed. The child is then not interrupted by Ctrl+C either. See
   * `spec/` for the protocols that rely on it.
   */
  readonly inherit?: number | Writable;
};

export type RunResult = {
  /** For an API call 0, or the HTTP status if it did not succeed. */
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly truncated: boolean;
};

export type FollowRequest = Operation & {
  readonly signal?: AbortSignal;
  /** Do not keep this process alive for the stream. */
  readonly background?: boolean;
};

/** A command to run in a container. */
export type ExecRequest = {
  readonly container: string;
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly user?: string;
  readonly workDir?: string;
} & Pick<RunRequest, "timeoutMs" | "signal" | "stdin" | "stdout" | "stderr" | "maxBytes">;

/** The boundary to the backend, and the seam for tests. */
export interface Runner {
  /** Resolves for any exit code; rejects if there is no exit code to report. */
  run(request: RunRequest): Promise<RunResult>;
  /** Like `run`, with the result of the command inside the container. */
  exec(request: ExecRequest): Promise<RunResult>;
  /** Yields stdout and stderr lines until the stream ends. */
  follow(request: FollowRequest): AsyncGenerator<string, void, undefined>;
}

type CliCommand = { readonly args: readonly string[] };

/** How long a descendant may hold the silent output pipes open after the CLI exited. */
const DRAIN_MS = 1_000;

/**
 * Runs a CLI command until it ends or descriptor 3 is closed, which happens
 * at the latest when this process dies. Left alone, `container logs --follow`
 * would outlive this process, and even the container. The command arrives as
 * positional parameters, so none of it is interpreted by the shell.
 */
const FOLLOW_SCRIPT = `
"$@" 3<&- & cli=$!
exec 2>/dev/null
{ read -r _; kill -9 "$cli"; } <&3 & watcher=$!
wait "$cli"; status=$?
kill "$watcher"
exit "$status"`;

/** Runs CLI commands, one process for each. */
export class ProcessRunner implements Runner {
  readonly #binary: string;
  readonly #globalArgs: readonly string[];

  constructor(binary: string, globalArgs: readonly string[] = []) {
    this.#binary = binary;
    this.#globalArgs = globalArgs;
  }

  async run(request: RunRequest & CliCommand): Promise<RunResult> {
    request.signal?.throwIfAborted();
    const child = spawn(this.#binary, [...this.#globalArgs, ...request.args], {
      stdio: [
        request.stdin === undefined ? "ignore" : "pipe",
        "pipe",
        "pipe",
        ...(request.inherit === undefined ? [] : [request.inherit]),
      ],
      // Ctrl+C reaches every process of the terminal's foreground group. One
      // that others rely on to finish has to be in a group of its own.
      detached: request.inherit !== undefined,
    });
    const exit = this.#exit(child, request);

    const limit = request.maxBytes ?? DEFAULT_MAX_BYTES;
    const stdout = new Collector(limit);
    const stderr = request.mergeStderr === true ? stdout : new Collector(limit);
    const transfers = [
      transfer(child.stdout!, request.stdout, stdout),
      transfer(child.stderr!, request.stderr, stderr),
    ];
    if (request.stdin !== undefined) {
      transfers.push(feed(request.stdin, child.stdin!));
    }

    let stopped: { readonly reason: unknown } | undefined;
    const stop = (reason: unknown): void => {
      stopped ??= { reason };
      child.kill("SIGKILL");
      // Nobody may be reading them any more.
      child.stdout!.destroy();
      child.stderr!.destroy();
    };
    const onAbort = (): void => stop(request.signal!.reason);
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            const what = `${commandName(this.#binary, request)} did not finish`;
            stop(new ContainerError("TIMEOUT", `${what} within ${request.timeoutMs}ms`));
          }, request.timeoutMs);
    // A broken sink or source makes the rest of the command pointless.
    const transferred = Promise.all(transfers).catch(stop);

    try {
      const exitCode = await exit;
      if (stopped === undefined) {
        await transferred;
      }
      if (stopped !== undefined) {
        throw stopped.reason;
      }
      if (typeof exitCode === "string") {
        const command = commandName(this.#binary, request);
        throw new ContainerError("CLI_FAILED", `${command} was killed by ${exitCode}`);
      }
      return {
        exitCode,
        stdout: stdout.bytes(),
        stderr: stderr === stdout ? Buffer.alloc(0) : stderr.bytes(),
        truncated: stdout.truncated || stderr.truncated,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
    }
  }

  async exec(request: ExecRequest): Promise<RunResult> {
    const { container, command, env, user, workDir, ...rest } = request;
    return withEnvFile(env, (envFile) =>
      this.run({
        ...rest,
        args: [
          "exec",
          ...(rest.stdin === undefined ? [] : ["--interactive"]),
          ...(envFile === undefined ? [] : ["--env-file", envFile]),
          ...(user === undefined ? [] : ["--user", user]),
          ...(workDir === undefined ? [] : ["--workdir", workDir]),
          container,
          ...command,
        ],
      }),
    );
  }

  async *follow(request: FollowRequest & CliCommand): AsyncGenerator<string, void, undefined> {
    request.signal?.throwIfAborted();
    const command = [this.#binary, ...this.#globalArgs, ...request.args];
    const child = spawn("/bin/sh", ["-c", FOLLOW_SCRIPT, "sh", ...command], {
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    const exit = this.#exit(child, request);
    // Awaited below; a consumer that stops early never gets there.
    exit.catch(() => {});
    const [, stdout, stderr, lifeline] = child.stdio as [null, Socket, Socket, Socket, undefined];
    if (request.background === true) {
      child.unref();
      stdout.unref();
      stderr.unref();
      lifeline.unref();
    }
    const stop = (): void => void lifeline.destroy();
    request.signal?.addEventListener("abort", stop, { once: true });
    let last = "";
    try {
      for await (const line of mergeLines([stdout, stderr])) {
        request.signal?.throwIfAborted();
        last = line as string;
        yield last;
      }
      const exitCode = await exit;
      request.signal?.throwIfAborted();
      if (exitCode !== 0) {
        const name = commandName(this.#binary, request);
        throw new ContainerError("CLI_FAILED", `${name} failed with code ${exitCode}: ${last}`);
      }
    } finally {
      request.signal?.removeEventListener("abort", stop);
      stop();
      stdout.destroy();
      stderr.destroy();
    }
  }

  /**
   * Resolves once the CLI exited and its output was read, with the exit code or
   * the signal that killed it.
   */
  #exit(child: ChildProcess, request: CliCommand): Promise<number | NodeJS.Signals> {
    return new Promise((resolve, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        const command = commandName(this.#binary, request);
        reject(
          new ContainerError("BACKEND_UNAVAILABLE", `cannot start ${command}: ${error.message}`, {
            cause: error,
          }),
        );
      });
      child.once("exit", () => {
        const outputs = [child.stdout!, child.stderr!];
        const timer = setTimeout(() => {
          if (outputs.some(({ readableLength }) => readableLength > 0)) {
            // It is the reader who needs more time.
            timer.refresh();
          } else {
            outputs.forEach((output) => output.destroy());
          }
        }, DRAIN_MS);
        outputs.forEach((output) => output.on("data", () => timer.refresh()));
        child.once("close", () => clearTimeout(timer));
      });
      child.once("close", (code, signal) => resolve(code ?? signal!));
    });
  }
}

/** Names an operation in diagnostics without its potentially secret operands. */
export function commandName(binary: string, operation: Operation): string {
  if ("api" in operation) {
    const { method, path } = operation.api;
    return `${basename(binary)} API ${method} ${path.split("?")[0]}`;
  }
  const { args } = operation;
  const grouped = ["context", "image", "network", "system"].includes(args[0]!);
  return [basename(binary), ...args.slice(0, grouped ? 2 : 1)].join(" ");
}
