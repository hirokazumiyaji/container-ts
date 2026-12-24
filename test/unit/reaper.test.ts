import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { delay } from "../../src/delay.ts";
import { CREATION_LABEL } from "../../src/labels.ts";
import { ProcessReaper } from "../../src/reaper/client.ts";

const OWNER = fileURLToPath(new URL("../support/reaper-owner.ts", import.meta.url));

/** Real processes and a real reaper around a file-based fake of the CLI. */
class World {
  readonly state: string;

  constructor(state: string) {
    this.state = state;
  }

  static async create(t: TestContext): Promise<World> {
    const state = await mkdtemp(join(tmpdir(), "fake-docker-"));
    t.after(async () => {
      await rm(state, { recursive: true });
      await rm(`${state}.running`, { force: true });
    });
    return new World(state);
  }

  owner(t: TestContext, mode: string, runMs = 0): ChildProcess {
    const owner = spawn(process.execPath, [OWNER, mode], {
      env: {
        ...process.env,
        FAKE_DOCKER_STATE: this.state,
        FAKE_DOCKER_RUN_MS: String(runMs),
        CONTAINERTS_KEEP: "",
      },
      stdio: ["ignore", "pipe", "inherit"],
      // A process group of its own, as a shell gives to every command.
      detached: true,
    });
    t.after(() => owner.kill("SIGKILL"));
    return owner;
  }

  containers(): Promise<string[]> {
    return readdir(this.state);
  }

  async eventually(condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (!(await condition())) {
      assert.ok(Date.now() < deadline, `timed out waiting until ${what}`);
      await delay(20);
    }
  }
}

describe("the reaper", () => {
  it("removes the container of a killed process", async (t) => {
    const world = await World.create(t);
    const owner = world.owner(t, "wait");
    await once(owner.stdout!, "data");
    assert.deepEqual(await world.containers(), ["db"]);
    owner.kill("SIGKILL");
    await world.eventually(async () => (await world.containers()).length === 0, "it is removed");
  });

  const deaths: Record<string, (pid: number) => void> = {
    "was killed": (pid) => process.kill(pid, "SIGKILL"),
    "was interrupted with Ctrl+C": (pid) => process.kill(-pid, "SIGINT"),
  };
  for (const [death, die] of Object.entries(deaths)) {
    it(`removes a container that is created only after its owner ${death}`, async (t) => {
      const world = await World.create(t);
      const owner = world.owner(t, "wait", 1_000);
      await world.eventually(() => existsSync(`${world.state}.running`), "the create runs");
      die(owner.pid!);
      assert.deepEqual(await world.containers(), [], "the create is still in flight");
      await world.eventually(async () => (await world.containers()).length > 0, "it is created");
      await world.eventually(async () => (await world.containers()).length === 0, "it is removed");
    });
  }

  it("spares a replacement with the same name", async (t) => {
    const world = await World.create(t);
    const owner = world.owner(t, "wait");
    await once(owner.stdout!, "data");
    await writeFile(join(world.state, "db"), JSON.stringify({ [CREATION_LABEL]: "stranger" }));
    owner.kill("SIGKILL");
    await delay(1_500);
    assert.deepEqual(await world.containers(), ["db"]);
  });

  it("does not keep its owner alive", async (t) => {
    const world = await World.create(t);
    const [code] = (await once(world.owner(t, "terminate"), "exit")) as [number];
    assert.equal(code, 0);
    assert.deepEqual(await world.containers(), []);
  });

  it("warns if its script is missing, but does not fail", async () => {
    const warning = once(process, "warning") as Promise<[Error]>;
    const reaper = new ProcessReaper("/none/main.js");
    const registration = await reaper.register({
      kind: "container",
      target: { kind: "docker", binary: "docker", globalArgs: [] },
      generation: { name: "db", creation: "0" },
    });
    assert.equal(registration.pipe, undefined);
    assert.match((await warning)[0].message, /bundled/);
  });
});
