/**
 * The watchdog reaper: cleanup of ordinary (non-shared) containers after the
 * process that created them died without cleaning up.
 *
 * The owner registers a generation with its reaper over a pipe. The reaper
 * acts only at end-of-file, which the kernel delivers once every write end of
 * the pipe is closed. A "stranger" competes for the same container name, so a
 * careless reaper would have something foreign to delete.
 *
 * The properties answer two questions:
 *   - can a container of a dead owner survive its reaper?
 *   - can the reaper delete a container it was not asked to?
 */
module reaper {
  type Slot = Vacant | Occupied({ gen: int, owned: bool })
  type Command = NoCommand | CreateCommand(int) | StartCommand(int) | DeleteCommand(int)

  type Owner =
    | Idle
    | Prepared(int)
    | Creating(int)
    | Up(int)
    | Terminating(int)
    | Rechecking(int)
    | Deleting(int)
    | Dead

  type Reaper = Watching | Reaping | Inspecting(int) | Removing(int) | Done

  /// Apple Container addresses containers by name; Docker by immutable ID.
  const BY_NAME: bool
  /// Register before the create CLI starts instead of after it returned.
  const REGISTER_FIRST: bool
  /// The create CLI inherits the write end of the reaper's pipe, so EOF means
  /// "the owner and every create it started are gone".
  const PIPE_INHERITED: bool
  const MAX_GENERATIONS: int

  var slot: Slot
  var owner: Owner
  var cli: Command
  var reaper: Reaper
  /// Generations the reaper was told about and not told to forget.
  var registry: Set[int]
  /// Holder of the per-name lock: "", "owner" or "reaper".
  var lock: str
  var generations: int
  /// Ghost: a delete removed a container it had not verified.
  var foreignDelete: bool

  action init = all {
    slot' = Vacant,
    owner' = Idle,
    cli' = NoCommand,
    reaper' = Watching,
    registry' = Set(),
    lock' = "",
    generations' = 0,
    foreignDelete' = false,
  }

  def holds(gen: int): bool = match slot {
    | Vacant => false
    | Occupied(c) => c.gen == gen
  }

  /// What a delete command aimed at `gen` removes under the backend's addressing.
  def removes(gen: int): bool = slot != Vacant and (BY_NAME or holds(gen))

  /// The owner draws a random creation label and, by design, registers it.
  action prepare = all {
    owner == Idle,
    generations < MAX_GENERATIONS,
    generations' = generations + 1,
    owner' = Prepared(generations + 1),
    registry' = if (REGISTER_FIRST) registry.union(Set(generations + 1)) else registry,
    slot' = slot, cli' = cli, reaper' = reaper, lock' = lock, foreignDelete' = foreignDelete,
  }

  action spawnCreate = all {
    match owner {
      | Prepared(g) => all { owner' = Creating(g), cli' = CreateCommand(g) }
      | _ => all { false, owner' = owner, cli' = cli }
    },
    slot' = slot, reaper' = reaper, registry' = registry, lock' = lock,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  /// The backend creates the container, or reports a name conflict: then
  /// nothing was created and there is nothing to reap.
  action executeCreate = all {
    match cli {
      | CreateCommand(g) =>
          if (slot == Vacant) all {
            slot' = Occupied({ gen: g, owned: true }),
            cli' = StartCommand(g),
            owner' = owner,
            registry' = registry,
          } else all {
            slot' = slot,
            cli' = NoCommand,
            owner' = if (owner == Dead) Dead else Idle,
            registry' = if (owner == Dead) registry else registry.exclude(Set(g)),
          }
      | _ => all { false, slot' = slot, cli' = cli, owner' = owner, registry' = registry }
    },
    reaper' = reaper, lock' = lock, generations' = generations, foreignDelete' = foreignDelete,
  }

  /// Starting can fail (a port is taken): the container then stays behind in
  /// the created state and the owner has to roll it back.
  action executeStart(succeeds: bool): bool = all {
    match cli {
      | StartCommand(g) => all {
          owner' =
            if (owner == Dead) Dead
            else if (succeeds and holds(g)) Up(g)
            else Terminating(g),
          registry' =
            if (owner == Dead or REGISTER_FIRST) registry else registry.union(Set(g)),
        }
      | _ => all { false, owner' = owner, registry' = registry }
    },
    cli' = NoCommand,
    slot' = slot, reaper' = reaper, lock' = lock,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  action terminate = all {
    match owner {
      | Up(g) => owner' = Terminating(g)
      | _ => all { false, owner' = owner }
    },
    slot' = slot, cli' = cli, reaper' = reaper, registry' = registry, lock' = lock,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  /// Docker deletes by ID right away; Apple first takes the name lock.
  action beginDelete = all {
    match owner {
      | Terminating(g) =>
          if (BY_NAME) all {
            lock == "",
            lock' = "owner",
            owner' = Rechecking(g),
            cli' = cli,
          } else all {
            lock' = lock,
            owner' = Deleting(g),
            cli' = DeleteCommand(g),
          }
      | _ => all { false, lock' = lock, owner' = owner, cli' = cli }
    },
    slot' = slot, reaper' = reaper, registry' = registry,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  action recheck = all {
    match owner {
      | Rechecking(g) =>
          if (holds(g)) all {
            owner' = Deleting(g),
            cli' = DeleteCommand(g),
            lock' = lock,
            registry' = registry,
          } else all {
            owner' = Idle,
            cli' = cli,
            lock' = "",
            registry' = registry.exclude(Set(g)),
          }
      | _ => all { false, owner' = owner, cli' = cli, lock' = lock, registry' = registry }
    },
    slot' = slot, reaper' = reaper, generations' = generations, foreignDelete' = foreignDelete,
  }

  action executeDelete = all {
    match cli {
      | DeleteCommand(g) => all {
          slot' = if (removes(g)) Vacant else slot,
          foreignDelete' = (foreignDelete or (removes(g) and not(holds(g)))),
          owner' = if (owner == Dead) Dead else Idle,
          registry' = if (owner == Dead) registry else registry.exclude(Set(g)),
        }
      | _ => all {
          false,
          slot' = slot, foreignDelete' = foreignDelete, owner' = owner, registry' = registry,
        }
    },
    cli' = NoCommand,
    lock' = if (lock == "owner") "" else lock,
    reaper' = reaper, generations' = generations,
  }

  /// SIGKILL, `process.exit()`, an uncaught exception, or a normal exit that
  /// forgot to clean up. The delete CLI inherited the lock and keeps it.
  action die = all {
    owner != Dead,
    owner' = Dead,
    lock' = if (lock == "owner" and cli == NoCommand) "" else lock,
    slot' = slot, cli' = cli, reaper' = reaper, registry' = registry,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  val createInFlight = match cli {
    | CreateCommand(_) => true
    | StartCommand(_) => true
    | _ => false
  }

  action endOfFile = all {
    reaper == Watching,
    owner == Dead,
    PIPE_INHERITED implies not(createInFlight),
    reaper' = if (registry == Set()) Done else Reaping,
    slot' = slot, owner' = owner, cli' = cli, registry' = registry, lock' = lock,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  action reapNext = all {
    reaper == Reaping,
    BY_NAME implies lock == "",
    registry != Set(),
    nondet g = registry.oneOf()
    reaper' = Inspecting(g),
    lock' = if (BY_NAME) "reaper" else lock,
    slot' = slot, owner' = owner, cli' = cli, registry' = registry,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  /// Forget entry g; the reaper is done once nothing is left.
  def afterEntry(g: int): Reaper = if (registry.exclude(Set(g)) == Set()) Done else Reaping

  action reaperInspects = all {
    match reaper {
      | Inspecting(g) =>
          if (holds(g)) all {
            reaper' = Removing(g), registry' = registry, lock' = lock,
          } else all {
            reaper' = afterEntry(g),
            registry' = registry.exclude(Set(g)),
            lock' = if (lock == "reaper") "" else lock,
          }
      | _ => all { false, reaper' = reaper, registry' = registry, lock' = lock }
    },
    slot' = slot, owner' = owner, cli' = cli,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  action reaperDeletes = all {
    match reaper {
      | Removing(g) => all {
          slot' = if (removes(g)) Vacant else slot,
          foreignDelete' = (foreignDelete or (removes(g) and not(holds(g)))),
          reaper' = afterEntry(g),
          registry' = registry.exclude(Set(g)),
        }
      | _ => all {
          false,
          slot' = slot, foreignDelete' = foreignDelete, reaper' = reaper, registry' = registry,
        }
    },
    lock' = if (lock == "reaper") "" else lock,
    owner' = owner, cli' = cli, generations' = generations,
  }

  /// Another cooperating process creates and later removes its own container
  /// under the same name. Its name-addressed delete respects the lock too.
  action strangerCreates = all {
    slot == Vacant,
    generations < MAX_GENERATIONS,
    generations' = generations + 1,
    slot' = Occupied({ gen: generations + 1, owned: false }),
    owner' = owner, cli' = cli, reaper' = reaper, registry' = registry, lock' = lock,
    foreignDelete' = foreignDelete,
  }

  action strangerDeletes = all {
    match slot {
      | Occupied(c) => not(c.owned)
      | Vacant => false
    },
    BY_NAME implies lock == "",
    slot' = Vacant,
    owner' = owner, cli' = cli, reaper' = reaper, registry' = registry, lock' = lock,
    generations' = generations, foreignDelete' = foreignDelete,
  }

  action step = any {
    prepare,
    spawnCreate,
    executeCreate,
    executeStart(true),
    executeStart(false),
    terminate,
    beginDelete,
    recheck,
    executeDelete,
    die,
    endOfFile,
    reapNext,
    reaperInspects,
    reaperDeletes,
    strangerCreates,
    strangerDeletes,
  }

  /// Once the reaper is done and no CLI is left, nothing of the owner remains.
  invariant noLeak = (reaper == Done and cli == NoCommand) implies (match slot {
    | Occupied(c) => not(c.owned)
    | Vacant => true
  })

  /// Neither the owner nor the reaper ever deletes somebody else's container.
  invariant noForeignDelete = not(foreignDelete)

  /// The reaper stays passive while the owner is alive.
  invariant reaperIsPassive = owner != Dead implies reaper == Watching

  observation reaperRemovedAContainer = match reaper {
    | Removing(_) => true
    | _ => false
  }

  observation strangerSurvivedTheReaper = reaper == Done and (match slot {
    | Occupied(c) => not(c.owned)
    | Vacant => false
  })
}

/// Docker: the reaper resolves the name to an ID and deletes that ID.
module reaper_docker {
  import reaper(BY_NAME = false, REGISTER_FIRST = true, PIPE_INHERITED = true,
    MAX_GENERATIONS = 4).*
}

/// Apple Container: the reaper deletes by name under the shared name lock.
module reaper_apple {
  import reaper(BY_NAME = true, REGISTER_FIRST = true, PIPE_INHERITED = true,
    MAX_GENERATIONS = 4).*
}

/// Ablation: registering after the create misses a crash in between.
module reaper_registering_late {
  import reaper(BY_NAME = false, REGISTER_FIRST = false, PIPE_INHERITED = true,
    MAX_GENERATIONS = 4).*
}

/// Ablation: EOF at the owner's death misses a create that is still running.
module reaper_without_inheritance {
  import reaper(BY_NAME = false, REGISTER_FIRST = true, PIPE_INHERITED = false,
    MAX_GENERATIONS = 4).*
}
