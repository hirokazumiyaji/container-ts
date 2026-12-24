/**
 * Get-or-create of one named, shared container by cooperating processes.
 *
 * Every step is one backend CLI call (or one file-lock operation), because
 * that is the granularity at which processes interleave in reality. A process
 * may crash at any point; a CLI child it already spawned keeps running.
 *
 * The properties answer two questions:
 *   - can a delete ever remove a generation other than the one it verified?
 *   - can the name lock outlive everyone who needs it?
 */
module reuse {
  type Proc = str
  type Status = Created | Running | Stopped
  type Slot = Vacant | Occupied({ gen: int, status: Status })

  /// A CLI child process in flight. `docker run` and `container run` are two
  /// backend operations: the name is taken before the process starts.
  type Target = { gen: int, force: bool }
  type Command = NoCommand | CreateCommand(int) | StartCommand(int) | DeleteCommand(Target)

  type Phase =
    | Observing
    | Creating(int)
    | Recycling(int)
    | Terminating(int)
    | Rechecking(Target)
    | Deleting(Target)
    | Attached(int)
    | Ready(int)
    | Failed
    | Crashed

  /// Apple Container addresses containers by name; Docker by immutable ID.
  const BY_NAME: bool
  /// Serialize "verify the generation, then delete the name" with a file lock.
  const USE_LOCK: bool
  /// The delete CLI inherits the lock's file descriptor, so the kernel keeps
  /// the lock until that child exits even when its parent was killed.
  const LOCK_INHERITED: bool
  /// "Created, but not started yet" can be told from "stopped". The Apple CLI
  /// calls both "stopped"; only the start date tells them apart.
  const CREATED_VISIBLE: bool
  const PROCS: Set[Proc]
  const MAX_GENERATIONS: int

  var slot: Slot
  var phase: Proc -> Phase
  var cli: Proc -> Command
  /// The process whose open file description holds the lock, or "".
  var lock: Proc
  var generations: int
  /// Ghosts: what a delete actually removed.
  var foreignDelete: bool
  var recycledRunning: bool
  /// Ghost: a container vanished between its creation and its start.
  var sabotagedStart: bool

  action init = all {
    slot' = Vacant,
    phase' = PROCS.mapBy(_ => Observing),
    cli' = PROCS.mapBy(_ => NoCommand),
    lock' = "",
    generations' = 0,
    foreignDelete' = false,
    recycledRunning' = false,
    sabotagedStart' = false,
  }

  def occupiedBy(gen: int): bool = match slot {
    | Vacant => false
    | Occupied(c) => c.gen == gen
  }

  def isRunning(gen: int): bool = slot == Occupied({ gen: gen, status: Running })

  /// `inspect NAME`, and the decision taken from that one snapshot.
  action observe(p: Proc): bool = all {
    phase.get(p) == Observing,
    match slot {
      | Vacant => all {
          generations < MAX_GENERATIONS,
          generations' = generations + 1,
          phase' = phase.set(p, Creating(generations + 1)),
          cli' = cli.set(p, CreateCommand(generations + 1)),
        }
      | Occupied(c) => all {
          // Modeled assumption: a created container is only treated as stale
          // after a grace period longer than the gap between create and start.
          (c.status == Created and CREATED_VISIBLE)
            implies PROCS.forall(q => cli.get(q) != StartCommand(c.gen)),
          phase' = phase.set(p, if (c.status == Running) Attached(c.gen) else Recycling(c.gen)),
          generations' = generations,
          cli' = cli,
        }
    },
    slot' = slot,
    lock' = lock,
    foreignDelete' = foreignDelete,
    recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// `open(O_EXLOCK)` on the per-name lock file.
  action acquireLock(p: Proc): bool = all {
    BY_NAME and USE_LOCK,
    lock == "",
    match phase.get(p) {
      | Recycling(g) => phase' = phase.set(p, Rechecking({ gen: g, force: false }))
      | Terminating(g) => phase' = phase.set(p, Rechecking({ gen: g, force: true }))
      | _ => all { false, phase' = phase }
    },
    lock' = p,
    slot' = slot,
    cli' = cli,
    generations' = generations,
    foreignDelete' = foreignDelete,
    recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// `inspect NAME` before a name-addressed delete.
  action recheck(p: Proc): bool = all {
    match phase.get(p) {
      | Rechecking(t) =>
          if (occupiedBy(t.gen) and (t.force or not(isRunning(t.gen)))) all {
            phase' = phase.set(p, Deleting(t)),
            cli' = cli.set(p, DeleteCommand(t)),
            lock' = lock,
          } else all {
            phase' = phase.set(p, Observing),
            cli' = cli,
            lock' = if (lock == p) "" else lock,
          }
      | _ => all { false, phase' = phase, cli' = cli, lock' = lock }
    },
    slot' = slot,
    generations' = generations,
    foreignDelete' = foreignDelete,
    recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// Without a lock the recheck runs right away; with an immutable ID there
  /// is nothing to recheck and the delete is spawned directly.
  action startDelete(p: Proc): bool = all {
    not(BY_NAME and USE_LOCK),
    val target = match phase.get(p) {
      | Recycling(g) => { gen: g, force: false }
      | Terminating(g) => { gen: g, force: true }
      | _ => { gen: 0, force: false }
    }
    all {
      target.gen != 0,
      phase' = phase.set(p, if (BY_NAME) Rechecking(target) else Deleting(target)),
      cli' = if (BY_NAME) cli else cli.set(p, DeleteCommand(target)),
    },
    slot' = slot,
    lock' = lock,
    generations' = generations,
    foreignDelete' = foreignDelete,
    recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// The backend executes a command of p, whether or not p is still alive.
  action execute(p: Proc): bool = {
    val alive = phase.get(p) != Crashed
    match cli.get(p) {
      | NoCommand => all {
          false,
          slot' = slot, cli' = cli, phase' = phase, lock' = lock,
          foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
          generations' = generations,
        }
      | CreateCommand(g) => all {
          slot' = if (slot == Vacant) Occupied({ gen: g, status: Created }) else slot,
          cli' = cli.set(p, if (slot == Vacant) StartCommand(g) else NoCommand),
          // A name conflict means that somebody else won: observe again.
          phase' = if (slot != Vacant and alive) phase.set(p, Observing) else phase,
          lock' = lock,
          foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
          generations' = generations,
        }
      | StartCommand(g) => all {
          slot' = if (occupiedBy(g)) Occupied({ gen: g, status: Running }) else slot,
          cli' = cli.set(p, NoCommand),
          phase' = if (alive) phase.set(p, if (occupiedBy(g)) Attached(g) else Failed) else phase,
          sabotagedStart' = (sabotagedStart or not(occupiedBy(g))),
          lock' = lock,
          foreignDelete' = foreignDelete, recycledRunning' = recycledRunning,
          generations' = generations,
        }
      | DeleteCommand(t) => all {
          // Both backends refuse to delete a running container unless forced.
          val running = match slot {
            | Occupied(c) => c.status == Running
            | Vacant => false
          }
          val removes = slot != Vacant and (BY_NAME or occupiedBy(t.gen)) and (t.force or not(running))
          all {
            slot' = if (removes) Vacant else slot,
            foreignDelete' = (foreignDelete or (removes and not(occupiedBy(t.gen)))),
            recycledRunning' = (recycledRunning or (removes and running and not(t.force))),
            sabotagedStart' = sabotagedStart,
          },
          cli' = cli.set(p, NoCommand),
          phase' = if (alive) phase.set(p, Observing) else phase,
          lock' = if (lock == p) "" else lock,
          generations' = generations,
        }
    }
  }

  /// The backend creates a container but cannot start it, e.g. because a port
  /// is taken. The creator cleans up before it reports the failure.
  action failStart(p: Proc): bool = all {
    match cli.get(p) {
      | StartCommand(g) => all {
          cli' = cli.set(p, NoCommand),
          phase' = if (phase.get(p) != Crashed) phase.set(p, Recycling(g)) else phase,
        }
      | _ => all { false, cli' = cli, phase' = phase }
    },
    slot' = slot, lock' = lock, generations' = generations,
    foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// The last `inspect` before `run` returns a handle.
  action verify(p: Proc): bool = all {
    match phase.get(p) {
      | Attached(g) => phase' = phase.set(p, if (isRunning(g)) Ready(g) else Failed)
      | _ => all { false, phase' = phase }
    },
    slot' = slot, cli' = cli, lock' = lock, generations' = generations,
    foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// An explicit `terminate()` on a handle, followed by another `run`.
  action terminate(p: Proc): bool = all {
    match phase.get(p) {
      | Ready(g) => phase' = phase.set(p, Terminating(g))
      | _ => all { false, phase' = phase }
    },
    slot' = slot, cli' = cli, lock' = lock, generations' = generations,
    foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// The containerized process exits on its own.
  action containerExits: bool = all {
    match slot {
      | Occupied(c) => all {
          c.status == Running,
          slot' = Occupied({ gen: c.gen, status: Stopped }),
        }
      | Vacant => all { false, slot' = slot }
    },
    phase' = phase, cli' = cli, lock' = lock, generations' = generations,
    foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  /// SIGKILL. The kernel drops the lock with the last descriptor of its open
  /// file description; an inherited descriptor keeps it until the CLI exits.
  action crash(p: Proc): bool = all {
    phase.get(p) != Crashed,
    phase' = phase.set(p, Crashed),
    lock' = if (lock == p and not(LOCK_INHERITED and cli.get(p) != NoCommand)) "" else lock,
    slot' = slot, cli' = cli, generations' = generations,
    foreignDelete' = foreignDelete, recycledRunning' = recycledRunning, sabotagedStart' = sabotagedStart,
  }

  action step = {
    nondet p = PROCS.oneOf()
    any {
      observe(p),
      acquireLock(p),
      recheck(p),
      startDelete(p),
      execute(p),
      failStart(p),
      verify(p),
      terminate(p),
      containerExits,
      crash(p),
    }
  }

  /// `step` with rare failures. Used to generate long, eventful traces for
  /// the replay test; uniformly random ones mostly end in early crashes.
  action eventfulStep = {
    nondet p = PROCS.oneOf()
    nondet luck = 1.to(20).oneOf()
    any {
      observe(p),
      acquireLock(p),
      recheck(p),
      startDelete(p),
      execute(p),
      verify(p),
      terminate(p),
      all { luck <= 10, failStart(p) },
      all { luck <= 4, containerExits },
      all { luck == 1, crash(p) },
    }
  }

  /// A delete only ever removes the generation it verified.
  invariant noForeignDelete = not(foreignDelete)

  /// Replacing a dead shared container never kills a live one.
  invariant recyclingSparesRunning = not(recycledRunning)

  /// Nobody removes a container that its creator is about to start.
  invariant startIsNeverSabotaged = not(sabotagedStart)

  /// The lock is held only while its owner, or the owner's CLI, still needs it.
  invariant lockIsNeverStranded = or {
    lock == "",
    cli.get(lock) != NoCommand,
    match phase.get(lock) {
      | Rechecking(_) => true
      | _ => false
    },
  }

  observation twoProcessesShareOneContainer =
    PROCS.exists(p => PROCS.exists(q => p != q and
      1.to(MAX_GENERATIONS).exists(g => phase.get(p) == Ready(g) and phase.get(q) == Ready(g))))

  observation stoppedContainerWasReplaced =
    PROCS.exists(p => 2.to(MAX_GENERATIONS).exists(g => phase.get(p) == Ready(g)))
}

/// Docker: immutable IDs make every delete self-guarding.
module reuse_docker {
  import reuse(BY_NAME = false, USE_LOCK = false, LOCK_INHERITED = false, CREATED_VISIBLE = true,
    PROCS = Set("a", "b", "c"), MAX_GENERATIONS = 3).*
}

/// Apple Container: name-addressed deletes under the inherited lock.
module reuse_apple {
  import reuse(BY_NAME = true, USE_LOCK = true, LOCK_INHERITED = true, CREATED_VISIBLE = true,
    PROCS = Set("a", "b", "c"), MAX_GENERATIONS = 3).*
}

/// Ablation: without the lock, "verify then delete" races.
module reuse_apple_without_lock {
  import reuse(BY_NAME = true, USE_LOCK = false, LOCK_INHERITED = false, CREATED_VISIBLE = true,
    PROCS = Set("a", "b", "c"), MAX_GENERATIONS = 3).*
}

/// Ablation: a lock that dies with its owner does not cover the orphaned CLI.
module reuse_apple_without_inheritance {
  import reuse(BY_NAME = true, USE_LOCK = true, LOCK_INHERITED = false, CREATED_VISIBLE = true,
    PROCS = Set("a", "b", "c"), MAX_GENERATIONS = 3).*
}

/// Ablation: believing the Apple CLI that a container is "stopped" before it
/// was started. An earlier version of the implementation did.
module reuse_apple_created_looks_stopped {
  import reuse(BY_NAME = true, USE_LOCK = true, LOCK_INHERITED = true, CREATED_VISIBLE = false,
    PROCS = Set("a", "b", "c"), MAX_GENERATIONS = 3).*
}
