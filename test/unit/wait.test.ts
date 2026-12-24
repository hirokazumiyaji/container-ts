import assert from "node:assert/strict";
import { createServer as createHttpServer, type RequestListener } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { describe, it, type TestContext } from "node:test";
import type { ContainerInfo, ContainerState } from "../../src/backend/dialect.ts";
import { Endpoint, type ExecResult } from "../../src/container.ts";
import { ContainerError, type ErrorCode, isContainerError } from "../../src/errors.ts";
import {
  forAll,
  forAny,
  forExec,
  forExit,
  forExposedPort,
  forFunc,
  forHealthcheck,
  forHttp,
  forListeningPort,
  forLog,
  type WaitStrategy,
  type WaitTarget,
} from "../../src/wait/index.ts";
import { createRedactor } from "../../src/redact.ts";
import { findListener } from "../../src/wait/port.ts";

const HEADER = "  sl  local_address rem_address   st";
const LISTENING_6379 = `${HEADER}\n   0: 00000000:18EB 00000000:0000 0A 00000000:00000000`;

class FakeTarget implements WaitTarget {
  readonly name = "db";
  backend: WaitTarget["backend"] = "docker";
  info: Partial<ContainerInfo> = { state: "running" };
  address = new Endpoint("127.0.0.1", 1);
  /** One entry per opened log stream. */
  logStreams: (string[] | Error)[] = [];
  onExec: () => Partial<ExecResult> = () => ({ stdout: LISTENING_6379 });
  execs = 0;
  redact = createRedactor(["hunter2"]);

  endpoint = (): Promise<Endpoint> => Promise.resolve(this.address);
  inspect = (): Promise<ContainerInfo> =>
    Promise.resolve({
      ports: [{ containerPort: 6379, protocol: "tcp", hostIp: "", hostPort: this.address.port }],
      ...this.info,
    } as ContainerInfo);
  exec = (): Promise<ExecResult> => {
    this.execs += 1;
    return Promise.resolve({
      exitCode: 0,
      stdout: "",
      stderr: "",
      truncated: false,
      ...this.onExec(),
    });
  };

  async *followLogs(): AsyncGenerator<string, void, undefined> {
    const stream = this.logStreams.shift() ?? [];
    if (stream instanceof Error) {
      throw stream;
    }
    yield* stream;
  }
}

const NEVER = new AbortController().signal;
const FAST = { timeoutMs: 300, intervalMs: 5 };
const wait = (strategy: WaitStrategy, target: WaitTarget): Promise<void> =>
  strategy.waitUntilReady(target, NEVER);
const hasCode = (code: ErrorCode) => (error: unknown) => isContainerError(error, code);

async function serveHttp(t: TestContext, handler: RequestListener): Promise<Endpoint> {
  const server = createHttpServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => server.close());
  return new Endpoint("127.0.0.1", (server.address() as AddressInfo).port);
}

async function listen(t: TestContext): Promise<Endpoint> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => server.close());
  return new Endpoint("127.0.0.1", (server.address() as AddressInfo).port);
}

describe("every polling strategy", () => {
  it("fails right away when the container stopped", async () => {
    const target = new FakeTarget();
    target.info = { state: "stopped", exitCode: 1 };
    await assert.rejects(
      wait(
        forFunc(() => false),
        target,
      ),
      (error: Error) => {
        assert.match(error.message, /the container is stopped with exit code 1/);
        return isContainerError(error, "WAIT_FAILED");
      },
    );
  });

  it("times out with the last error", async () => {
    const check = (): boolean => {
      throw new Error("connection refused");
    };
    await assert.rejects(wait(forFunc(check, FAST), new FakeTarget()), (error: Error) => {
      assert.match(error.message, /not ready within 300ms; last error: connection refused/);
      return isContainerError(error, "TIMEOUT");
    });
  });

  it("gives up on errors that waiting cannot fix", async () => {
    let calls = 0;
    const check = (): boolean => {
      calls += 1;
      throw new ContainerError("PORT_NOT_EXPOSED", "still starting");
    };
    await assert.rejects(wait(forFunc(check, FAST), new FakeTarget()), hasCode("TIMEOUT"));
    assert.ok(calls > 1, "a port may be published late");
    const gone = (): boolean => {
      throw new ContainerError("CONTAINER_NOT_FOUND", "gone");
    };
    await assert.rejects(
      wait(forFunc(gone, FAST), new FakeTarget()),
      hasCode("CONTAINER_NOT_FOUND"),
    );
  });

  it("rejects with the reason of an abort", async () => {
    const reason = new Error("test is over");
    const controller = new AbortController();
    const waiting = forFunc(() => false).waitUntilReady(new FakeTarget(), controller.signal);
    controller.abort(reason);
    await assert.rejects(waiting, (error) => error === reason);
  });

  it("does not wait for a check that hangs", async () => {
    const hangs = (): Promise<boolean> => new Promise(() => {});
    // Something else has to keep the process alive, like a client's socket.
    const alive = setInterval(() => {}, 1_000);
    try {
      await assert.rejects(wait(forFunc(hangs, FAST), new FakeTarget()), hasCode("TIMEOUT"));
      const reason = new Error("test is over");
      const controller = new AbortController();
      const waiting = forFunc(hangs).waitUntilReady(new FakeTarget(), controller.signal);
      setTimeout(() => controller.abort(reason), 50);
      await assert.rejects(waiting, (error) => error === reason);
    } finally {
      clearInterval(alive);
    }
  });

  it("rejects invalid limits", () => {
    assert.throws(() => forFunc(() => true, { timeoutMs: 0 }), hasCode("INVALID_CONFIG"));
    assert.throws(() => forLog("x", { intervalMs: Number.NaN }), hasCode("INVALID_CONFIG"));
    assert.throws(() => forHttp("/", { requestTimeoutMs: -1 }), hasCode("INVALID_CONFIG"));
  });
});

describe("forLog", () => {
  it("counts matching lines", async () => {
    const target = new FakeTarget();
    target.logStreams = [["ready 1", "noise", "ready 2"]];
    await wait(forLog("ready", { occurrences: 2, ...FAST }), target);
    target.logStreams = [["ready 1"], ["ready 1", "ready 2"]];
    await wait(forLog(/^ready \d$/g, { occurrences: 2, ...FAST }), target);
  });

  it("does not count a replayed line twice", async () => {
    const target = new FakeTarget();
    target.logStreams = Array.from({ length: 20 }, () => ["ready"]);
    await assert.rejects(
      wait(forLog("ready", { ...FAST, timeoutMs: 100, occurrences: 2 }), target),
      hasCode("TIMEOUT"),
    );
  });

  it("reopens a stream that failed, unless the container stopped", async () => {
    const target = new FakeTarget();
    const failures = (["CLI_FAILED", "CONTAINER_NOT_FOUND"] as const).map(
      (code) => new ContainerError(code, "not yet"),
    );
    target.logStreams = [...failures, ["ready"]];
    await wait(forLog("ready", FAST), target);
    target.logStreams = [["crashed"]];
    target.info = { state: "stopped" };
    await assert.rejects(wait(forLog("ready", FAST), target), hasCode("WAIT_FAILED"));
  });

  it("rejects patterns that can never match", () => {
    assert.throws(() => forLog(""), hasCode("INVALID_CONFIG"));
    assert.throws(() => forLog("a\nb"), hasCode("INVALID_CONFIG"));
    assert.throws(() => forLog("a", { occurrences: 0 }), hasCode("INVALID_CONFIG"));
  });
});

describe("forListeningPort", () => {
  it("does not trust a port proxy that accepts connections early", async (t) => {
    const target = new FakeTarget();
    target.address = await listen(t);
    let attempts = 0;
    target.onExec = () => {
      attempts += 1;
      return { stdout: attempts < 3 ? HEADER : LISTENING_6379 };
    };
    await wait(forListeningPort(6379, FAST), target);
    assert.equal(attempts, 3);
    await wait(forExposedPort(FAST), target);
  });

  it("settles for the connection if the image has no `cat`", async (t) => {
    const target = new FakeTarget();
    target.address = await listen(t);
    target.onExec = () => ({ exitCode: 127, stderr: "cat: not found" });
    await wait(forListeningPort(6379, FAST), target);
  });

  it("only connects on Apple Container, or if told so", async (t) => {
    const target = new FakeTarget();
    target.address = await listen(t);
    await wait(forListeningPort(6379, { ...FAST, hostOnly: true }), target);
    target.backend = "apple";
    await wait(forListeningPort(6379, FAST), target);
    assert.equal(target.execs, 0);
  });

  it("times out if nothing listens", async () => {
    await assert.rejects(wait(forListeningPort(6379, FAST), new FakeTarget()), /ECONNREFUSED/);
  });

  it("tells why a port that accepts connections is not ready", async (t) => {
    const target = new FakeTarget();
    target.address = await listen(t);
    target.onExec = () => ({ stdout: HEADER });
    await assert.rejects(
      wait(forListeningPort(6379, FAST), target),
      /last error: nothing listens on port 6379 inside the container$/,
    );
    target.onExec = () => ({ stdout: LISTENING_6379.replace("00000000:18EB", "0100007F:18EB") });
    await assert.rejects(
      wait(forListeningPort(6379, FAST), target),
      /port 6379 is only bound to the loopback address/,
    );
  });

  it("does not confuse the first TCP port with a UDP port of the same number", async (t) => {
    const target = new FakeTarget();
    target.address = await listen(t);
    const binding = { hostIp: "127.0.0.1", hostPort: target.address.port };
    target.info = {
      state: "running",
      ports: [
        { containerPort: 53, protocol: "udp", ...binding },
        { containerPort: 6379, protocol: "tcp", ...binding },
      ],
    };
    await wait(forExposedPort(FAST), target);
  });

  it("rejects a port that is not declared before anything is created", () => {
    const declared = ["53/udp", "6379/tcp"];
    for (const strategy of [
      forListeningPort(6379),
      forListeningPort("6379/tcp"),
      forExposedPort(),
      forHttp("/"),
      forHttp("/", { port: 6379 }),
      forAll([forListeningPort(6379)]),
    ]) {
      strategy.validate!("docker", declared);
      assert.throws(() => strategy.validate!("docker", ["53/udp"]), hasCode("INVALID_CONFIG"));
    }
    assert.throws(() => forListeningPort(53).validate!("docker", declared), /not listed/);
  });

  it("rejects UDP", () => {
    assert.throws(() => forListeningPort("53/udp"), hasCode("INVALID_CONFIG"));
  });
});

describe("findListener", () => {
  const row = (address: string, state = "0A"): string =>
    `${HEADER}\n   0: ${address} 00000000:0000 ${state} 00000000:00000000`;

  it("finds listeners that are reachable from outside", () => {
    for (const address of [
      "00000000",
      "020011AC",
      "00000000000000000000000000000000",
      "0000000000000000FFFF0000020011AC",
    ]) {
      assert.equal(findListener(row(`${address}:18EB`), 6379), "reachable", address);
    }
    const both = `${row("0100007F:18EB")}\n   1: 020011AC:18EB 00000000:0000 0A`;
    assert.equal(findListener(both, 6379), "reachable");
  });

  it("ignores other ports and other states", () => {
    assert.equal(findListener(row("00000000:18EB"), 80), "none");
    assert.equal(findListener(row("00000000:18EB", "01"), 6379), "none");
  });

  it("recognizes loopback listeners", () => {
    for (const address of [
      "0100007F",
      "00000000000000000000000001000000",
      "0000000000000000FFFF00000100007F",
    ]) {
      assert.equal(findListener(row(`${address}:18EB`), 6379), "loopback", address);
    }
  });

  it("cannot tell without a table", () => {
    assert.equal(findListener("", 6379), "unknown");
  });
});

describe("forHttp", () => {
  it("waits for an acceptable status and body", async (t) => {
    const statuses = [503, 302, 200, 200];
    const target = new FakeTarget();
    target.address = await serveHttp(t, (_request, response) => {
      response.statusCode = statuses.shift()!;
      response.end(statuses.length === 0 ? "ok" : "starting");
    });
    await wait(forHttp("/health", { ...FAST, response: (body) => body === "ok" }), target);
    assert.equal(statuses.length, 0);
  });

  it("sends method, headers, and body", async (t) => {
    const target = new FakeTarget();
    target.address = await serveHttp(t, (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { method, url, headers } = request;
        const body = Buffer.concat(chunks).toString();
        const ok = method === "POST" && url === "/q?a=1" && headers["x-a"] === "b" && body === "hi";
        response.writeHead(ok ? 204 : 400).end();
      });
    });
    const options = { method: "POST", headers: { "X-A": "b" }, body: "hi", status: 204 };
    await wait(forHttp("/q?a=1", { ...FAST, ...options }), target);
  });

  it("limits a single request and the body it reads", async (t) => {
    const target = new FakeTarget();
    let requests = 0;
    target.address = await serveHttp(t, (_request, response) => {
      requests += 1;
      if (requests > 1) {
        response.write("x".repeat(100_000));
      }
    });
    let length = 0;
    const response = (body: string): boolean => {
      length = body.length;
      return true;
    };
    await wait(forHttp("/", { timeoutMs: 2_000, requestTimeoutMs: 50, response }), target);
    assert.equal(length, 64 * 1024);
  });

  it("rejects a path that is not absolute", () => {
    assert.throws(() => forHttp("health"), hasCode("INVALID_CONFIG"));
  });
});

describe("forExec", () => {
  it("waits for exit code and output", async () => {
    const target = new FakeTarget();
    const results = [{ exitCode: 1 }, { stdout: "starting" }, { stdout: "accepting connections" }];
    target.onExec = () => results.shift()!;
    await wait(forExec(["pg_isready"], { ...FAST, output: /accepting/g }), target);
    assert.equal(results.length, 0);
  });

  it("reports what the command printed, but no secrets", async () => {
    const target = new FakeTarget();
    target.onExec = () => ({ exitCode: 2, stderr: "no response for hunter2:t0ken" });
    await assert.rejects(
      wait(forExec(["pg_isready"], { ...FAST, env: { TOKEN: "t0ken" } }), target),
      /exit code 2: no response for \[REDACTED\]:\[REDACTED\]$/,
    );
  });
});

describe("forExit", () => {
  const stopped = (exitCode?: number): Partial<ContainerInfo> => ({
    state: "stopped",
    ...(exitCode !== undefined && { exitCode }),
  });

  it("judges the exit code", async () => {
    const target = new FakeTarget();
    target.info = stopped(0);
    await wait(forExit(FAST), target);
    target.info = stopped(3);
    await wait(forExit({ ...FAST, exitCode: 3 }), target);
    await assert.rejects(wait(forExit(FAST), target), /db exited with code 3/);
  });

  it("does not take a missing exit code for success", async () => {
    const target = new FakeTarget();
    target.info = stopped();
    await assert.rejects(wait(forExit(FAST), target), hasCode("EXIT_CODE_UNAVAILABLE"));
    await wait(forExit({ ...FAST, exitCode: "any" }), target);
  });

  it("times out while the container runs", async () => {
    await assert.rejects(wait(forExit(FAST), new FakeTarget()), hasCode("TIMEOUT"));
  });
});

describe("forHealthcheck", () => {
  it("waits until the container is healthy", async () => {
    const target = new FakeTarget();
    target.info = { state: "running", health: "starting" };
    setTimeout(() => {
      target.info = { state: "running", health: "healthy" };
    }, 50);
    await wait(forHealthcheck(FAST), target);
  });

  it("fails if it turns unhealthy, or cannot turn healthy", async () => {
    const target = new FakeTarget();
    target.info = { state: "running", health: "unhealthy" };
    await assert.rejects(wait(forHealthcheck(FAST), target), hasCode("WAIT_FAILED"));
    target.info = { state: "running" };
    await assert.rejects(wait(forHealthcheck(FAST), target), hasCode("INVALID_CONFIG"));
    assert.throws(() => forHealthcheck().validate!("apple", []), hasCode("UNSUPPORTED_CAPABILITY"));
  });
});

describe("compositions", () => {
  const after = (ms: number, state?: ContainerState): WaitStrategy =>
    forFunc(
      async (_target, signal) => {
        await new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
        signal.throwIfAborted();
        if (state !== undefined) {
          throw new ContainerError("WAIT_FAILED", state);
        }
        return true;
      },
      { timeoutMs: 1_000 },
    );

  it("forAll needs every strategy", async () => {
    await wait(forAll([after(1), after(5)]), new FakeTarget());
    await assert.rejects(
      wait(forAll([after(500), after(1, "stopped")]), new FakeTarget()),
      /stopped/,
    );
  });

  it("forAny needs one strategy, and reports all if none succeeds", async () => {
    await wait(forAny([after(1, "stopped"), after(5)]), new FakeTarget());
    await assert.rejects(
      wait(forAny([after(1, "stopped"), after(5, "paused")]), new FakeTarget()),
      /forAny\(\): stopped; paused/,
    );
  });

  it("limit the whole wait", async () => {
    const strategy = forAll([forFunc(() => false)], { timeoutMs: 50 });
    await assert.rejects(wait(strategy, new FakeTarget()), /forAll\(\): not ready within 50ms/);
  });

  it("pass on validation, and reject what cannot be combined", () => {
    const nested = forAll([forAny([forHealthcheck()])]);
    assert.throws(() => nested.validate!("apple", []), hasCode("UNSUPPORTED_CAPABILITY"));
    assert.throws(() => forAll([]), hasCode("INVALID_CONFIG"));
    assert.throws(() => forAny([forExit()]), hasCode("INVALID_CONFIG"));
  });
});
