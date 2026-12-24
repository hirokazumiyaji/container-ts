import type { ExecOptions } from "../container.ts";
import { createRedactor } from "../redact.ts";
import { checkEnv } from "../validate.ts";
import { checkWaitOptions, poll, type WaitOptions, type WaitStrategy } from "./strategy.ts";

const DEFAULT_INTERVAL_MS = 250;

export type ExecWaitOptions = WaitOptions &
  Pick<ExecOptions, "env" | "user" | "workDir"> & {
    /** Defaults to 0. */
    readonly exitCode?: number;
    /** Additionally judges the command's stdout. */
    readonly output?: string | RegExp;
  };

/** Ready once `command`, run inside the container, succeeds. */
export function forExec(command: readonly string[], options: ExecWaitOptions = {}): WaitStrategy {
  checkWaitOptions(options);
  const { env = {}, user, workDir, exitCode = 0, output = "" } = options;
  checkEnv("forExec env", env);
  const redact = createRedactor(Object.values(env));
  const pattern =
    output instanceof RegExp ? new RegExp(output, output.flags.replace(/[gy]/g, "")) : output;

  return {
    waitUntilReady: (container, signal) =>
      poll(
        `forExec(${command[0]})`,
        container,
        signal,
        { intervalMs: DEFAULT_INTERVAL_MS, ...options },
        async (deadline) => {
          const result = await container.exec(command, {
            env,
            signal: deadline,
            ...(user !== undefined && { user }),
            ...(workDir !== undefined && { workDir }),
          });
          if (result.exitCode !== exitCode) {
            const printed = (result.stderr || result.stdout).trim();
            // Redacted as a whole: cutting first could leave half a secret.
            const detail = container.redact(redact(printed)).slice(-500);
            throw new Error(`exit code ${result.exitCode}: ${detail}`);
          }
          return pattern instanceof RegExp
            ? pattern.test(result.stdout)
            : result.stdout.includes(pattern);
        },
      ),
  };
}
