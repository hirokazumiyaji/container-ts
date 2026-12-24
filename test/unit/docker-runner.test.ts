import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DockerRunner } from "../../src/backend/docker-runner.ts";
import { delay } from "../../src/delay.ts";
import { isContainerError } from "../../src/errors.ts";
import type { ApiCall, ExecRequest } from "../../src/runner.ts";

const DAEMON = fileURLToPath(new URL("../support/fake-daemon.js", import.meta.url));
const runner = new DockerRunner(DAEMON, []);

const get = (path: string, multiplexed = false): { api: ApiCall } => ({
  api: { method: "GET", path, multiplexed },
});
const exec = (command: string[], options: Partial<ExecRequest> = {}): ExecRequest => ({
  container: "db",
  command,
  env: {},
  ...options,
});

const lost = (error: Error): boolean =>
  isContainerError(error, "BACKEND_UNAVAILABLE") && error.message.includes("went away");

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

describe("DockerRunner.run", () => {
  it("reuses its connection", async () => {
    const pids = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      pids.add((await runner.run(get("/pid"))).stdout.toString());
    }
    assert.equal(pids.size, 1);
  });

  it("asks for one version of the API, whatever the daemon's latest is", async () => {
    assert.equal((await runner.run(get("/url"))).stdout.toString(), "/v1.44/url");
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

describe("DockerRunner.exec", () => {
  it("returns output and exit code, and sends variables in the request", async () => {
    const options = { env: { TOKEN: "hunter2" }, user: "app", workDir: "/srv" };
    const result = await runner.exec(exec(["ls", "-la"], options));
    assert.equal(result.exitCode, 3);
    assert.equal(result.stderr.toString(), "err");
    assert.deepEqual(JSON.parse(result.stdout.toString()), {
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Cmd: ["ls", "-la"],
      Env: ["TOKEN=hunter2"],
      User: "app",
      WorkingDir: "/srv",
    });
  });

  it("bounds only the output of the command", async () => {
    const result = await runner.exec(exec(["ls"], { maxBytes: 4 }));
    assert.equal(result.stdout.length, 4);
    assert.equal(result.exitCode, 3);
  });

  it("sends input until its end", async () => {
    const input = "x".repeat(1e6);
    for (const stdin of [input, Buffer.from(input), Readable.from([input])]) {
      const { stdout } = await runner.exec(exec(["cat"], { stdin }));
      assert.equal(stdout.length, 1e6);
    }
    const empty = await runner.exec(exec(["cat"], { stdin: "", timeoutMs: 5_000 }));
    assert.equal(empty.stdout.length, 0);
  });

  it("streams output", async () => {
    const stdout = new PassThrough();
    const received = text(stdout);
    await runner.exec(exec(["cat"], { stdin: "hello", stdout }));
    stdout.end();
    assert.equal(await received, "hello");
  });

  it("does not insist on input being read", async () => {
    const endless = Readable.from(
      (function* () {
        for (;;) {
          yield "x".repeat(1e5);
        }
      })(),
    );
    for (const stdin of [endless, new PassThrough()]) {
      const { stdout } = await runner.exec(exec(["true"], { stdin }));
      assert.equal(stdout.toString(), "bye");
    }
  });

  it("fails with a broken input or output stream", async () => {
    const broken = new PassThrough();
    const reading = assert.rejects(runner.exec(exec(["cat"], { stdin: broken })), /disk on fire/);
    setTimeout(() => broken.destroy(new Error("disk on fire")), 100);
    await reading;
    const stdout = new PassThrough();
    stdout.destroy();
    await assert.rejects(runner.exec(exec(["cat"], { stdin: "x", stdout })));
  });

  it("stops waiting for a command that reads on", async () => {
    const waiting = runner.exec(exec(["cat"], { stdin: new PassThrough(), timeoutMs: 300 }));
    await assert.rejects(waiting, (error) => isContainerError(error, "TIMEOUT"));
  });

  it("does not take a closed connection for the end of the command", async () => {
    await assert.rejects(runner.exec(exec(["sleep", "20000"], { timeoutMs: 300 })), (error) =>
      isContainerError(error, "TIMEOUT"),
    );
    await assert.rejects(runner.exec(exec(["sleep", "50"])), (error) =>
      isContainerError(error, "BACKEND_UNAVAILABLE"),
    );
  });

  it("reports the status if the daemon refuses", async () => {
    const result = await runner.exec({ ...exec(["true"]), container: "paused" });
    assert.equal(result.exitCode, 409);
  });
});

describe("DockerRunner.follow", () => {
  it("yields whole lines of both streams", async () => {
    const lines = await Array.fromAsync(runner.follow(get("/logs", true)));
    assert.deepEqual(lines.toSorted(), ["error", "one", "two"]);
  });

  it("ends the connection when the loop is left, or on an abort", async () => {
    const leave = async (signal?: AbortSignal): Promise<number> => {
      let pid = 0;
      for await (const line of runner.follow({
        ...get("/logs/open", true),
        ...(signal && { signal }),
      })) {
        pid = Number(line);
        if (signal === undefined) {
          break;
        }
      }
      return pid;
    };
    const pid = await leave();
    await delay(300);
    assert.equal(isAlive(pid), false);
    await assert.rejects(leave(AbortSignal.timeout(500)), { name: "TimeoutError" });
  });

  it("fails if the daemon refuses or goes away", async () => {
    await assert.rejects(
      Array.fromAsync(runner.follow(get("/missing", true))),
      /failed with code 404: No such container: db/,
    );
    await assert.rejects(Array.fromAsync(runner.follow(get("/logs/broken", true))), lost);
  });
});

describe("a process that used the API", () => {
  const script = `
    import { DockerRunner } from ${JSON.stringify(new URL("../../src/backend/docker-runner.ts", import.meta.url).href)};
    const runner = new DockerRunner(${JSON.stringify(DAEMON)}, []);
    const { stdout } = await runner.run({ api: { method: "GET", path: "/pid" } });
    console.log(stdout.toString());
    const api = { method: "GET", path: "/logs/open", multiplexed: true };
    const lines = runner.follow({ api, background: process.argv[1] === "background" });
    console.log((await lines.next()).value);
  `;

  for (const mode of ["background", "killed"]) {
    it(`leaves no connection behind (${mode})`, { timeout: 10_000 }, async (t) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, mode], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      t.after(() => child.kill("SIGKILL"));
      const exited = once(child, "exit");
      let output = "";
      for await (const chunk of child.stdout) {
        output += String(chunk);
        if (mode === "killed" && output.split("\n").length > 2) {
          child.kill("SIGKILL");
        }
      }
      await exited;
      const pids = output.trim().split("\n").map(Number);
      assert.ok(pids.length >= 1 && pids.every((pid) => pid > 0), output);
      await delay(300);
      assert.deepEqual(
        pids.map(isAlive),
        pids.map(() => false),
      );
    });
  }
});
