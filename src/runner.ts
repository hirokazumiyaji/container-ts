import { type ChildProcess, spawn } from "node:child_process";
import type { Socket } from "node:net";
import { basename } from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ContainerError } from "./errors.ts";
import { mergeLines } from "./lines.ts";

/** One finite invocation of a backend CLI. */
export interface RunRequest {
  readonly args: readonly string[];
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
   * process is killed. See `spec/` for the protocols that rely on it.
   */
  readonly inherit?: number | Writable;
}

export interface RunResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly truncated: boolean;
}

export interface FollowRequest {
  readonly args: readonly string[];
  readonly signal?: AbortSignal;
  /** Do not keep this process alive for the stream. */
  readonly background?: boolean;
}

/** The boundary to the backend CLI, and the seam for tests. */
export interface Runner {
  /** Resolves for any exit code; rejects if there is no exit code to report. */
  run(request: RunRequest): Promise<RunResult>;
  /** Yields stdout and stderr lines until the CLI exits. */
  follow(request: FollowRequest): AsyncGenerator<string, void, undefined>;
}

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
/** How long a descendant may hold the output pipes open after the CLI exited. */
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

class Collector {
  readonly #limit: number;
  readonly #chunks: Buffer[] = [];
  #size = 0;
  truncated = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  readonly add = (chunk: Buffer): void => {
    const kept = chunk.subarray(0, this.#limit - this.#size);
    this.truncated ||= kept.length < chunk.length;
    if (kept.length > 0) {
      this.#chunks.push(kept);
      this.#size += kept.length;
    }
  };

  bytes(): Buffer {
    return Buffer.concat(this.#chunks);
  }
}

export class ProcessRunner implements Runner {
  readonly #binary: string;
  readonly #globalArgs: readonly string[];

  constructor(binary: string, globalArgs: readonly string[] = []) {
    this.#binary = binary;
    this.#globalArgs = globalArgs;
  }

  async run(request: RunRequest): Promise<RunResult> {
    request.signal?.throwIfAborted();
    const child = spawn(this.#binary, [...this.#globalArgs, ...request.args], {
      stdio: [
        request.stdin === undefined ? "ignore" : "pipe",
        "pipe",
        "pipe",
        ...(request.inherit === undefined ? [] : [request.inherit]),
      ],
    });
    const exit = this.#exit(child, request.args);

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
    };
    const onAbort = (): void => stop(request.signal!.reason);
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const timer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            const what = `${commandName(this.#binary, request.args)} did not finish`;
            stop(new ContainerError("TIMEOUT", `${what} within ${request.timeoutMs}ms`));
          }, request.timeoutMs);
    // A broken sink or source makes the rest of the command pointless.
    const transferred = Promise.all(transfers).catch(stop);

    try {
      const exitCode = await exit;
      await transferred;
      if (stopped !== undefined) {
        throw stopped.reason;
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

  async *follow(request: FollowRequest): AsyncGenerator<string, void, undefined> {
    request.signal?.throwIfAborted();
    const command = [this.#binary, ...this.#globalArgs, ...request.args];
    const child = spawn("/bin/sh", ["-c", FOLLOW_SCRIPT, "sh", ...command], {
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    const exit = this.#exit(child, request.args);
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
        const name = commandName(this.#binary, request.args);
        throw new ContainerError("CLI_FAILED", `${name} exited with code ${exitCode}: ${last}`);
      }
    } finally {
      request.signal?.removeEventListener("abort", stop);
      stop();
    }
  }

  /** Resolves once the CLI exited and its output was drained. */
  #exit(child: ChildProcess, args: readonly string[]): Promise<number> {
    return new Promise((resolve, reject) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        const command = commandName(this.#binary, args);
        reject(
          new ContainerError("BACKEND_UNAVAILABLE", `cannot start ${command}: ${error.message}`, {
            cause: error,
          }),
        );
      });
      child.once("exit", () => {
        const timer = setTimeout(() => {
          child.stdout!.destroy();
          child.stderr!.destroy();
        }, DRAIN_MS);
        child.once("close", () => clearTimeout(timer));
      });
      // A killed process has no exit code; the caller knows why it was killed.
      child.once("close", (code) => resolve(code ?? -1));
    });
  }
}

/** Names an invocation in diagnostics without its potentially secret operands. */
export function commandName(binary: string, args: readonly string[]): string {
  const grouped = ["context", "image", "network", "system"].includes(args[0]!);
  return [basename(binary), ...args.slice(0, grouped ? 2 : 1)].join(" ");
}

async function transfer(
  source: Readable,
  sink: Writable | undefined,
  collector: Collector,
): Promise<void> {
  if (sink !== undefined) {
    await pipeline(source, sink, { end: false });
    return;
  }
  source.on("data", collector.add);
}

async function feed(input: string | Uint8Array | Readable, stdin: Writable): Promise<void> {
  try {
    // A string or Uint8Array is one chunk, not an iterable of characters.
    await pipeline(input instanceof Readable ? input : Readable.from([input]), stdin);
  } catch (error) {
    // The command may exit without reading all of its input.
    if (!["EPIPE", "ERR_STREAM_PREMATURE_CLOSE"].includes((error as NodeJS.ErrnoException).code!)) {
      throw error;
    }
  }
}
