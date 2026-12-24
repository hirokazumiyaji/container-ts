import { connect } from "node:net";
import type { PortSpec } from "../options.ts";
import { invalidConfig } from "../errors.ts";
import { parsePort } from "../ports.ts";
import {
  checkWaitOptions,
  poll,
  type WaitOptions,
  type WaitStrategy,
  type WaitTarget,
} from "./strategy.ts";

const CONNECT_TIMEOUT_MS = 1_000;
const TCP_LISTEN = "0A";

export interface PortWaitOptions extends WaitOptions {
  /** Skip the check from inside the container. */
  readonly hostOnly?: boolean;
}

/** Ready once the container accepts TCP connections on `port`. */
export function forListeningPort(port: PortSpec, options: PortWaitOptions = {}): WaitStrategy {
  if (parsePort("forListeningPort port", port).protocol !== "tcp") {
    throw invalidConfig("forListeningPort port", "only TCP ports can be probed");
  }
  return listening(`forListeningPort(${port})`, port, options);
}

/** Ready once the container accepts connections on its first exposed TCP port. */
export function forExposedPort(options: PortWaitOptions = {}): WaitStrategy {
  return listening("forExposedPort()", undefined, options);
}

function listening(
  what: string,
  port: PortSpec | undefined,
  options: PortWaitOptions,
): WaitStrategy {
  checkWaitOptions(options);
  return {
    waitUntilReady: async (container, signal) => {
      // On Docker, a port proxy accepts connections before the process does.
      let checkInside = container.backend === "docker" && options.hostOnly !== true;
      await poll(what, container, signal, options, async (deadline) => {
        const endpoint = await container.endpoint(port, { signal: deadline });
        await dial(endpoint.host, endpoint.port, deadline);
        if (!checkInside) {
          return true;
        }
        const containerPort = await resolvePort(container, port, endpoint.port, deadline);
        const result = await listensInside(container, containerPort, deadline);
        // Images without `cat` cannot answer; settle for the connection.
        checkInside = result !== undefined;
        return result ?? true;
      });
    },
  };
}

async function resolvePort(
  container: WaitTarget,
  port: PortSpec | undefined,
  hostPort: number,
  signal: AbortSignal,
): Promise<number> {
  if (port !== undefined) {
    return parsePort("port", port).port;
  }
  const { ports } = await container.inspect({ signal });
  return ports.find((binding) => binding.hostPort === hostPort)!.containerPort;
}

function dial(host: string, port: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, signal });
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
      socket.destroy(new Error(`connecting to ${host}:${port} timed out`));
    });
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.destroy();
      resolve();
    });
  });
}

async function listensInside(
  container: WaitTarget,
  port: number,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  const tables = ["/proc/net/tcp", "/proc/net/tcp6"];
  const { stdout } = await container.exec(["cat", ...tables], { signal });
  return hasListener(stdout, port);
}

/** `undefined` if `tables` is not the content of /proc/net/tcp{,6}. */
export function hasListener(tables: string, port: number): boolean | undefined {
  if (!tables.includes("local_address")) {
    return undefined;
  }
  return tables.split("\n").some((row) => {
    const [, local = "", , state] = row.trim().split(/\s+/);
    const [address = "", localPort = ""] = local.split(":");
    return (
      state === TCP_LISTEN && Number.parseInt(localPort, 16) === port && !isLoopbackHex(address)
    );
  });
}

/** Addresses are hexadecimal, in the byte order of a little-endian machine. */
function isLoopbackHex(address: string): boolean {
  return address.length === 8
    ? address.endsWith("7F")
    : address === "00000000000000000000000001000000";
}
