import { StringDecoder } from "node:string_decoder";
import { PassThrough, type Readable, Transform } from "node:stream";

/** Keeps a process that never prints a newline from exhausting memory. */
const MAX_LINE_LENGTH = 1024 * 1024;

/** Splits bytes into lines; the part of a line beyond 1 MiB is dropped. */
class LineSplitter extends Transform {
  readonly #decoder = new StringDecoder("utf8");
  #pending = "";

  constructor() {
    super({ readableObjectMode: true });
  }

  override _transform(chunk: Buffer, _encoding: string, done: () => void): void {
    const lines = this.#decoder.write(chunk).split("\n");
    const last = lines.pop()!;
    for (const line of lines) {
      this.push(finished(this.#pending + line));
      this.#pending = "";
    }
    this.#pending = (this.#pending + last).slice(0, MAX_LINE_LENGTH);
    done();
  }

  override _flush(done: () => void): void {
    const rest = this.#pending + this.#decoder.end();
    if (rest !== "") {
      this.push(finished(rest));
    }
    done();
  }
}

function finished(line: string): string {
  // An empty string would end up as a falsy chunk, but is a valid log line.
  return (line.endsWith("\r") ? line.slice(0, -1) : line).slice(0, MAX_LINE_LENGTH);
}

/** Interleaves the lines of several byte streams without tearing any line. */
export function mergeLines(sources: readonly Readable[]): Readable {
  const merged = new PassThrough({ objectMode: true });
  let open = sources.length;
  for (const source of sources) {
    const splitter = source.pipe(new LineSplitter());
    // A destroyed source closes without ending.
    source.once("close", () => splitter.end());
    splitter.pipe(merged, { end: false });
    splitter.once("end", () => {
      open -= 1;
      if (open === 0) {
        merged.end();
      }
    });
  }
  return merged;
}
