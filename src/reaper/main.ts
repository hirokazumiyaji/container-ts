import { createInterface } from "node:readline";
import { connect } from "../backend/connect.ts";
import type { ReaperEntry, ReaperMessage } from "./protocol.ts";
import { reap } from "./reap.ts";

const BUDGET_MS = 120_000;

const entries = new Map<string, ReaperEntry>();
for await (const line of createInterface({ input: process.stdin })) {
  const message = parse(line);
  if (message?.op === "add") {
    entries.set(message.key, message.entry);
  } else if (message?.op === "remove") {
    entries.delete(message.key);
  }
}
await reap([...entries.values()], connect, BUDGET_MS);

/**
 * An owner killed while writing leaves a torn last line. Its create cannot
 * have started, because it waits for the registration to be written.
 */
function parse(line: string): ReaperMessage | undefined {
  try {
    return JSON.parse(line) as ReaperMessage;
  } catch {
    return undefined;
  }
}
