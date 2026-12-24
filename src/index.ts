/**
 * Throwaway containers for tests, on Apple Container and Docker.
 *
 * @example
 * ```ts
 * import { run } from "@hirokazumiyaji/container-ts";
 * import { forListeningPort } from "@hirokazumiyaji/container-ts/wait";
 *
 * await using redis = await run("redis:7-alpine", {
 *   exposedPorts: [6379],
 *   waitFor: forListeningPort(6379),
 * });
 * const url = `redis://${await redis.endpoint(6379)}`;
 * ```
 */
import { Client, type PullOptions } from "./client.ts";
import type { Container } from "./container.ts";
import type { Network, NetworkOptions } from "./network.ts";
import type { RunOptions } from "./options.ts";
import type { PruneOptions } from "./prune.ts";

export type { BackendOptions } from "./backend/connect.ts";
export type { ContainerInfo, ContainerState, LogsOptions, PortBinding } from "./backend/dialect.ts";
export { cleanup, type TestContext } from "./cleanup.ts";
export { Client, type ClientOptions, type PullOptions } from "./client.ts";
export type {
  CallOptions,
  Container,
  Endpoint,
  ExecOptions,
  ExecResult,
  Logs,
  ReadLogsOptions,
  StopOptions,
} from "./container.ts";
export {
  CliError,
  ContainerError,
  type ErrorCode,
  isContainerError,
  StartupError,
} from "./errors.ts";
export type { Network, NetworkOptions } from "./network.ts";
export type {
  BackendKind,
  FileToCopy,
  Mount,
  PortSpec,
  PullPolicy,
  ReuseOptions,
  RunOptions,
  Ulimit,
} from "./options.ts";
export type { PruneOptions } from "./prune.ts";

const defaultClient = new Client();

/** Create, start, and await a container on the default backend. */
export function run(image: string, options?: RunOptions): Promise<Container> {
  return defaultClient.run(image, options);
}

/** Pull an image, even if it is already present. */
export function pull(image: string, options?: PullOptions): Promise<void> {
  return defaultClient.pull(image, options);
}

/** Create a user-defined network. Docker only. */
export function createNetwork(options?: NetworkOptions): Promise<Network> {
  return defaultClient.createNetwork(options);
}

/** Remove what earlier processes left behind. See {@link Client.prune}. */
export function prune(options?: PruneOptions): Promise<string[]> {
  return defaultClient.prune(options);
}

/** Remove all shared containers of a group, including running ones. */
export function pruneReuseGroup(
  group: string,
  options?: Omit<PruneOptions, "olderThanMs">,
): Promise<string[]> {
  return defaultClient.pruneReuseGroup(group, options);
}
