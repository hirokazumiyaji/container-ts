import { delay } from "../delay.ts";
import { invalidConfig, isContainerError } from "../errors.ts";
import {
  checkWaitOptions,
  DEFAULT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  requireAlive,
  type WaitOptions,
  type WaitStrategy,
  withDeadline,
} from "./strategy.ts";

export type LogWaitOptions = WaitOptions & {
  /** How many matching lines to wait for. Defaults to 1. */
  readonly occurrences?: number;
};

/** Ready once enough log lines contain (or match) `pattern`. */
export function forLog(pattern: string | RegExp, options: LogWaitOptions = {}): WaitStrategy {
  checkWaitOptions(options);
  const occurrences = options.occurrences ?? 1;
  if (!Number.isSafeInteger(occurrences) || occurrences < 1) {
    throw invalidConfig("forLog occurrences", "must be a positive integer");
  }
  if (pattern === "" || (typeof pattern === "string" && pattern.includes("\n"))) {
    throw invalidConfig("forLog pattern", "must be non-empty and fit on one line");
  }
  // Without the stateful flags, which would make `test` skip lines.
  const regExp =
    pattern instanceof RegExp && new RegExp(pattern, pattern.flags.replace(/[gy]/g, ""));
  const matches = (line: string): boolean =>
    regExp ? regExp.test(line) : line.includes(pattern as string);
  const what = `forLog(${typeof pattern === "string" ? JSON.stringify(pattern) : pattern})`;

  return {
    waitUntilReady: async (container, signal) => {
      let lastError: unknown;
      const attempt = async (deadline: AbortSignal): Promise<void> => {
        for (;;) {
          try {
            // Every new stream replays the log from its start, so count anew.
            let seen = 0;
            for await (const line of container.followLogs({ signal: deadline })) {
              seen += matches(line) ? 1 : 0;
              if (seen === occurrences) {
                return;
              }
            }
          } catch (error) {
            // The backend may not serve logs yet right after the start. Whether
            // there is a container at all is checked below.
            if (!isContainerError(error)) {
              throw error;
            }
            lastError = error;
          }
          await requireAlive(what, container, deadline);
          await delay(options.intervalMs ?? DEFAULT_INTERVAL_MS, deadline);
        }
      };
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      await withDeadline(what, timeoutMs, signal, attempt, () => lastError);
    },
  };
}
