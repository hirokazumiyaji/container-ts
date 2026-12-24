import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { Client } from "../../src/client.ts";
import { cleanup, type ErrorCode, isContainerError } from "../../src/index.ts";
import { forExit, forListeningPort } from "../../src/wait/index.ts";
import { ALPINE, availableBackends, REDIS } from "../support/backends.ts";

const hasCode = (code: ErrorCode) => (error: unknown) => isContainerError(error, code);
const available = (await availableBackends()).includes("docker");
const sleeping = { command: ["sleep", "300"] };

describe("docker", { skip: !available, concurrency: 4, timeout: 300_000 }, () => {
  const client = new Client({ backend: "docker" });

  it("connects containers through a network", async (t) => {
    const network = cleanup(t, await client.createNetwork());
    const server = await client.run(REDIS, {
      network: network.name,
      networkAliases: ["cache"],
      exposedPorts: [6379],
      waitFor: forListeningPort(6379),
    });
    await assert.rejects(client.createNetwork({ name: network.name }), hasCode("NAME_CONFLICT"));
    await assert.rejects(network.remove(), hasCode("NETWORK_IN_USE"));
    const peer = await client.run(REDIS, { network: network.name, ...sleeping });
    const { stdout } = await peer.exec(["redis-cli", "-h", "cache", "ping"]);
    assert.equal(stdout, "PONG\n");
    await Promise.all([server.terminate(), peer.terminate()]);
    await network.remove();
    await network.remove();
  });

  it("reads regular files only", async (t) => {
    const container = cleanup(t, await client.run(ALPINE, sleeping));
    const content = randomBytes(100_000);
    await container.writeFile("/tmp/data", content);
    assert.deepEqual(await container.readFile("/tmp/data"), content);
    await assert.rejects(
      container.readFile("/tmp/data", { maxBytes: 99_999 }),
      hasCode("COPY_REJECTED"),
    );
    await assert.rejects(container.readFile("/tmp"), hasCode("COPY_REJECTED"));
    await assert.rejects(container.readFile("/etc/mtab"), hasCode("COPY_REJECTED"));
  });

  it("reports exit codes", async (t) => {
    const options = { command: ["sh", "-c", "exit 3"] };
    await assert.rejects(client.run(ALPINE, { ...options, waitFor: forExit() }), /code 3/);
    const container = cleanup(t, await client.run(ALPINE, options));
    assert.equal(await container.wait(), 3);
  });

  it("pauses and unpauses", async (t) => {
    const container = cleanup(t, await client.run(ALPINE, sleeping));
    await container.pause();
    assert.equal((await container.inspect()).state, "paused");
    await container.unpause();
    assert.equal((await container.inspect()).state, "running");
  });

  it("does not pull with `never`", async () => {
    const image = "public.ecr.aws/docker/library/alpine:3.1";
    await assert.rejects(client.run(image, { pull: "never" }), hasCode("IMAGE_NOT_FOUND"));
  });

  it("prunes unused networks and stopped containers, but only its own", async (t) => {
    const network = await client.createNetwork();
    const container = await client.run(ALPINE, { command: ["true"], waitFor: forExit() });
    const running = cleanup(t, await client.run(ALPINE, sleeping));
    const candidates = await client.prune({ olderThanMs: 0, dryRun: true });
    assert.ok(candidates.includes(network.name));
    assert.ok(candidates.includes(container.name));
    assert.ok(!candidates.includes(running.name));
    assert.ok(!candidates.includes("bridge"));
    await container.terminate();
    await network.remove();
  });
});
