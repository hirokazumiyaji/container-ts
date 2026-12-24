import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, it } from "node:test";
import { isContainerError } from "../../src/errors.ts";
import { mergeLines } from "../../src/lines.ts";
import { createRedactor } from "../../src/redact.ts";
import { extractSingleFile } from "../../src/tar.ts";

describe("withPrivateFile", () => {
  it("exists only for the call and only for this user", async () => {
    const { withPrivateFile } = await import("../../src/temp.ts");
    const path = await withPrivateFile("secret", 0o644, async (file) => {
      assert.equal(await readFile(file, "utf8"), "secret");
      assert.equal((await stat(file)).mode & 0o777, 0o644);
      assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
      return file;
    });
    assert.equal(existsSync(dirname(path)), false);
  });

  it("removes the file when the call fails", async () => {
    const { withPrivateFile } = await import("../../src/temp.ts");
    let path = "";
    await assert.rejects(
      withPrivateFile("secret", 0o600, (file) => {
        path = file;
        return Promise.reject(new Error("CLI failed"));
      }),
      /CLI failed/,
    );
    assert.equal(existsSync(dirname(path)), false);
  });

  it("removes old leftovers of killed processes, but not recent files", async () => {
    const old = await mkdtemp(join(tmpdir(), "container-ts-"));
    const recent = await mkdtemp(join(tmpdir(), "container-ts-"));
    try {
      await writeFile(join(old, "content"), "secret");
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000);
      await utimes(old, twoHoursAgo, twoHoursAgo);
      // The sweep runs once per process, so load a second instance.
      const fresh = (await import(
        `../../src/temp.ts?${Date.now()}`
      )) as typeof import("../../src/temp.ts");
      await fresh.withPrivateFile("", 0o600, () => Promise.resolve());
      assert.equal(existsSync(old), false);
      assert.equal(existsSync(recent), true);
    } finally {
      await rm(recent, { recursive: true });
    }
  });
});

describe("createRedactor", () => {
  it("replaces secrets, the longest one first", () => {
    const redact = createRedactor(["pass", "password1", "dev"]);
    assert.equal(redact("password1 pass dev"), "[REDACTED] [REDACTED] dev");
  });
});

describe("mergeLines", () => {
  const collect = (...sources: Readable[]): Promise<unknown[]> => mergeLines(sources).toArray();

  it("joins chunks and keeps characters that span two of them", async () => {
    const bytes = Buffer.from("héllo\r\nwörld");
    const chunks = [bytes.subarray(0, 2), bytes.subarray(2, 9), bytes.subarray(9)];
    assert.deepEqual(await collect(Readable.from(chunks, { objectMode: false })), [
      "héllo",
      "wörld",
    ]);
  });

  it("keeps the lines of two sources apart", async () => {
    const [a, b] = [new PassThrough(), new PassThrough()];
    const lines = collect(a, b);
    a.write("first ");
    b.write("second\n");
    a.end("half\n");
    b.end();
    assert.deepEqual(new Set(await lines), new Set(["first half", "second"]));
  });

  it("drops the rest of an endless line, but not the lines after it", async () => {
    const chunks = [...Array.from({ length: 3 }, () => Buffer.alloc(700_000, "x")), "\nready\n"];
    const [long, ready] = (await collect(Readable.from(chunks, { objectMode: false }))) as string[];
    assert.equal(long!.length, 1024 * 1024);
    assert.equal(ready, "ready");
  });

  it("ends when a source is destroyed", async () => {
    const source = new PassThrough();
    const lines = collect(source);
    source.write("a\n");
    setImmediate(() => source.destroy());
    assert.deepEqual(await lines, ["a"]);
  });
});

describe("extractSingleFile", () => {
  function entry(type: string, content: string, size: number = content.length): Buffer {
    const header = Buffer.alloc(512);
    header.write("file", 0);
    header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    header.write(type, 156);
    const body = Buffer.alloc(Math.ceil(content.length / 512) * 512);
    body.write(content);
    return Buffer.concat([header, body]);
  }
  const rejects = (archive: Buffer, message: RegExp): void =>
    assert.throws(
      () => extractSingleFile(archive, "/f", 100),
      (error: Error) => isContainerError(error, "COPY_REJECTED") && message.test(error.message),
    );

  it("returns the content after skipping extended headers", () => {
    const archive = Buffer.concat([entry("x", "30 mtime=1\n"), entry("0", "hello")]);
    assert.equal(extractSingleFile(archive, "/f", 100).toString(), "hello");
  });

  it("does not take a file of 8 GiB or more for an empty one", () => {
    const extended = entry("x", "30 mtime=1\n19 size=9663676416\n");
    rejects(Buffer.concat([extended, entry("0", "")]), /has 9663676416 bytes, limit 100/);
  });

  it("rejects links, directories, and files that are too large or cut off", () => {
    rejects(entry("2", ""), /not a regular file/);
    rejects(entry("5", ""), /not a regular file/);
    rejects(entry("0", "x".repeat(101)), /limit 100/);
    rejects(entry("0", "x", 99).subarray(0, 520), /incompletely/);
    rejects(Buffer.alloc(0), /incompletely/);
  });
});
