import type { ContainerInfo } from "./backend/dialect.ts";
import type { Engine } from "./backend/engine.ts";
import { ContainerError } from "./errors.ts";
import { CREATION_LABEL, MANAGED_LABEL, REUSE_GROUP_LABEL } from "./labels.ts";
import { inspectNetwork, removeNetwork } from "./network.ts";
import { checkName, checkNonNegativeInteger } from "./validate.ts";

const DEFAULT_MIN_AGE_MS = 10 * 60_000;

export type PruneOptions = {
  /**
   * Spare younger ones, which may belong to a test that is still running.
   * Defaults to 10 minutes.
   */
  readonly olderThanMs?: number;
  /** Only report what would be removed. */
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
};

/**
 * Remove leftovers of this library: containers that are not running and, on
 * Docker, networks nothing is attached to. Returns their names.
 */
export async function prune(engine: Engine, options: PruneOptions): Promise<string[]> {
  const minAge = checkNonNegativeInteger("olderThanMs", options.olderThanMs ?? DEFAULT_MIN_AGE_MS);
  const isOld = ({ createdAt }: { createdAt: Date }): boolean =>
    Date.now() - createdAt.getTime() >= minAge;
  const containers = await pruneContainers(
    engine,
    (info) => (info.state === "stopped" || info.state === "created") && isOld(info),
    { ...options, keepRunning: true },
  );
  if (engine.dialect.kind === "apple") {
    return containers;
  }
  return [...containers, ...(await pruneNetworks(engine, isOld, options))];
}

/** Remove all shared containers of a group, including running ones. */
export async function pruneReuseGroup(
  engine: Engine,
  group: string,
  options: Omit<PruneOptions, "olderThanMs">,
): Promise<string[]> {
  checkName("group", group);
  return pruneContainers(engine, ({ labels }) => labels[REUSE_GROUP_LABEL] === group, {
    ...options,
    keepRunning: false,
  });
}

async function pruneContainers(
  engine: Engine,
  selects: (info: ContainerInfo) => boolean,
  options: Omit<PruneOptions, "olderThanMs"> & { readonly keepRunning: boolean },
): Promise<string[]> {
  return forEachCandidate(await engine.list(options.signal), async (address) => {
    options.signal?.throwIfAborted();
    const info = await engine.inspect(address, options.signal);
    const creation = info?.labels[CREATION_LABEL];
    if (
      info === undefined ||
      creation === undefined ||
      info.labels[MANAGED_LABEL] !== info.name ||
      !selects(info)
    ) {
      return undefined;
    }
    if (options.dryRun === true) {
      return info.name;
    }
    const outcome = await engine.remove(
      {
        name: info.name,
        creation,
        ...(!engine.dialect.addressesByName && { id: info.id }),
      },
      { keepRunning: options.keepRunning },
    );
    return outcome === "removed" ? info.name : undefined;
  });
}

async function pruneNetworks(
  engine: Engine,
  isOld: (network: { createdAt: Date }) => boolean,
  options: PruneOptions,
): Promise<string[]> {
  const filter = `label=${MANAGED_LABEL}`;
  const ids = await lines(engine, ["network", "ls", "--no-trunc", "--quiet", "--filter", filter]);
  return forEachCandidate(ids, async (id) => {
    options.signal?.throwIfAborted();
    const info = await inspectNetwork(engine, id);
    // `network inspect` omits containers that are not running.
    const users = await lines(engine, ["ps", "--all", "--quiet", "--filter", `network=${id}`]);
    if (info === undefined || !isOld(info) || users.length > 0) {
      return undefined;
    }
    if (options.dryRun !== true) {
      await removeNetwork(engine, { ...info, creation: info.labels[CREATION_LABEL]! });
    }
    return info.name;
  });
}

async function lines(engine: Engine, args: string[]): Promise<string[]> {
  const { stdout } = await engine.call("", { args });
  return stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line !== "");
}

/** One stubborn candidate must not protect all the others. */
async function forEachCandidate(
  candidates: readonly string[],
  handle: (candidate: string) => Promise<string | undefined>,
): Promise<string[]> {
  const done: string[] = [];
  const errors: unknown[] = [];
  for (const candidate of candidates) {
    try {
      const name = await handle(candidate);
      if (name !== undefined) {
        done.push(name);
      }
    } catch (error) {
      if (!(error instanceof ContainerError)) {
        throw error;
      }
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, `pruned ${done.length}, but failed for ${errors.length}`);
  }
  return done;
}
