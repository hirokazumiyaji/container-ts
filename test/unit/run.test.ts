import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import type { Container } from "../../src/container.ts";
import { delay } from "../../src/delay.ts";
import { type ErrorCode, isContainerError, StartupError } from "../../src/errors.ts";
import type { BackendKind, RunOptions } from "../../src/options.ts";
import type { Reaper } from "../../src/reaper/client.ts";
import { runContainer } from "../../src/run.ts";
import { forListeningPort } from "../../src/wait/port.ts";
import type { WaitStrategy } from "../../src/wait/strategy.ts";
import { FakeBackend, type PendingCall } from "../support/fake-backend.ts";

/** Knows what a real reaper would delete if this process died now. */
class RecordingReaper implements Reaper {
  readonly registered = new Set<string>();

  register: Reaper["register"] = ({ generation }) => {
    const key = `${generation.name} ${generation.creation}`;
    this.registered.add(key);
    return Promise.resolve({
      pipe: undefined,
      release: () => this.registered.delete(key),
    });
  };
}

function setUp(kind: BackendKind = "docker"): {
  backend: FakeBackend;
  reaper: RecordingReaper;
  run: (options?: RunOptions, image?: string) => Promise<Container>;
} {
  const backend = new FakeBackend(kind);
  const reaper = new RecordingReaper();
  const engine = backend.engine();
  return {
    backend,
    reaper,
    run: (options = {}, image = "redis:7") => runContainer({ engine, reaper }, image, options),
  };
}

const hasCode = (code: ErrorCode) => (error: unknown) => isContainerError(error, code);
const ready: WaitStrategy = { waitUntilReady: () => Promise.resolve() };
const failing: WaitStrategy = { waitUntilReady: () => Promise.reject(new Error("never ready")) };

afterEach(() => {
  delete process.env["CONTAINERTS_KEEP"];
});

for (const kind of ["docker", "apple"] as const) {
  describe(`run on ${kind}`, () => {
    it("returns a running container that the reaper knows about", async () => {
      const { backend, reaper, run } = setUp(kind);
      const container = await run({ name: "db", waitFor: ready });
      assert.equal(backend.only().state, "running");
      assert.equal(container.id, kind === "docker" ? backend.only().id : "db");
      assert.equal(reaper.registered.size, 1);

      await container.terminate();
      assert.equal(backend.containers.size, 0);
      assert.equal(reaper.registered.size, 0);
      await container.terminate();
    });

    it("pulls a missing image, and only a missing one", async () => {
      const { backend, run } = setUp(kind);
      const pulls = (): number => backend.calls.filter((args) => args[1] === "pull").length;
      await run({}, "redis:7");
      assert.equal(pulls(), 0);
      await run({}, "nginx:1");
      assert.equal(pulls(), 1);
      await run({ pull: "always" }, "nginx:1");
      assert.equal(pulls(), 2);
    });

    it("rolls back a container that does not become ready", async () => {
      const { backend, reaper, run } = setUp(kind);
      backend.logLines = ["starting", "password is hunter2"];
      await assert.rejects(run({ waitFor: failing, env: { PASSWORD: "hunter2" } }), (error) => {
        assert.ok(error instanceof StartupError);
        assert.equal(error.code, "WAIT_FAILED");
        assert.match(error.message, /never ready[^]*starting\npassword is \[REDACTED\]/);
        return true;
      });
      assert.equal(backend.containers.size, 0);
      assert.equal(reaper.registered.size, 0);
    });

    it("rolls back a container that exits while its readiness is checked", async () => {
      const { backend, run } = setUp(kind);
      const waitFor: WaitStrategy = {
        waitUntilReady: () => {
          backend.only().state = "stopped";
          return Promise.resolve();
        },
      };
      await assert.rejects(run({ waitFor }), hasCode("CONTAINER_NOT_RUNNING"));
      assert.equal(backend.containers.size, 0);
    });

    it("rolls back when onReady fails", async () => {
      const { backend, run } = setUp(kind);
      const onReady = (): Promise<void> => Promise.reject(new TypeError("bad migration"));
      await assert.rejects(run({ onReady }), /bad migration/);
      assert.equal(backend.containers.size, 0);
    });

    it("does not call onReady for a run that was aborted meanwhile", async (t) => {
      const { backend, reaper } = setUp(kind);
      const reason = new Error("test is over");
      const controller = new AbortController();
      const engine = backend.engine({
        onCall: (call) => {
          call.advance();
          if (call.args[0] === "run") {
            controller.abort(reason);
            call.advance();
          }
        },
      });
      const onReady = t.mock.fn();
      const options = { onReady, signal: controller.signal };
      await assert.rejects(runContainer({ engine, reaper }, "redis:7", options), (e) => {
        return e === reason;
      });
      assert.equal(onReady.mock.callCount(), 0);
      assert.equal(backend.containers.size, 0);
    });

    it("rejects with the reason of an abort, and rolls back", async () => {
      const { backend, reaper, run } = setUp(kind);
      const reason = new Error("test is over");
      const controller = new AbortController();
      const waitFor: WaitStrategy = {
        waitUntilReady: (_container, signal) => {
          controller.abort(reason);
          return Promise.reject(signal.reason);
        },
      };
      await assert.rejects(run({ waitFor, signal: controller.signal }), (e) => e === reason);
      assert.equal(backend.containers.size, 0);
      assert.equal(reaper.registered.size, 0);
    });

    it("leaves the owner of a taken name alone", async () => {
      const { backend, reaper, run } = setUp(kind);
      const owner = await run({ name: "db" });
      await assert.rejects(run({ name: "db" }), hasCode("NAME_CONFLICT"));
      assert.equal(backend.only().state, "running");
      await owner.inspect();
      assert.equal(reaper.registered.size, 1, "the owner stays registered");
    });

    it("reports both failures if the rollback fails, and leaves it to the reaper", async () => {
      const { backend, reaper, run } = setUp(kind);
      backend.failures.set(kind === "docker" ? "rm" : "delete", "Error: disk full");
      await assert.rejects(run({ waitFor: failing }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.match(String(error.errors[0]), /never ready/);
        assert.match(String(error.errors[1]), /disk full/);
        return true;
      });
      assert.equal(reaper.registered.size, 1);
    });

    it("keeps variables off the command line and removes their file", async () => {
      const { backend, run } = setUp(kind);
      await run({ env: { PASSWORD: "hunter2" } });
      const { args } = backend.only();
      assert.ok(!args.join(" ").includes("hunter2"));
      const envFile = args[args.indexOf("--env-file") + 1]!;
      assert.equal(existsSync(envFile), false);
    });

    it("does not call the CLI for an invalid configuration", async () => {
      const { backend, run } = setUp(kind);
      await assert.rejects(run({ name: "--rm" }), hasCode("INVALID_CONFIG"));
      const waitFor = forListeningPort(80);
      await assert.rejects(run({ exposedPorts: [6379], waitFor }), hasCode("INVALID_CONFIG"));
      const mounts = [{ type: "bind", source: "/none/x", target: "/x" }] as const;
      await assert.rejects(run({ mounts }), hasCode("INVALID_CONFIG"));
      const files = [{ source: "/none/x", target: "/x" }];
      await assert.rejects(run({ files }), hasCode("INVALID_CONFIG"));
      assert.equal(backend.calls.length, 0);
    });

    it("keeps everything with CONTAINERTS_KEEP=1, except on request", async () => {
      process.env["CONTAINERTS_KEEP"] = "1";
      const { backend, run } = setUp(kind);
      await assert.rejects(run({ name: "failed", waitFor: failing }));
      const container = await run({ name: "db" });
      await container[Symbol.asyncDispose]();
      assert.deepEqual([...backend.containers.keys()], ["failed", "db"]);
      await container.terminate();
      assert.deepEqual([...backend.containers.keys()], ["failed"]);
    });
  });

  describe(`shared containers on ${kind}`, () => {
    const shared: RunOptions = { name: "db", reuse: { group: "suite" }, env: { A: "1" } };

    it("attaches to a running one, and does not dispose of it", async () => {
      const { backend, reaper, run } = setUp(kind);
      const [a, b] = [await run(shared), await run(shared)];
      assert.equal(a.id, b.id);
      assert.equal(reaper.registered.size, 0, "the reaper must not know shared containers");
      await a[Symbol.asyncDispose]();
      assert.equal(backend.only().state, "running");
      await b.terminate();
      assert.equal(backend.containers.size, 0);
    });

    it("creates only one for concurrent callers", async () => {
      const { backend, run } = setUp(kind);
      const all = await Promise.all(Array.from({ length: 5 }, () => run(shared)));
      assert.equal(backend.containers.size, 1);
      assert.equal(new Set(all.map(({ id }) => id)).size, 1);
    });

    it("waits for one that another process is about to start", async () => {
      const { backend, run } = setUp(kind);
      let create: PendingCall | undefined;
      const engine = backend.engine({
        onCall: (call) => {
          call.advance();
          create = call.args[0] === "run" ? call : create;
        },
      });
      const first = runContainer({ engine, reaper: new RecordingReaper() }, "redis:7", shared);
      await delay(20);
      assert.equal(backend.only().state, "created");
      const second = run(shared);
      await delay(300);
      create!.advance();
      assert.equal((await first).id, (await second).id);
      assert.equal(backend.calls.filter(([command]) => command === "run").length, 1);
    });

    it("replaces a stopped one", async () => {
      const { backend, run } = setUp(kind);
      await run(shared);
      const { id } = backend.only();
      backend.only().state = "stopped";
      await run(shared);
      assert.notEqual(backend.only().id, id);
    });

    it("rejects one with other options, another image, or another owner", async () => {
      const { backend, run } = setUp(kind);
      await run(shared);
      await assert.rejects(run({ ...shared, env: { A: "2" } }), hasCode("REUSE_MISMATCH"));
      backend.moveTag("redis:7");
      await assert.rejects(run(shared), hasCode("REUSE_MISMATCH"));
      await run({ name: "own" });
      await assert.rejects(run({ name: "own", reuse: true }), hasCode("REUSE_MISMATCH"));
      assert.equal(backend.containers.size, 2);
    });

    it("is not rolled back by a failed wait, which shows its logs", async () => {
      const { backend, run } = setUp(kind);
      await run(shared);
      backend.logLines = ["out of memory"];
      await assert.rejects(run({ ...shared, waitFor: failing }), /never ready[^]*out of memory/);
      assert.equal(backend.only().state, "running");
    });

    it("does not send logs to a caller who failed or is done", async () => {
      const { backend, run } = setUp(kind);
      backend.followsOn = true;
      backend.logLines = ["up"];
      const failed: string[] = [];
      const done: string[] = [];
      const waitFor: WaitStrategy = {
        waitUntilReady: () => delay(20).then(() => Promise.reject(new Error("never ready"))),
      };
      const container = await run({ ...shared, onLog: (line) => done.push(line) });
      await assert.rejects(run({ ...shared, waitFor, onLog: (line) => failed.push(line) }));
      await container[Symbol.asyncDispose]();
      backend.logLines.push("later");
      await delay(50);
      assert.deepEqual([failed, done], [["up"], ["up"]]);
      assert.equal(backend.only().state, "running");
    });

    it("reports both failures if neither creating nor cleaning up works", async () => {
      const { backend, reaper } = setUp(kind);
      backend.failures.set("run", "Error: no space left on device");
      const engine = backend.engine({
        onCall: (call) => {
          if (call.args[0] === "run") {
            backend.failures.set("inspect", "Error: daemon is shutting down");
          }
          call.advance();
        },
      });
      await assert.rejects(runContainer({ engine, reaper }, "redis:7", shared), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.match(String(error.errors[0]), /no space left/);
        assert.match(String(error.errors[1]), /shutting down/);
        return true;
      });
    });
  });
}

describe("files", () => {
  it("are copied before readiness is checked", async () => {
    const { backend, run } = setUp();
    const waitFor: WaitStrategy = {
      waitUntilReady: () => {
        assert.equal(backend.files.get("/etc/redis.conf"), "conf");
        return Promise.resolve();
      },
    };
    await run({ files: [{ content: "conf", target: "/etc/redis.conf" }], waitFor });
    const source = backend.calls.find(([command]) => command === "cp")!.at(-2)!;
    assert.match(source, /container-ts-/);
    assert.equal(existsSync(source), false, "the content does not stay on the host");
  });
});

describe("onLog", () => {
  it("receives redacted lines", async () => {
    const { backend, run } = setUp();
    backend.logLines = ["one", "hunter2"];
    const lines: string[] = [];
    const container = await run({ env: { P: "hunter2" }, onLog: (line) => lines.push(line) });
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    assert.deepEqual(lines, ["one", "[REDACTED]"]);
    await container.terminate();
  });
});
