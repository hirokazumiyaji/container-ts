// Runs a container and then waits to be killed. See reaper.test.ts.
import { fileURLToPath } from "node:url";
import { Client } from "../../src/client.ts";

const client = new Client({
  backend: "docker",
  binary: fileURLToPath(new URL("fake-docker.js", import.meta.url)),
  dockerHost: "unix:///fake.sock",
});
const container = await client.run("redis:7", { name: "db" });
if (process.argv[2] === "terminate") {
  await container.terminate();
  // Nothing may keep this process alive now, the reaper included.
} else {
  console.log("up");
  setInterval(() => {}, 1_000);
}
