import { delay } from "../delay.ts";
import { ContainerError } from "../errors.ts";
import {
  checkWaitOptions,
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  type WaitOptions,
  type WaitStrategy,
  withDeadline,
} from "./strategy.ts";

export interface ExitWaitOptions extends WaitOptions {
  /**
   * The only acceptable exit code, 0 by default. `"any"` just waits for the
   * end, which is all that Apple Container releases without exit codes allow.
   */
  readonly exitCode?: number | "any";
}

/** Ready once a one-shot container, such as a migration, has finished. */
export function forExit(options: ExitWaitOptions = {}): WaitStrategy {
  checkWaitOptions(options);
  const expected = options.exitCode ?? 0;
  return {
    expectsExit: true,
    waitUntilReady: (container, signal) =>
      withDeadline("forExit()", options.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal, async (limit) => {
        for (;;) {
          const { state, exitCode } = await container.inspect({ signal: limit });
          if (state === "stopped") {
            return judge(container.name, expected, exitCode);
          }
          await delay(options.intervalMs ?? DEFAULT_INTERVAL_MS, limit);
        }
      }),
  };
}

function judge(name: string, expected: number | "any", exitCode: number | undefined): void {
  if (expected === "any" || exitCode === expected) {
    return;
  }
  if (exitCode === undefined) {
    throw new ContainerError(
      "EXIT_CODE_UNAVAILABLE",
      `the backend did not report how ${name} exited; use forExit({ exitCode: "any" })`,
    );
  }
  throw new ContainerError("WAIT_FAILED", `${name} exited with code ${exitCode}`);
}
