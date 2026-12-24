import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { connect as dial } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { inspect as inspectValue } from "node:util";
import { connect, resolveTarget } from "../../src/backend/connect.ts";
import { Client } from "../../src/client.ts";
import { delay } from "../../src/delay.ts";
import { cleanup, type ErrorCode, isContainerError, StartupError } from "../../src/index.ts";
import {
  forAll,
  forExec,
  forExit,
  forFunc,
  forHttp,
  forListeningPort,
  forLog,
} from "../../src/wait/index.ts";
import { ALPINE, availableBackends, NGINX, REDIS } from "../support/backends.ts";

const hasCode = (code: ErrorCode) => (error: unknown) => isContainerError(error, code);
const uniqueName = (): string => `containerts-it-${randomBytes(4).toString("hex")}`;
const sleeping = { command: ["sleep", "300"] };

for (const backend of await availableBackends()) {
  describe(`${backend} lifecycle`, { concurrency: 4, timeout: 300_000 }, () => {
    const client = new Client({ backend });

    it("runs Redis until it is ready, and talks to it", async (t) => {
      const redis = cleanup(
        t,
        await client.run(REDIS, {
          exposedPorts: [6379],
          waitFor: forAll([
            forListeningPort(6379),
            forLog("Ready to accept connections"),
            forExec(["redis-cli", "ping"], { output: "PONG" }),
          ]),
        }),
      );
      const { host, port } = await redis.endpoint(6379);
      const socket = dial(port, host);
      socket.write("PING\r\n");
      const [reply] = (await once(socket, "data")) as [Buffer];
      socket.destroy();
      assert.equal(reply.toString(), "+PONG\r\n");
    });

    it("serves copied files over HTTP", async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "html-"));
      t.after(() => rm(directory, { recursive: true }));
      await mkdir(join(directory, "sub"));
      await writeFile(join(directory, "sub", "page.html"), "nested");
      await symlink(join(directory, "sub", "page.html"), join(directory, "link"));
      const root = "/usr/share/nginx/html";
      const nginx = cleanup(
        t,
        await client.run(NGINX, {
          exposedPorts: [80],
          files: [
            { content: "hello", target: `${root}/hello.txt`, mode: 0o644 },
            { source: join(directory, "sub"), target: `${root}/sub` },
            { source: join(directory, "link"), target: `${root}/linked.txt` },
          ],
          waitFor: forHttp("/hello.txt", { response: (body) => body === "hello" }),
        }),
      );
      const page = await fetch(`http://${String(await nginx.endpoint())}/sub/page.html`);
      assert.equal(await page.text(), "nested");
      const { stdout } = await nginx.exec(["cat", `${root}/linked.txt`]);
      assert.equal(stdout, "nested");
    });

    it("applies options inside the container", async (t) => {
      const container = cleanup(
        t,
        await client.run(ALPINE, {
          ...sleeping,
          env: { QUOTED: ` "a" 'b' $HOME #c `, EMPTY: "", UNICODE: "日本語" },
          labels: { "com.example.team": "a b,c" },
          mounts: [{ type: "tmpfs", target: "/scratch" }],
          ulimits: { nofile: { soft: 1_000, hard: 2_000 } },
          readOnlyRootFs: true,
          init: true,
          workDir: "/scratch",
          memory: "256M",
          cpus: 1,
        }),
      );
      const script =
        'printf "[%s][%s][%s]" "$QUOTED" "$EMPTY" "$UNICODE"; pwd; ulimit -n; ' +
        "touch /scratch/ok && echo tmpfs; touch /not-ok 2>/dev/null || echo read-only";
      const { stdout } = await container.exec(["sh", "-c", script]);
      assert.equal(stdout, `[ "a" 'b' $HOME #c ][][日本語]/scratch\n1000\ntmpfs\nread-only\n`);
      const { labels } = await container.inspect();
      assert.equal(labels["com.example.team"], "a b,c");
    });

    it("executes commands with input, variables, user, and directory", async (t) => {
      const container = cleanup(t, await client.run(ALPINE, sleeping));
      const result = await container.exec(
        ["sh", "-c", 'cat; echo "$TOKEN $(id -un) $(pwd)"; echo oops >&2; exit 7'],
        { stdin: "input\n", env: { TOKEN: "t0ken" }, user: "nobody", workDir: "/tmp" },
      );
      assert.equal(result.exitCode, 7);
      assert.equal(result.stdout, "input\nt0ken nobody /tmp\n");
      assert.match(result.stderr, /oops/);
      const quoting = 'echo "Cannot connect to the Docker daemon" >&2; exit 1';
      assert.equal((await container.exec(["sh", "-c", quoting])).exitCode, 1);
      await assert.rejects(container.exec(["sleep", "20"], { timeoutMs: 500 }), hasCode("TIMEOUT"));
    });

    it("stops, restarts, and starts again", async (t) => {
      const container = cleanup(
        t,
        await client.run(REDIS, { exposedPorts: [6379], waitFor: forListeningPort(6379) }),
      );
      await container.restart({ graceMs: 1_000 });
      await forListeningPort(6379).waitUntilReady(container, AbortSignal.timeout(30_000));
      await container.stop({ graceMs: 1_000 });
      assert.equal((await container.inspect()).state, "stopped");
      await assert.rejects(container.exec(["true"]), hasCode("CONTAINER_NOT_RUNNING"));
      await container.stop();
      await container.start();
      await forListeningPort(6379).waitUntilReady(container, AbortSignal.timeout(30_000));
      await container.kill();
      await container.terminate();
      await container.terminate();
      await assert.rejects(container.inspect(), hasCode("CONTAINER_NOT_FOUND"));
    });

    it("streams logs", async (t) => {
      const lines: string[] = [];
      const script = "for i in 1 2 3; do echo line $i; sleep 0.2; done; sleep 300";
      const container = cleanup(
        t,
        await client.run(ALPINE, {
          command: ["sh", "-c", script],
          onLog: (line) => lines.push(line),
          waitFor: forLog(/^line \d$/, { occurrences: 3 }),
        }),
      );
      assert.equal((await container.logs()).output, "line 1\nline 2\nline 3\n");
      assert.equal((await container.logs({ tail: 1 })).output, "line 3\n");
      const followed: string[] = [];
      for await (const line of container.followLogs()) {
        followed.push(line);
        if (followed.length === 3) {
          break;
        }
      }
      assert.deepEqual(followed, ["line 1", "line 2", "line 3"]);
      assert.deepEqual(lines, followed);
    });

    it("rolls back what does not become ready, with its logs", async () => {
      const name = uniqueName();
      const running = client.run(ALPINE, {
        name,
        env: { PASSWORD: "hunter2" },
        command: ["sh", "-c", 'echo "cannot open database with $PASSWORD"; exit 1'],
        waitFor: forLog("ready"),
      });
      await assert.rejects(running, (error) => {
        assert.ok(error instanceof StartupError);
        assert.match(error.message, /stopped/);
        assert.match(error.logs, /cannot open database/);
        assert.doesNotMatch(inspectValue(error, { depth: 9 }), /hunter2/);
        return true;
      });
      assert.equal(await inspect(backend, name), undefined);
    });

    it("rolls back when aborted", async () => {
      const name = uniqueName();
      const signal = AbortSignal.timeout(2_000);
      const waitFor = forFunc(() => false);
      await assert.rejects(client.run(ALPINE, { ...sleeping, name, signal, waitFor }), (error) => {
        assert.equal(error, signal.reason);
        return true;
      });
      assert.equal(await inspect(backend, name), undefined);
    });

    it("classifies failures", async (t) => {
      const container = cleanup(t, await client.run(ALPINE, sleeping));
      const { name } = container;
      await assert.rejects(client.run(ALPINE, { ...sleeping, name }), hasCode("NAME_CONFLICT"));
      assert.equal((await container.inspect()).state, "running");
      const network = "containerts-no-such-network";
      await assert.rejects(client.run(ALPINE, { network }), hasCode("NETWORK_NOT_FOUND"));
      await assert.rejects(client.run(`${ALPINE}-no-such-tag`), hasCode("IMAGE_NOT_FOUND"));
    });

    it("waits for a one-shot container", async (t) => {
      // Apple Container 1.8.0 does not report exit codes.
      const exitCode = backend === "docker" ? 0 : "any";
      const container = await client.run(ALPINE, {
        command: ["true"],
        waitFor: forExit({ exitCode }),
      });
      cleanup(t, container);
      assert.equal((await container.inspect()).state, "stopped");
    });

    it("shares one container between concurrent callers and replaces a stopped one", async (t) => {
      const group = uniqueName();
      const options = { ...sleeping, name: group, reuse: { group } };
      t.after(() => client.pruneReuseGroup(group));
      const all = await Promise.all(Array.from({ length: 4 }, () => client.run(ALPINE, options)));
      const [first] = all;
      const { labels } = await first!.inspect();
      for (const container of all) {
        assert.deepEqual((await container.inspect()).labels, labels);
      }
      await first!.stop({ graceMs: 0 });
      const replacement = await client.run(ALPINE, options);
      assert.equal((await replacement.inspect()).state, "running");
      await assert.rejects(first!.inspect(), hasCode("CONTAINER_NOT_FOUND"));
      await assert.rejects(
        client.run(ALPINE, { ...options, env: { A: "1" } }),
        hasCode("REUSE_MISMATCH"),
      );
      assert.deepEqual(await client.pruneReuseGroup(group), [group]);
    });

    for (const when of ["after-create", "during-create", "by-interrupt"]) {
      it(`leaves nothing behind when it is killed ${when}`, async () => {
        const name = uniqueName();
        const script = fileURLToPath(new URL("../support/sigkill-owner.ts", import.meta.url));
        const owner = spawn(process.execPath, [script, backend, name, when], {
          stdio: "inherit",
          detached: true,
        });
        const [, signal] = (await once(owner, "exit")) as [null, string];
        assert.equal(signal, when === "by-interrupt" ? "SIGINT" : "SIGKILL");
        // Give an orphaned create the time to finish, then expect no trace.
        await delay(3_000);
        const deadline = Date.now() + 30_000;
        while ((await inspect(backend, name)) !== undefined) {
          assert.ok(Date.now() < deadline, "the reaper removes the container");
          await delay(200);
        }
      });
    }
  });
}

async function inspect(backend: "apple" | "docker", name: string): Promise<unknown> {
  return connect(await resolveTarget({ backend })).inspect(name);
}
