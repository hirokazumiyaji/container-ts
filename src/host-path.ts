import { stat } from "node:fs/promises";
import { invalidConfig } from "./errors.ts";

/** Something to copy or mount must exist on this machine. */
export async function requireHostPath(option: string, path: string): Promise<void> {
  await stat(path).catch((cause: unknown) => {
    throw invalidConfig(option, `${path} is not accessible: ${String(cause)}`);
  });
}
