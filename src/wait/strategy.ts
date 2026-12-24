import type { Container } from "../container.ts";
import { delay } from "../delay.ts";
import { ContainerError, type ErrorCode, invalidConfig } from "../errors.ts";
import type { BackendKind, PortSpec } from "../options.ts";
import { parsePort, portKey } from "../ports.ts";

/** What a strategy may use of a container. */
export type WaitTarget = Pick<
  Container,
  "backend" | "name" | "endpoint" | "exec" | "followLogs" | "inspect" | "redact"
>;

/** Decides when a started container is ready. Implement it for custom checks. */
export interface WaitStrategy {
  /** Set if readiness means that the container has stopped. */
  readonly expectsExit?: boolean;
  /**
   * Reject a configuration that cannot work, before anything is created.
   * `ports` are those of `exposedPorts` and `publishedPorts`, as `"6379/tcp"`.
   */
  validate?(backend: BackendKind, ports: readonly string[]): void;
  /**
   * Resolve once the container is ready, reject if it cannot become ready or
   * time runs out. Must stop and reject when `signal` is aborted.
   */
  waitUntilReady(container: WaitTarget, signal: AbortSignal): Promise<void>;
}

export type WaitOptions = {
  /** Defaults to 60 seconds. */
  readonly timeoutMs?: number;
  /** The pause between two attempts. */
  readonly intervalMs?: number;
};

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_INTERVAL_MS = 100;
const STATE_CHECK_MS = 1_000;

/** Waiting longer cannot fix these. */
const PERMANENT: ReadonlySet<ErrorCode> = new Set([
  "INVALID_CONFIG",
  "UNSUPPORTED_CAPABILITY",
  "BACKEND_UNAVAILABLE",
  "CONTAINER_NOT_FOUND",
  "EXIT_CODE_UNAVAILABLE",
  "WAIT_FAILED",
]);

export function checkWaitOptions(options: WaitOptions): void {
  for (const option of ["timeoutMs", "intervalMs"] as const) {
    const value = options[option];
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      throw invalidConfig(`wait ${option}`, "must be a positive number");
    }
  }
}

/** A port the container does not declare is never reachable. */
export function requireDeclared(
  what: string,
  port: PortSpec | undefined,
  ports: readonly string[],
): void {
  if (port === undefined && !ports.some((declared) => declared.endsWith("/tcp"))) {
    throw invalidConfig(what, "exposedPorts lists no TCP port");
  }
  if (port !== undefined && !ports.includes(portKey(parsePort(what, port)))) {
    throw invalidConfig(what, `port ${port} is not listed in exposedPorts`);
  }
}

/** Run `work` under a deadline that rejects with `TIMEOUT`. */
export async function withDeadline<T>(
  what: string,
  timeoutMs: number,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
  lastError: () => unknown = () => undefined,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    return await work(AbortSignal.any([signal, deadline]));
  } catch (error) {
    signal.throwIfAborted();
    if (!deadline.aborted) {
      throw error;
    }
    const cause = lastError();
    const detail = cause instanceof Error ? `; last error: ${cause.message}` : "";
    throw new ContainerError("TIMEOUT", `${what}: not ready within ${timeoutMs}ms${detail}`, {
      cause,
    });
  }
}

/**
 * Repeat `attempt` until it returns true. A throw counts as "not yet", except
 * for failures that waiting cannot fix. A container that stopped meanwhile
 * ends the wait right away.
 */
export async function poll(
  what: string,
  container: WaitTarget,
  signal: AbortSignal,
  options: WaitOptions,
  attempt: (signal: AbortSignal) => Promise<boolean>,
): Promise<void> {
  let lastError: unknown;
  let nextStateCheck = 0;
  await withDeadline(
    what,
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    signal,
    async (deadline) => {
      for (;;) {
        try {
          if (performance.now() >= nextStateCheck) {
            nextStateCheck = performance.now() + STATE_CHECK_MS;
            await requireAlive(what, container, deadline);
          }
          if (await attempt(deadline)) {
            return;
          }
        } catch (error) {
          deadline.throwIfAborted();
          if (error instanceof ContainerError && PERMANENT.has(error.code)) {
            throw error;
          }
          lastError = error;
        }
        await delay(options.intervalMs ?? DEFAULT_INTERVAL_MS, deadline);
      }
    },
    () => lastError,
  );
}

export async function requireAlive(
  what: string,
  container: WaitTarget,
  signal: AbortSignal,
): Promise<void> {
  const { state, exitCode } = await container.inspect({ signal });
  if (state === "stopped" || state === "stopping" || state === "paused") {
    const code = exitCode === undefined ? "" : ` with exit code ${exitCode}`;
    throw new ContainerError("WAIT_FAILED", `${what}: the container is ${state}${code}`);
  }
}
