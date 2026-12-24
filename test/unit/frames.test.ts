import assert from "node:assert/strict";
import { PassThrough, Readable } from "node:stream";
import { buffer, text } from "node:stream/consumers";
import { describe, it } from "node:test";
import { demultiplex } from "../../src/backend/frames.ts";

function frame(stream: number, payload: string | Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(Buffer.byteLength(payload), 4);
  return Buffer.concat([header, Buffer.from(payload)]);
}

describe("demultiplex", () => {
  const bytes = Buffer.concat([frame(1, "a"), frame(2, ""), frame(2, "bc"), frame(1, "déf")]);

  it("separates the streams, wherever the chunks are split", async () => {
    for (let size = 1; size <= bytes.length; size += 1) {
      const chunks = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
        bytes.subarray(index * size, (index + 1) * size),
      );
      const [out, err] = [new PassThrough(), new PassThrough()];
      const [stdout, stderr] = await Promise.all([
        text(out),
        text(err),
        demultiplex(Readable.from(chunks), out, err),
      ]);
      assert.deepEqual([stdout, stderr], ["adéf", "bc"], `chunks of ${size}`);
    }
  });

  it("can keep them together, in order", async () => {
    const both = new PassThrough();
    const [output] = await Promise.all([
      text(both),
      demultiplex(Readable.from([bytes]), both, both),
    ]);
    assert.equal(output, "abcdéf");
  });

  it("does not buffer what is not read", async () => {
    const [out, err] = [new PassThrough(), new PassThrough()];
    let sent = 0;
    const source = Readable.from(
      (function* () {
        for (; sent < 100; sent += 1) {
          yield frame(1, Buffer.alloc(64 * 1024));
        }
      })(),
    );
    const received = demultiplex(source, out, err);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    assert.ok(sent < 50, `sent ${sent} of 100 chunks to a reader that does not read`);
    err.resume();
    assert.equal((await buffer(out)).length, 100 * 64 * 1024);
    await received;
  });
});
