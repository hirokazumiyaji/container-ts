import { setTimeout as sleep } from "node:timers/promises";

/** Sleep, or reject with the signal's own reason. */
export async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch(() => {});
  signal?.throwIfAborted();
}
