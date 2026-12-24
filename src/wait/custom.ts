import {
  checkWaitOptions,
  poll,
  type WaitOptions,
  type WaitStrategy,
  type WaitTarget,
} from "./strategy.ts";

/**
 * Ready once `check` returns true. It is retried when it returns false or
 * throws, e.g. because a client cannot connect yet.
 */
export function forFunc(
  check: (container: WaitTarget, signal: AbortSignal) => Promise<boolean> | boolean,
  options: WaitOptions = {},
): WaitStrategy {
  checkWaitOptions(options);
  return {
    waitUntilReady: (container, signal) =>
      poll("forFunc()", container, signal, options, async (deadline) => check(container, deadline)),
  };
}
