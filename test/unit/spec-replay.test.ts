/**
 * Replays behaviors of the models in `spec/` against the implementation.
 *
 * Every simulated process runs the real code, but its CLI calls and lock
 * requests block until the model takes the corresponding step. After each
 * step, the backend, the lock, and what every process is about to do must be
 * what the model says. A CLI call that the model does not know about, or that
 * comes in a different order, fails the replay.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Container } from "../../src/container.ts";
import { CliError } from "../../src/errors.ts";
import { CREATION_LABEL } from "../../src/labels.ts";
import type { HeldLock, NameLocks } from "../../src/lock.ts";
import type { BackendKind } from "../../src/options.ts";
import type { Reaper } from "../../src/reaper/client.ts";
import type { ReaperEntry } from "../../src/reaper/protocol.ts";
import { reap } from "../../src/reaper/reap.ts";
import { runContainer, runShared } from "../../src/run.ts";
import { parseSpec } from "../../src/spec.ts";
import { creationOf, FakeBackend, type PendingCall } from "../support/fake-backend.ts";
import { readTraces, type Trace, type TraceStep } from "../support/trace.ts";

const NAME = "shared-redis";
const IMAGE = "redis:7";

/** An flock: free once its owner and every child that inherited it are gone. */
class ModelLock {
  #holder: { process: SimulatedProcess; fd: number; open: boolean } | undefined;
  #nextFd = 100;

  grant(process: SimulatedProcess): HeldLock {
    assert.equal(this.owner(), "", "the lock is free");
    this.#nextFd += 1;
    const holder = { process, fd: this.#nextFd, open: true };
    this.#holder = holder;
    return {
      fd: holder.fd,
      release: () => {
        holder.open = false;
        return Promise.resolve();
      },
    };
  }

  ownerDied(process: SimulatedProcess): void {
    if (this.#holder?.process === process) {
      this.#holder.open = false;
    }
  }

  owner(): string {
    const holder = this.#holder;
    const inherited = holder?.process.call?.request.inherit === holder?.fd;
    return holder !== undefined && (holder.open || inherited) ? holder.process.name : "";
  }
}

class SimulatedProcess {
  readonly name: string;
  readonly lock: ModelLock;
  /** The CLI call in flight, which outlives a crash of this process. */
  call: PendingCall | undefined;
  lockRequest: ((lock: HeldLock) => void) | undefined;
  /**
   * Set after a failed `docker run`, which reports no ID: only then may (and
   * must) the ID be looked up before the removal.
   */
  looksUpId = false;
  crashed = false;

  constructor(name: string, lock: ModelLock) {
    this.name = name;
    this.lock = lock;
  }

  readonly locks: NameLocks = {
    acquire: (name) => {
      assert.equal(name, NAME);
      return new Promise((resolve) => {
        this.lockRequest = resolve;
      });
    },
  };

  readonly onCall = (call: PendingCall): void => {
    if (call.request.args[0] === "image") {
      // Images do not change in the models.
      call.advance();
      return;
    }
    assert.equal(this.call, undefined, "one CLI call at a time");
    this.call = call;
  };

  acquireLock(): void {
    this.lockRequest!(this.lock.grant(this));
    this.lockRequest = undefined;
  }

  /** Let the pending CLI call finish, or take the first half of `run`. */
  advance(options: { fails?: boolean; keeps?: boolean } = {}): void {
    const call = this.call!;
    if (options.keeps !== true) {
      this.call = undefined;
    }
    call.advance(options.fails);
  }

  crash(): void {
    this.crashed = true;
    this.lock.ownerDied(this);
    this.lockRequest = undefined;
    this.call?.orphan();
    // A crashed process does not decide anything any more, so a query of it
    // has no effect. A create or delete still has.
    if (this.call?.request.args[0] === "inspect") {
      this.call = undefined;
    }
  }

  /** What this process is blocked on, e.g. `"rm"` or `"lock"`. */
  pending(): string | undefined {
    return this.lockRequest === undefined ? this.call?.request.args[0] : "lock";
  }
}

/** Let the code under test run until it blocks on the harness again. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Maps the random creation labels to the model's generation numbers. */
class Generations {
  readonly #numbers = new Map<string, number>();

  add(creation: string, generation: number): void {
    this.#numbers.set(creation, generation);
  }

  number(creation: string): number {
    return this.#numbers.get(creation)!;
  }
}

function creationArgument(call: PendingCall): string {
  const label = call.request.args.find((argument) => argument.startsWith(`${CREATION_LABEL}=`))!;
  return label.slice(CREATION_LABEL.length + 1);
}

function requireRemoval(
  process: SimulatedProcess,
  backend: FakeBackend,
  generations: Generations,
  generation: string,
  forced: boolean,
): void {
  const { args } = process.call!.request;
  assert.equal(args[0], backend.kind === "docker" ? "rm" : "delete");
  assert.equal(args.includes("--force"), forced, "force");
  if (backend.kind === "docker") {
    const target = [...backend.containers.values()].find(({ id }) => id === args.at(-1));
    assert.ok(
      target === undefined || generations.number(creationOf(target)) === Number(generation),
      "removes the generation it verified",
    );
  } else {
    assert.equal(args.at(-1), NAME);
    assert.equal(process.lock.owner(), process.name, "removes under the lock");
  }
}

class ReuseReplay {
  readonly backend: FakeBackend;
  readonly lock = new ModelLock();
  readonly generations = new Generations();
  readonly processes = new Map<string, SimulatedProcess>();
  readonly outcomes = new Map<string, Container | "failed">();

  constructor(kind: BackendKind, names: readonly string[]) {
    this.backend = new FakeBackend(kind);
    for (const name of names) {
      this.processes.set(name, new SimulatedProcess(name, this.lock));
      this.#run(name);
    }
  }

  /** `run()`, again and again unless it ends in the model's `Failed`. */
  #run(name: string): void {
    const process = this.processes.get(name)!;
    this.outcomes.delete(name);
    const engine = this.backend.engine({ onCall: process.onCall, locks: process.locks });
    const options = { name: NAME, reuse: true };
    runShared(
      engine,
      parseSpec(IMAGE, options, undefined),
      options,
      new AbortController().signal,
      0,
    ).then(
      (container) => this.outcomes.set(name, container),
      (error: unknown) => {
        if (error instanceof CliError) {
          this.#run(name);
        } else {
          this.outcomes.set(name, "failed");
        }
      },
    );
  }

  take(step: TraceStep): void {
    const process = this.processes.get(step.process!)!;
    switch (step.action) {
      case "observe":
      case "recheck":
      case "verify":
        assert.equal(process.pending(), "inspect");
        process.advance();
        break;
      case "acquireLock":
        process.acquireLock();
        break;
      case "startDelete":
        if (process.looksUpId) {
          process.looksUpId = false;
          process.advance();
        }
        break;
      case "execute":
        // Looking up the ID may already have shown that there is nothing left.
        if (process.call !== undefined && process.pending() !== "inspect") {
          const keeps = step.slot.endsWith("Created") && process.pending() === "run";
          process.advance({ keeps: keeps && this.#creates(process) });
        }
        break;
      case "failStart":
        process.looksUpId = this.backend.kind === "docker";
        process.advance({ fails: true });
        break;
      case "terminate": {
        const container = this.outcomes.get(process.name) as Container;
        void container.terminate().then(() => this.#run(process.name));
        break;
      }
      case "containerExits":
        this.backend.only().state = "stopped";
        break;
      case "crash":
        process.crash();
        break;
      default:
        assert.fail(`unknown action ${step.action}`);
    }
  }

  /** Whether this advance takes the name, instead of losing a conflict. */
  #creates(process: SimulatedProcess): boolean {
    return !this.backend.containers.has(NAME) && process.call !== undefined;
  }

  check(step: TraceStep): void {
    assert.equal(this.lock.owner(), step.lock, "lock");
    for (const [name, phase] of Object.entries(step.phases)) {
      this.#checkPhase(this.processes.get(name)!, phase);
    }
    assert.equal(this.#slot(), step.slot, "container");
  }

  #slot(): string {
    const container = this.backend.containers.get(NAME);
    if (container === undefined) {
      return "Vacant";
    }
    const status = `${container.state[0]!.toUpperCase()}${container.state.slice(1)}`;
    return `Occupied ${this.generations.number(creationOf(container))} ${status}`;
  }

  #checkPhase(process: SimulatedProcess, phase: string): void {
    const [tag, generation = "", force] = phase.split(" ");
    const outcome = this.outcomes.get(process.name);
    const byName = this.backend.kind === "apple";
    switch (tag) {
      case "Observing":
        assert.equal(process.pending(), "inspect", phase);
        assert.equal(process.call!.request.args.at(-1), NAME);
        break;
      case "Creating":
        assert.equal(process.pending(), "run", phase);
        this.generations.add(creationArgument(process.call!), Number(generation));
        break;
      case "Recycling":
      case "Terminating":
        if (byName) {
          assert.equal(process.pending(), "lock", phase);
        } else if (process.looksUpId) {
          assert.equal(process.pending(), "inspect", phase);
        } else {
          requireRemoval(
            process,
            this.backend,
            this.generations,
            generation,
            tag === "Terminating",
          );
        }
        break;
      case "Rechecking":
        assert.equal(process.pending(), "inspect", phase);
        break;
      case "Deleting":
        // See "startDelete": an ID lookup may have made the delete obsolete.
        if (byName || process.pending() === "rm") {
          requireRemoval(process, this.backend, this.generations, generation, force === "true");
        }
        break;
      case "Attached":
        assert.equal(process.pending(), "inspect", phase);
        break;
      case "Ready":
        assert.ok(outcome !== undefined && outcome !== "failed", phase);
        assert.equal(process.pending(), undefined);
        break;
      case "Failed":
        assert.equal(outcome, "failed", phase);
        break;
      case "Crashed":
        assert.ok(process.crashed);
        break;
      default:
        assert.fail(`unknown phase ${phase}`);
    }
  }
}

class ReaperReplay {
  readonly backend: FakeBackend;
  readonly lock = new ModelLock();
  readonly generations = new Generations();
  readonly owner = new SimulatedProcess("owner", this.lock);
  readonly reaper = new SimulatedProcess("reaper", this.lock);
  readonly registry = new Map<string, ReaperEntry>();
  /** Stands for the write end of the reaper's pipe. */
  readonly pipe = { name: "pipe" } as never;
  #registered: (() => void) | undefined;
  #container: Container | undefined;
  #reaped = false;
  #generation = 0;

  constructor(kind: BackendKind) {
    this.backend = new FakeBackend(kind);
  }

  /** Records registrations and holds the owner back until its next step. */
  readonly #client: Reaper = {
    register: async (entry) => {
      const { creation } = entry.generation;
      this.registry.set(creation, entry);
      this.generations.add(creation, this.#generation);
      await new Promise<void>((resolve) => {
        this.#registered = resolve;
      });
      return { pipe: this.pipe, release: () => void this.registry.delete(creation) };
    },
  };

  take(step: TraceStep): void {
    switch (step.action) {
      case "prepare": {
        this.#generation += 1;
        const engine = this.backend.engine({
          onCall: this.owner.onCall,
          locks: this.owner.locks,
        });
        runContainer({ engine, reaper: this.#client }, IMAGE, { name: NAME }).then(
          (container) => {
            this.#container = container;
          },
          (error: unknown) => assert.ok(error instanceof CliError),
        );
        break;
      }
      case "spawnCreate":
        this.#registered!();
        break;
      case "executeCreate":
        this.owner.advance({ keeps: !this.backend.containers.has(NAME) });
        break;
      case "executeStart": {
        // The model does not tell whether an orphan's start fails.
        const fails = step.phases["owner"]!.startsWith("Terminating");
        this.owner.looksUpId = fails && this.backend.kind === "docker";
        this.owner.advance({ fails });
        break;
      }
      case "terminate":
        void this.#container!.terminate();
        this.#container = undefined;
        break;
      case "beginDelete":
        this.#beginRemoval(this.owner);
        break;
      case "recheck":
        this.owner.advance();
        break;
      case "executeDelete":
        this.owner.advance();
        break;
      case "die":
        this.owner.crash();
        break;
      case "endOfFile":
        void reap(
          [...this.registry.values()],
          () => this.backend.engine({ onCall: this.reaper.onCall, locks: this.reaper.locks }),
          0,
        ).then(() => {
          this.#reaped = true;
        });
        break;
      case "reapNext":
        this.#beginRemoval(this.reaper);
        break;
      case "reaperInspects":
      case "reaperDeletes":
        this.reaper.advance();
        break;
      case "strangerCreates":
        this.#generation += 1;
        this.#strangerCreates();
        break;
      case "strangerDeletes":
        this.backend.containers.delete(NAME);
        break;
      default:
        assert.fail(`unknown action ${step.action}`);
    }
  }

  /** Take the lock, or on Docker look up the ID if it is not known yet. */
  #beginRemoval(process: SimulatedProcess): void {
    if (process.pending() === "lock") {
      process.acquireLock();
    } else if (process.looksUpId) {
      process.looksUpId = false;
      process.advance();
    }
  }

  #strangerCreates(): void {
    const creation = `stranger-${this.#generation}`;
    this.generations.add(creation, this.#generation);
    const args = ["run", "--detach", "--name", NAME, "--label", `${CREATION_LABEL}=${creation}`];
    void this.backend.runner().run({ args: [...args, IMAGE] });
  }

  check(step: TraceStep): void {
    const container = this.backend.containers.get(NAME);
    const slot =
      container === undefined
        ? "Vacant"
        : `Occupied ${this.generations.number(creationOf(container))} ${!creationOf(container).startsWith("stranger")}`;
    assert.equal(slot, step.slot, "container");
    assert.equal(this.lock.owner(), step.lock, "lock");
    this.#checkOwner(step.phases["owner"]!);
    this.#checkReaper(step.phases["reaper"]!, step.phases["registry"]!);
  }

  #checkOwner(phase: string): void {
    const [tag, generation = ""] = phase.split(" ");
    switch (tag) {
      case "Idle":
      case "Prepared":
        assert.equal(this.owner.pending(), undefined, phase);
        break;
      case "Creating":
        assert.equal(this.owner.pending(), "run", phase);
        assert.equal(this.owner.call!.request.inherit, this.pipe, "the create inherits the pipe");
        break;
      case "Up":
        assert.ok(this.#container, phase);
        break;
      case "Terminating":
        assert.equal(
          this.owner.pending(),
          this.backend.kind === "apple" ? "lock" : this.owner.looksUpId ? "inspect" : "rm",
          phase,
        );
        break;
      case "Rechecking":
        assert.equal(this.owner.pending(), "inspect", phase);
        break;
      case "Deleting":
        requireRemoval(this.owner, this.backend, this.generations, generation, true);
        break;
      case "Dead":
        assert.ok(this.owner.crashed);
        break;
      default:
        assert.fail(`unknown phase ${phase}`);
    }
  }

  #checkReaper(phase: string, registry: string): void {
    const [tag, generation = ""] = phase.split(" ");
    if (tag === "Watching" || tag === "Reaping") {
      const registered = [...this.registry.keys()].map((c) => this.generations.number(c));
      assert.equal(registered.join(" "), registry, "registry");
    }
    switch (tag) {
      case "Watching":
        assert.equal(this.reaper.pending(), undefined, phase);
        break;
      case "Reaping":
        assert.equal(this.reaper.pending(), this.backend.kind === "docker" ? "inspect" : "lock");
        break;
      case "Inspecting":
        assert.equal(this.reaper.pending(), "inspect", phase);
        break;
      case "Removing":
        requireRemoval(this.reaper, this.backend, this.generations, generation, true);
        break;
      case "Done":
        assert.ok(this.#reaped, phase);
        break;
      default:
        assert.fail(`unknown phase ${phase}`);
    }
  }
}

async function replay(
  trace: Trace,
  simulation: { take(step: TraceStep): void; check(step: TraceStep): void },
): Promise<void> {
  const history: string[] = [];
  for (const step of trace) {
    history.push([step.action, step.process].filter(Boolean).join(" "));
    try {
      if (step.action !== "init") {
        simulation.take(step);
      }
      await settle();
      simulation.check(step);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`diverged after ${history.join(", ")}: ${message}`, { cause });
    }
  }
}

for (const kind of ["docker", "apple"] as const) {
  describe(`${kind} implementation follows the model`, () => {
    it("of shared containers", async () => {
      for (const trace of readTraces(`reuse_${kind}`)) {
        await replay(trace, new ReuseReplay(kind, Object.keys(trace[0]!.phases)));
      }
    });

    it("of the reaper", async () => {
      for (const trace of readTraces(`reaper_${kind}`)) {
        await replay(trace, new ReaperReplay(kind));
      }
    });
  });
}
