import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ReaperEntry, ReaperMessage } from "./protocol.ts";

export interface Registration {
  /**
   * The write end of the reaper's pipe. A create that inherits it postpones
   * end-of-file, and thereby reaping, until the create is over.
   */
  readonly pipe: Writable | undefined;
  /** Tell the reaper that there is nothing left to delete. */
  release(): void;
}

/** Remembers what to delete if this process dies without doing so itself. */
export interface Reaper {
  register(entry: ReaperEntry): Promise<Registration>;
}

/** Used with `CONTAINERTS_KEEP=1`, where leaving containers is the point. */
export const noReaper: Reaper = {
  register: () => Promise.resolve({ pipe: undefined, release: () => {} }),
};

/**
 * A detached process that waits for end-of-file on a pipe from this one. The
 * kernel closes the pipe however this process ends, SIGKILL included.
 */
export class ProcessReaper implements Reaper {
  readonly #script: string;
  readonly #entries = new Map<string, ReaperEntry>();
  #child: ChildProcess | undefined;

  constructor(script: string = defaultScript()) {
    this.#script = script;
  }

  async register(entry: ReaperEntry): Promise<Registration> {
    const key = `${entry.kind}/${entry.generation.name}/${entry.generation.creation}`;
    this.#entries.set(key, entry);
    const running = this.#child;
    const child = running ?? this.#start();
    if (child === undefined) {
      return { pipe: undefined, release: () => this.#entries.delete(key) };
    }
    const messages: ReaperMessage[] =
      running === undefined
        ? [...this.#entries].map(([k, e]) => ({ op: "add", key: k, entry: e }))
        : [{ op: "add", key, entry }];
    await Promise.all(messages.map((message) => send(child, message)));
    return {
      pipe: child.stdin!,
      release: () => {
        this.#entries.delete(key);
        void send(child, { op: "remove", key });
      },
    };
  }

  #start(): ChildProcess | undefined {
    if (!existsSync(this.#script)) {
      process.emitWarning(
        "The reaper script was not found, probably because container-ts was bundled. " +
          "Containers of a killed process will be left behind; mark the package as external.",
        { type: "ContainerWarning", code: "CONTAINERTS_NO_REAPER" },
      );
      return undefined;
    }
    const child = spawn(process.execPath, [this.#script], {
      // Its own session, so that Ctrl+C does not take it down with this process.
      detached: true,
      // Options meant for this process, such as a debugger's or a test
      // runner's, must not reach the reaper.
      env: {
        ...process.env,
        NODE_OPTIONS: undefined,
        NODE_TEST_CONTEXT: undefined,
        NODE_V8_COVERAGE: undefined,
      },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.unref();
    (child.stdin as Socket).unref();
    const forget = (): void => {
      // The next registration starts a new reaper with all current entries.
      if (this.#child === child) {
        this.#child = undefined;
      }
    };
    child.once("error", forget);
    child.once("exit", forget);
    child.stdin.on("error", forget);
    this.#child = child;
    return child;
  }
}

/** Resolves once the message is in the pipe, where it outlives this process. */
function send(child: ChildProcess, message: ReaperMessage): Promise<void> {
  return new Promise((resolve) => {
    child.stdin!.write(`${JSON.stringify(message)}\n`, () => resolve());
  });
}

function defaultScript(): string {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  return fileURLToPath(new URL(`main.${extension}`, import.meta.url));
}
