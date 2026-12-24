import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const DEFAULT_MAX_BYTES: number = 64 * 1024 * 1024;

/** Collects the first `limit` bytes of a stream and discards the rest. */
export class Collector {
  readonly #limit: number;
  readonly #chunks: Buffer[] = [];
  #size = 0;
  truncated = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  readonly add = (chunk: Buffer): void => {
    const kept = chunk.subarray(0, this.#limit - this.#size);
    this.truncated ||= kept.length < chunk.length;
    if (kept.length > 0) {
      this.#chunks.push(kept);
      this.#size += kept.length;
    }
  };

  bytes(): Buffer {
    return Buffer.concat(this.#chunks);
  }
}

export async function transfer(
  source: Readable,
  sink: Writable | undefined,
  collector: Collector,
): Promise<void> {
  if (sink !== undefined) {
    await pipeline(source, sink, { end: false });
    return;
  }
  source.on("data", collector.add);
}

export async function feed(input: string | Uint8Array | Readable, stdin: Writable): Promise<void> {
  try {
    // A string or Uint8Array is one chunk, not an iterable of characters.
    await pipeline(input instanceof Readable ? input : Readable.from([input]), stdin);
  } catch (error) {
    // The command may exit without reading all of its input.
    if (!["EPIPE", "ERR_STREAM_PREMATURE_CLOSE"].includes((error as NodeJS.ErrnoException).code!)) {
      throw error;
    }
  }
}
