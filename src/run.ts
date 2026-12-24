import type { ContainerInfo } from "./backend/dialect.ts";
import type { Engine, Generation, RemoveOutcome } from "./backend/engine.ts";
import { Container } from "./container.ts";
import { delay } from "./delay.ts";
import { cleanUpAfter, CliError, ContainerError, StartupError } from "./errors.ts";
import { requireHostPath } from "./host-path.ts";
import { keepsResources } from "./keep.ts";
import { CREATION_LABEL, MANAGED_LABEL, REUSE_GROUP_LABEL, REUSE_LABEL } from "./labels.ts";
import type { RunOptions } from "./options.ts";
import { portKey } from "./ports.ts";
import type { Reaper, Registration } from "./reaper/client.ts";
import { fingerprint, newCreationId, parseSpec, type RunSpec } from "./spec.ts";

export type RunContext = {
  readonly engine: Engine;
  readonly reaper: Reaper;
  readonly platform?: string | undefined;
};

const NEVER = new AbortController().signal;
const SHARED_POLL_MS = 100;
const SHARED_SETTLE_MS = 60_000;
/**
 * `docker run` creates and starts in two steps. A shared container that stays
 * in between for this long was left there by a process that died.
 */
export const CREATED_GRACE_MS = 30_000;

export async function runContainer(
  context: RunContext,
  image: string,
  options: RunOptions,
): Promise<Container> {
  const { engine } = context;
  const signal = options.signal ?? NEVER;
  const spec = parseSpec(image, options, context.platform);
  const ports = [...spec.create.exposed, ...spec.create.published].map(portKey);
  options.waitFor?.validate?.(engine.dialect.kind, ports);
  engine.dialect.check(spec);
  await requireSources(spec);
  await ensureImage(engine, spec, signal);
  return spec.reuse === undefined
    ? runOwned(context, spec, options, signal)
    : runShared(engine, spec, options, signal);
}

/** Follow the pull policy. */
async function ensureImage(engine: Engine, spec: RunSpec, signal: AbortSignal): Promise<void> {
  const { image, platform } = spec.create;
  if (spec.pull !== "always" && (await engine.imageId(image, platform, signal)) !== undefined) {
    return;
  }
  if (spec.pull === "never") {
    throw new ContainerError("IMAGE_NOT_FOUND", `image ${image} is not present (pull: "never")`);
  }
  await engine.pull(image, platform, signal);
}

/** An own container: registered with the reaper, rolled back on failure. */
async function runOwned(
  { engine, reaper }: RunContext,
  spec: RunSpec,
  options: RunOptions,
  signal: AbortSignal,
): Promise<Container> {
  signal.throwIfAborted();
  const generation: Generation = { name: spec.name, creation: newCreationId() };
  const registration = await reaper.register({
    kind: "container",
    target: engine.target,
    generation,
  });
  let container: Container;
  try {
    const id = await engine.create(
      spec.name,
      spec.create,
      labels(spec, generation),
      registration.pipe,
    );
    container = new Container(engine, spec, addressed(engine, generation, id), registration);
  } catch (error) {
    await undoCreate(engine, generation, registration, error);
    throw error;
  }
  const mustRun = options.waitFor !== undefined && options.waitFor.expectsExit !== true;
  return handOver(container, spec, options, signal, mustRun);
}

/** The container may exist although creating it failed, e.g. without a port. */
async function undoCreate(
  engine: Engine,
  generation: Generation,
  registration: Registration,
  error: unknown,
): Promise<void> {
  let outcome: RemoveOutcome = "absent";
  if (!(error instanceof CliError && error.code === "NAME_CONFLICT") && !keepsResources()) {
    outcome = await cleanUpAfter(error, `creating ${generation.name} failed`, () =>
      engine.remove(generation),
    );
  }
  // A CLI that was killed may have left the daemon at work. Unless the result
  // was found and removed, it stays registered.
  if (error instanceof CliError || outcome === "removed") {
    registration.release();
  }
}

/** Return the container once it is ready. Otherwise only a shared one stays. */
async function handOver(
  container: Container,
  spec: RunSpec,
  options: RunOptions,
  signal: AbortSignal,
  mustRun: boolean,
): Promise<Container> {
  try {
    await makeReady(container, spec, options, signal);
    if (mustRun) {
      await requireRunning(container, signal);
    }
    return container;
  } catch (error) {
    // After an abort the caller wants to leave, not to diagnose.
    const failure = signal.aborted ? signal.reason : await describe(container, error);
    await cleanUpAfter(failure, `${container.name} failed to start`, () =>
      container[Symbol.asyncDispose](),
    );
    throw failure;
  }
}

async function describe(container: Container, error: unknown): Promise<StartupError> {
  const cause =
    error instanceof ContainerError
      ? error
      : new ContainerError("WAIT_FAILED", `starting ${container.name} failed: ${String(error)}`, {
          cause: error,
        });
  // The original failure matters more than missing logs.
  return new StartupError(cause, await container.logTail().catch(() => ""));
}

/**
 * Get or create the shared container of this name. This is the protocol of
 * `spec/reuse.qnt`: every engine call is one of its steps, and the replay
 * test fails if the two diverge.
 */
export async function runShared(
  engine: Engine,
  spec: RunSpec,
  options: RunOptions,
  signal: AbortSignal,
  createdGraceMs: number = CREATED_GRACE_MS,
): Promise<Container> {
  const expected = {
    fingerprint: fingerprint(spec),
    imageId: await engine.imageId(spec.create.image, undefined, signal),
  };
  const patience = new Patience(createdGraceMs);
  const attach = (generation: Generation): Promise<Container> =>
    handOver(new Container(engine, spec, generation, undefined), spec, options, signal, true);
  for (;;) {
    signal.throwIfAborted();
    const found = await engine.inspect(spec.name, signal);
    if (found === undefined) {
      const generation = await createShared(engine, spec);
      if (generation === undefined) {
        continue;
      }
      return attach(generation);
    }
    requireMatch(found, expected);
    const generation = addressed(
      engine,
      { name: spec.name, creation: found.labels[CREATION_LABEL]! },
      found.id,
    );
    if (found.state === "running") {
      return attach(generation);
    }
    if (found.state === "stopped" || patience.isExhausted(found)) {
      await engine.remove(generation, { keepRunning: true, signal });
      continue;
    }
    await delay(SHARED_POLL_MS, signal);
  }
}

/** `undefined` if another process created the container first. */
async function createShared(engine: Engine, spec: RunSpec): Promise<Generation | undefined> {
  const generation = { name: spec.name, creation: newCreationId() };
  try {
    const id = await engine.create(spec.name, spec.create, labels(spec, generation));
    return addressed(engine, generation, id);
  } catch (error) {
    if (error instanceof CliError && error.code === "NAME_CONFLICT") {
      return undefined;
    }
    // Not forced: if it runs after all, others may already be using it.
    await cleanUpAfter(error, `creating ${spec.name} failed`, () =>
      engine.remove(generation, { keepRunning: true }),
    );
    throw error;
  }
}

/** Limits how long a container may stay in a state that should pass. */
class Patience {
  readonly #createdGraceMs: number;
  readonly #started = performance.now();
  // Judged by this process's clock, since the daemon's may differ.
  #created: { readonly creation: string; readonly since: number } | undefined;

  constructor(createdGraceMs: number) {
    this.#createdGraceMs = createdGraceMs;
  }

  /** True for an abandoned create; throws if waiting any longer is pointless. */
  isExhausted({ name, state, ...info }: ContainerInfo): boolean {
    if (state === "created") {
      const creation = info.labels[CREATION_LABEL]!;
      if (this.#created?.creation !== creation) {
        this.#created = { creation, since: performance.now() };
      }
      return performance.now() - this.#created.since >= this.#createdGraceMs;
    }
    if (state === "paused" || performance.now() - this.#started > SHARED_SETTLE_MS) {
      throw new ContainerError("CONTAINER_NOT_RUNNING", `shared container ${name} is ${state}`);
    }
    return false;
  }
}

function requireMatch(
  found: ContainerInfo,
  expected: { readonly fingerprint: string; readonly imageId: string | undefined },
): void {
  const mismatch = (reason: string): ContainerError =>
    new ContainerError("REUSE_MISMATCH", `cannot reuse container ${found.name}: ${reason}`);
  const actual = found.labels[REUSE_LABEL];
  if (actual === undefined || actual === "") {
    throw mismatch("it was not created as a shared container");
  }
  if (actual !== expected.fingerprint) {
    throw mismatch("it was created with different options; terminate it or use another name");
  }
  if (found.imageId !== expected.imageId) {
    throw mismatch(`${found.image} now refers to a different image; terminate the container`);
  }
}

async function makeReady(
  container: Container,
  spec: RunSpec,
  options: RunOptions,
  signal: AbortSignal,
): Promise<void> {
  // Creating the container was not interrupted.
  signal.throwIfAborted();
  if (options.onLog !== undefined) {
    void container.forwardLogs(options.onLog);
  }
  await container.copyFiles(spec.files, signal);
  await options.waitFor?.waitUntilReady(container, signal);
  await options.onReady?.(container, signal);
  signal.throwIfAborted();
}

async function requireRunning(container: Container, signal: AbortSignal): Promise<void> {
  const { state, exitCode } = await container.inspect({ signal });
  if (state !== "running") {
    const code = exitCode === undefined ? "" : ` with exit code ${exitCode}`;
    throw new ContainerError("CONTAINER_NOT_RUNNING", `${container.name} is ${state}${code}`);
  }
}

async function requireSources(spec: RunSpec): Promise<void> {
  for (const mount of spec.create.mounts) {
    if (mount.type === "bind") {
      // Docker would create a missing source as an empty directory.
      await requireHostPath("mounts.source", mount.source);
    }
  }
  for (const file of spec.files) {
    if ("source" in file) {
      await requireHostPath("files.source", file.source);
    }
  }
}

function labels(spec: RunSpec, generation: Generation): Record<string, string> {
  return {
    [MANAGED_LABEL]: generation.name,
    [CREATION_LABEL]: generation.creation,
    // Empty rather than absent, to override what the image may pass on.
    [REUSE_LABEL]: spec.reuse === undefined ? "" : fingerprint(spec),
    [REUSE_GROUP_LABEL]: spec.reuse?.group ?? "",
  };
}

/** Prefer an immutable ID over the name, if the backend has one. */
function addressed(engine: Engine, generation: Generation, id: string): Generation {
  return engine.dialect.addressesByName ? generation : { ...generation, id };
}
