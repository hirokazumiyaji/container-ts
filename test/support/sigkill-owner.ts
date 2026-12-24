// Runs a real container and dies meanwhile or afterwards. See lifecycle.test.ts.
import { Client } from "../../src/client.ts";
import type { BackendKind } from "../../src/options.ts";
import { ALPINE } from "./backends.ts";

const [, , backend, name, when] = process.argv;
const client = new Client({ backend: backend as BackendKind });
if (when === "after-create") {
  await client.run(ALPINE, { name: name!, command: ["sleep", "300"] });
  process.kill(process.pid, "SIGKILL");
} else {
  void client.run(ALPINE, { name: name!, command: ["sleep", "300"] });
  // Just long enough for the CLI to have been started. Ctrl+C reaches the
  // whole process group, and thereby the CLI, too.
  setTimeout(() => {
    if (when === "by-interrupt") {
      process.kill(0, "SIGINT");
    } else {
      process.kill(process.pid, "SIGKILL");
    }
  }, 150);
}
