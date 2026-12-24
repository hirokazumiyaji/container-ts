/**
 * Sample behaviors of the verified designs in `spec/` as test fixtures.
 * `test/unit/spec-replay.test.ts` drives the implementation through them.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Trace, TraceStep } from "../test/support/trace.ts";

const TRACES = 25;
const SOURCES = [
  ["reuse_docker", "spec/reuse.qnt", "eventfulStep"],
  ["reuse_apple", "spec/reuse.qnt", "eventfulStep"],
  ["reaper_docker", "spec/reaper.qnt", "step"],
  ["reaper_apple", "spec/reaper.qnt", "step"],
] as const;

/** The ITF encoding of a Quint value. */
type Itf =
  | string
  | boolean
  | { "#bigint": string }
  | { "#map": [string, Itf][] }
  | { "#set": Itf[] }
  | { "#tup": Itf[] }
  | { tag: string; value: Itf }
  | { gen: Itf; force?: Itf; owned?: Itf; status?: Itf };

/** `Deleting({ gen: 1, force: true })` becomes `"Deleting 1 true"`. */
function compact(value: Itf): string {
  if (typeof value !== "object") {
    return String(value);
  }
  if ("#bigint" in value) {
    return value["#bigint"];
  }
  if ("#tup" in value) {
    return "";
  }
  if ("#set" in value) {
    return value["#set"].map(compact).toSorted().join(" ");
  }
  if ("#map" in value) {
    return value["#map"].map(([key, item]) => `${key}:${compact(item)}`).join(" ");
  }
  if ("tag" in value) {
    return `${value.tag} ${compact(value.value)}`.trim();
  }
  const { gen, ...qualifiers } = value;
  return [gen, ...Object.values(qualifiers)].map(compact).join(" ");
}

function toStep(state: Record<string, Itf>): TraceStep {
  const variables = Object.fromEntries(
    Object.entries(state).map(([key, value]) => [key.split("::").at(-1)!, value]),
  );
  const picks = state["mbt::nondetPicks"] as Record<string, { tag: string; value: Itf }>;
  const process = picks["p"]?.tag === "Some" ? compact(picks["p"].value) : undefined;
  const phases = variables["phase"] as { "#map": [string, Itf][] } | undefined;
  return {
    action: state["mbt::actionTaken"] as string,
    ...(process !== undefined && { process }),
    slot: compact(variables["slot"]!),
    lock: variables["lock"] as string,
    phases:
      phases === undefined
        ? {
            owner: compact(variables["owner"]!),
            reaper: compact(variables["reaper"]!),
            registry: compact(variables["registry"]!),
          }
        : Object.fromEntries(phases["#map"].map(([name, phase]) => [name, compact(phase)])),
  };
}

const directory = mkdtempSync(join(tmpdir(), "container-ts-traces-"));
try {
  for (const [instance, file, step] of SOURCES) {
    const { status, stdout, stderr } = spawnSync(
      "quint",
      `run ${file} --main ${instance} --step ${step} --mbt --seed 0x2a --n-traces ${TRACES}
        --max-samples 5000 --max-steps 40 --out-itf ${directory}/${instance}-{seq}.json`.split(
        /\s+/,
      ),
      { encoding: "utf8" },
    );
    if (status !== 0) {
      throw new Error(stdout + stderr);
    }
    const traces: Trace[] = readdirSync(directory)
      .filter((entry) => entry.startsWith(`${instance}-`))
      .toSorted()
      .map((entry) => {
        const { states } = JSON.parse(readFileSync(join(directory, entry), "utf8")) as {
          states: Record<string, Itf>[];
        };
        return states.map(toStep);
      });
    const lines = traces.map((trace) => JSON.stringify(trace)).join(",\n");
    writeFileSync(`test/fixtures/traces/${instance}.json`, `[\n${lines}\n]\n`);
    console.log(`${instance}: ${traces.length} traces`);
  }
} finally {
  rmSync(directory, { recursive: true });
}
