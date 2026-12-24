import type { Writable } from "node:stream";
import { CliError, ContainerError } from "../errors.ts";
import type { NameLocks } from "../lock.ts";
import type { BackendKind } from "../options.ts";
import { commandName, type Runner, type RunRequest, type RunResult } from "../runner.ts";
import type { CreateSpec } from "../spec.ts";
import { withPrivateFile } from "../temp.ts";
import { CREATION_LABEL } from "../labels.ts";
import type { ContainerInfo, Dialect } from "./dialect.ts";

/** Pins one backend. Serializable, so the reaper acts on the same one. */
export interface BackendTarget {
  readonly kind: BackendKind;
  readonly binary: string;
  /** Selects the Docker daemon on every call. */
  readonly globalArgs: readonly string[];
  /** The daemon's host, if it is another machine. */
  readonly remoteHost?: string;
}

/** One particular container or network, as opposed to whatever has its name. */
export interface Generation {
  readonly name: string;
  readonly creation: string;
  /** The immutable ID, where the backend has one and it is known. */
  readonly id?: string;
}

export type RemoveOutcome = "removed" | "absent" | "running";

const QUERY_TIMEOUT_MS = 30_000;
/** Also covers what a slow daemon needs to stop a container first. */
export const LIFECYCLE_TIMEOUT_MS = 60_000;
const CREATE_TIMEOUT_MS = 5 * 60_000;
const PULL_TIMEOUT_MS = 15 * 60_000;
const MAX_DIAGNOSTIC_LENGTH = 64 * 1024;

const DOCKER_ID = /^[0-9a-f]{64}$/;

/**
 * Backend operations with this library's guarantees. Every method maps to
 * the fewest possible CLI calls, because those are the points at which other
 * processes interleave; `spec/` models exactly these steps.
 */
export class Engine {
  readonly target: BackendTarget;
  readonly dialect: Dialect;
  readonly runner: Runner;
  readonly #locks: NameLocks;

  constructor(target: BackendTarget, dialect: Dialect, runner: Runner, locks: NameLocks) {
    this.target = target;
    this.dialect = dialect;
    this.runner = runner;
    this.#locks = locks;
  }

  /** Run a CLI command and turn a failure into a classified error. */
  async call(subject: string, request: RunRequest): Promise<RunResult> {
    const result = await this.runner.run({ timeoutMs: QUERY_TIMEOUT_MS, ...request });
    if (result.exitCode !== 0) {
      throw this.failure(subject, request.args, result);
    }
    return result;
  }

  failure(subject: string, args: readonly string[], result: RunResult): CliError {
    const stderr = result.stderr.toString("utf8").slice(-MAX_DIAGNOSTIC_LENGTH);
    return new CliError(
      this.dialect.classify(stderr, subject) ?? "CLI_FAILED",
      commandName(this.target.binary, args),
      result.exitCode,
      stderr,
    );
  }

  async inspect(container: string, signal?: AbortSignal): Promise<ContainerInfo | undefined> {
    const json = await this.#unlessCode("CONTAINER_NOT_FOUND", () =>
      this.call(container, {
        args: this.dialect.inspectArgs(container),
        ...(signal && { signal }),
      }),
    );
    if (json === undefined) {
      return undefined;
    }
    const info = parse(this.dialect.parseInspect.bind(this.dialect), json);
    // Docker also resolves ID prefixes, which are not what was asked for.
    return info.id === container || info.name === container ? info : undefined;
  }

  /**
   * Create and start a container, returning its address. An abort does not
   * interrupt this: a killed CLI would leave the outcome unknown.
   */
  async create(
    name: string,
    create: CreateSpec,
    labels: Readonly<Record<string, string>>,
    inherit?: Writable,
  ): Promise<string> {
    const { stdout } = await withEnvFile(create.env, (envFile) =>
      this.call(name, {
        args: this.dialect.runArgs(create, { name, labels, envFile }),
        timeoutMs: CREATE_TIMEOUT_MS,
        ...(inherit && { inherit }),
      }),
    );
    if (this.dialect.addressesByName) {
      return name;
    }
    const id = stdout.toString("utf8").trim();
    if (!DOCKER_ID.test(id)) {
      throw new ContainerError("CLI_FAILED", "docker run did not report a container ID");
    }
    return id;
  }

  /**
   * Remove exactly this generation, never a replacement under its name. With
   * `keepRunning`, a container that runs (again) is left alone.
   */
  async remove(
    generation: Generation,
    options: { readonly keepRunning?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<RemoveOutcome> {
    const force = options.keepRunning !== true;
    if (generation.id !== undefined) {
      return this.#removeAddress(generation.id, force);
    }
    if (!this.dialect.addressesByName) {
      const id = (await this.#current(generation, options.signal))?.id;
      return id === undefined ? "absent" : this.#removeAddress(id, force);
    }
    // Between "verify the generation" and "delete the name", a cooperating
    // process must not replace the container. The CLI inherits the lock, so
    // that this holds even if this process is killed in between.
    const lock = await this.#locks.acquire(generation.name, options.signal);
    try {
      const info = await this.#current(generation, options.signal);
      if (info === undefined) {
        return "absent";
      }
      if (!force && info.state === "running") {
        return "running";
      }
      return await this.#removeAddress(generation.name, force, lock.fd);
    } finally {
      await lock.release();
    }
  }

  async imageId(
    image: string,
    platform?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const json = await this.#unlessCode("IMAGE_NOT_FOUND", () =>
      this.call(image, {
        args: this.dialect.imageInspectArgs(image, platform),
        ...(signal && { signal }),
      }),
    );
    return json && parse(this.dialect.parseImageId.bind(this.dialect), json);
  }

  async pull(image: string, platform?: string, signal?: AbortSignal): Promise<void> {
    await this.call(image, {
      args: this.dialect.pullArgs(image, platform),
      timeoutMs: PULL_TIMEOUT_MS,
      ...(signal && { signal }),
    });
  }

  /** The IDs (Docker) or names (Apple Container) of all managed containers. */
  async list(signal?: AbortSignal): Promise<string[]> {
    const result = await this.call("", {
      args: this.dialect.listArgs(),
      ...(signal && { signal }),
    });
    return parse(this.dialect.parseList.bind(this.dialect), result);
  }

  async #current(generation: Generation, signal?: AbortSignal): Promise<ContainerInfo | undefined> {
    const info = await this.inspect(generation.name, signal);
    return info?.labels[CREATION_LABEL] === generation.creation ? info : undefined;
  }

  async #removeAddress(address: string, force: boolean, lock?: number): Promise<RemoveOutcome> {
    try {
      await this.call(address, {
        args: this.dialect.removeArgs(address, force),
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
        ...(lock !== undefined && { inherit: lock }),
      });
      return "removed";
    } catch (error) {
      if (error instanceof CliError && error.code === "CONTAINER_NOT_FOUND") {
        return "absent";
      }
      if (error instanceof CliError && error.code === "CONTAINER_RUNNING") {
        return "running";
      }
      throw error;
    }
  }

  async #unlessCode<T>(code: CliError["code"], call: () => Promise<T>): Promise<T | undefined> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof CliError && error.code === code) {
        return undefined;
      }
      throw error;
    }
  }
}

/** Output that a newer CLI shaped differently is a CLI failure, not a bug. */
function parse<T>(parser: (output: string) => T, { stdout }: RunResult): T {
  try {
    return parser(stdout.toString("utf8"));
  } catch (cause) {
    throw new ContainerError("CLI_FAILED", `unexpected CLI output: ${String(cause)}`, { cause });
  }
}

/**
 * Hand environment variables to a CLI by file: a command line is visible to
 * every local user, and passing them through the CLI's own environment would
 * let names such as DOCKER_HOST change what the CLI does.
 */
export async function withEnvFile<T>(
  env: Readonly<Record<string, string>>,
  use: (path: string | undefined) => Promise<T>,
): Promise<T> {
  const lines = Object.entries(env).map(([key, value]) => `${key}=${value}\n`);
  return lines.length === 0 ? use(undefined) : withPrivateFile(lines.join(""), 0o600, use);
}
