import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { AppleDialect } from "../../src/backend/apple.ts";
import type { Dialect } from "../../src/backend/dialect.ts";
import { DockerDialect } from "../../src/backend/docker.ts";
import { isContainerError } from "../../src/errors.ts";
import type { RunOptions } from "../../src/options.ts";
import { parseSpec } from "../../src/spec.ts";

const docker = new DockerDialect();
const apple = new AppleDialect();

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
}

function runArgs(dialect: Dialect, options: RunOptions): string {
  const { create } = parseSpec("redis:7", options, undefined);
  return dialect.runArgs(create, { name: "db", labels: { l: "1" }, envFile: "/env" }).join(" ");
}

function rejects(
  dialect: Dialect,
  options: RunOptions,
  code: "INVALID_CONFIG" | "UNSUPPORTED_CAPABILITY",
): void {
  assert.throws(
    () => dialect.check(parseSpec("redis:7", options, undefined)),
    (error) => isContainerError(error, code),
    JSON.stringify(options),
  );
}

const common: RunOptions = {
  command: ["redis-server", "--save", ""],
  entrypoint: "/entry",
  mounts: [
    { type: "bind", source: "/host", target: "/data", readOnly: true },
    { type: "tmpfs", target: "/tmp" },
  ],
  cpus: 2,
  memory: "512M",
  shmSize: "64M",
  capAdd: ["NET_ADMIN"],
  capDrop: ["ALL"],
  ulimits: { nofile: { soft: 1024, hard: 2048 }, core: { soft: -1 } },
  readOnlyRootFs: true,
  init: true,
  dns: ["1.1.1.1"],
  user: "1000:1000",
  workDir: "/app",
  network: "net",
  platform: "linux/arm64",
};

const COMMON_FLAGS =
  "--name db --label l=1 --env-file /env " +
  "--mount type=bind,source=/host,target=/data,readonly --mount type=tmpfs,target=/tmp " +
  "--cpus 2 --memory 512M --shm-size 64M --cap-add NET_ADMIN --cap-drop ALL " +
  "--ulimit nofile=1024:2048 --ulimit core=-1:-1 --read-only --init --dns 1.1.1.1 " +
  "--user 1000:1000 --workdir /app --network net --platform linux/arm64 --entrypoint /entry";

describe("DockerDialect", () => {
  it("builds a run command", () => {
    assert.equal(
      runArgs(docker, {
        ...common,
        exposedPorts: [6379, 80],
        publishedPorts: ["127.0.0.1:18080:80", "[::1]:53:53/udp"],
        privileged: true,
        stopSignal: "SIGINT",
        hostname: "db",
        extraHosts: { "api.test": "host-gateway" },
        networkAliases: ["cache"],
      }),
      `run --detach --pull never ${COMMON_FLAGS} --publish 127.0.0.1::6379/tcp ` +
        "--publish 127.0.0.1:18080:80/tcp --publish [::1]:53:53/udp --privileged " +
        "--stop-signal SIGINT --hostname db --add-host api.test:host-gateway " +
        "--network-alias cache redis:7 redis-server --save ",
    );
  });

  it("publishes to all addresses of a remote daemon", () => {
    const ports = { exposedPorts: [6379], publishedPorts: ["8080:80"] };
    const args = runArgs(new DockerDialect("ci.example"), ports);
    assert.match(args, /--publish 0\.0\.0\.0::6379\/tcp --publish 0\.0\.0\.0:8080:80\/tcp/);
  });

  it("does not offer a port to the network unless told to", () => {
    for (const dialect of [docker, apple]) {
      const publishedPorts = ["8080:80", "0.0.0.0:8443:443"];
      const publish = runArgs(dialect, { publishedPorts }).match(/--publish \S+/g);
      assert.deepEqual(publish, [
        "--publish 127.0.0.1:8080:80/tcp",
        "--publish 0.0.0.0:8443:443/tcp",
      ]);
    }
  });

  it("parses recorded output of Docker 29.10.2", () => {
    assert.deepEqual(docker.parseInspect(fixture("docker-29.10.2-inspect.json")), {
      id: "94c95d06eed2bf44664d2c571f32de87d2dac87dc08d87a53aa8855e8b75fd0d",
      name: "cts-fx-1",
      image: "public.ecr.aws/docker/library/alpine:3.20",
      imageId: "sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
      state: "running",
      createdAt: new Date("2026-12-23T15:20:43.489Z"),
      labels: { "com.example.a": "b" },
      ports: [{ containerPort: 80, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 49623 }],
      networks: [{ name: "bridge", ipAddress: "172.17.0.2" }],
    });
  });

  it("asks the API for what is needed often", () => {
    const get = (path: string): object => ({ api: { method: "GET", path } });
    assert.deepEqual(docker.inspect("db"), get("/containers/db/json"));
    assert.deepEqual(docker.imageInspect("redis:7", undefined), get("/images/redis:7/json"));
    assert.deepEqual(docker.remove("db", true), {
      api: { method: "DELETE", path: "/containers/db?v=true&force=true" },
    });
    const since = new Date(1_500);
    assert.deepEqual(docker.logs("db", { since, tail: 5, timestamps: true }, false), {
      api: {
        method: "GET",
        path: "/containers/db/logs?stdout=true&stderr=true&follow=false&timestamps=true&tail=5&since=1.5",
        multiplexed: true,
      },
    });
  });

  it("rejects what the daemon would silently ignore or misplace", () => {
    rejects(docker, { network: "host", exposedPorts: [80] }, "INVALID_CONFIG");
    rejects(docker, { networkAliases: ["db"] }, "INVALID_CONFIG");
    const remote = new DockerDialect("ci.example");
    const mounts = [{ type: "bind", source: "/a", target: "/a" }] as const;
    rejects(remote, { mounts }, "UNSUPPORTED_CAPABILITY");
    rejects(remote, { publishedPorts: ["127.0.0.1:80:80"] }, "UNSUPPORTED_CAPABILITY");
  });
});

describe("AppleDialect", () => {
  it("builds a run command", () => {
    assert.equal(
      runArgs(apple, {
        ...common,
        exposedPorts: [6379],
        publishedPorts: ["127.0.0.1:18080:80", "[::1]:53:53/udp"],
      }),
      `run --detach --progress none ${COMMON_FLAGS} --publish 127.0.0.1:18080:80/tcp ` +
        "--publish [::1]:53:53/udp redis:7 redis-server --save ",
    );
  });

  it("parses recorded output of Apple Container 1.8.0", () => {
    assert.deepEqual(apple.parseInspect(fixture("apple-1.8.0-inspect.json")), {
      id: "cts-fx-1",
      name: "cts-fx-1",
      image: "public.ecr.aws/docker/library/alpine:3.20",
      imageId: "sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
      state: "running",
      createdAt: new Date("2026-12-23T15:20:32Z"),
      labels: { "com.example.a": "b" },
      ports: [{ containerPort: 80, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 18099 }],
      networks: [{ name: "default", ipAddress: "192.168.64.2" }],
    });
    const stopped = apple.parseInspect(fixture("apple-1.8.0-inspect-stopped.json"));
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.exitCode, undefined);
    const created = apple.parseInspect(fixture("apple-1.8.0-inspect-created.json"));
    assert.equal(created.state, "created", "created, but not started yet");
  });

  for (const version of ["1.2.2", "1.3.0"]) {
    it(`parses container-go's sample of Apple Container ${version}`, () => {
      const info = apple.parseInspect(fixture(`apple-${version}-inspect.json`));
      assert.equal(info.state, "running");
      assert.match(info.imageId, /^sha256:/);
      assert.match(info.networks[0]!.ipAddress, /^[0-9.]+$/);
    });
  }

  it("rejects what `container run` cannot do", () => {
    const options: RunOptions[] = [
      { pull: "never" },
      { privileged: true },
      { hostname: "db" },
      { stopSignal: "SIGINT" },
      { extraHosts: { a: "1.1.1.1" } },
      { networkAliases: ["db"] },
      { cpus: 0.5 },
      { labels: { query: "a=b" } },
      { publishedPorts: ["127.0.0.1::80"] },
    ];
    for (const option of options) {
      rejects(apple, option, "UNSUPPORTED_CAPABILITY");
    }
    rejects(apple, { name: "a" }, "INVALID_CONFIG");
  });

  it("pulls one platform only, which is not the CLI's default", () => {
    const pull = "image pull --progress none";
    assert.equal(
      apple.pullArgs("redis:7", undefined).join(" "),
      `${pull} --os linux --arch arm64 redis:7`,
    );
    assert.equal(
      apple.pullArgs("redis:7", "linux/amd64").join(" "),
      `${pull} --platform linux/amd64 redis:7`,
    );
  });

  it("rejects log options the CLI does not have", () => {
    assert.throws(() => apple.logs("db", { since: new Date() }, false), /neither since/);
    assert.deepEqual(apple.logs("db", { tail: 5 }, true), {
      args: ["logs", "--follow", "-n", "5", "db"],
    });
  });
});

describe("classify", () => {
  type Sample = {
    command: string;
    subject: string;
    stderr: string;
    code: string;
  };
  for (const [dialect, file] of [
    [docker, "docker-29.10.2-stderr.json"],
    [apple, "apple-1.8.0-stderr.json"],
  ] as const) {
    for (const { command, subject, stderr, code } of JSON.parse(fixture(file)) as Sample[]) {
      it(`${dialect.kind} ${command}: ${code}`, () => {
        assert.equal(dialect.classify(stderr, subject) ?? "CLI_FAILED", code);
      });
    }

    it(`${dialect.kind}: another container's absence is not this one's`, () => {
      const samples = JSON.parse(fixture(file)) as Sample[];
      const { stderr } = samples.find(({ code }) => code === "CONTAINER_NOT_FOUND")!;
      assert.equal(dialect.classify(stderr, "cts-fx"), undefined);
    });
  }
});
