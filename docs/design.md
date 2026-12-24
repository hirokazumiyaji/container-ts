# Design

container-ts applies the ideas of
[container-go](https://github.com/hirokazumiyaji/container-go) to TypeScript.
This document explains what it guarantees, how, and what it leaves out.

## Principles

1. **The CLI is in charge.** The library runs `container` or `docker` and parses
   the output, so contexts, credentials, and proxies work as they do in the
   shell. Only frequent operations go to the [Docker API](#docker-api).
2. **No runtime dependencies.** A test helper should not add to what a project
   has to audit. Node.js has everything needed.
3. **Only touch what is provably ours.** Every container carries a random
   creation label. Nothing is deleted because of its name alone.
4. **Clean up after any death.** Cleanup must not depend on the process that
   needs it, because that one may have been killed.
5. **Fail loudly.** What a backend cannot do is rejected before anything is
   created. An unknown exit code is not zero, and an unknown error message is
   not "not found".
6. **Secrets stay off command lines** and out of the library's diagnostics.

## Structure

| Part                                             | Responsibility                                                                     |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `spec.ts`, `validate.ts`                         | Turn options into a validated spec, without any I/O                                |
| `backend/dialect.ts` and its two implementations | All differences between the backends: calls, output, error wording. Pure functions |
| `backend/engine.ts`                              | Operations with guarantees, such as "remove exactly this one"                      |
| `runner.ts`                                      | Child processes: timeouts, output limits, inherited descriptors                    |
| `backend/docker-runner.ts`                       | The same for requests to the Docker API                                            |
| `run.ts`                                         | Creating, rolling back, and sharing containers                                     |
| `reaper/`                                        | Cleanup after the process died                                                     |
| `wait/`                                          | Readiness, on top of the public `Container` API                                    |

`Runner` is the only seam for tests. The fake behind it, in
`test/support/fake-backend.ts`, speaks both dialects, so unit tests cover
everything above it.

## Docker API

Each run of the `docker` CLI costs about 25 ms, and starting a container takes
several. `inspect`, `exec`, `logs`, and `rm` are therefore requests to the
Docker API, over a connection that is reused. The rest stays with the CLI:

- **Creating containers and networks**, because the reaper relies on a process
  that inherits its pipe. An API request ends with its sender, while the daemon
  may still be at work.
- **Pulling**, because of registry credentials.
- **Copying files, starting, and stopping**, because they are rare.

A daemon on this machine is reached at its socket. For `tcp://` and `ssh://`
the connection goes through `docker system dial-stdio`, the hidden command
with which the CLI itself tunnels through SSH, so that TLS and SSH stay its job.

Requests name version 1.44 of the API, that of Docker 25. Without a version, a
daemon uses its latest, whose answers may differ, and Docker has deprecated
such requests.

Apple Container has no such API: its CLI talks to private XPC services.

## Guarantees

### Identity

A container belongs to the library if its label holds its own name. The label
alone is not enough: `docker commit` copies the labels of a container into the
image, which passes them on to whatever is run from it, by whomever.

Docker containers have immutable IDs, and a delete by ID cannot hit anything
else. Apple Container only has names, and a name may be taken over between
looking at a container and deleting it.

There, a delete first takes a kernel lock on one of 256 files in
`~/Library/Caches/container-ts/locks`, chosen by a hash of the name. It then
checks the creation label and deletes. The `container delete` process inherits
the lock's file descriptor. Should the library's process be killed meanwhile,
the kernel keeps the lock until that delete is over.

The lock only orders processes that use this library. Somebody who recreates a
container of the same name by hand, within these milliseconds, is not protected.

### The reaper

The first `run` starts a detached process that reads from a pipe. Every
container is registered there, by name and creation label, _before_ it is
created. The kernel closes the pipe when the owner dies, for whatever reason,
and the reaper then deletes what is still registered.

`docker run` and `container run` inherit the write end of the pipe. If the owner
dies while one of them is creating a container, end-of-file waits for it, so
the reaper cannot look too early. They run in a process group of their own:
Ctrl+C reaches the whole group of the owner, and would end them halfway.

The reaper tries for two minutes, and has nobody to report a failure to.
Whatever remains after that, or after a power failure, is left to `prune()`.

### Sharing

`reuse` is get-or-create without a coordinator. The backend decides who creates
the container, because names are unique: the losers get a conflict and attach.

- A fingerprint of all options, including `env` and the `content` of `files`, is
  stored as a label. Attaching requires the same fingerprint and image digest.
  A file given by its `source` counts with its path only; every caller copies it
  anew.
  Only the hash is stored, but a weak password could be guessed from it by
  somebody who can inspect the container, and who could read it there anyway.
- A dead container is replaced with an unforced delete, which both backends
  refuse if the container is running after all.
- A container that is created but not started is left alone for 30 seconds,
  since its creator is probably about to start it.

Apple Container reports such a container as `stopped`. Only the missing start
date tells it from a dead one. An early version of this library fell for that, and
concurrent callers deleted each other's containers.

## Formal specifications

Tests hardly ever hit a crash between two particular steps. The protocols above
are therefore written down in [Quint](https://quint.sh) and model-checked:
`pnpm run spec` explores every reachable state, with a crash possible in each.

| Specification                           | Properties                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| [`spec/reuse.qnt`](../spec/reuse.qnt)   | No delete hits a container it did not verify, a running one is never recycled, no start is sabotaged, no lock is stranded       |
| [`spec/reaper.qnt`](../spec/reaper.qnt) | Nothing of a dead owner survives its reaper, nobody deletes a stranger's container, the reaper is passive while its owner lives |

**Every safeguard is needed.** Each specification comes with ablations: the
same design without the lock, without the inherited descriptor, with a late
registration, and so on. The check fails unless each of them violates a
property, which also proves that the model can see the problem.

**The code follows the model.** `test/unit/spec-replay.test.ts` replays traces
of the model against the real implementation on a fake backend. Each backend
call is held back until the trace executes it. The test fails if the
implementation makes a different call, or makes one at a different time.

What this does not show:

- The model is finite: three processes and three generations of a container for
  sharing, four generations and one stranger for the reaper.
- It is about safety. That something happens _eventually_ is only tested.
- It assumes that a create needs less than 30 seconds from creating to starting
  a container, and that both backends behave as observed. The integration tests
  check the latter against the real backends.
- The traces are a sample of the model's behavior, not all of it.

## Differences from container-go

Some follow from the language, others keep this library smaller:

| container-go                               | container-ts                                                   |
| ------------------------------------------ | -------------------------------------------------------------- |
| Functional options                         | One options object                                             |
| Sentinel errors and `errors.Is`            | `ContainerError.code` and `isContainerError`                   |
| `context.Context`                          | `AbortSignal`                                                  |
| `Cleanup(t, c)`                            | `await using`, or `cleanup(t, c)`                              |
| `Host`, `MappedPort`, `Endpoint`           | `endpoint()`, which has a `host` and a `port`                  |
| `wait.ForSQL`                              | `forFunc` with the client of your choice                       |
| Re-executes the test binary as the reaper  | Runs a script of this package, which a bundler must not inline |
| Compares a reused container field by field | Compares one fingerprint of all options                        |
| Runs the Docker CLI for everything         | Sends frequent operations to the Docker API                    |
| Joins concurrent pulls within a process    | Leaves that to the backend                                     |
| Windows, the BSDs, illumos                 | macOS and Linux                                                |

## Left out on purpose

- **Building images.** `docker build` and `container build` do that well.
- **Compose files.** A few `run` calls are easier to follow, and typed.
- **Modules for particular databases.** They age badly. The
  [examples](../examples) are meant to be copied.
- **Creating volumes.** Tests rarely need one that outlives the container.
