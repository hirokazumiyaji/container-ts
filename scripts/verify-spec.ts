/**
 * Model-check `spec/`: every design must satisfy its invariants in all
 * reachable states, and every ablation, a design with one safeguard removed,
 * must violate them. The latter proves that the model can tell the
 * difference, and that the safeguard is needed.
 */
import { spawnSync } from "node:child_process";

const DESIGNS = {
  "spec/reuse.qnt": ["reuse_docker", "reuse_apple"],
  "spec/reaper.qnt": ["reaper_docker", "reaper_apple"],
};
const OBSERVATIONS = {
  "spec/reuse.qnt": ["twoProcessesShareOneContainer", "stoppedContainerWasReplaced"],
  "spec/reaper.qnt": ["reaperRemovedAContainer", "strangerSurvivedTheReaper"],
};
const ABLATIONS = {
  "spec/reuse.qnt": [
    "reuse_apple_without_lock",
    "reuse_apple_without_inheritance",
    "reuse_apple_created_looks_stopped",
  ],
  "spec/reaper.qnt": ["reaper_registering_late", "reaper_without_inheritance"],
};

function quint(...args: string[]): { status: number | null; output: string } {
  const { status, stdout, stderr, error } = spawnSync("quint", args, { encoding: "utf8" });
  if (error !== undefined) {
    throw new Error("quint is required; run `mise install`", { cause: error });
  }
  return { status, output: stdout + stderr };
}

function verify(file: string, main: string, expected: "ok" | "violation"): boolean {
  const { output } = quint("verify", "--backend", "tlc", "--main", main, file);
  const actual = output.includes("[ok]")
    ? "ok"
    : output.includes("[violation]")
      ? "violation"
      : "error";
  const passed = actual === expected;
  console.log(`${passed ? "pass" : "FAIL"}  ${main}: ${actual}, expected ${expected}`);
  if (!passed) {
    console.log(output);
  }
  return passed;
}

/** An invariant is worthless if the states it is about are never reached. */
function reaches(file: string, main: string, observations: readonly string[]): boolean {
  const search = "--search-observations";
  const { output } = quint("verify", "--backend", "tlc", search, "--main", main, file);
  return observations.every((name) => {
    const passed = output.includes(`${name} was observed`);
    console.log(`${passed ? "pass" : "FAIL"}  ${main}: reaches ${name}`);
    return passed;
  });
}

let passed = true;
for (const file of Object.keys(DESIGNS)) {
  const { status, output } = quint("typecheck", file);
  if (status !== 0) {
    console.log(output);
    passed = false;
  }
}
for (const file of ["spec/reuse.qnt", "spec/reaper.qnt"] as const) {
  for (const main of DESIGNS[file]) {
    passed = verify(file, main, "ok") && passed;
    passed = reaches(file, main, OBSERVATIONS[file]) && passed;
  }
}
for (const [file, instances] of Object.entries(ABLATIONS)) {
  for (const main of instances) {
    passed = verify(file, main, "violation") && passed;
  }
}
process.exitCode = passed ? 0 : 1;
