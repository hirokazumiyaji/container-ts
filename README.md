# container-ts

Throwaway containers for TypeScript tests, on
[Apple Container](https://github.com/apple/container) and Docker, with zero
runtime dependencies.

```ts
import { run } from "@hirokazumiyaji/container-ts";
import { forListeningPort } from "@hirokazumiyaji/container-ts/wait";

await using redis = await run("redis:7-alpine", {
  exposedPorts: [6379],
  waitFor: forListeningPort(6379),
});
const url = `redis://${await redis.endpoint(6379)}`;
```

This is the TypeScript sibling of
[container-go](https://github.com/hirokazumiyaji/container-go) and shares its
philosophy: leave contexts, credentials, and pulling to the backend's own CLI,
clean up even after a crash, never touch a container that is not yours, and
fail loudly instead of guessing. The parts where concurrency makes that hard
are [specified and model-checked](docs/design.md#formal-specifications).

> **Status:** early. The API may change until 1.0.

## Installation

The package is on GitHub Packages, which wants a token even for public
packages. Create a
[personal access token (classic)](https://github.com/settings/tokens/new?scopes=read:packages)
with the scope `read:packages`, and add it to the `.npmrc` in your home
directory:

```ini
//npm.pkg.github.com/:_authToken=TOKEN
```

Then tell your project where to find the package, in an `.npmrc` next to its
`package.json`:

```ini
@hirokazumiyaji:registry=https://npm.pkg.github.com
```

```sh
npm install --save-dev @hirokazumiyaji/container-ts
```

## Requirements

| Host  | Default backend | Needs                                               |
| ----- | --------------- | --------------------------------------------------- |
| macOS | Apple Container | the `container` CLI, after `container system start` |
| Linux | Docker          | the `docker` CLI and a running daemon, 25 or later  |

Node.js 22.18 or later. Windows is not supported natively.

Tested with Apple Container 1.8.0 and Docker 29.10.2. Other releases may word
their errors differently, in which case failures are reported as `CLI_FAILED`
instead of a more specific code.

Set `CONTAINERTS_BACKEND=docker` to use Docker on macOS, or create a client
for a particular backend:

```ts
import { Client } from "@hirokazumiyaji/container-ts";

const docker = new Client({ backend: "docker", dockerContext: "colima" });
await using nginx = await docker.run("nginx:alpine", { exposedPorts: [80] });
```

`DOCKER_HOST`, contexts, registry credentials, and proxies are left to the
Docker CLI. Published ports of a remote daemon (`tcp://` or `ssh://`) are
reached at its host name. They are therefore open on all interfaces of that
host, often in spite of its firewall, because Docker adds its own rules. Only
use a host whose network you trust, or pass the address of a private interface
with `publishedPorts`.

## Usage

### Ending a container's life

`await using` removes the container at the end of the scope. Node.js 24 and
TypeScript understand it. Alternatively, tie the container to a test of
`node:test` or Vitest:

```ts
import { it } from "node:test";
import { cleanup, run } from "@hirokazumiyaji/container-ts";

it("caches", async (t) => {
  const redis = cleanup(t, await run("redis:7-alpine", { exposedPorts: [6379] }));
});
```

If `run` itself fails, or is aborted through its `signal`, it removes what it
created before it rejects. If the process dies, even from `SIGKILL`, a small
background process, the _reaper_, removes the containers and networks it left
behind.

Set `CONTAINERTS_KEEP=1` to keep all containers for debugging. They go on
running: stop them with the backend's CLI, then `prune()` removes them.

### Jest

This package is an ES module, which Jest only loads with
`NODE_OPTIONS=--experimental-vm-modules`. Tests that are compiled to CommonJS,
the default of `ts-jest` and Babel, also need Node.js 24.9 or later.

Jest has no test context for `cleanup`. Use its hooks, and give them more than
the default of 5 seconds:

```ts
import { type Container, run } from "@hirokazumiyaji/container-ts";

let redis: Container | undefined;
beforeAll(async () => {
  redis = await run("redis:7-alpine", { exposedPorts: [6379] });
}, 90_000);
afterAll(() => redis?.terminate(), 30_000);
```

### Waiting until it is ready

A started container is rarely ready. `waitFor` takes one of these strategies
from `@hirokazumiyaji/container-ts/wait`:

| Strategy                     | Ready when                                                      |
| ---------------------------- | --------------------------------------------------------------- |
| `forListeningPort(port)`     | the port accepts connections                                    |
| `forExposedPort()`           | the same, for the first TCP port in `exposedPorts`              |
| `forLog(pattern)`            | a log line matches, or `occurrences` lines do                   |
| `forHttp(path)`              | a request succeeds; see `status`, `response`, `tls`, …          |
| `forExec(command)`           | a command inside the container succeeds                         |
| `forHealthcheck()`           | the image's `HEALTHCHECK` passes (Docker only)                  |
| `forExit()`                  | the container has finished, e.g. a migration                    |
| `forFunc(check)`             | your function returns true, e.g. after connecting with a client |
| `forAll([…])`, `forAny([…])` | all or one of several strategies succeed                        |

Every strategy gives up after 60 seconds, or `timeoutMs`, and right away if the
container stops. The error then ends with the container's last log lines.

`onReady` runs after that and is the place for migrations and fixtures:

```ts
import { run } from "@hirokazumiyaji/container-ts";
import { forAll, forExec, forListeningPort } from "@hirokazumiyaji/container-ts/wait";

await using postgres = await run("postgres:18-alpine", {
  exposedPorts: [5432],
  env: { POSTGRES_PASSWORD: "secret" },
  waitFor: forAll([
    forListeningPort(5432),
    forExec(["pg_isready", "-h", "127.0.0.1", "-U", "postgres"]),
  ]),
  onReady: async (container) => {
    await container.exec(["psql", "-U", "postgres"], { stdin: "CREATE TABLE users ()" });
  },
});
```

### Connecting

`endpoint(port)` returns `{ host, port }` and stringifies to `host:port`. Do
not assume `localhost`: Docker publishes a port to a free port of `127.0.0.1`,
while Apple Container gives each container its own address and keeps the port
number. Neither can collide with a test that runs in parallel.

`publishedPorts: ["18080:80"]` binds a particular host port instead. It also
listens on `127.0.0.1` only, unlike with the CLIs. Use `"0.0.0.0:18080:80"` to
offer it to the network, too.

Some servers tell clients where to connect, like Kafka, and need the endpoint
before they start. Let the command wait for it, and send it in `onReady`:

```ts
import { run } from "@hirokazumiyaji/container-ts";
import { forLog } from "@hirokazumiyaji/container-ts/wait";

await using kafka = await run("apache/kafka-native:4.4.0", {
  exposedPorts: [9092],
  env: {
    KAFKA_NODE_ID: "1",
    KAFKA_PROCESS_ROLES: "broker,controller",
    KAFKA_CONTROLLER_QUORUM_VOTERS: "1@localhost:9093",
    KAFKA_CONTROLLER_LISTENER_NAMES: "CONTROLLER",
    KAFKA_LISTENERS: "PLAINTEXT://:9092,CONTROLLER://:9093",
    KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: "PLAINTEXT:PLAINTEXT,CONTROLLER:PLAINTEXT",
    KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: "1",
  },
  command: [
    "sh",
    "-c",
    `until [ -s /tmp/listeners ]; do sleep 0.1; done
     export KAFKA_ADVERTISED_LISTENERS="$(cat /tmp/listeners)"
     exec /etc/kafka/docker/run`,
  ],
  onReady: async (container) => {
    const listeners = `PLAINTEXT://${await container.endpoint(9092)}`;
    await container.writeFile("/tmp/listeners", listeners, { mode: 0o644 });
    await forLog("Kafka Server started").waitUntilReady(container, AbortSignal.timeout(90_000));
  },
});
```

### Working with a container

```ts
const { exitCode, stdout } = await container.exec(["redis-cli", "ping"]);
await container.writeFile("/etc/app.conf", "debug = true\n", { mode: 0o644 });
for await (const line of container.followLogs()) {
  if (line.includes("done")) break;
}
```

There are also `inspect`, `logs`, `copyTo`, `readFile`, `start`, `stop`,
`restart`, `kill`, `pause`, `unpause`, `wait`, and `terminate`.

- A command's exit code is a result; `exec` only rejects if the command could
  not run. It stops waiting after 30 seconds, or `timeoutMs`, but no backend
  can then stop the command itself.
- Output is limited to 16 MiB, or `maxBytes`, and `truncated` tells whether
  that was too little.
- `files` copies files in before readiness is checked. That is after the main
  process has started; use a bind mount for what it reads first.

### Sharing a container

Starting a database for every test file is slow. With `reuse`, all processes
that ask for the same `name` get the same container, which outlives them:

```ts
const database = await run("postgres:18-alpine", {
  name: "my-app-test-db",
  reuse: { group: "my-app" },
  exposedPorts: [5432],
  env: { POSTGRES_PASSWORD: "secret" },
});
```

One of them creates it, the others wait and attach. A stopped container is
replaced. If any option that shapes the container differs, or the image tag
has moved, `run` rejects with `REUSE_MISMATCH` rather than hand out something
else than was asked for.

`waitFor`, `files`, and `onReady` apply to each caller, so `onReady` must be
idempotent. A shared container is never removed automatically: call
`pruneReuseGroup("my-app")` or `container.terminate()`.

### Pulling images

`run` pulls an image that is missing. On Apple Container, test processes that
run in parallel each pull it for themselves, and registries with strict limits,
such as ECR Public, refuse that with `429 Too Many Requests`. Pull the image
once before the tests, and again if even that is refused:

```sh
container image pull --platform linux/arm64 postgres:18-alpine
```

Without `--platform`, this command fetches the image for every platform.

### Networks

On Docker, containers find each other by alias in a network of their own:

```ts
import { createNetwork, run } from "@hirokazumiyaji/container-ts";

await using network = await createNetwork();
await using redis = await run("redis:7-alpine", {
  network: network.name,
  networkAliases: ["cache"],
});
```

### Errors

Everything the library itself reports is a `ContainerError` with a stable
`code`. `isContainerError(error, "NAME_CONFLICT")` also finds it as the cause of
another error. `StartupError` adds the container's `logs`, and `CliError` the
`exitCode` and `stderr` of the backend's CLI, or the status and message with
which the Docker API refused a request.

Values of `env` never appear on a command line, where every local user could
read them. Where the library quotes a container's output, they are replaced with
`[REDACTED]` unless they are shorter than four characters. An encoded value, such
as a password with special characters in a URL, is not recognized. `logs` and
`followLogs` return everything as it is, and errors that your own callbacks throw
are passed on unchanged, too.

### Removing leftovers

`prune()` removes this library's containers that are not running, and its
unused networks, once they are 10 minutes old. It is only needed after
`CONTAINERTS_KEEP=1`, or when the reaper could not work: after a power failure,
or with a bundler that inlined this package. Mark it as external then.

## What Apple Container cannot do

These are rejected with `UNSUPPORTED_CAPABILITY` before anything is created:

- networks, `networkAliases`, `hostname`, `extraHosts`
- `privileged`, `stopSignal`, a fractional number of `cpus`
- `pull: "never"`, and label values with a `=`
- `readFile`, because `container cp` follows symbolic links on the host
- `pause`, `forHealthcheck()`, and logs with `since` or `timestamps`

It also does not report exit codes. `wait()` and `forExit()` then fail with
`EXIT_CODE_UNAVAILABLE` instead of assuming success; use
`forExit({ exitCode: "any" })` if the end is all that matters.

## Environment variables

| Variable              | Effect                                    |
| --------------------- | ----------------------------------------- |
| `CONTAINERTS_BACKEND` | `apple` or `docker`                       |
| `CONTAINERTS_KEEP`    | `1` leaves containers and networks behind |

## More

- [Runnable examples](examples)
- [Design](docs/design.md): guarantees, formal specifications, and differences
  from container-go
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)

## License

[MIT](LICENSE)
