import { createHash, randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { invalidConfig } from "./errors.ts";
import { LABEL_PREFIX } from "./labels.ts";
import type { FileToCopy, Mount, PullPolicy, ReuseOptions, RunOptions, Ulimit } from "./options.ts";
import {
  type ContainerPort,
  parsePort,
  parsePublication,
  portKey,
  type Publication,
} from "./ports.ts";
import {
  checkArgument,
  checkByteSize,
  checkCapability,
  checkCommand,
  checkContainerPath,
  checkDnsLabel,
  checkEnv,
  checkImage,
  checkIp,
  checkLabelKey,
  checkMountField,
  checkName,
  checkNonNegativeInteger,
  checkPlatform,
  checkPositive,
  checkSignal,
  checkText,
  checkUlimitName,
  checkUser,
} from "./validate.ts";

/** Validated run options. Everything in here is part of `docker run`. */
export interface CreateSpec {
  readonly image: string;
  readonly platform: string | undefined;
  readonly exposed: readonly ContainerPort[];
  readonly published: readonly Publication[];
  readonly env: Readonly<Record<string, string>>;
  readonly command: readonly string[];
  readonly entrypoint: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  readonly mounts: readonly Mount[];
  readonly cpus: number | undefined;
  readonly memory: string | undefined;
  readonly shmSize: string | undefined;
  readonly privileged: boolean;
  readonly capAdd: readonly string[];
  readonly capDrop: readonly string[];
  readonly ulimits: Readonly<Record<string, Ulimit>>;
  readonly extraHosts: Readonly<Record<string, string>>;
  readonly hostname: string | undefined;
  readonly readOnlyRootFs: boolean;
  readonly init: boolean;
  readonly dns: readonly string[];
  readonly stopSignal: string | undefined;
  readonly user: string | undefined;
  readonly workDir: string | undefined;
  readonly network: string | undefined;
  readonly networkAliases: readonly string[];
}

export interface RunSpec {
  readonly name: string;
  readonly create: CreateSpec;
  readonly files: readonly FileToCopy[];
  readonly pull: PullPolicy;
  readonly reuse: ReuseOptions | undefined;
}

/** Validate everything that can be judged without knowing the backend. */
export function parseSpec(
  image: string,
  options: RunOptions,
  defaultPlatform: string | undefined,
): RunSpec {
  const reuse = options.reuse === true ? {} : options.reuse || undefined;
  if (reuse !== undefined && options.name === undefined) {
    throw invalidConfig("reuse", "requires a name");
  }
  if (reuse?.group !== undefined) {
    checkName("reuse.group", reuse.group);
  }
  const platform = options.platform ?? defaultPlatform;
  for (const file of options.files ?? []) {
    checkFile(file);
  }
  return {
    name: checkOptional("name", options.name, checkName) ?? randomName(),
    files: [...(options.files ?? [])],
    pull: options.pull ?? "missing",
    reuse,
    create: {
      image: checkImage("image", image),
      platform: checkOptional("platform", platform, checkPlatform),
      exposed: unique(
        "exposedPorts",
        (options.exposedPorts ?? []).map((port) => parsePort("exposedPorts", port)),
      ),
      published: unique(
        "publishedPorts",
        (options.publishedPorts ?? []).map((port) => parsePublication("publishedPorts", port)),
      ),
      env: parseEnv(options.env ?? {}),
      command: checkCommand("command", options.command ?? []),
      entrypoint: checkOptional("entrypoint", options.entrypoint, checkArgument),
      labels: parseLabels("labels", options.labels ?? {}),
      mounts: (options.mounts ?? []).map(parseMount),
      cpus: options.cpus === undefined ? undefined : checkPositive("cpus", options.cpus),
      memory: checkOptional("memory", options.memory, checkByteSize),
      shmSize: checkOptional("shmSize", options.shmSize, checkByteSize),
      privileged: options.privileged ?? false,
      capAdd: (options.capAdd ?? []).map((name) => checkCapability("capAdd", name)),
      capDrop: (options.capDrop ?? []).map((name) => checkCapability("capDrop", name)),
      ulimits: parseUlimits(options.ulimits ?? {}),
      extraHosts: parseExtraHosts(options.extraHosts ?? {}),
      hostname: checkOptional("hostname", options.hostname, checkDnsLabel),
      readOnlyRootFs: options.readOnlyRootFs ?? false,
      init: options.init ?? false,
      dns: (options.dns ?? []).map((server) => checkIp("dns", server)),
      stopSignal: checkOptional("stopSignal", options.stopSignal, checkSignal),
      user: checkOptional("user", options.user, checkUser),
      workDir: checkOptional("workDir", options.workDir, checkContainerPath),
      network: checkOptional("network", options.network, checkName),
      networkAliases: (options.networkAliases ?? []).map((alias) =>
        checkDnsLabel("networkAliases", alias),
      ),
    },
  };
}

export function parseEnv(env: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  checkEnv("env", env);
  return { ...env };
}

export function parseLabels(
  option: string,
  labels: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  for (const [key, value] of Object.entries(labels)) {
    checkLabelKey(option, key);
    checkText(option, value);
    if (key === LABEL_PREFIX || key.startsWith(`${LABEL_PREFIX}.`)) {
      throw invalidConfig(option, `${key} is reserved`);
    }
  }
  return { ...labels };
}

/** Identifies one create. See `CREATION_LABEL`. */
export function newCreationId(): string {
  return randomBytes(8).toString("hex");
}

export function randomName(): string {
  return `containerts-${randomBytes(6).toString("hex")}`;
}

/**
 * Digest of everything that shapes a shared container. Two runs share a
 * container only if they agree on it, so nothing is silently ignored.
 */
export function fingerprint(spec: RunSpec): string {
  const files = spec.files.map((file) =>
    "content" in file
      ? { ...file, content: createHash("sha256").update(file.content).digest("hex") }
      : file,
  );
  const canonical = JSON.stringify({ create: spec.create, files }, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

function checkOptional(
  option: string,
  value: string | undefined,
  check: (option: string, value: string) => string,
): string | undefined {
  return value === undefined ? undefined : check(option, value);
}

function unique<T extends ContainerPort>(option: string, ports: readonly T[]): readonly T[] {
  const seen = new Set<string>();
  for (const port of ports) {
    const key = portKey(port);
    if (seen.has(key)) {
      throw invalidConfig(option, `${key} is listed twice`);
    }
    seen.add(key);
  }
  return ports;
}

function parseMount(mount: Mount): Mount {
  checkContainerPath("mounts.target", checkMountField("mounts.target", mount.target));
  if (mount.type === "volume") {
    checkName("mounts.source", mount.source);
  }
  if (mount.type === "bind" && !isAbsolute(checkMountField("mounts.source", mount.source))) {
    throw invalidConfig("mounts.source", `${JSON.stringify(mount.source)} is not absolute`);
  }
  return { ...mount };
}

function checkFile(file: FileToCopy): void {
  checkContainerPath("files.target", file.target);
  if ("source" in file) {
    checkText("files.source", file.source);
  }
}

function parseUlimits(ulimits: Readonly<Record<string, Ulimit>>): Readonly<Record<string, Ulimit>> {
  for (const [name, { soft, hard = soft }] of Object.entries(ulimits)) {
    checkUlimitName("ulimits", name);
    for (const limit of [soft, hard]) {
      if (limit !== -1) {
        checkNonNegativeInteger(`ulimits.${name}`, limit);
      }
    }
  }
  return { ...ulimits };
}

function parseExtraHosts(
  hosts: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  for (const [host, ip] of Object.entries(hosts)) {
    for (const label of host.split(".")) {
      checkDnsLabel("extraHosts", label);
    }
    if (ip !== "host-gateway") {
      checkIp(`extraHosts.${host}`, ip);
    }
  }
  return { ...hosts };
}
