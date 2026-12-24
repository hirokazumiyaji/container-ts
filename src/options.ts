import type { WaitStrategy } from "./wait/strategy.ts";
import type { Container } from "./container.ts";

export type BackendKind = "apple" | "docker";

/** A container port: `6379`, `"6379"`, `"6379/tcp"`, or `"53/udp"`. */
export type PortSpec = number | string;

export type Mount =
  | {
      readonly type: "bind";
      /** Absolute path on the host. It must exist. */
      readonly source: string;
      readonly target: string;
      readonly readOnly?: boolean;
    }
  | {
      readonly type: "volume";
      /** Volume name. The library never creates or removes volumes itself. */
      readonly source: string;
      readonly target: string;
      readonly readOnly?: boolean;
    }
  | { readonly type: "tmpfs"; readonly target: string };

/** A file copied into the container before its readiness is awaited. */
export type FileToCopy =
  | {
      readonly content: string | Uint8Array;
      readonly target: string;
      /** Defaults to `0o600`: content often carries credentials. */
      readonly mode?: number;
    }
  | {
      /** A file or directory on the host. */
      readonly source: string;
      readonly target: string;
    };

export type Ulimit = {
  /** `-1` means unlimited. */
  readonly soft: number;
  /** Defaults to `soft`. */
  readonly hard?: number;
};

/**
 * - `missing`: pull only when the image is absent (default).
 * - `always`: pull before every run.
 * - `never`: fail when the image is absent. Docker only.
 */
export type PullPolicy = "missing" | "always" | "never";

export type ReuseOptions = {
  /** Lets `pruneReuseGroup` find the container again. */
  readonly group?: string;
};

export type RunOptions = {
  /**
   * Ports the containerized process listens on. Docker publishes each to a
   * free port of 127.0.0.1; Apple Container gives the container its own
   * address. A remote Docker daemon publishes them on all of its interfaces.
   */
  readonly exposedPorts?: readonly PortSpec[];
  /**
   * Explicit bindings: `[HOST_IP:]HOST_PORT:CONTAINER_PORT[/PROTOCOL]`. Unlike
   * with the CLIs, `HOST_IP` defaults to 127.0.0.1, except for a remote daemon,
   * where it is 0.0.0.0.
   */
  readonly publishedPorts?: readonly string[];
  /**
   * Never placed on a command line. Where this library quotes the container's
   * output, in errors and for `onLog`, values of four or more characters are
   * replaced.
   */
  readonly env?: Readonly<Record<string, string>>;
  readonly command?: readonly string[];
  readonly entrypoint?: string;
  /** What "ready" means. Without it, `run` returns once the container started. */
  readonly waitFor?: WaitStrategy;
  /** Runs after `waitFor` succeeded, e.g. to apply migrations. */
  readonly onReady?: (container: Container, signal: AbortSignal) => Promise<void> | void;
  /**
   * Receives every log line, redacted, until the container is disposed of or
   * `run` fails. Delivery is best effort.
   */
  readonly onLog?: (line: string) => void;
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly mounts?: readonly Mount[];
  readonly files?: readonly FileToCopy[];
  readonly pull?: PullPolicy;
  /**
   * Share one named container between processes and runs. It is attached to
   * when it matches, and never removed automatically. Requires `name`.
   */
  readonly reuse?: boolean | ReuseOptions;
  readonly cpus?: number;
  /** Bytes with an optional `K`, `M`, `G`, `T`, or `P` suffix. */
  readonly memory?: string;
  readonly shmSize?: string;
  readonly privileged?: boolean;
  readonly capAdd?: readonly string[];
  readonly capDrop?: readonly string[];
  readonly ulimits?: Readonly<Record<string, Ulimit>>;
  readonly extraHosts?: Readonly<Record<string, string>>;
  readonly hostname?: string;
  readonly readOnlyRootFs?: boolean;
  readonly init?: boolean;
  readonly dns?: readonly string[];
  readonly stopSignal?: string;
  readonly user?: string;
  readonly workDir?: string;
  readonly network?: string;
  readonly networkAliases?: readonly string[];
  /** `os/arch[/variant]`. Overrides the client's platform. */
  readonly platform?: string;
  /** Abandons the run; a container that was already created is rolled back. */
  readonly signal?: AbortSignal;
};
