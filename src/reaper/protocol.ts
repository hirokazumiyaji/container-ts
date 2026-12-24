import type { BackendTarget, Generation } from "../backend/engine.ts";

/** Something the reaper deletes once its owner is gone. */
export interface ReaperEntry {
  readonly kind: "container" | "network";
  readonly target: BackendTarget;
  readonly generation: Generation;
}

/** One JSON line on the reaper's stdin. */
export type ReaperMessage =
  | { readonly op: "add"; readonly key: string; readonly entry: ReaperEntry }
  | { readonly op: "remove"; readonly key: string };
