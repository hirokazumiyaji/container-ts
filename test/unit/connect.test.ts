import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseRemoteHost, resolveTarget } from "../../src/backend/connect.ts";
import { isContainerError } from "../../src/errors.ts";

describe("parseRemoteHost", () => {
  const endpoints: Record<string, string | undefined> = {
    "unix:///var/run/docker.sock": undefined,
    "npipe:////./pipe/docker_engine": undefined,
    "tcp://127.0.0.1:2375": undefined,
    "tcp://localhost:2375": undefined,
    "tcp://[::1]:2375": undefined,
    "tcp://:2375": undefined,
    "tcp://docker:2375": "docker",
    "docker:2375": "docker",
    "tcp://10.0.0.5:2376": "10.0.0.5",
    "tcp://[fd00::5]:2376": "fd00::5",
    "ssh://user@ci.example": "ci.example",
    "ssh://user@ci.example:22": "ci.example",
  };
  for (const [endpoint, host] of Object.entries(endpoints)) {
    it(`${endpoint} is ${host ?? "this machine"}`, () => {
      assert.equal(parseRemoteHost(endpoint), host);
    });
  }
});

describe("resolveTarget", () => {
  it("pins an explicit Docker host without asking the CLI", async () => {
    assert.deepEqual(
      await resolveTarget({ backend: "docker", binary: "/none", dockerHost: "tcp://ci:2375" }),
      {
        kind: "docker",
        binary: "/none",
        globalArgs: ["--host", "tcp://ci:2375"],
        remoteHost: "ci",
      },
    );
  });

  it("knows the socket of a daemon on this machine", async () => {
    const target = await resolveTarget({ backend: "docker", dockerHost: "unix:///run/d.sock" });
    assert.equal(target.socketPath, "/run/d.sock");
    assert.equal(target.remoteHost, undefined);
  });

  it("reports a missing CLI as an unavailable backend", async () => {
    await assert.rejects(resolveTarget({ backend: "docker", binary: "/none/docker" }), (error) =>
      isContainerError(error, "BACKEND_UNAVAILABLE"),
    );
  });

  it("rejects options of another backend", async () => {
    await assert.rejects(resolveTarget({ backend: "apple", dockerContext: "ci" }), (error) =>
      isContainerError(error, "UNSUPPORTED_CAPABILITY"),
    );
    await assert.rejects(
      resolveTarget({ backend: "docker", dockerContext: "ci", dockerHost: "tcp://ci" }),
      (error) => isContainerError(error, "INVALID_CONFIG"),
    );
  });
});
