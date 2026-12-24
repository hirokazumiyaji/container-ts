#!/usr/bin/env node
// A `docker` for tests across real processes. Each container is a file in the
// directory $FAKE_DOCKER_STATE, named after the container.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

switch (command) {
  case "image":
    console.log(JSON.stringify([{ Id: "sha256:1" }]));
    break;
  case "run": {
    writeFileSync(`${state}.running`, "");
    await sleep(Number(process.env["FAKE_DOCKER_RUN_MS"] ?? 0));
    const [name] = flag("--name");
    const labels = Object.fromEntries(flag("--label").map((label) => label.split("=")));
    writeFileSync(join(state, name), JSON.stringify(labels));
    console.log(idOf(name));
    break;
  }
  case "inspect": {
    const name = find(args.at(-1));
    if (name === undefined) {
      console.error(`Error response from daemon: No such container: ${args.at(-1)}`);
      process.exitCode = 1;
      break;
    }
    const container = {
      Id: idOf(name),
      Name: `/${name}`,
      Image: "sha256:1",
      Created: new Date(),
      State: { Status: "running", ExitCode: 0 },
      Config: { Image: "x", Labels: JSON.parse(readFileSync(join(state, name), "utf8")) },
      NetworkSettings: { Ports: {}, Networks: {} },
    };
    console.log(JSON.stringify([container]));
    break;
  }
  case "rm": {
    const name = find(args.at(-1));
    if (name !== undefined && existsSync(join(state, name))) {
      rmSync(join(state, name));
    }
    break;
  }
  default:
    throw new Error(`unexpected command ${command}`);
}
