import { type ErrorCode, invalidConfig, unsupported } from "../errors.ts";
import { MANAGED_LABEL } from "../labels.ts";
import { bracketed, LOOPBACK, type Protocol } from "../ports.ts";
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

type AppleInspect = {
  id: string;
  configuration: {
    creationDate: string;
    image: { reference: string; descriptor: { digest: string } };
    labels: Record<string, string>;
    publishedPorts: {
      containerPort: number;
      hostAddress: string;
      hostPort: number;
      proto: Protocol;
    }[];
  };
  status: {
    state: string;
    startedDate?: string;
    exitCode?: number;
    networks: { network: string; ipv4Address: string }[];
  };
};

const STATES: Readonly<Record<string, ContainerState>> = {
  running: "running",
  stopping: "stopping",
  stopped: "stopped",
};

const RULES: readonly StderrRule[] = [
  {
    code: "NAME_CONFLICT",
    pattern: /container with id \S+ already exists|container already exists: /,
  },
  {
    code: "IMAGE_NOT_FOUND",
    pattern: /image not found: |\/manifests\/\S+ failed with response: 404 /,
  },
  {
    code: "CONTAINER_NOT_FOUND",
    namesSubject: true,
    pattern: /container not found: |container (?:with ID )?\S+ not found/,
  },
  { code: "CONTAINER_RUNNING", pattern: /container \S+ is running and can not be deleted/ },
  {
    code: "CONTAINER_NOT_RUNNING",
    pattern: /container \S+ is not running|no runtime client exists: container is stopped/,
  },
  { code: "NETWORK_NOT_FOUND", pattern: /network not found: |network \S+ not found/ },
  {
    code: "BACKEND_UNAVAILABLE",
    pattern: /XPC connection error|apiserver is not running|not registered with launchd/,
  },
];

/**
 * The CLI also calls a container "stopped" while `container run` has created
 * but not yet started it. Taking that for a dead one would let another process
 * remove it in the middle of its creation.
 */
function parseState({ state, startedDate }: AppleInspect["status"]): ContainerState {
  return state === "stopped" && startedDate === undefined
    ? "created"
    : (STATES[state] ?? "unknown");
}

export class AppleDialect implements Dialect {
  readonly kind = "apple" as const;
  readonly addressesByName = true;
  readonly followsPastExit = true;

  check({ create, name, pull }: RunSpec): void {
    if (name.length < 2) {
      throw invalidConfig("name", "Apple Container requires at least two characters");
    }
    if (pull === "never") {
      throw unsupported("apple", '`container run` cannot be kept from pulling (pull: "never")');
    }
    if (create.cpus !== undefined && !Number.isInteger(create.cpus)) {
      throw unsupported("apple", "cpus must be a whole number");
    }
    if (create.published.some(({ hostPort }) => hostPort === 0)) {
      throw unsupported("apple", "publishedPorts require an explicit host port");
    }
    if (Object.values(create.labels).some((value) => value.includes("="))) {
      throw unsupported("apple", 'label values must not contain "="');
    }
    const missing = Object.entries({
      privileged: create.privileged,
      stopSignal: create.stopSignal !== undefined,
      hostname: create.hostname !== undefined,
      extraHosts: Object.keys(create.extraHosts).length > 0,
      networkAliases: create.networkAliases.length > 0,
    }).find(([, used]) => used);
    if (missing !== undefined) {
      throw unsupported("apple", `${missing[0]} has no equivalent in \`container run\``);
    }
  }

  runArgs(create: CreateSpec, context: CreateContext): string[] {
    return [
      "run",
      "--detach",
      "--progress",
      "none",
      ...commonRunArgs(create, context),
      ...create.published.flatMap(({ hostIp = LOOPBACK, hostPort, port, protocol }) => [
        "--publish",
        `${bracketed(hostIp)}:${hostPort}:${port}/${protocol}`,
      ]),
      create.image,
      ...create.command,
    ];
  }

  inspect(container: string): Operation {
    return { args: ["inspect", container] };
  }

  parseInspect(json: string): ContainerInfo {
    const [data] = JSON.parse(json) as [AppleInspect];
    const { configuration, status } = data;
    return {
      id: data.id,
      name: data.id,
      image: configuration.image.reference,
      imageId: configuration.image.descriptor.digest,
      state: parseState(status),
      ...(status.exitCode !== undefined && { exitCode: status.exitCode }),
      createdAt: new Date(configuration.creationDate),
      labels: configuration.labels,
      ports: configuration.publishedPorts.map((port) => ({
        containerPort: port.containerPort,
        protocol: port.proto,
        hostIp: port.hostAddress,
        hostPort: port.hostPort,
      })),
      networks: status.networks.map(({ network, ipv4Address }) => ({
        name: network,
        ipAddress: ipv4Address.replace(/\/.*$/, ""),
      })),
    };
  }

  remove(container: string, force: boolean): Operation {
    return { args: ["delete", ...(force ? ["--force"] : []), container] };
  }

  stopArgs(container: string, graceSeconds: number | undefined): string[] {
    return [
      "stop",
      ...(graceSeconds === undefined ? [] : ["--time", String(graceSeconds)]),
      container,
    ];
  }

  restartArgs(container: string, graceSeconds: number | undefined): string[][] {
    return [this.stopArgs(container, graceSeconds), ["start", container]];
  }

  copyToArgs(source: string, container: string, target: string): string[] {
    return ["cp", source, `${container}:${target}`];
  }

  logs(container: string, options: LogsOptions, follow: boolean): Operation {
    if (options.since !== undefined || options.timestamps === true) {
      throw unsupported("apple", "logs support neither since nor timestamps");
    }
    return {
      args: [
        "logs",
        ...(follow ? ["--follow"] : []),
        ...(options.tail === undefined ? [] : ["-n", String(options.tail)]),
        container,
      ],
    };
  }

  // The CLI has no platform filter here; `container run` fetches a missing
  // variant itself.
  imageInspect(image: string, _platform: string | undefined): Operation {
    return { args: ["image", "inspect", image] };
  }

  parseImageId(json: string): string {
    const [image] = JSON.parse(json) as [{ configuration: { descriptor: { digest: string } } }];
    return image.configuration.descriptor.digest;
  }

  pullArgs(image: string, platform: string | undefined): string[] {
    return [
      "image",
      "pull",
      "--progress",
      "none",
      // The CLI would fetch every platform the image has, which is slow and
      // soon hits the rate limits of registries. Unlike `--platform`, these
      // flags leave CONTAINER_DEFAULT_PLATFORM in charge.
      ...(platform === undefined ? ["--os", "linux", "--arch", "arm64"] : ["--platform", platform]),
      image,
    ];
  }

  listArgs(): string[] {
    return ["ls", "--all", "--format", "json"];
  }

  parseList(output: string): string[] {
    return (JSON.parse(output) as AppleInspect[])
      .filter(({ configuration }) => MANAGED_LABEL in configuration.labels)
      .map(({ id }) => id);
  }

  classify(stderr: string, subject: string): ErrorCode | undefined {
    return classifyStderr(RULES, stderr, subject);
  }
}
