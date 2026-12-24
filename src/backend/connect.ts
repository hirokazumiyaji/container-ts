import { ContainerError, invalidConfig, unsupported } from "../errors.ts";
import { FileNameLocks } from "../lock.ts";
import type { BackendKind } from "../options.ts";
import { isLoopback } from "../ports.ts";
import { ProcessRunner } from "../runner.ts";
import { AppleDialect } from "./apple.ts";
import { DockerDialect } from "./docker.ts";
import { DockerRunner } from "./docker-runner.ts";
import { type BackendTarget, Engine } from "./engine.ts";

export type BackendOptions = {
  /**
   * Defaults to `CONTAINERTS_BACKEND`, else to Apple Container on macOS and
   * Docker elsewhere.
   */
  readonly backend?: BackendKind;
  /** The CLI to run. Defaults to `container` or `docker` from `PATH`. */
  readonly binary?: string;
  /** Overrides `DOCKER_HOST` and the active Docker context. */
  readonly dockerHost?: string;
  /** Overrides the active Docker context. */
  readonly dockerContext?: string;
};

const UNIX = "unix://";

export function connect(target: BackendTarget): Engine {
  const { kind, binary, globalArgs, socketPath, remoteHost } = target;
  const [dialect, runner] =
    kind === "apple"
      ? [new AppleDialect(), new ProcessRunner(binary, globalArgs)]
      : [new DockerDialect(remoteHost), new DockerRunner(binary, globalArgs, socketPath)];
  return new Engine(target, dialect, runner, new FileNameLocks());
}

/** Decide once which backend to talk to, so later changes cannot split a run. */
export async function resolveTarget(options: BackendOptions): Promise<BackendTarget> {
  if (process.platform === "win32") {
    throw new ContainerError("UNSUPPORTED_CAPABILITY", "Windows is not supported natively");
  }
  const kind = options.backend ?? defaultBackend();
  if (kind === "apple") {
    if (options.dockerHost !== undefined || options.dockerContext !== undefined) {
      throw unsupported("apple", "dockerHost and dockerContext only apply to Docker");
    }
    return { kind, binary: options.binary ?? "container", globalArgs: [] };
  }
  if (options.dockerHost !== undefined && options.dockerContext !== undefined) {
    throw invalidConfig("dockerHost", "cannot be combined with dockerContext");
  }
  const binary = options.binary ?? "docker";
  const { host, context } = await dockerEndpoint(binary, options);
  const remoteHost = parseRemoteHost(host);
  return {
    kind,
    binary,
    // `--context default` would ignore the DOCKER_HOST it was derived from.
    globalArgs: context === "default" ? ["--host", host] : ["--context", context],
    ...(host.startsWith(UNIX) && { socketPath: host.slice(UNIX.length) }),
    ...(remoteHost !== undefined && { remoteHost }),
  };
}

function defaultBackend(): BackendKind {
  const value = process.env["CONTAINERTS_BACKEND"];
  switch (value) {
    case undefined:
    case "":
      return process.platform === "darwin" ? "apple" : "docker";
    case "apple":
    case "docker":
      return value;
    default:
      throw invalidConfig("CONTAINERTS_BACKEND", 'must be "apple" or "docker"');
  }
}

/** Leave the precedence of flags, variables, and config files to the CLI. */
async function dockerEndpoint(
  binary: string,
  options: BackendOptions,
): Promise<{ host: string; context: string }> {
  if (options.dockerHost !== undefined) {
    return { host: options.dockerHost, context: "default" };
  }
  const selection = options.dockerContext === undefined ? [] : ["--context", options.dockerContext];
  const engine = new Engine(
    { kind: "docker", binary, globalArgs: selection },
    new DockerDialect(),
    new ProcessRunner(binary, selection),
    new FileNameLocks(),
  );
  const { stdout } = await engine.call("", {
    args: ["context", "inspect", "--format", "{{json .Name}} {{json .Endpoints.docker.Host}}"],
  });
  const [context, host] = JSON.parse(`[${stdout.toString("utf8").trim().replace(" ", ",")}]`) as [
    string,
    string,
  ];
  return { host, context };
}

/** The host to reach published ports on, unless that is this machine. */
export function parseRemoteHost(endpoint: string): string | undefined {
  // Like the Docker CLI: "host:port" means tcp, and an empty host is local.
  const [, scheme = "tcp", address = ""] = /^(?:([^:/]+):\/\/)?(.*)$/.exec(endpoint)!;
  if (["unix", "npipe", "fd"].includes(scheme)) {
    return undefined;
  }
  const [, ipv6, name] = /^(?:[^@/]*@)?(?:\[([^\]]+)\]|([^:/]*))/.exec(address)!;
  const host = ipv6 ?? name!;
  return host === "" || host === "localhost" || isLoopback(host) ? undefined : host;
}
