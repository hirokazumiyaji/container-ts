import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { PassThrough, Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { describe, it } from "node:test";
import { delay } from "../../src/delay.ts";
import { CliError, isContainerError } from "../../src/errors.ts";
import { commandName, ProcessRunner } from "../../src/runner.ts";

/** Node stands in for the backend CLI: `args[0]` is a script. */
const runner = new ProcessRunner(process.execPath, ["-e"]);

describe("ProcessRunner.run", () => {
  it("returns output and exit code", async () => {
    const result = await runner.run({
      args: ["console.log('out'); console.error('err'); process.exitCode = 3"],
    });
    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout.toString(), "out\n");
    assert.equal(result.stderr.toString(), "err\n");
    assert.equal(result.truncated, false);
  });

  it("bounds the output, but lets the command finish", async () => {
    const script = "process.stdout.write('x'.repeat(1e6), () => console.error('done'))";
    const result = await runner.run({ args: [script], maxBytes: 10 });
    assert.equal(result.stdout.toString(), "x".repeat(10));
    assert.equal(result.stderr.toString(), "done\n");
    assert.equal(result.truncated, true);
  });

  it("merges stderr into stdout on request", async () => {
    const script = "console.log('a'); setTimeout(() => console.error('b'), 50)";
    const result = await runner.run({ args: [script], mergeStderr: true });
    assert.equal(result.stdout.toString(), "a\nb\n");
  });

  it("streams stdin and stdout", async () => {
    const sink = new PassThrough();
    const [{ exitCode }, received] = await Promise.all([
      runner
        .run({
          args: ["process.stdin.pipe(process.stdout)"],
          stdin: Readable.from(["a", "b"]),
          stdout: sink,
        })
        .finally(() => sink.end()),
      sink.toArray(),
    ]);
    assert.equal(exitCode, 0);
    assert.equal(Buffer.concat(received as Buffer[]).toString(), "ab");
  });

  it("ignores that a command does not read its input", async () => {
    const result = await runner.run({ args: ["0"], stdin: "x".repeat(1e6) });
    assert.equal(result.exitCode, 0);
  });

  it("does not wait for input that never comes once the command exited", async () => {
    const endless = new Readable({ read: () => {} });
    const result = await runner.run({ args: ["0"], stdin: endless });
    assert.equal(result.exitCode, 0);
  });

  it("reports a broken input stream", async () => {
    const broken = new Readable({
      read(): void {
        this.destroy(new Error("disk failure"));
      },
    });
    await assert.rejects(
      runner.run({ args: ["process.stdin.resume()"], stdin: broken }),
      /disk failure/,
    );
  });

  it("kills a command that exceeds its time budget", async () => {
    const started = performance.now();
    await assert.rejects(
      runner.run({ args: ["setInterval(() => {}, 1000)"], timeoutMs: 200 }),
      (error) => isContainerError(error, "TIMEOUT"),
    );
    assert.ok(performance.now() - started < 5_000);
  });

  it("rejects with the reason of the caller's abort", async () => {
    const reason = new Error("test is over");
    const controller = new AbortController();
    setTimeout(() => controller.abort(reason), 100);
    await assert.rejects(
      runner.run({ args: ["setInterval(() => {}, 1000)"], signal: controller.signal }),
      (error) => error === reason,
    );
  });

  it("reports a missing binary as an unavailable backend", async () => {
    await assert.rejects(new ProcessRunner("/none/docker").run({ args: ["ps"] }), (error) =>
      isContainerError(error, "BACKEND_UNAVAILABLE"),
    );
  });

  it("does not wait for descendants that keep the pipes open", async () => {
    const started = performance.now();
    const script =
      "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], " +
      "{ stdio: 'inherit', detached: true }).unref(); console.log('x')";
    const result = await runner.run({ args: [script] });
    assert.equal(result.stdout.toString(), "x\n");
    assert.ok(performance.now() - started < 6_000);
  });

  it("waits for a slow reader after the command exited", async () => {
    let received = 0;
    const slow = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, done): void {
        received += chunk.length;
        setTimeout(done, 1_200);
      },
    });
    const script = "process.stdout.write('x'.repeat(2e5))";
    const { exitCode } = await runner.run({ args: [script], stdout: slow, timeoutMs: 20_000 });
    slow.end();
    await finished(slow);
    assert.equal(exitCode, 0);
    assert.equal(received, 2e5);
  });

  it("does not wait for a reader that is stuck", async () => {
    let writes = 0;
    const stuck = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done): void {
        writes += 1;
        if (writes === 1) {
          done();
        }
      },
    });
    const script = "process.stdout.write('x'.repeat(2e5))";
    await assert.rejects(runner.run({ args: [script], stdout: stuck, timeoutMs: 2_000 }), (error) =>
      isContainerError(error, "TIMEOUT"),
    );
  });

  it("does not take a killed command for one that failed", async () => {
    await assert.rejects(
      runner.run({ args: ["process.kill(process.pid, 'SIGINT')"] }),
      (error: Error) => {
        assert.ok(!(error instanceof CliError), "the outcome is unknown");
        assert.match(error.message, /was killed by SIGINT$/);
        return isContainerError(error, "CLI_FAILED");
      },
    );
  });
});

describe("ProcessRunner.follow", () => {
  it("yields the lines of both streams", async () => {
    const lines = await Array.fromAsync(
      runner.follow({ args: ["console.log('a\\n\\nb'); console.error('c')"] }),
    );
    assert.deepEqual(lines.toSorted(), ["", "a", "b", "c"]);
  });

  it("fails if the command does", async () => {
    await assert.rejects(
      Array.fromAsync(runner.follow({ args: ["console.error('no logs'); process.exit(1)"] })),
      /no logs/,
    );
  });

  it("does not lose lines to a slow reader", async () => {
    const script = "process.stdout.write('0123456789\\n'.repeat(14_000))";
    let count = 0;
    for await (const line of runner.follow({ args: [script] })) {
      assert.equal(line, "0123456789");
      count += 1;
      if (count === 1) {
        await delay(2_500);
      }
    }
    assert.equal(count, 14_000);
  });

  it("stops the command when the loop is left", async () => {
    const script = "console.log(process.pid); setInterval(() => console.log('x'), 10)";
    let pid = 0;
    for await (const line of runner.follow({ args: [script] })) {
      pid = Number(line);
      break;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });

  it("rejects with the reason of the caller's abort", async () => {
    const reason = new Error("test is over");
    const controller = new AbortController();
    const stream = runner.follow({
      args: ["console.log('x'); setInterval(() => {}, 1000)"],
      signal: controller.signal,
    });
    await stream.next();
    controller.abort(reason);
    await assert.rejects(stream.next(), (error) => error === reason);
  });
});

describe("ProcessRunner.exec", () => {
  it("passes options as flags, and variables by file", async () => {
    const shell = new ProcessRunner("/bin/sh", ["-c", 'echo "$0" "$@"; cat "$3"']);
    const { stdout } = await shell.exec({
      container: "db",
      command: ["ls", "-la"],
      env: { TOKEN: "hunter2" },
      user: "app",
      workDir: "/srv",
      stdin: "",
    });
    assert.match(
      stdout.toString(),
      /^exec --interactive --env-file \S+ --user app --workdir \/srv db ls -la\nTOKEN=hunter2\n$/,
    );
  });
});

describe("commandName", () => {
  it("names the command without its operands", () => {
    const api = { method: "GET", path: "/containers/db/logs?tail=1" } as const;
    assert.equal(commandName("docker", { api }), "docker API GET /containers/db/logs");
    assert.equal(commandName("/usr/bin/docker", { args: ["run", "--name", "x"] }), "docker run");
    assert.equal(
      commandName("docker", { args: ["image", "inspect", "x"] }),
      "docker image inspect",
    );
  });
});

describe("a followed command", () => {
  it("ends with this process, however that ends", async () => {
    // The owner prints the pid of the command it follows, and is killed.
    const owner = `
      import { ProcessRunner } from ${JSON.stringify(new URL("../../src/runner.ts", import.meta.url).href)};
      const script = "console.log(process.pid); setInterval(() => {}, 1000)";
      for await (const line of new ProcessRunner(process.execPath, ["-e"]).follow({ args: [script] })) {
        process.stdout.write(line, () => process.kill(process.pid, "SIGKILL"));
      }`;
    const { stdout } = spawnSync(process.execPath, ["--input-type=module", "-e", owner]);
    const pid = Number(stdout.toString());
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
});
