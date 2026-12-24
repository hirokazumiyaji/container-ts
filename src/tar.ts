import { ContainerError } from "./errors.ts";

const BLOCK = 512;

/**
 * Extract the single regular file of a `docker cp CONTAINER:PATH -` archive.
 * Links and special files are rejected instead of followed: what they point
 * to is decided by the container, but would be resolved on the host.
 */
export function extractSingleFile(archive: Buffer, path: string, maxBytes: number): Buffer {
  let offset = 0;
  let extendedSize: number | undefined;
  while (offset + BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + BLOCK);
    const type = String.fromCharCode(header[156]!);
    const headerSize = Number.parseInt(header.toString("latin1", 124, 136), 8);
    const start = offset + BLOCK;
    // Extended headers only carry metadata for the entry that follows them.
    if (type !== "x" && type !== "g") {
      if (type !== "0" && type !== "\0") {
        throw new ContainerError("COPY_REJECTED", `${path} is not a regular file`);
      }
      // From 8 GiB on, the size does not fit into the header, which then says 0.
      const size = extendedSize ?? headerSize;
      if (size > maxBytes) {
        throw new ContainerError("COPY_REJECTED", `${path} has ${size} bytes, limit ${maxBytes}`);
      }
      if (start + size > archive.length) {
        break;
      }
      return Buffer.from(archive.subarray(start, start + size));
    }
    const records = archive.toString("latin1", start, start + headerSize);
    const record = /^\d+ size=(\d+)$/m.exec(records);
    extendedSize = record === null ? undefined : Number(record[1]);
    offset = start + Math.ceil(headerSize / BLOCK) * BLOCK;
  }
  throw new ContainerError("COPY_REJECTED", `${path} was copied incompletely`);
}
