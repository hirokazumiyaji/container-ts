import { readFileSync } from "node:fs";

/** One step of a model behavior, and the state the model is in after it. */
export interface TraceStep {
  readonly action: string;
  readonly process?: string;
  /** `"Vacant"`, or `"Occupied <generation> <status>"`. */
  readonly slot: string;
  readonly lock: string;
  /** The phase of each process, e.g. `"Deleting 1 true"`. */
  readonly phases: Readonly<Record<string, string>>;
}

export type Trace = readonly TraceStep[];

export function readTraces(instance: string): readonly Trace[] {
  const url = new URL(`../fixtures/traces/${instance}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Trace[];
}
