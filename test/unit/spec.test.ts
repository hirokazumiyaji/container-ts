import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isContainerError } from "../../src/errors.ts";
import type { RunOptions } from "../../src/options.ts";
import { fingerprint, parseSpec } from "../../src/spec.ts";

const parse = (options: RunOptions, image = "redis:7") => parseSpec(image, options, undefined);

describe("parseSpec", () => {
  it("fills in defaults", () => {
    const spec = parse({ exposedPorts: [6379, "53/udp"] });
    assert.match(spec.name, /^containerts-[0-9a-f]{12}$/);
    assert.equal(spec.pull, "missing");
    assert.equal(spec.reuse, undefined);
    assert.deepEqual(spec.create.exposed, [
      { port: 6379, protocol: "tcp" },
      { port: 53, protocol: "udp" },
    ]);
  });

  it("parses published ports", () => {
    const { published } = parse({
      publishedPorts: ["127.0.0.1:18080:80", "8443:443/tcp", "[::1]:53:53/udp", "127.0.0.1::81"],
    }).create;
    assert.deepEqual(published, [
      { port: 80, protocol: "tcp", hostPort: 18080, hostIp: "127.0.0.1" },
      { port: 443, protocol: "tcp", hostPort: 8443 },
      { port: 53, protocol: "udp", hostPort: 53, hostIp: "::1" },
      { port: 81, protocol: "tcp", hostPort: 0, hostIp: "127.0.0.1" },
    ]);
  });

  const invalid: Record<string, RunOptions> = {
    "a flag as name": { name: "--privileged" },
    "a name with a slash": { name: "a/b" },
    "port 0": { exposedPorts: [0] },
    "a port that is too large": { exposedPorts: [65536] },
    "an unknown protocol": { exposedPorts: ["80/sctp"] },
    "a duplicate port": { exposedPorts: [80, "80/tcp"] },
    "a host name as binding address": { publishedPorts: ["localhost:80:80"] },
    "a binding without host port": { publishedPorts: ["80"] },
    "a line break in a value": { env: { KEY: "a\nINJECTED=1" } },
    "a variable name with =": { env: { "A=B": "c" } },
    "a comment as variable name": { env: { "#A": "c" } },
    "NUL in the command": { command: ["a\0b"] },
    "a flag as entrypoint": { entrypoint: "--rm" },
    "a reserved label": { labels: { "com.github.hirokazumiyaji.container-ts.creation": "x" } },
    "a control character in a label": { labels: { key: "a\u001bb" } },
    "a mount option as target": {
      mounts: [{ type: "volume", source: "data", target: "/data,readonly" }],
    },
    "a relative bind source": { mounts: [{ type: "bind", source: "data", target: "/data" }] },
    "a relative mount target": { mounts: [{ type: "tmpfs", target: "data" }] },
    "a relative file target": { files: [{ content: "", target: "etc/x" }] },
    "zero cpus": { cpus: 0 },
    "a malformed size": { memory: "1 GB" },
    "a lowercase capability": { capAdd: ["net_admin"] },
    "a fractional ulimit": { ulimits: { nofile: { soft: 1.5 } } },
    "a host name as DNS server": { dns: ["dns.example"] },
    "a malformed platform": { platform: "arm64" },
    "a relative working directory": { workDir: "app" },
    "reuse without a name": { reuse: true },
  };
  for (const [what, options] of Object.entries(invalid)) {
    it(`rejects ${what}`, () => {
      assert.throws(
        () => parse(options),
        (error) => isContainerError(error, "INVALID_CONFIG"),
      );
    });
  }

  it("rejects a flag as image", () => {
    assert.throws(() => parse({}, "--privileged"), /valid image reference/);
  });

  it("does not echo the value of an invalid variable", () => {
    assert.throws(
      () => parse({ env: { PASSWORD: "hunter2\n" } }),
      (error: Error) => !error.message.includes("hunter2") && error.message.includes("PASSWORD"),
    );
  });
});

describe("fingerprint", () => {
  const base: RunOptions = { name: "db", reuse: true, env: { A: "1", B: "2" }, exposedPorts: [1] };
  const of = (options: RunOptions): string => fingerprint(parse({ ...base, ...options }));

  it("ignores the order of keys and what does not shape the container", () => {
    assert.equal(of({ env: { B: "2", A: "1" } }), of({}));
    assert.equal(of({ pull: "always", onReady: () => {} }), of({}));
  });

  it("covers every option that shapes the container", () => {
    const variants: RunOptions[] = [
      { env: { A: "1", B: "3" } },
      { exposedPorts: [2] },
      { command: ["x"] },
      { labels: { a: "b" } },
      { memory: "1G" },
      { platform: "linux/amd64" },
      { files: [{ content: "a", target: "/a" }] },
      { files: [{ content: "b", target: "/a" }] },
    ];
    const all = [of({}), ...variants.map(of)];
    assert.equal(new Set(all).size, all.length);
  });

  it("does not contain file contents or variables", () => {
    assert.match(of({ env: { SECRET: "hunter2" } }), /^[0-9a-f]{64}$/);
  });
});
