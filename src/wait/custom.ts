import {
  checkWaitOptions,
  poll,
  type WaitOptions,
  type WaitStrategy,
  type WaitTarget,
} from "./strategy.ts";

/**
 * Ready once `check` returns true. It is retried when it returns false or
 * throws, e.g. because a client cannot connect yet. One that hangs is abandoned
 * when time runs out; pass `signal` on to end it, too.
 */
export function forFunc(
  check: (container: WaitTarget, signal: AbortSignal) => Promise<boolean> | boolean,
  options: WaitOptions = {},
): WaitStrategy {
  checkWaitOptions(options);
  return {
    waitUntilReady: (container, signal) =>
      poll("forFunc()", container, signal, options, (deadline) =>
        unlessAborted(deadline, async () => check(container, deadline)),
      ),
  };
}

/** Settle like `work`, which may ignore the signal, but no later than an abort. */
async function unlessAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
