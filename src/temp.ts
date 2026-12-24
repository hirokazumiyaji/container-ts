import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PREFIX = "container-ts-";
/** Private files live for one CLI call, so an hour-old one is a leftover. */
const STALE_MS = 60 * 60 * 1_000;

let swept: Promise<void> | undefined;

/**
 * Run `use` with the path of a file only this user can read. The file is gone
 * when the returned promise settles; what a killed process leaves behind is
 * removed by the next process.
 */
export async function withPrivateFile<T>(
  content: string | Uint8Array,
  mode: number,
  use: (path: string) => Promise<T>,
): Promise<T> {
  await (swept ??= sweep());
  // mkdtemp creates the directory with mode 0700, whatever the umask.
  const directory = await mkdtemp(join(tmpdir(), PREFIX));
  try {
    const path = join(directory, "content");
    await writeFile(path, content, { mode: 0o600, flag: "wx" });
    await chmod(path, mode);
    return await use(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Best effort: another user's or a concurrently removed entry is skipped. */
async function sweep(): Promise<void> {
  const uid = process.getuid!();
  const entries = await readdir(tmpdir());
  await Promise.allSettled(
    entries
      .filter((entry) => entry.startsWith(PREFIX))
      .map(async (entry) => {
        const path = join(tmpdir(), entry);
        const stat = await lstat(path);
        if (stat.isDirectory() && stat.uid === uid && Date.now() - stat.mtimeMs > STALE_MS) {
          await rm(path, { recursive: true, force: true });
        }
      }),
  );
}

/**
 * Hand environment variables to a CLI by file: a command line is visible to
 * every local user, and passing them through the CLI's own environment would
 * let names such as DOCKER_HOST change what the CLI does.
 */
export async function withEnvFile<T>(
  env: Readonly<Record<string, string>>,
  use: (path: string | undefined) => Promise<T>,
): Promise<T> {
  const lines = Object.entries(env).map(([key, value]) => `${key}=${value}\n`);
  return lines.length === 0 ? use(undefined) : withPrivateFile(lines.join(""), 0o600, use);
}
