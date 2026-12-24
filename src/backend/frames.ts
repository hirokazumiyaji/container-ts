import type { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";

const HEADER_BYTES = 8;
const STDOUT = 1;

/**
 * Separates the output streams of a container, which the Docker API sends in
 * frames: the stream's number, three zero bytes, the length, and the payload.
 * Resolves after both targets were read; they may be the same one.
 */
export async function demultiplex(
  source: AsyncIterable<Buffer>,
  stdout: PassThrough,
  stderr: PassThrough,
): Promise<void> {
  let header = Buffer.alloc(0);
  let target = stdout;
  let remaining = 0;
  for await (const chunk of source) {
    let rest = chunk;
    while (rest.length > 0) {
      if (remaining > 0) {
        const payload = rest.subarray(0, remaining);
        rest = rest.subarray(payload.length);
        remaining -= payload.length;
        await write(target, payload);
        continue;
      }
      const missing = HEADER_BYTES - header.length;
      header = Buffer.concat([header, rest.subarray(0, missing)]);
      rest = rest.subarray(missing);
      if (header.length === HEADER_BYTES) {
        target = header[0] === STDOUT ? stdout : stderr;
        remaining = header.readUInt32BE(4);
        header = Buffer.alloc(0);
      }
    }
  }
  stdout.end();
  stderr.end();
  await Promise.all([finished(stdout), finished(stderr)]);
}

/** Resolves when there is room for more. */
function write(target: PassThrough, payload: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    target.write(payload, (error) => (error ? reject(error) : resolve()));
  });
}
