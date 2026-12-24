import type { Engine, Generation } from "./backend/engine.ts";
import { cleanUpAfter, CliError, unsupported } from "./errors.ts";
import { keepsResources } from "./keep.ts";
import { CREATION_LABEL, MANAGED_LABEL } from "./labels.ts";
import type { Reaper, Registration } from "./reaper/client.ts";
import { newCreationId, parseLabels, randomName } from "./spec.ts";
import { checkName } from "./validate.ts";

export type NetworkOptions = {
  /** Defaults to a random name. */
  readonly name?: string;
  readonly labels?: Readonly<Record<string, string>>;
  /** Cut the network off from the outside; its ports cannot be published. */
  readonly internal?: boolean;
};

export type NetworkInfo = {
  readonly id: string;
  readonly name: string;
  readonly createdAt: Date;
  readonly labels: Readonly<Record<string, string>>;
};

/** A user-defined Docker network, owned by the caller. */
export class Network implements AsyncDisposable {
  readonly id: string;
  readonly name: string;
  readonly #engine: Engine;
  readonly #generation: Generation;
  readonly #registration: Registration;

  /** @internal Use `createNetwork`. */
  constructor(engine: Engine, generation: Required<Generation>, registration: Registration) {
    this.id = generation.id;
    this.name = generation.name;
    this.#engine = engine;
    this.#generation = generation;
    this.#registration = registration;
  }

  /** Remove the network. Fails with `NETWORK_IN_USE` while containers use it. */
  async remove(): Promise<void> {
    await removeNetwork(this.#engine, this.#generation);
    this.#registration.release();
  }

  /** End of a test: `remove`, except with `CONTAINERTS_KEEP=1`. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!keepsResources()) {
      await this.remove();
    }
  }
}

export async function createNetwork(
  engine: Engine,
  reaper: Reaper,
  options: NetworkOptions,
): Promise<Network> {
  if (engine.dialect.kind === "apple") {
    throw unsupported("apple", "networks are not managed by this library");
  }
  const name = checkName("name", options.name ?? randomName());
  const creation = newCreationId();
  const labels = {
    ...parseLabels("labels", options.labels ?? {}),
    [MANAGED_LABEL]: "true",
    [CREATION_LABEL]: creation,
  };
  const generation = { name, creation };
  const registration = await reaper.register({
    kind: "network",
    target: engine.target,
    generation,
  });
  try {
    const { stdout } = await engine.call(name, {
      args: [
        "network",
        "create",
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        ...(options.internal === true ? ["--internal"] : []),
        name,
      ],
      ...(registration.pipe && { inherit: registration.pipe }),
    });
    return new Network(engine, { ...generation, id: stdout.toString("utf8").trim() }, registration);
  } catch (error) {
    // Without an exit code the daemon may still be creating the network; the
    // registration then stays behind for the reaper.
    if (error instanceof CliError) {
      await cleanUpAfter(error, `creating network ${name} failed`, () =>
        removeNetwork(engine, generation),
      );
      registration.release();
    }
    throw error;
  }
}

/** Remove exactly this generation of a network, if it still exists. */
export async function removeNetwork(engine: Engine, generation: Generation): Promise<void> {
  const id = generation.id ?? (await currentId(engine, generation));
  if (id === undefined) {
    return;
  }
  try {
    await engine.call(id, { args: ["network", "rm", id] });
  } catch (error) {
    if (!(error instanceof CliError && error.code === "NETWORK_NOT_FOUND")) {
      throw error;
    }
  }
}

async function currentId(engine: Engine, generation: Generation): Promise<string | undefined> {
  const info = await inspectNetwork(engine, generation.name);
  return info?.labels[CREATION_LABEL] === generation.creation ? info.id : undefined;
}

export async function inspectNetwork(
  engine: Engine,
  nameOrId: string,
): Promise<NetworkInfo | undefined> {
  try {
    const { stdout } = await engine.call(nameOrId, { args: ["network", "inspect", nameOrId] });
    const [data] = JSON.parse(stdout.toString("utf8")) as [
      { Id: string; Name: string; Created: string; Labels: Record<string, string> },
    ];
    return {
      id: data.Id,
      name: data.Name,
      createdAt: new Date(data.Created),
      labels: data.Labels,
    };
  } catch (error) {
    if (error instanceof CliError && error.code === "NETWORK_NOT_FOUND") {
      return undefined;
    }
    throw error;
  }
}
