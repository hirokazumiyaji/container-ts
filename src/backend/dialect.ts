import type { ErrorCode } from "../errors.ts";
import type { BackendKind } from "../options.ts";
import type { Protocol } from "../ports.ts";
import type { Operation } from "../runner.ts";
import type { CreateSpec, RunSpec } from "../spec.ts";

export type ContainerState =
  | "created"
  | "running"
  | "restarting"
  | "paused"
  | "stopping"
  | "stopped"
  | "unknown";

export type PortBinding = {
  readonly containerPort: number;
  readonly protocol: Protocol;
  readonly hostIp: string;
  readonly hostPort: number;
};

/** What `inspect` reports, in one shape for every backend. */
export type ContainerInfo = {
  /** Docker: the immutable ID. Apple Container: the name. */
  readonly id: string;
  readonly name: string;
  /** The image reference the container was created from. */
  readonly image: string;
  /** The content digest that reference stood for at that time. */
  readonly imageId: string;
  readonly state: ContainerState;
  /** Only for a stopped container, and only if the backend reports it. */
  readonly exitCode?: number;
  /** The status of the image's `HEALTHCHECK`, if it has one. */
  readonly health?: "starting" | "healthy" | "unhealthy";
  readonly createdAt: Date;
  readonly labels: Readonly<Record<string, string>>;
  readonly ports: readonly PortBinding[];
  readonly networks: readonly { readonly name: string; readonly ipAddress: string }[];
};

export type LogsOptions = {
  /** Only this many lines from the end. */
  readonly tail?: number;
  /** Only lines logged since then. Docker only. */
  readonly since?: Date;
  /** Prefix each line with its time. Docker only. */
  readonly timestamps?: boolean;
};

/** The labels and env file that `create` adds to the caller's options. */
export type CreateContext = {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly envFile: string | undefined;
};

/**
 * Everything that differs between two backends: how to ask for something, the
 * output, and the error wording. Pure, so all of it is testable against
 * recorded output.
 */
export interface Dialect {
  readonly kind: BackendKind;
  /**
   * Whether containers can only be addressed by a name that a replacement may
   * take over, instead of by an immutable ID.
   */
  readonly addressesByName: boolean;

  /** Reject options the backend cannot honor, before any backend call. */
  check(spec: RunSpec): void;

  runArgs(create: CreateSpec, context: CreateContext): string[];
  inspect(container: string): Operation;
  parseInspect(json: string): ContainerInfo;
  /** Without `force`, the backend itself refuses to remove a running one. */
  remove(container: string, force: boolean): Operation;
  stopArgs(container: string, graceSeconds: number | undefined): string[];
  restartArgs(container: string, graceSeconds: number | undefined): string[][];
  /** Copies what a link at `source` leads to, not the link. */
  copyToArgs(source: string, container: string, target: string): string[];
  logs(container: string, options: LogsOptions, follow: boolean): Operation;
  /** Whether a log stream goes on, silently, after the container stopped. */
  readonly followsPastExit: boolean;

  imageInspect(image: string, platform: string | undefined): Operation;
  /** The digest that `ContainerInfo.imageId` shows for this image. */
  parseImageId(json: string): string;
  pullArgs(image: string, platform: string | undefined): string[];

  /** Lists managed containers, stopped ones included. */
  listArgs(): string[];
  parseList(output: string): string[];

  /** Lines that match no known wording are left unclassified. */
  classify(stderr: string, subject: string): ErrorCode | undefined;
}

/**
 * Match each stderr line against the known wordings of a CLI. A rule with
 * `namesSubject` only applies to lines about the container that was asked
 * for: treating any other "not found" as absence could hide a leak.
 */
export type StderrRule = {
  readonly pattern: RegExp;
  readonly code: ErrorCode;
  readonly namesSubject?: boolean;
};

export function classifyStderr(
  rules: readonly StderrRule[],
  stderr: string,
  subject: string,
): ErrorCode | undefined {
  const lines = stderr.split("\n");
  return rules.find(({ pattern, namesSubject }) =>
    lines.some((line) => pattern.test(line) && (namesSubject !== true || names(line, subject))),
  )?.code;
}

/** Whether `subject` occurs as a whole name, not as a part of a longer one. */
function names(line: string, subject: string): boolean {
  return line.split(/[^a-zA-Z0-9_.-]+/).includes(subject);
}

function flag(name: string, value: string | number | undefined): string[] {
  return value === undefined ? [] : [name, String(value)];
}

/** The run flags both CLIs spell the same way. */
export function commonRunArgs(create: CreateSpec, context: CreateContext): string[] {
  const labels = Object.entries({ ...create.labels, ...context.labels });
  return [
    ...flag("--name", context.name),
    ...labels.flatMap(([key, value]) => flag("--label", `${key}=${value}`)),
    ...flag("--env-file", context.envFile),
    ...create.mounts.flatMap((mount) =>
      flag(
        "--mount",
        [
          `type=${mount.type}`,
          ...(mount.type === "tmpfs" ? [] : [`source=${mount.source}`]),
          `target=${mount.target}`,
          ...(mount.type !== "tmpfs" && mount.readOnly === true ? ["readonly"] : []),
        ].join(","),
      ),
    ),
    ...flag("--cpus", create.cpus),
    ...flag("--memory", create.memory),
    ...flag("--shm-size", create.shmSize),
    ...create.capAdd.flatMap((name) => flag("--cap-add", name)),
    ...create.capDrop.flatMap((name) => flag("--cap-drop", name)),
    ...Object.entries(create.ulimits).flatMap(([name, { soft, hard = soft }]) =>
      flag("--ulimit", `${name}=${soft}:${hard}`),
    ),
    ...(create.readOnlyRootFs ? ["--read-only"] : []),
    ...(create.init ? ["--init"] : []),
    ...create.dns.flatMap((server) => flag("--dns", server)),
    ...flag("--user", create.user),
    ...flag("--workdir", create.workDir),
    ...flag("--network", create.network),
    ...flag("--platform", create.platform),
    ...flag("--entrypoint", create.entrypoint),
  ];
}
