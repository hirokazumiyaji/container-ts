#!/usr/bin/env node
// A `docker` for tests across real processes. Each container is a file in the
// directory $FAKE_DOCKER_STATE, named after the container.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const state = process.env["FAKE_DOCKER_STATE"];
// Skips `--host X`, which selects the daemon.
const [command, ...args] = process.argv.slice(4);

const idOf = (name) =>
  createHash("sha256")
    .update(readFileSync(join(state, name)))
    .digest("hex");
const find = (target) =>
  readdirSync(state).find((name) => name === target || idOf(name) === target);
const flag = (name) => args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []));

/** The part of the Docker API that running and reaping needs. */
function answer(method, path) {
  const [, kind, target] = /^\/v[\d.]+\/(\w+)\/([^/?]+)/.exec(path);
  if (kind === "images") {
    return { Id: "sha256:1" };
  }
  const name = find(target);
  if (name === undefined) {
    return undefined;
  }
  if (method === "DELETE") {
    if (existsSync(join(state, name))) {
      rmSync(join(state, name));
    }
    return {};
  }
  return {
    Id: idOf(name),
    Name: `/${name}`,
    Image: "sha256:1",
    Created: new Date(),
    State: { Status: "running", ExitCode: 0 },
    Config: { Image: "x", Labels: JSON.parse(readFileSync(join(state, name), "utf8")) },
    NetworkSettings: { Ports: {}, Networks: {} },
  };
}

switch (command) {
  case "run": {
    writeFileSync(`${state}.running`, "");
    await sleep(Number(process.env["FAKE_DOCKER_RUN_MS"] ?? 0));
    const [name] = flag("--name");
    const labels = Object.fromEntries(flag("--label").map((label) => label.split("=")));
    writeFileSync(join(state, name), JSON.stringify(labels));
    console.log(idOf(name));
    break;
  }
  case "system": {
    const server = createServer((request, response) => {
      const body = answer(request.method, request.url);
      response.statusCode = body === undefined ? 404 : 200;
      response.end(JSON.stringify(body ?? { message: `No such container: ${request.url}` }));
    });
    server.emit("connection", new Socket({ fd: 0 }));
    break;
  }
  default:
    throw new Error(`unexpected command ${command}`);
}
