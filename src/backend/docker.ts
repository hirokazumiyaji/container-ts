import { type ErrorCode, invalidConfig, unsupported } from "../errors.ts";
import { MANAGED_LABEL } from "../labels.ts";
import { bracketed, isLoopback, LOOPBACK, type Protocol } from "../ports.ts";
import type { Operation } from "../runner.ts";
import type { CreateSpec, RunSpec } from "../spec.ts";
import {
  classifyStderr,
  commonRunArgs,
  type ContainerInfo,
  type ContainerState,
  type CreateContext,
  type Dialect,
  type LogsOptions,
  type StderrRule,
} from "./dialect.ts";

type DockerInspect = {
  Id: string;
  Name: string;
  Image: string;
  Created: string;
  State: { Status: string; ExitCode: number; Health?: { Status: string } };
  Config: { Image: string; Labels: Record<string, string> | null };
  NetworkSettings: {
    Ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
    Networks: Record<string, { IPAddress: string }> | null;
  };
};

const STATES: Readonly<Record<string, ContainerState>> = {
  created: "created",
  running: "running",
  restarting: "restarting",
  paused: "paused",
  removing: "stopping",
  exited: "stopped",
  dead: "stopped",
};

const RULES: readonly StderrRule[] = [
  {
    code: "NAME_CONFLICT",
    pattern:
      /Conflict\. The container name "\/[^"]+" is already in use|network with name \S+ already exists/,
  },
  {
    code: "IMAGE_NOT_FOUND",
    pattern:
      /No such image: |image with reference .+ was found but does not provide the specified platform|failed to resolve reference .+: not found$|pull access denied for |manifest for .+ not found/,
  },
  { code: "CONTAINER_NOT_FOUND", namesSubject: true, pattern: /No such (?:container|object): /i },
  // Somebody else is already deleting this very container.
  {
    code: "CONTAINER_NOT_FOUND",
    namesSubject: true,
    pattern: /removal of container \S+ is already in progress/,
  },
  { code: "CONTAINER_RUNNING", pattern: /cannot remove container .+: container is running/ },
  { code: "CONTAINER_NOT_RUNNING", namesSubject: true, pattern: /container \S+ is not running/i },
  { code: "NETWORK_NOT_FOUND", pattern: /network \S+ not found|no such network: / },
  { code: "NETWORK_IN_USE", pattern: /has active endpoints/ },
  {
    code: "BACKEND_UNAVAILABLE",
    pattern:
      /Cannot connect to the Docker daemon|failed to connect to the docker API|error during connect: /,
  },
];

/** Networks without a user-defined DNS; aliases would silently do nothing. */
const BUILTIN_NETWORKS = new Set(["bridge", "default", "host", "none"]);

export class DockerDialect implements Dialect {
  readonly kind = "docker" as const;
  readonly addressesByName = false;
  readonly followsPastExit = false;
  /** Set when the daemon runs on another machine. */
  readonly #remoteHost: string | undefined;

  constructor(remoteHost?: string) {
    this.#remoteHost = remoteHost;
  }

  check({ create }: RunSpec): void {
    const network = create.network ?? "default";
    if (
      (network === "host" || network === "none") &&
      create.exposed.length + create.published.length > 0
    ) {
      throw invalidConfig("network", `ports cannot be published in ${network} mode`);
    }
    if (create.networkAliases.length > 0 && BUILTIN_NETWORKS.has(network)) {
      throw invalidConfig("networkAliases", "require a user-defined network");
    }
    if (this.#remoteHost !== undefined) {
      if (create.mounts.some((mount) => mount.type === "bind")) {
        throw unsupported("docker", "a remote daemon cannot bind-mount local paths");
      }
      if (create.published.some(({ hostIp }) => hostIp !== undefined && isLoopback(hostIp))) {
        throw unsupported("docker", "a loopback binding of a remote daemon is unreachable");
      }
    }
  }

  runArgs(create: CreateSpec, context: CreateContext): string[] {
    const explicit = new Set(create.published.map(({ port, protocol }) => `${port}/${protocol}`));
    const automatic = create.exposed.filter((p) => !explicit.has(`${p.port}/${p.protocol}`));
    // Nothing but a public address of a remote daemon can be reached from here.
    const defaultIp = this.#remoteHost === undefined ? LOOPBACK : "0.0.0.0";
    return [
      "run",
      "--detach",
      // The image was resolved before; a second, implicit pull would escape
      // the pull policy and its error classification.
      "--pull",
      "never",
      ...commonRunArgs(create, context),
      ...automatic.flatMap(({ port, protocol }) => [
        "--publish",
        `${defaultIp}::${port}/${protocol}`,
      ]),
      ...create.published.flatMap(({ hostIp = defaultIp, hostPort, port, protocol }) => [
        "--publish",
        `${bracketed(hostIp)}:${hostPort === 0 ? "" : hostPort}:${port}/${protocol}`,
      ]),
      ...(create.privileged ? ["--privileged"] : []),
      ...(create.stopSignal === undefined ? [] : ["--stop-signal", create.stopSignal]),
      ...(create.hostname === undefined ? [] : ["--hostname", create.hostname]),
      ...Object.entries(create.extraHosts).flatMap(([host, ip]) => ["--add-host", `${host}:${ip}`]),
      ...create.networkAliases.flatMap((alias) => ["--network-alias", alias]),
      create.image,
      ...create.command,
    ];
  }

  inspect(container: string): Operation {
    return { api: { method: "GET", path: `/containers/${container}/json` } };
  }

  parseInspect(json: string): ContainerInfo {
    const data = JSON.parse(json) as DockerInspect;
    const state = STATES[data.State.Status] ?? "unknown";
    const health = data.State.Health?.Status;
    return {
      id: data.Id,
      name: data.Name.replace(/^\//, ""),
      image: data.Config.Image,
      imageId: data.Image,
      state,
      ...(state === "stopped" && { exitCode: data.State.ExitCode }),
      ...((health === "starting" || health === "healthy" || health === "unhealthy") && { health }),
      createdAt: new Date(data.Created),
      labels: data.Config.Labels ?? {},
      ports: Object.entries(data.NetworkSettings.Ports ?? {}).flatMap(([key, bindings]) => {
        const [port, protocol] = key.split("/") as [string, Protocol];
        return (bindings ?? []).map((binding) => ({
          containerPort: Number(port),
          protocol,
          hostIp: binding.HostIp,
          hostPort: Number(binding.HostPort),
        }));
      }),
      networks: Object.entries(data.NetworkSettings.Networks ?? {}).map(([name, network]) => ({
        name,
        ipAddress: network.IPAddress,
      })),
    };
  }

  remove(container: string, force: boolean): Operation {
    const path = `/containers/${container}?v=true&force=${force}`;
    return { api: { method: "DELETE", path } };
  }

  stopArgs(container: string, graceSeconds: number | undefined): string[] {
    return ["stop", ...grace(graceSeconds), container];
  }

  restartArgs(container: string, graceSeconds: number | undefined): string[][] {
    return [["restart", ...grace(graceSeconds), container]];
  }

  copyToArgs(source: string, container: string, target: string): string[] {
    return ["cp", "--follow-link", source, `${container}:${target}`];
  }

  logs(container: string, options: LogsOptions, follow: boolean): Operation {
    const query = new URLSearchParams({
      stdout: "true",
      stderr: "true",
      follow: String(follow),
      timestamps: String(options.timestamps === true),
      ...(options.tail !== undefined && { tail: String(options.tail) }),
      ...(options.since !== undefined && { since: String(options.since.getTime() / 1_000) }),
    });
    const path = `/containers/${container}/logs?${query.toString()}`;
    return { api: { method: "GET", path, multiplexed: true } };
  }

  imageInspect(image: string, platform: string | undefined): Operation {
    // Only the CLI knows that, for example, linux/aarch64 means linux/arm64.
    return platform === undefined
      ? { api: { method: "GET", path: `/images/${image}/json` } }
      : { args: ["image", "inspect", "--format", "{{json .}}", "--platform", platform, image] };
  }

  parseImageId(json: string): string {
    return (JSON.parse(json) as { Id: string }).Id;
  }

  pullArgs(image: string, platform: string | undefined): string[] {
    return [
      "image",
      "pull",
      "--quiet",
      ...(platform === undefined ? [] : ["--platform", platform]),
      image,
    ];
  }

  listArgs(): string[] {
    const filter = `label=${MANAGED_LABEL}`;
    return ["ps", "--all", "--no-trunc", "--format", "{{.ID}}", "--filter", filter];
  }

  parseList(output: string): string[] {
    return output.split("\n").filter((line) => line !== "");
  }

  classify(stderr: string, subject: string): ErrorCode | undefined {
    return classifyStderr(RULES, stderr, subject);
  }
}

function grace(seconds: number | undefined): string[] {
  return seconds === undefined ? [] : ["-t", String(seconds)];
}
