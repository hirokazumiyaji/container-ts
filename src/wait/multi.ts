import { ContainerError, invalidConfig } from "../errors.ts";
import type { BackendKind } from "../options.ts";
import { checkWaitOptions, type WaitStrategy, type WaitTarget, withDeadline } from "./strategy.ts";

export type MultiWaitOptions = {
  /** Limits the whole composition, in addition to each strategy's own limit. */
  readonly timeoutMs?: number;
};

/** Ready once every strategy is. The first failure fails the wait. */
export function forAll(
  strategies: readonly WaitStrategy[],
  options: MultiWaitOptions = {},
): WaitStrategy {
  return compose("forAll()", strategies, options, async (running) => {
    await Promise.all(running);
  });
}

/** Ready once one strategy is. Fails only when all of them failed. */
export function forAny(
  strategies: readonly WaitStrategy[],
  options: MultiWaitOptions = {},
): WaitStrategy {
  return compose("forAny()", strategies, options, async (running) => {
    try {
      await Promise.any(running);
    } catch (error) {
      const { errors } = error as AggregateError;
      const messages = errors.map((e: unknown) => (e instanceof Error ? e.message : String(e)));
      throw new ContainerError("WAIT_FAILED", `forAny(): ${messages.join("; ")}`, { cause: error });
    }
  });
}

function compose(
  what: string,
  strategies: readonly WaitStrategy[],
  options: MultiWaitOptions,
  settle: (running: Promise<void>[]) => Promise<void>,
): WaitStrategy {
  checkWaitOptions(options);
  if (strategies.length === 0) {
    throw invalidConfig(what, "requires at least one strategy");
  }
  if (strategies.some(({ expectsExit }) => expectsExit === true)) {
    throw invalidConfig(what, "forExit cannot be combined with other strategies");
  }
  const start = async (container: WaitTarget, signal: AbortSignal): Promise<void> => {
    // Strategies that no longer matter must not keep polling.
    const settled = new AbortController();
    const running = strategies.map((strategy) =>
      strategy.waitUntilReady(container, AbortSignal.any([signal, settled.signal])),
    );
    try {
      await settle(running);
    } finally {
      settled.abort();
      await Promise.allSettled(running);
    }
  };
  return {
    validate(backend: BackendKind, ports: readonly string[]) {
      for (const strategy of strategies) {
        strategy.validate?.(backend, ports);
      }
    },
    waitUntilReady: (container, signal) =>
      options.timeoutMs === undefined
        ? start(container, signal)
        : withDeadline(what, options.timeoutMs, signal, (deadline) => start(container, deadline)),
  };
}
