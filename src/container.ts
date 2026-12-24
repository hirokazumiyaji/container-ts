import type { Readable, Writable } from "node:stream";
import type { ContainerInfo, LogsOptions } from "./backend/dialect.ts";
import { type Engine, type Generation, LIFECYCLE_TIMEOUT_MS } from "./backend/engine.ts";
import { delay } from "./delay.ts";
import { ContainerError, invalidConfig, unsupported } from "./errors.ts";
import { requireHostPath } from "./host-path.ts";
import { keepsResources } from "./keep.ts";
import { CREATION_LABEL } from "./labels.ts";
import type { BackendKind, FileToCopy, PortSpec } from "./options.ts";
import { bracketed, type ContainerPort, isLoopback, parsePort, portKey } from "./ports.ts";
import type { Registration } from "./reaper/client.ts";
import { createRedactor } from "./redact.ts";
import type { Operation } from "./runner.ts";
import type { RunSpec } from "./spec.ts";
import { extractSingleFile } from "./tar.ts";
import { withPrivateFile } from "./temp.ts";
import {
  checkArgument,
  checkCommand,
  checkContainerPath,
  checkEnv,
  checkNonNegativeInteger,
  checkPositive,
  checkSignal,
  checkUser,
} from "./validate.ts";

const EXEC_TIMEOUT_MS = 30_000;
const MAX_EXIT_CODE = 255;
const COPY_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Endpoints barely change; polling must not run one `inspect` per attempt. */
const ENDPOINT_CACHE_MS = 1_000;
const POLL_MS = 250;
const STOP_POLL_MS = 1_000;

export type CallOptions = {
  readonly signal?: AbortSignal;
};

export type StopOptions = CallOptions & {
  /**
   * How long the process may take to exit before it is killed. Rounded up to
   * whole seconds. Defaults to the backend's own grace period.
   */
  readonly graceMs?: number;
};

export type ExecOptions = CallOptions & {
  /** Never placed on a command line. */
  readonly env?: Readonly<Record<string, string>>;
  readonly user?: string;
  readonly workDir?: string;
  readonly stdin?: string | Uint8Array | Readable;
  /** Stream stdout here instead of returning it. The stream is not ended. */
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  /** Return at most this many bytes per stream. Defaults to 16 MiB. */
  readonly maxBytes?: number;
  /**
   * Defaults to 30 seconds. On expiry `exec` stops waiting, but neither backend
   * can kill the process it started: that one may keep running.
   */
  readonly timeoutMs?: number;
};

export type ExecResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Whether output beyond `maxBytes` was discarded. */
  readonly truncated: boolean;
};

export type ReadLogsOptions = LogsOptions &
  CallOptions & {
    /** Return at most this many bytes. Defaults to 16 MiB. */
    readonly maxBytes?: number;
  };

export type Logs = {
  /** stdout and stderr, interleaved in arrival order. */
  readonly output: string;
  /** Whether output beyond `maxBytes` was discarded. */
  readonly truncated: boolean;
};

/** Where the host reaches a container port. Stringifies to `host:port`. */
export class Endpoint {
  readonly host: string;
  readonly port: number;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }

  toString(): string {
    return `${bracketed(this.host)}:${this.port}`;
  }
}

/** A handle on one particular container, never on a replacement of it. */
export class Container implements AsyncDisposable {
  readonly name: string;
  readonly image: string;
  readonly backend: BackendKind;
  /** Whether other processes may be using this container, too. */
  readonly shared: boolean;
  /**
   * Replaces the values of this container's variables, so that its output can
   * go into an error message. Values shorter than four characters are kept.
   */
  readonly redact: (text: string) => string;

  readonly #engine: Engine;
  readonly #generation: Generation;
  readonly #address: string;
  readonly #declared: readonly ContainerPort[];
  readonly #registration: Registration | undefined;
  readonly #background = new AbortController();
  #endpoints: { readonly info: ContainerInfo; readonly expires: number } | undefined;

  /** @internal Use `run`. */
  constructor(
    engine: Engine,
    spec: RunSpec,
    generation: Generation,
    registration: Registration | undefined,
  ) {
    this.name = spec.name;
    this.image = spec.create.image;
    this.backend = engine.dialect.kind;
    this.shared = spec.reuse !== undefined;
    this.#engine = engine;
    this.#generation = generation;
    this.#address = generation.id ?? generation.name;
    this.#declared = [...spec.create.exposed, ...spec.create.published];
    this.#registration = registration;
    this.redact = createRedactor(Object.values(spec.create.env));
  }

  /** Docker: the immutable container ID. Apple Container: the name. */
  get id(): string {
    return this.#address;
  }

  /** Fails with `CONTAINER_NOT_FOUND` if the container was removed or replaced. */
  async inspect(options: CallOptions = {}): Promise<ContainerInfo> {
    const info = await this.#engine.inspect(this.#address, options.signal);
    if (info?.labels[CREATION_LABEL] !== this.#generation.creation) {
      throw new ContainerError("CONTAINER_NOT_FOUND", `container ${this.name} no longer exists`);
    }
    return info;
  }

  /** Where the host reaches `port`, or the first declared TCP port. */
  async endpoint(port?: PortSpec, options: CallOptions = {}): Promise<Endpoint> {
    const wanted = port === undefined ? this.#firstPort() : parsePort("port", port);
    const info = await this.#endpointInfo(options.signal);
    const binding = info.ports.find(
      (b) => b.containerPort === wanted.port && b.protocol === wanted.protocol,
    );
    if (binding !== undefined) {
      return new Endpoint(this.#reachableHost(binding.hostIp), binding.hostPort);
    }
    const declared = this.#declared.some((p) => portKey(p) === portKey(wanted));
    const address = info.networks[0]?.ipAddress;
    // Apple Container gives every container an address the host can reach.
    if (this.backend === "apple" && declared && address !== undefined) {
      return new Endpoint(address, wanted.port);
    }
    throw new ContainerError(
      "PORT_NOT_EXPOSED",
      declared
        ? `port ${portKey(wanted)} of ${this.name} has no reachable binding (${info.state})`
        : `port ${portKey(wanted)} of ${this.name} is not listed in exposedPorts`,
    );
  }

  /** Run a command to completion. Any exit code is a result, not an error. */
  async exec(command: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const env = options.env ?? {};
    checkEnv("env", env);
    checkArgument("command", command[0] ?? "");
    const result = await this.#engine.runner.exec({
      container: this.#address,
      command: checkCommand("command", command),
      env,
      timeoutMs: checkPositive("timeoutMs", options.timeoutMs ?? EXEC_TIMEOUT_MS),
      maxBytes: checkNonNegativeInteger("maxBytes", options.maxBytes ?? DEFAULT_OUTPUT_BYTES),
      ...(options.user !== undefined && { user: checkUser("user", options.user) }),
      ...(options.workDir !== undefined && {
        workDir: checkContainerPath("workDir", options.workDir),
      }),
      ...(options.signal && { signal: options.signal }),
      ...(options.stdin !== undefined && { stdin: options.stdin }),
      ...(options.stdout && { stdout: options.stdout }),
      ...(options.stderr && { stderr: options.stderr }),
    });
    if (result.exitCode !== 0) {
      const failure = this.#engine.failure(this.#address, { args: ["exec"] }, result);
      // An HTTP status is no exit code, so the daemon refused. A CLI however
      // reports its own failures the same way as the command's, which may even
      // use the same words: think of `docker` inside a container.
      if (
        result.exitCode > MAX_EXIT_CODE ||
        (failure.code !== "CLI_FAILED" && (await this.inspect(options)).state !== "running")
      ) {
        throw failure;
      }
    }
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
      truncated: result.truncated,
    };
  }

  /** The logs so far. */
  async logs(options: ReadLogsOptions = {}): Promise<Logs> {
    const { stdout, truncated } = await this.#engine.call(this.#address, {
      ...this.#logs(options, false),
      mergeStderr: true,
      maxBytes: checkNonNegativeInteger("maxBytes", options.maxBytes ?? DEFAULT_OUTPUT_BYTES),
      ...(options.signal && { signal: options.signal }),
    });
    return { output: stdout.toString("utf8"), truncated };
  }

  /**
   * Log lines as they are written, starting with the existing ones, until the
   * container stops or the loop is left.
   */
  async *followLogs(
    options: LogsOptions & CallOptions = {},
  ): AsyncGenerator<string, void, undefined> {
    const operation = this.#logs(options, true);
    const ended = new AbortController();
    const signal =
      options.signal === undefined ? ended.signal : AbortSignal.any([ended.signal, options.signal]);
    if (this.#engine.dialect.followsPastExit) {
      this.#untilStopped(signal).then(
        () => ended.abort(),
        () => {},
      );
    }
    try {
      yield* this.#engine.runner.follow({ ...operation, signal });
    } catch (error) {
      if (!ended.signal.aborted) {
        throw error instanceof ContainerError ? this.#classified(error) : error;
      }
    } finally {
      ended.abort();
    }
  }

  /**
   * Copy a host file or directory, with the semantics of `docker cp`. If
   * `source` is a symbolic link, what it leads to is copied.
   */
  async copyTo(source: string, target: string, options: CallOptions = {}): Promise<void> {
    checkContainerPath("target", target);
    await requireHostPath("source", source);
    // Without a slash, "a:b" would be read as path b of container a.
    const path = /^[./]/.test(source) ? source : `./${source}`;
    await this.#engine.call(this.#address, {
      args: this.#engine.dialect.copyToArgs(path, this.#address, target),
      timeoutMs: COPY_TIMEOUT_MS,
      ...(options.signal && { signal: options.signal }),
    });
  }

  /**
   * Write a file. The default mode, `0o600`, hides it from any process that
   * does not run as root; pass e.g. `0o644` for the others.
   */
  async writeFile(
    target: string,
    content: string | Uint8Array,
    options: CallOptions & { readonly mode?: number } = {},
  ): Promise<void> {
    await withPrivateFile(content, options.mode ?? 0o600, (path) =>
      this.copyTo(path, target, options),
    );
  }

  /** Read a regular file. Docker only; `maxBytes` defaults to 16 MiB. */
  async readFile(
    path: string,
    options: CallOptions & { readonly maxBytes?: number } = {},
  ): Promise<Buffer> {
    checkContainerPath("path", path);
    if (this.backend === "apple") {
      throw unsupported("apple", "`container cp` follows links on the host; use exec instead");
    }
    const maxBytes = checkNonNegativeInteger("maxBytes", options.maxBytes ?? DEFAULT_OUTPUT_BYTES);
    const { stdout } = await this.#engine.call(this.#address, {
      args: ["cp", `${this.#address}:${path}`, "-"],
      timeoutMs: COPY_TIMEOUT_MS,
      // Room for the archive's headers and padding around the file.
      maxBytes: maxBytes + 64 * 1024,
      ...(options.signal && { signal: options.signal }),
    });
    return extractSingleFile(stdout, path, maxBytes);
  }

  async start(options: CallOptions = {}): Promise<void> {
    await this.#lifecycle([["start", this.#address]], options);
  }

  async stop(options: StopOptions = {}): Promise<void> {
    const seconds = graceSeconds(options);
    await this.#lifecycle([this.#engine.dialect.stopArgs(this.#address, seconds)], options);
  }

  async restart(options: StopOptions = {}): Promise<void> {
    const seconds = graceSeconds(options);
    await this.#lifecycle(this.#engine.dialect.restartArgs(this.#address, seconds), options);
  }

  /** Send a signal to the main process. Defaults to `SIGKILL`. */
  async kill(signal = "SIGKILL", options: CallOptions = {}): Promise<void> {
    const name = checkSignal("signal", signal);
    await this.#lifecycle([["kill", "--signal", name, this.#address]], options);
  }

  async pause(options: CallOptions = {}): Promise<void> {
    this.#requirePause();
    await this.#lifecycle([["pause", this.#address]], options);
  }

  async unpause(options: CallOptions = {}): Promise<void> {
    this.#requirePause();
    await this.#lifecycle([["unpause", this.#address]], options);
  }

  /** Wait until the main process exited, and return its exit code. */
  async wait(options: CallOptions = {}): Promise<number> {
    for (;;) {
      const { state, exitCode } = await this.inspect(options);
      if (state === "stopped") {
        if (exitCode === undefined) {
          throw new ContainerError(
            "EXIT_CODE_UNAVAILABLE",
            `the ${this.backend} backend did not report an exit code for ${this.name}`,
          );
        }
        return exitCode;
      }
      await delay(POLL_MS, options.signal);
    }
  }

  /**
   * Remove the container, even if it is running or shared. Succeeds if it is
   * already gone, and never touches a replacement with the same name.
   */
  async terminate(): Promise<void> {
    this.#background.abort();
    await this.#engine.remove(this.#generation);
    this.#registration?.release();
  }

  /**
   * End of a test: `terminate`, except for shared containers, and except with
   * `CONTAINERTS_KEEP=1`. Those go on running, but `onLog` ends for them, too.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#background.abort();
    if (!this.shared && !keepsResources()) {
      await this.terminate();
    }
  }

  /** @internal */
  async copyFiles(files: readonly FileToCopy[], signal: AbortSignal): Promise<void> {
    for (const file of files) {
      await ("content" in file
        ? this.writeFile(file.target, file.content, {
            signal,
            ...(file.mode !== undefined && { mode: file.mode }),
          })
        : this.copyTo(file.source, file.target, { signal }));
    }
  }

  /** @internal Must neither keep the process alive nor fail the run. */
  async forwardLogs(onLog: (line: string) => void): Promise<void> {
    const lines = this.#engine.runner.follow({
      ...this.#logs({}, true),
      signal: this.#background.signal,
      background: true,
    });
    try {
      for await (const line of lines) {
        onLog(this.redact(line));
      }
    } catch {
      // The stream also ends this way when the container is terminated.
    }
  }

  /** @internal The end of the logs, for a diagnostic. */
  async logTail(): Promise<string> {
    const { output } = await this.logs({ tail: 200, maxBytes: 1024 * 1024 });
    return this.redact(output);
  }

  /** Resolves some time after the container stopped, and rejects on abort. */
  async #untilStopped(signal: AbortSignal): Promise<void> {
    for (;;) {
      await delay(STOP_POLL_MS, signal);
      const stopped = await this.#engine.inspect(this.#address, signal).then(
        (info) =>
          info?.labels[CREATION_LABEL] !== this.#generation.creation || info.state === "stopped",
        // This does not tell anything about the container.
        () => false,
      );
      if (stopped) {
        // The last lines may still be on their way.
        await delay(STOP_POLL_MS, signal);
        return;
      }
    }
  }

  /** The message quotes the last line, which may be the container's. */
  #classified({ code, message }: ContainerError): ContainerError {
    const known = this.#engine.dialect.classify(message, this.#address);
    return new ContainerError(known ?? code, this.redact(message));
  }

  async #lifecycle(commands: readonly string[][], options: StopOptions): Promise<void> {
    // A name may have been taken over; an ID cannot.
    if (this.#engine.dialect.addressesByName) {
      await this.inspect(options);
    }
    this.#endpoints = undefined;
    for (const args of commands) {
      await this.#engine.call(this.#address, {
        args,
        timeoutMs: LIFECYCLE_TIMEOUT_MS + (options.graceMs ?? 0),
        ...(options.signal && { signal: options.signal }),
      });
    }
  }

  #requirePause(): void {
    if (this.backend === "apple") {
      throw unsupported("apple", "containers cannot be paused");
    }
  }

  #logs(options: LogsOptions, follow: boolean): Operation {
    if (options.tail !== undefined) {
      checkNonNegativeInteger("tail", options.tail);
    }
    return this.#engine.dialect.logs(this.#address, options, follow);
  }

  async #endpointInfo(signal: AbortSignal | undefined): Promise<ContainerInfo> {
    if (this.#endpoints === undefined || this.#endpoints.expires < performance.now()) {
      const info = await this.inspect(signal && { signal });
      this.#endpoints = { info, expires: performance.now() + ENDPOINT_CACHE_MS };
    }
    return this.#endpoints.info;
  }

  #firstPort(): ContainerPort {
    const port = this.#declared.find(({ protocol }) => protocol === "tcp");
    if (port === undefined) {
      throw invalidConfig("port", `${this.name} declares no TCP port in exposedPorts`);
    }
    return port;
  }

  #reachableHost(hostIp: string): string {
    const { remoteHost } = this.#engine.target;
    if (hostIp !== "" && hostIp !== "0.0.0.0" && hostIp !== "::" && !isLoopback(hostIp)) {
      return hostIp;
    }
    return remoteHost ?? (isLoopback(hostIp) ? hostIp : hostIp === "::" ? "::1" : "127.0.0.1");
  }
}

function graceSeconds(options: StopOptions): number | undefined {
  return options.graceMs === undefined
    ? undefined
    : Math.ceil(checkNonNegativeInteger("graceMs", options.graceMs) / 1_000);
}
