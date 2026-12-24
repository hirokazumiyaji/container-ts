import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { AppleDialect } from "../../src/backend/apple.ts";
import type { ContainerState, Dialect } from "../../src/backend/dialect.ts";
import { DockerDialect } from "../../src/backend/docker.ts";
import { Engine } from "../../src/backend/engine.ts";
import { delay } from "../../src/delay.ts";
import { ContainerError } from "../../src/errors.ts";
import { CREATION_LABEL } from "../../src/labels.ts";
import type { HeldLock, NameLocks } from "../../src/lock.ts";
import type { BackendKind } from "../../src/options.ts";
import type {
  ExecRequest,
  FollowRequest,
  Operation,
  Runner,
  RunRequest,
  RunResult,
} from "../../src/runner.ts";

export type FakeContainer = {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly labels: Record<string, string>;
  readonly publish: readonly string[];
  readonly args: readonly string[];
  readonly createdAt: Date;
  state: ContainerState;
  exitCode: number;
};

/** A CLI process or an API call in flight. */
export interface PendingCall {
  /** What was asked for, spelled as a command of the CLI. */
  readonly args: readonly string[];
  /** The descriptor that a CLI process inherits. */
  readonly inherit: RunRequest["inherit"];
  /**
   * Perform the next backend operation. `run` has two, create and
   * start; every other command has one. The caller gets its result after the
   * last one.
   */
  advance(fails?: boolean): void;
  /** The caller was killed. The call goes on, but nobody receives its result. */
  orphan(): void;
}

type Reply = {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
};

const IMAGE_ID = `sha256:${"1".repeat(64)}`;
const NEW_IMAGE_ID = `sha256:${"2".repeat(64)}`;

const FLAGS_WITHOUT_VALUE = new Set(
  `--all --detach --follow --follow-link --force --init --interactive --internal --no-trunc --privileged --quiet
   --read-only --timestamps --volumes`.split(/\s+/),
);

/**
 * An in-memory backend that speaks the dialect of Docker or Apple Container.
 * Its error texts were recorded from Docker 29.10.2 and Apple Container 1.8.0.
 */
export class FakeBackend {
  readonly kind: BackendKind;
  readonly containers: Map<string, FakeContainer> = new Map();
  readonly images: Map<string, string> = new Map([["redis:7", IMAGE_ID]]);
  /** Every call, spelled as a command of the CLI, for assertions. */
  readonly calls: string[][] = [];
  /** Answers `exec`; the default succeeds without output. */
  onExec: (request: ExecRequest) => Reply | Promise<Reply> = () => ({});
  /** Fail matching commands with this stderr, before they do anything. */
  readonly failures: Map<string, string> = new Map();
  /** What `cp` copied into containers, by path. */
  readonly files: Map<string, string> = new Map();
  logLines: string[] = [];
  /** Whether a log stream goes on after the last line. */
  followsOn = false;

  constructor(kind: BackendKind) {
    this.kind = kind;
  }

  engine(options: { onCall?: (call: PendingCall) => void; locks?: NameLocks } = {}): Engine {
    const dialect: Dialect = this.kind === "docker" ? new DockerDialect() : new AppleDialect();
    return new Engine(
      { kind: this.kind, binary: this.kind === "docker" ? "docker" : "container", globalArgs: [] },
      dialect,
      this.runner(options.onCall),
      options.locks ?? new FakeLocks(),
    );
  }

  runner(onCall?: (call: PendingCall) => void): Runner {
    const start = (request: RunRequest | ExecRequest): Promise<RunResult> =>
      new Promise((resolve, reject) => {
        const args = commandLine(request);
        this.calls.push(args);
        const call = this.#call(request, args, resolve, reject);
        if (onCall === undefined) {
          call.advance();
          if (args[0] === "run") {
            call.advance();
          }
        } else {
          onCall(call);
        }
      });
    return { run: start, exec: start, follow: (request) => this.#follow(request) };
  }

  /** The `docker tag` or registry update that makes a tag point elsewhere. */
  moveTag(image: string): void {
    this.images.set(image, NEW_IMAGE_ID);
  }

  only(): FakeContainer {
    return [...this.containers.values()][0]!;
  }

  #call(
    request: RunRequest | ExecRequest,
    args: readonly string[],
    resolve: (result: RunResult) => void,
    reject: (error: unknown) => void,
  ): PendingCall {
    let orphaned = false;
    let created: FakeContainer | undefined;
    let done = false;
    const reply = ({ exitCode = 0, stdout = "", stderr = "" }: Reply): void => {
      done = true;
      if (orphaned) {
        return;
      }
      const limit = request.maxBytes ?? Number.POSITIVE_INFINITY;
      const bytes = Buffer.from(stdout);
      resolve({
        exitCode,
        stdout: bytes.subarray(0, limit),
        stderr: Buffer.from(stderr),
        truncated: bytes.length > limit,
      });
    };
    return {
      args,
      inherit: "inherit" in request ? request.inherit : undefined,
      orphan: () => {
        orphaned = true;
      },
      advance: (fails = false) => {
        if (done) {
          return;
        }
        const failure = this.failures.get(args[0]!);
        if (failure !== undefined) {
          reply({ exitCode: 1, stderr: failure });
        } else if ("command" in request) {
          Promise.resolve(this.onExec(request)).then(reply, reject);
        } else if (args[0] !== "run") {
          reply(this.#execute(args));
        } else if (created === undefined) {
          const result = this.#create(args);
          if ("name" in result) {
            created = result;
          } else {
            reply(result);
          }
        } else if (fails) {
          reply(this.#portTaken(created));
        } else {
          created.state = "running";
          reply({ stdout: `${this.kind === "docker" ? created.id : created.name}\n` });
        }
      },
    };
  }

  async *#follow(request: FollowRequest): AsyncGenerator<string, void, undefined> {
    const target = commandLine(request).at(-1)!;
    if (![...this.containers.values()].some(({ id, name }) => id === target || name === target)) {
      throw new ContainerError(
        "CLI_FAILED",
        `logs failed: ${this.#missing("logs", target).stderr}`,
      );
    }
    for (let next = 0; ; next += 1) {
      while (this.followsOn && next === this.logLines.length) {
        await delay(5, request.signal);
      }
      request.signal?.throwIfAborted();
      if (next === this.logLines.length) {
        return;
      }
      yield this.logLines[next]!;
    }
  }

  #create(args: readonly string[]): FakeContainer | Reply {
    const { flags, operands } = parseArgs(args.slice(1));
    const name = flags.get("--name")![0]!;
    const existing = this.containers.get(name);
    if (existing !== undefined) {
      return this.kind === "docker"
        ? {
            exitCode: 125,
            stderr: `docker: Error response from daemon: Conflict. The container name "/${name}" is already in use by container "${existing.id}". You have to remove (or rename) that container to be able to reuse that name.\n\nRun 'docker run --help' for more information\n`,
          }
        : { exitCode: 1, stderr: `Error: container with id ${name} already exists\n` };
    }
    const container: FakeContainer = {
      id: randomBytes(32).toString("hex"),
      name,
      image: operands[0]!,
      labels: Object.fromEntries(
        flags.get("--label")!.map((label) => {
          const separator = label.indexOf("=");
          return [label.slice(0, separator), label.slice(separator + 1)];
        }),
      ),
      publish: flags.get("--publish") ?? [],
      args,
      createdAt: new Date(),
      state: "created",
      exitCode: 0,
    };
    this.containers.set(name, container);
    return container;
  }

  #portTaken({ name }: FakeContainer): Reply {
    return this.kind === "docker"
      ? {
          exitCode: 125,
          stderr: `docker: Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint ${name} (77d646da386c): Bind for 127.0.0.1:18098 failed: port is already allocated\n`,
        }
      : {
          exitCode: 1,
          stderr: `Error: failed to bootstrap container (cause: "internalError: "failed to bootstrap container ${name} (cause: "unknown: "bind(descriptor:ptr:bytes:): Address already in use) (errno: 48)"")"")\n`,
        };
  }

  #execute(args: readonly string[]): Reply {
    const command = args[0]!;
    const { flags, operands } = parseArgs(args.slice(1));
    if (command === "image") {
      return this.#image(operands[0]!, operands[1]!);
    }
    if (command === "ps" || command === "ls") {
      return this.#list();
    }
    if (command === "network") {
      return {};
    }
    if (command === "cp") {
      this.files.set(operands[1]!.split(":")[1]!, readFileSync(operands[0]!, "utf8"));
      return {};
    }
    const target = operands[0]!;
    const container = [...this.containers.values()].find(
      ({ id, name }) => name === target || (this.kind === "docker" && id === target),
    );
    if (container === undefined) {
      return this.#missing(command, target);
    }
    switch (command) {
      case "inspect":
        return {
          stdout: JSON.stringify(
            this.kind === "docker" ? this.#describe(container) : [this.#describe(container)],
          ),
        };
      case "rm":
      case "delete":
        if (container.state === "running" && !flags.has("--force")) {
          return this.#stillRunning(container);
        }
        this.containers.delete(container.name);
        return {};
      case "stop":
      case "kill":
        container.state = "stopped";
        return {};
      case "start":
      case "restart":
        container.state = "running";
        return {};
      case "logs":
        return { stdout: this.logLines.map((line) => `${line}\n`).join("") };
      default:
        return {};
    }
  }

  #image(action: string, image: string): Reply {
    if (action === "pull") {
      this.images.set(image, IMAGE_ID);
      return {};
    }
    const id = this.images.get(image);
    if (id === undefined) {
      return this.kind === "docker"
        ? { exitCode: 404, stderr: `No such image: ${image}` }
        : { exitCode: 1, stderr: `Error: image not found: ${image}\n` };
    }
    return {
      stdout: JSON.stringify(
        this.kind === "docker" ? { Id: id } : [{ configuration: { descriptor: { digest: id } } }],
      ),
    };
  }

  #list(): Reply {
    const all = [...this.containers.values()];
    return {
      stdout:
        this.kind === "docker"
          ? all.map(({ id }) => `${id}\n`).join("")
          : JSON.stringify(all.map((container) => this.#describe(container))),
    };
  }

  #missing(command: string, target: string): Reply {
    if (this.kind === "docker") {
      return { exitCode: 404, stderr: `No such container: ${target}` };
    }
    const text =
      command === "inspect"
        ? `container not found: ${target}`
        : `notFound: "container with ID ${target} not found"`;
    return { exitCode: 1, stderr: `Error: ${text}\n` };
  }

  #stillRunning({ id, name }: FakeContainer): Reply {
    return this.kind === "docker"
      ? {
          exitCode: 409,
          stderr: `cannot remove container "${id}": container is running: stop the container before removing or force remove`,
        }
      : {
          exitCode: 1,
          stderr: `Error: internalError: "failed to delete container" (cause: "invalidState: "container ${name} is running and can not be deleted"")\n`,
        };
  }

  #describe(container: FakeContainer): object {
    const imageId = IMAGE_ID;
    if (this.kind === "docker") {
      return {
        Id: container.id,
        Name: `/${container.name}`,
        Image: imageId,
        Created: container.createdAt.toISOString(),
        State: {
          Status: container.state === "stopped" ? "exited" : container.state,
          ExitCode: container.exitCode,
        },
        Config: { Image: container.image, Labels: container.labels },
        NetworkSettings: {
          Ports: Object.fromEntries(
            container.publish.map((spec, index) => {
              const [, hostIp = "", hostPort = "", port = ""] = /^(.*?):?([0-9]*):([^:]+)$/.exec(
                spec,
              )!;
              const binding = { HostIp: hostIp, HostPort: hostPort || String(40_000 + index) };
              return [port, container.state === "running" ? [binding] : null];
            }),
          ),
          Networks: { bridge: { IPAddress: "172.17.0.2" } },
        },
      };
    }
    return {
      id: container.name,
      configuration: {
        creationDate: container.createdAt.toISOString(),
        image: { reference: container.image, descriptor: { digest: imageId } },
        labels: container.labels,
        publishedPorts: container.publish.map((spec) => {
          const [, hostAddress = "0.0.0.0", hostPort, containerPort, proto] =
            /^(?:\[?([^\]]+?)\]?:)?([0-9]+):([0-9]+)\/(tcp|udp)$/.exec(spec)!;
          return {
            hostAddress,
            hostPort: Number(hostPort),
            containerPort: Number(containerPort),
            proto,
          };
        }),
      },
      status: {
        // Like the real CLI, which has no name for "created".
        ...(container.state === "created"
          ? { state: "stopped" }
          : { state: container.state, startedDate: container.createdAt.toISOString() }),
        networks:
          container.state === "running"
            ? [{ network: "default", ipv4Address: "192.168.64.2/24" }]
            : [],
      },
    };
  }
}

export function creationOf(container: FakeContainer): string {
  return container.labels[CREATION_LABEL]!;
}

/** Name locks between callers in this process. */
export class FakeLocks implements NameLocks {
  readonly #tails = new Map<string, Promise<void>>();

  async acquire(name: string): Promise<HeldLock> {
    const previous = this.#tails.get(name);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#tails.set(name, promise);
    await previous;
    return {
      fd: 1_000,
      release: () => {
        resolve();
        return Promise.resolve();
      },
    };
  }
}

/** So that tests need not care which calls go to the Docker API. */
function commandLine(request: Operation | ExecRequest): string[] {
  if ("command" in request) {
    return ["exec", request.container, ...request.command];
  }
  if ("args" in request) {
    return [...request.args];
  }
  const { method, path } = request.api;
  const [, kind, target, query] =
    /^\/(containers|images)\/(.+?)(?:\/json|\/logs)?(?:\?(.*))?$/.exec(path)!;
  if (kind === "images") {
    return ["image", "inspect", target!];
  }
  if (method === "DELETE") {
    return ["rm", ...(query!.includes("force=true") ? ["--force"] : []), target!];
  }
  return [query === undefined ? "inspect" : "logs", target!];
}

function parseArgs(args: readonly string[]): {
  flags: Map<string, string[]>;
  operands: string[];
} {
  const flags = new Map<string, string[]>();
  let index = 0;
  const operands: string[] = [];
  while (index < args.length) {
    const argument = args[index]!;
    index += 1;
    if (!argument.startsWith("-") || argument === "-") {
      operands.push(argument);
      // `image inspect X` has flags after its subcommand; `run IMAGE` has not.
      if (operands[0] !== "inspect" && operands[0] !== "pull") {
        operands.push(...args.slice(index));
        break;
      }
      continue;
    }
    const [name = "", inline] = argument.split("=", 2);
    let value = inline ?? "";
    if (inline === undefined && !FLAGS_WITHOUT_VALUE.has(name)) {
      value = args[index]!;
      index += 1;
    }
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { flags, operands };
}
