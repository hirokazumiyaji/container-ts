#!/usr/bin/env node
// A `docker system dial-stdio` with a daemon behind it that misbehaves on
// request.
import { createServer } from "node:http";
import { Socket } from "node:net";

if (process.argv.includes("version")) {
  // Asked only after a connection was lost.
  console.error("the daemon went away");
  process.exit(1);
}
if (process.argv.includes("--down")) {
  process.exit(1);
}

const frame = (stream, payload) => {
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(Buffer.byteLength(payload), 4);
  return Buffer.concat([header, Buffer.from(payload)]);
};

const routes = {
  "GET /pid": (_, response) => response.end(String(process.pid)),
  "GET /missing": (_, response) => {
    response.statusCode = 404;
    response.end(JSON.stringify({ message: "No such container: db" }));
  },
  "GET /moved": (_, response) => {
    response.statusCode = 301;
    response.end();
  },
  "GET /proxy": (_, response) => {
    response.statusCode = 502;
    response.end("bad gateway");
  },
  "GET /hang": () => {},
  "GET /logs": (_, response) => {
    response.write(frame(1, "one\ntw"));
    response.write(frame(2, "error\n"));
    response.end(frame(1, "o\n"));
  },
  "GET /logs/broken": (_, response) => {
    response.write(frame(1, "one\n"), () => process.exit(1));
  },
};

const server = createServer((request, response) => {
  routes[`${request.method} ${request.url}`](request, response);
});
const connection = new Socket({ fd: 0, allowHalfOpen: true });
connection.on("close", () => process.exit());
server.emit("connection", connection);
