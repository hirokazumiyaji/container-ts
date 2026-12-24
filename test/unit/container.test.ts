import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { Client } from "../../src/client.ts";
import { cleanup } from "../../src/cleanup.ts";
import type { Container } from "../../src/container.ts";
import { delay } from "../../src/delay.ts";
import { type ErrorCode, isContainerError } from "../../src/errors.ts";
import { Network } from "../../src/network.ts";
import type { BackendKind, RunOptions } from "../../src/options.ts";
import { noReaper } from "../../src/reaper/client.ts";
import { runContainer } from "../../src/run.ts";
import { FakeBackend } from "../support/fake-backend.ts";

async function start(
  kind: BackendKind,
  options: RunOptions = {},
): Promise<{ backend: FakeBackend; container: Container }> {
  const backend = new FakeBackend(kind);
  const context = { engine: backend.engine(), reaper: noReaper };
  const container = await runContainer(context, "redis:7", options);
  backend.calls.length = 0;
  return { backend, container };
}

const hasCode = (code: ErrorCode) => (error: unknown) => isContainerError(error, code);

describe("endpoint", () => {
  it("is the published port on Docker", async () => {
    const { container } = await start("docker", { exposedPorts: ["53/udp", 6379] });
    const endpoint = await container.endpoint(6379);
    assert.equal(endpoint.host, "127.0.0.1");
    assert.equal(endpoint.port, 40_001);
    assert.equal(`redis://${String(endpoint)}`, "redis://127.0.0.1:40001");
    assert.equal(String(await container.endpoint()), "127.0.0.1:40001", "first TCP port");
  });

  it("is the container's own address on Apple Container", async () => {
    const { container } = await start("apple", { exposedPorts: [6379] });
    assert.equal(String(await container.endpoint(6379)), "192.168.64.2:6379");
  });

  it("prefers an explicit binding on Apple Container", async () => {
    const { container } = await start("apple", {
      exposedPorts: [6379],
      publishedPorts: ["127.0.0.1:16379:6379"],
    });
    assert.equal(String(await container.endpoint(6379)), "127.0.0.1:16379");
  });

  it("maps wildcard and IPv6 bindings to addresses that can be dialed", async () => {
    const { container } = await start("apple", {
      publishedPorts: ["0.0.0.0:80:80", "[::]:81:81", "[::1]:82:82"],
    });
    assert.equal(String(await container.endpoint(80)), "127.0.0.1:80");
    assert.equal(String(await container.endpoint(81)), "[::1]:81");
    assert.equal(String(await container.endpoint(82)), "[::1]:82");
  });

  it("does not run one inspect per call", async () => {
    const { backend, container } = await start("docker", { exposedPorts: [6379] });
    await container.endpoint();
    await container.endpoint(6379);
    assert.equal(backend.calls.length, 1);
    await container.restart();
    await container.endpoint();
    assert.equal(backend.calls.filter(([command]) => command === "inspect").length, 2);
  });

  it("fails for undeclared ports, and without a running container", async () => {
    const { backend, container } = await start("docker", { exposedPorts: [6379] });
    await assert.rejects(container.endpoint(80), hasCode("PORT_NOT_EXPOSED"));
    await assert.rejects(container.endpoint("6379/udp"), hasCode("PORT_NOT_EXPOSED"));
    const second = await start("docker", { exposedPorts: [6379] });
    second.backend.only().state = "stopped";
    await assert.rejects(second.container.endpoint(6379), hasCode("PORT_NOT_EXPOSED"));
    const third = await start("docker", { publishedPorts: ["8080:80"] });
    third.backend.only().state = "stopped";
    await assert.rejects(third.container.endpoint(), /port 80\/tcp .* no reachable binding/);
    assert.equal(backend.containers.size, 1);
  });
});

describe("exec", () => {
  it("passes its options on", async () => {
    const { backend, container } = await start("docker");
    const options = { env: { TOKEN: "x" }, user: "app", workDir: "/srv", stdin: "input" };
    backend.onExec = (request) => {
      const { timeoutMs: _, maxBytes: __, ...rest } = request;
      assert.deepEqual(rest, { container: container.id, command: ["ls", "-la"], ...options });
      return { exitCode: 2, stdout: "out", stderr: "err" };
    };
    const result = await container.exec(["ls", "-la"], options);
    assert.deepEqual(result, { exitCode: 2, stdout: "out", stderr: "err", truncated: false });
  });

  it("bounds the output", async () => {
    const { backend, container } = await start("docker");
    backend.onExec = () => ({ stdout: "0123456789" });
    const result = await container.exec(["cat"], { maxBytes: 4 });
    assert.equal(result.stdout, "0123");
    assert.equal(result.truncated, true);
  });

  it("tells a failing CLI from a failing command", async () => {
    const { backend, container } = await start("docker");
    backend.onExec = () => ({
      exitCode: 1,
      stderr: `Error response from daemon: container ${container.id} is not running\n`,
    });
    assert.equal((await container.exec(["docker", "ps"])).exitCode, 1, "the command said so");
    backend.only().state = "stopped";
    await assert.rejects(container.exec(["true"]), hasCode("CONTAINER_NOT_RUNNING"));
  });

  it("does not take an HTTP status for an exit code", async () => {
    const { backend, container } = await start("docker");
    const stderr = `container ${container.id} is paused, unpause the container before exec`;
    backend.onExec = () => ({ exitCode: 409, stderr });
    await assert.rejects(container.exec(["true"]), hasCode("CLI_FAILED"));
  });

  it("rejects a command that would be read as a flag", async () => {
    const { container } = await start("docker");
    await assert.rejects(container.exec(["--privileged"]), hasCode("INVALID_CONFIG"));
    await assert.rejects(container.exec([]), hasCode("INVALID_CONFIG"));
  });

  it("passes streams through to the CLI", async () => {
    const { backend, container } = await start("docker");
    const stdin = Readable.from(["x"]);
    backend.onExec = (request) => {
      assert.equal(request.stdin, stdin);
      return {};
    };
    await container.exec(["cat"], { stdin });
  });
});

describe("a handle", () => {
  it("does not act on a replacement of its container", async () => {
    const { backend, container } = await start("apple", { name: "db" });
    await backend.runner().run({ args: ["delete", "--force", "db"] });
    await runContainer({ engine: backend.engine(), reaper: noReaper }, "redis:7", { name: "db" });
    await assert.rejects(container.inspect(), hasCode("CONTAINER_NOT_FOUND"));
    await assert.rejects(container.stop(), hasCode("CONTAINER_NOT_FOUND"));
    await container.terminate();
    assert.equal(backend.only().state, "running", "the replacement survives");
  });

  it("reads logs up to a limit", async () => {
    const { backend, container } = await start("docker");
    backend.logLines = ["one", "two"];
    assert.deepEqual(await container.logs(), { output: "one\ntwo\n", truncated: false });
    assert.deepEqual(await container.logs({ maxBytes: 3 }), { output: "one", truncated: true });
    assert.deepEqual(await Array.fromAsync(container.followLogs()), ["one", "two"]);
  });

  it("tells that there is no container to follow", async () => {
    for (const kind of ["docker", "apple"] as const) {
      const { container } = await start(kind);
      await container.terminate();
      await assert.rejects(
        Array.fromAsync(container.followLogs()),
        hasCode("CONTAINER_NOT_FOUND"),
        kind,
      );
    }
  });

  it("follows logs on Apple Container until it stops, despite a failing inspect", async () => {
    const { backend, container } = await start("apple");
    backend.followsOn = true;
    backend.logLines = ["one"];
    backend.failures.set("inspect", "Error: interrupted");
    const lines = Array.fromAsync(container.followLogs());
    await delay(2_200);
    backend.logLines.push("two");
    backend.failures.clear();
    backend.only().state = "stopped";
    assert.deepEqual(await lines, ["one", "two"]);
  });

  it("rejects to copy a file that does not exist", async () => {
    const { container } = await start("docker");
    await assert.rejects(container.copyTo("/none/x", "/x"), hasCode("INVALID_CONFIG"));
  });

  it("rounds a grace period up to whole seconds", async () => {
    const { backend, container } = await start("docker");
    await container.stop({ graceMs: 1 });
    assert.deepEqual(backend.calls, [["stop", "-t", "1", container.id]]);
    await assert.rejects(container.stop({ graceMs: -1 }), hasCode("INVALID_CONFIG"));
  });

  it("waits for the exit code", async () => {
    const { backend, container } = await start("docker");
    const waiting = container.wait();
    Object.assign(backend.only(), { state: "stopped", exitCode: 3 });
    assert.equal(await waiting, 3);
  });

  it("does not invent an exit code", async () => {
    const { backend, container } = await start("apple");
    backend.only().state = "stopped";
    await assert.rejects(container.wait(), hasCode("EXIT_CODE_UNAVAILABLE"));
  });

  it("rejects what Apple Container cannot do", async () => {
    const { container } = await start("apple");
    await assert.rejects(container.pause(), hasCode("UNSUPPORTED_CAPABILITY"));
    await assert.rejects(container.readFile("/x"), hasCode("UNSUPPORTED_CAPABILITY"));
    await assert.rejects(container.logs({ since: new Date() }), hasCode("UNSUPPORTED_CAPABILITY"));
  });
});

describe("cleanup", () => {
  it("keeps everything with CONTAINERTS_KEEP=1", async (t) => {
    process.env["CONTAINERTS_KEEP"] = "1";
    t.after(() => delete process.env["CONTAINERTS_KEEP"]);
    const { backend, container } = await start("docker");
    const generation = { id: "1", name: "net", creation: "1" };
    await container[Symbol.asyncDispose]();
    await new Network(backend.engine(), generation, { pipe: undefined, release: () => {} })[
      Symbol.asyncDispose
    ]();
    assert.deepEqual(backend.calls, []);
    assert.equal(backend.containers.size, 1);
  });

  it("disposes of the container when the test ends", async () => {
    for (const hook of ["after", "onTestFinished"] as const) {
      const { backend, container } = await start("docker");
      const callbacks: (() => Promise<void>)[] = [];
      const register = (callback: () => Promise<void>): number => callbacks.push(callback);
      const context = hook === "after" ? { after: register } : { onTestFinished: register };
      assert.equal(cleanup(context, container), container);
      await callbacks[0]!();
      assert.equal(backend.containers.size, 0);
    }
  });
});

describe("Client", () => {
  it("rejects a malformed platform right away", () => {
    assert.throws(() => new Client({ platform: "arm64" }), hasCode("INVALID_CONFIG"));
  });

  it("retries to connect after a failure", async () => {
    const client = new Client({ backend: "docker", binary: "/none/docker" });
    await assert.rejects(client.prune(), hasCode("BACKEND_UNAVAILABLE"));
    await assert.rejects(client.prune(), hasCode("BACKEND_UNAVAILABLE"));
  });
});
