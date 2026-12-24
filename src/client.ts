import { type BackendOptions, connect, resolveTarget } from "./backend/connect.ts";
import type { Engine } from "./backend/engine.ts";
import type { Container } from "./container.ts";
import { keepsResources } from "./keep.ts";
import { createNetwork, type Network, type NetworkOptions } from "./network.ts";
import type { RunOptions } from "./options.ts";
import { prune, type PruneOptions, pruneReuseGroup } from "./prune.ts";
import { noReaper, ProcessReaper, type Reaper } from "./reaper/client.ts";
import { runContainer } from "./run.ts";
import { checkImage, checkPlatform } from "./validate.ts";

export interface ClientOptions extends BackendOptions {
  /** `os/arch[/variant]` for all images. Defaults to the backend's choice. */
  readonly platform?: string;
}

export interface PullOptions {
  readonly platform?: string;
  readonly signal?: AbortSignal;
}

/** One reaper per process is enough, whatever the number of clients. */
const processReaper = new ProcessReaper();

/** Runs containers on one backend, which is resolved on first use. */
export class Client {
  readonly #options: ClientOptions;
  #engine: Promise<Engine> | undefined;

  constructor(options: ClientOptions = {}) {
    this.#options = options;
    if (options.platform !== undefined) {
      checkPlatform("platform", options.platform);
    }
  }

  /** Create, start, and await a container. See {@link RunOptions}. */
  async run(image: string, options: RunOptions = {}): Promise<Container> {
    const { platform } = this.#options;
    return runContainer(
      { engine: await this.#connect(), reaper: currentReaper(), platform },
      image,
      options,
    );
  }

  /** Pull an image, even if it is already present. */
  async pull(image: string, options: PullOptions = {}): Promise<void> {
    const platform = options.platform ?? this.#options.platform;
    const engine = await this.#connect();
    await engine.pull(
      checkImage("image", image),
      platform && checkPlatform("platform", platform),
      options.signal,
    );
  }

  /** Create a user-defined network. Docker only. */
  async createNetwork(options: NetworkOptions = {}): Promise<Network> {
    return createNetwork(await this.#connect(), currentReaper(), options);
  }

  /**
   * Remove what earlier processes left behind: containers that are not
   * running and, on Docker, unused networks. Returns the removed names.
   */
  async prune(options: PruneOptions = {}): Promise<string[]> {
    return prune(await this.#connect(), options);
  }

  /** Remove all shared containers of a group, including running ones. */
  async pruneReuseGroup(
    group: string,
    options: Omit<PruneOptions, "olderThanMs"> = {},
  ): Promise<string[]> {
    return pruneReuseGroup(await this.#connect(), group, options);
  }

  #connect(): Promise<Engine> {
    this.#engine ??= resolveTarget(this.#options)
      .then(connect)
      .catch((error: unknown) => {
        // The daemon may be started before the next attempt.
        this.#engine = undefined;
        throw error;
      });
    return this.#engine;
  }
}

function currentReaper(): Reaper {
  return keepsResources() ? noReaper : processReaper;
}
