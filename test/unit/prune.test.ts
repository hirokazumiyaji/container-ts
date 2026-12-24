import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BackendKind } from "../../src/options.ts";
import { prune, pruneReuseGroup } from "../../src/prune.ts";
import { noReaper } from "../../src/reaper/client.ts";
import { runContainer } from "../../src/run.ts";
import { FakeBackend } from "../support/fake-backend.ts";

const HOUR = 60 * 60 * 1_000;

async function setUp(kind: BackendKind): Promise<FakeBackend> {
  const backend = new FakeBackend(kind);
  const context = { engine: backend.engine(), reaper: noReaper };
  for (const name of ["stopped", "running", "recent"]) {
    await runContainer(context, "redis:7", { name });
  }
  await runContainer(context, "redis:7", { name: "shared", reuse: { group: "suite" } });
  const old = new Date(Date.now() - HOUR);
  for (const [name, container] of backend.containers) {
    Object.assign(container, {
      state: name === "stopped" || name === "recent" ? "stopped" : "running",
      createdAt: name === "recent" ? new Date() : old,
    });
  }
  return backend;
}

for (const kind of ["docker", "apple"] as const) {
  describe(`prune on ${kind}`, () => {
    it("removes old containers that are not running", async () => {
      const backend = await setUp(kind);
      assert.deepEqual(await prune(backend.engine(), { dryRun: true }), ["stopped"]);
      assert.equal(backend.containers.size, 4);
      assert.deepEqual(await prune(backend.engine(), {}), ["stopped"]);
      assert.deepEqual(await prune(backend.engine(), { olderThanMs: 0 }), ["recent"]);
      assert.deepEqual([...backend.containers.keys()], ["running", "shared"]);
    });

    it("removes the running containers of a reuse group", async () => {
      const backend = await setUp(kind);
      assert.deepEqual(await pruneReuseGroup(backend.engine(), "other", {}), []);
      assert.deepEqual(await pruneReuseGroup(backend.engine(), "suite", {}), ["shared"]);
      assert.equal(backend.containers.size, 3);
    });

    it("spares what somebody runs from an image committed from a container", async () => {
      const backend = await setUp(kind);
      for (const name of ["stopped", "shared"]) {
        const { labels, ...container } = backend.containers.get(name)!;
        backend.containers.set(`by-hand-${name}`, {
          ...container,
          id: name.padEnd(64, "0"),
          name: `by-hand-${name}`,
          labels: { ...labels },
        });
      }
      assert.deepEqual(await prune(backend.engine(), {}), ["stopped"]);
      assert.deepEqual(await pruneReuseGroup(backend.engine(), "suite", {}), ["shared"]);
      assert.equal(backend.containers.size, 4);
    });

    it("reports failures after trying everything", async () => {
      const backend = await setUp(kind);
      backend.failures.set(kind === "docker" ? "rm" : "delete", "Error: disk full");
      await assert.rejects(prune(backend.engine(), { olderThanMs: 0 }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        return true;
      });
    });
  });
}
