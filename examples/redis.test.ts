import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { it } from "node:test";
import { cleanup, run } from "@hirokazumiyaji/container-ts";
import { forListeningPort } from "@hirokazumiyaji/container-ts/wait";

it("stores a value in Redis", async (t) => {
  const redis = cleanup(
    t,
    await run("public.ecr.aws/docker/library/redis:7-alpine", {
      exposedPorts: [6379],
      waitFor: forListeningPort(6379),
    }),
  );

  // A real test would hand `redis://${endpoint}` to its Redis client.
  const { host, port } = await redis.endpoint(6379);
  const socket = connect(port, host);
  socket.write("SET greeting hello\r\n");
  const [reply] = (await once(socket, "data")) as [Buffer];
  socket.destroy();
  assert.equal(reply.toString(), "+OK\r\n");

  const { stdout } = await redis.exec(["redis-cli", "GET", "greeting"]);
  assert.equal(stdout, "hello\n");
});
