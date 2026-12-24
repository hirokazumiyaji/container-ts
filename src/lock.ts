import { constants } from "node:fs";
import { type FileHandle, mkdir, open } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { delay } from "./delay.ts";

export interface HeldLock {
  /** Hand this to a child process to extend the lock to the child's life. */
  readonly fd: number;
  release(): Promise<void>;
}

/** Serializes operations on one container name between processes. */
export interface NameLocks {
  acquire(name: string, signal?: AbortSignal): Promise<HeldLock>;
}

/**
 * BSD `open` flag, missing from `fs.constants`: take an flock-style lock as
 * part of opening. It belongs to the open file description, so the kernel
 * releases it only when the last process holding a duplicate has exited.
 */
const O_EXLOCK = 0x20;
const POLL_MS = 25;

/**
 * Kernel locks on macOS, the only platform where containers are addressed by
 * name. Lock files stay behind on purpose: removing one could split its
 * waiters over two different files.
 */
export class FileNameLocks implements NameLocks {
  async acquire(name: string, signal?: AbortSignal): Promise<HeldLock> {
    // The account's home, not $HOME: cooperating processes must agree on it.
    const directory = join(userInfo().homedir, "Library", "Caches", "container-ts", "locks");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK;
    for (;;) {
      signal?.throwIfAborted();
      let file: FileHandle;
      try {
        file = await open(join(directory, `${name}.lock`), flags, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") {
          throw error;
        }
        await delay(POLL_MS, signal);
        continue;
      }
      return { fd: file.fd, release: () => file.close() };
    }
  }
}
