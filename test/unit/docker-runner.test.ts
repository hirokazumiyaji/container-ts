import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DockerRunner } from "../../src/backend/docker-runner.ts";
import { isContainerError } from "../../src/errors.ts";
import type { ApiCall } from "../../src/runner.ts";

const DAEMON = fileURLToPath(new URL("../support/fake-daemon.js", import.meta.url));
const runner = new DockerRunner(DAEMON, []);

const get = (path: string, multiplexed = false): { api: ApiCall } => ({
  api: { method: "GET", path, multiplexed },
});
describe("DockerRunner.run", () => {
  it("reuses its connection", async () => {
    const pids = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      pids.add((await runner.run(get("/pid"))).stdout.toString());
    }
    assert.equal(pids.size, 1);
  });

  it("reports an HTTP error with its message", async () => {
    const missing = await runner.run(get("/missing"));
    assert.equal(missing.exitCode, 404);
    assert.equal(missing.stderr.toString(), "No such container: db");
    const proxy = await runner.run(get("/proxy"));
    assert.equal(proxy.exitCode, 502);
    assert.equal(proxy.stderr.toString(), "bad gateway");
  });

  it("does not take a redirect for success", async () => {
    assert.equal((await runner.run(get("/moved"))).exitCode, 301);
  });

  it("separates, merges, and bounds container output", async () => {
    const logs = get("/logs", true);
    const { stdout, stderr } = await runner.run(logs);
    assert.deepEqual([stdout.toString(), stderr.toString()], ["one\ntwo\n", "error\n"]);
    const merged = await runner.run({ ...logs, mergeStderr: true, maxBytes: 9 });
    assert.equal(merged.stdout.toString(), "one\ntwerr");
    assert.equal(merged.truncated, true);
  });

  it("stops waiting on a timeout or an abort", async () => {
    await assert.rejects(runner.run({ ...get("/hang"), timeoutMs: 200 }), (error: Error) => {
      assert.ok(isContainerError(error, "TIMEOUT"));
      assert.match(error.message, /API GET \/hang did not finish within 200ms$/);
      return true;
    });
    const reason = new Error("enough");
    const signal = AbortSignal.timeout(200);
    await assert.rejects(runner.run({ ...get("/hang"), signal }), { name: "TimeoutError" });
    await assert.rejects(
      runner.run({ ...get("/pid"), signal: AbortSignal.abort(reason) }),
      (error) => error === reason,
    );
  });

  it("fails if the daemon goes away", async () => {
    const lost = (error: Error): boolean =>
      isContainerError(error, "BACKEND_UNAVAILABLE") && error.message.includes("went away");
    await assert.rejects(runner.run(get("/logs/broken", true)), lost);
    await assert.rejects(runner.run(get("/logs/broken")), lost);
    const stdout = new PassThrough();
    await assert.rejects(runner.run({ ...get("/logs/broken", true), stdout }), lost);
  });

  it("tells why there is no connection", async () => {
    for (const [unreachable, message] of [
      [
        new DockerRunner(DAEMON, ["--down"]),
        /cannot reach the Docker daemon: the daemon went away$/,
      ],
      [new DockerRunner("/nonexistent/docker", []), /cannot start docker version: .*ENOENT/],
    ] as const) {
      await assert.rejects(unreachable.run(get("/pid")), (error: Error) => {
        assert.ok(isContainerError(error, "BACKEND_UNAVAILABLE"));
        assert.match(error.message, message);
        return true;
      });
    }
  });
});

describe("a daemon on this machine", () => {
  it("is connected to without the CLI", async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "daemon-"));
    t.after(() => rm(directory, { recursive: true }));
    const socketPath = join(directory, "docker.sock");
    const local = new DockerRunner(DAEMON, ["version"], socketPath);
    await assert.rejects(local.run(get("/")), (error: Error) => {
      assert.ok(isContainerError(error, "BACKEND_UNAVAILABLE"));
      assert.match((error.cause as Error).message, /ENOENT/);
      return true;
    });
    const server = createServer((_, response) => response.end("hello")).listen(socketPath);
    t.after(() => server.closeAllConnections());
    t.after(() => server.close());
    await once(server, "listening");
    assert.equal((await local.run(get("/"))).stdout.toString(), "hello");
  });
});
