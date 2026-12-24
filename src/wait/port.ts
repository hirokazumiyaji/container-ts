import { connect } from "node:net";
import type { PortSpec } from "../options.ts";
import { invalidConfig } from "../errors.ts";
import { parsePort } from "../ports.ts";
import {
  checkWaitOptions,
  poll,
  requireDeclared,
  type WaitOptions,
  type WaitStrategy,
  type WaitTarget,
} from "./strategy.ts";

const CONNECT_TIMEOUT_MS = 1_000;
const TCP_LISTEN = "0A";

export type PortWaitOptions = WaitOptions & {
  /** Skip the check from inside the container. */
  readonly hostOnly?: boolean;
};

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
    validate: (_backend, ports) => requireDeclared(what, port, ports),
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
        const listener = await findInside(container, containerPort, deadline);
        if (listener === "none") {
          throw new Error(`nothing listens on port ${containerPort} inside the container`);
        }
        if (listener === "loopback") {
          throw new Error(
            `port ${containerPort} is only bound to the loopback address inside the container, ` +
              "where the host cannot reach it; bind it to 0.0.0.0",
          );
        }
        // Images without `cat` cannot answer; settle for the connection.
        checkInside = listener !== "unknown";
        return true;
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
  // The same number may be bound for UDP, too.
  return ports.find((binding) => binding.protocol === "tcp" && binding.hostPort === hostPort)!
    .containerPort;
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

async function findInside(
  container: WaitTarget,
  port: number,
  signal: AbortSignal,
): Promise<Listener> {
  const tables = ["/proc/net/tcp", "/proc/net/tcp6"];
  const { stdout } = await container.exec(["cat", ...tables], { signal });
  return findListener(stdout, port);
}

type Listener = "reachable" | "loopback" | "none" | "unknown";

/** `"unknown"` if `tables` is not the content of /proc/net/tcp{,6}. */
export function findListener(tables: string, port: number): Listener {
  if (!tables.includes("local_address")) {
    return "unknown";
  }
  const addresses = tables.split("\n").flatMap((row) => {
    const [, local = "", , state] = row.trim().split(/\s+/);
    const [address = "", localPort = ""] = local.split(":");
    return state === TCP_LISTEN && Number.parseInt(localPort, 16) === port ? [address] : [];
  });
  if (addresses.length === 0) {
    return "none";
  }
  return addresses.every(isLoopbackHex) ? "loopback" : "reachable";
}

/**
 * 127.0.0.0/8, ::1, or ::ffff:127.0.0.0/104, which is what the JVM binds to.
 * Addresses are hexadecimal, in the byte order of a little-endian machine.
 */
function isLoopbackHex(address: string): boolean {
  return /^(?:0{16}FFFF0000)?.{6}7F$|^0{24}01000000$/.test(address);
}
