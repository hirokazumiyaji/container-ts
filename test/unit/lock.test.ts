import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { delay } from "../../src/delay.ts";
import { FileNameLocks, type HeldLock } from "../../src/lock.ts";

// O_EXLOCK exists on macOS only, and only Apple Container needs these locks.
describe("FileNameLocks", { skip: process.platform !== "darwin" }, () => {
  const locks = new FileNameLocks();
  const name = `test-${randomUUID()}`;
  after(() => rm(join(homedir(), "Library/Caches/container-ts/locks", `${name}.lock`)));

  /** Whether the lock can be taken within a moment. */
  async function isFree(): Promise<boolean> {
    try {
      const lock = await locks.acquire(name, AbortSignal.timeout(150));
      await lock.release();
      return true;
    } catch {
      return false;
    }
  }

  it("excludes others until it is released", async () => {
    const lock = await locks.acquire(name);
    assert.equal(await isFree(), false);
    const waiting = locks.acquire(name);
    await lock.release();
    await (await waiting).release();
    assert.equal(await isFree(), true);
  });

  it("does not block other names", async () => {
    const lock = await locks.acquire(name);
    const other = await locks.acquire(`${name}-other`);
    await Promise.all([lock.release(), other.release()]);
    await rm(join(homedir(), "Library/Caches/container-ts/locks", `${name}-other.lock`));
  });

  it("is held by a child that inherited it, even without its owner", async () => {
    const lock: HeldLock = await locks.acquire(name);
    const child = spawn("sleep", ["30"], { stdio: ["ignore", "ignore", "ignore", lock.fd] });
    await once(child, "spawn");
    await lock.release();
    assert.equal(await isFree(), false);
    child.kill();
    await once(child, "exit");
    await delay(20);
    assert.equal(await isFree(), true);
  });
});
