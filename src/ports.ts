import { isIPv6 } from "node:net";
import { invalidConfig } from "./errors.ts";
import type { PortSpec } from "./options.ts";
import { checkIp } from "./validate.ts";

export type Protocol = "tcp" | "udp";

export type ContainerPort = {
  readonly port: number;
  readonly protocol: Protocol;
};

/** A requested binding. `hostPort` 0 lets the Docker daemon pick one. */
export type Publication = ContainerPort & {
  readonly hostIp?: string;
  readonly hostPort: number;
};

/** Tests rarely have a reason to offer a port to the network. */
export const LOOPBACK = "127.0.0.1";

const PORT = /^([0-9]{1,5})(?:\/(tcp|udp))?$/;

export function parsePort(option: string, spec: PortSpec): ContainerPort {
  const match = PORT.exec(String(spec));
  const port = Number(match?.[1]);
  if (match === null || port < 1 || port > 65535) {
    throw invalidConfig(option, `${JSON.stringify(spec)} is not a port such as 6379 or "53/udp"`);
  }
  return { port, protocol: (match[2] ?? "tcp") as Protocol };
}

/** Parse `[HOST_IP:]HOST_PORT:CONTAINER_PORT[/PROTOCOL]`. */
export function parsePublication(option: string, spec: string): Publication {
  const match = /^(?:(\[[^\]]+\]|[^:[\]]+):)?([0-9]*):([^:]+)$/.exec(spec);
  if (match === null || (match[1] === undefined && match[2] === "")) {
    throw invalidConfig(
      option,
      `${JSON.stringify(spec)} is not [HOST_IP:]HOST_PORT:CONTAINER_PORT[/PROTOCOL]`,
    );
  }
  const container = parsePort(option, match[3]!);
  const hostPort = match[2] === "" ? 0 : parsePort(option, match[2]!).port;
  const hostIp = match[1]?.replace(/^\[|\]$/g, "");
  return {
    ...container,
    hostPort,
    ...(hostIp !== undefined && { hostIp: checkIp(option, hostIp) }),
  };
}

export function portKey(port: ContainerPort): string {
  return `${port.port}/${port.protocol}`;
}

export function isLoopback(ip: string): boolean {
  return ip === "::1" || ip.startsWith("127.") || ip.toLowerCase().startsWith("::ffff:127.");
}

export function bracketed(host: string): string {
  return isIPv6(host) ? `[${host}]` : host;
}
