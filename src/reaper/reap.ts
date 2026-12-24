import type { BackendTarget, Engine } from "../backend/engine.ts";
import { delay } from "../delay.ts";
import { removeNetwork } from "../network.ts";
import type { ReaperEntry } from "./protocol.ts";

const PARALLEL = 4;
const RETRY_MS = 500;

/**
 * Delete what a dead owner left behind, retrying until `budgetMs` is used up:
 * nobody is left to report an error to.
 */
export async function reap(
  entries: readonly ReaperEntry[],
  connect: (target: BackendTarget) => Engine,
  budgetMs: number,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  const drain = async (queue: ReaperEntry[]): Promise<void> => {
    for (let entry = queue.shift(); entry !== undefined; entry = queue.shift()) {
      await reapOne(entry, connect(entry.target), deadline);
    }
  };
  // A network can only be removed after the containers attached to it.
  for (const kind of ["container", "network"] as const) {
    const queue = entries.filter((entry) => entry.kind === kind);
    await Promise.all(Array.from({ length: PARALLEL }, () => drain(queue)));
  }
}

async function reapOne(entry: ReaperEntry, engine: Engine, deadline: number): Promise<void> {
  for (;;) {
    try {
      await (entry.kind === "container"
        ? engine.remove(entry.generation)
        : removeNetwork(engine, entry.generation));
      return;
    } catch {
      if (Date.now() + RETRY_MS > deadline) {
        return;
      }
      await delay(RETRY_MS);
    }
  }
}
