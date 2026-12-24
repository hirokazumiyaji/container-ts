// Runs a real container and then waits to be killed. See lifecycle.test.ts.
import { Client } from "../../src/client.ts";
import type { BackendKind } from "../../src/options.ts";
import { ALPINE } from "./backends.ts";

const [, , backend, name, when] = process.argv;
const client = new Client({ backend: backend as BackendKind });
if (when === "during-create") {
  void client.run(ALPINE, { name: name!, command: ["sleep", "300"] });
  // Just long enough for the CLI to have been started.
  setTimeout(() => process.kill(process.pid, "SIGKILL"), 150);
} else {
  await client.run(ALPINE, { name: name!, command: ["sleep", "300"] });
  process.kill(process.pid, "SIGKILL");
}
