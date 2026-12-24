import assert from "node:assert/strict";
import { it } from "node:test";
import { cleanup, type Container, run } from "@hirokazumiyaji/container-ts";
import { forAll, forExec, forListeningPort } from "@hirokazumiyaji/container-ts/wait";

const MIGRATION = `
  CREATE TABLE users (name text PRIMARY KEY);
  INSERT INTO users VALUES ('alice'), ('bob');
`;

async function psql(postgres: Container, sql: string): Promise<string> {
  const { exitCode, stdout, stderr } = await postgres.exec(
    ["psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-tA"],
    { stdin: sql },
  );
  assert.equal(exitCode, 0, stderr);
  return stdout.trim();
}

it("queries a migrated PostgreSQL database", async (t) => {
  const postgres = cleanup(
    t,
    await run("public.ecr.aws/docker/library/postgres:18-alpine", {
      exposedPorts: [5432],
      // Never shows up on a command line, in `ps`, or in an error message.
      env: { POSTGRES_PASSWORD: "correct horse battery staple" },
      waitFor: forAll([
        forListeningPort(5432),
        // The image first starts a temporary server that only has a socket.
        forExec(["pg_isready", "-h", "127.0.0.1", "-U", "postgres"]),
      ]),
      onReady: async (container) => {
        await psql(container, MIGRATION);
      },
    }),
  );

  assert.equal(await psql(postgres, "SELECT count(*) FROM users"), "2");
});
