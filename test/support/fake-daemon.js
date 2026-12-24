#!/usr/bin/env node
// A `docker system dial-stdio` with a daemon behind it that misbehaves on
// request. Stateless, since every connection is another process: the ID of an
// exec is the request that created it.
import { createServer } from "node:http";
import { Socket } from "node:net";
import { text } from "node:stream/consumers";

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
  "GET /url": (request, response) => response.end(request.url),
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
  // Silent after one line, so that no failing write ends the connection.
  "GET /logs/open": (_, response) => response.write(frame(1, `${process.pid}\n`)),
  "GET /logs/broken": (_, response) => {
    response.write(frame(1, "one\n"), () => process.exit(1));
  },
  "POST /containers/db/exec": async (request, response) => {
    const id = Buffer.from(await text(request)).toString("base64url");
    response.end(JSON.stringify({ Id: id }));
  },
  "POST /containers/paused/exec": (_, response) => {
    response.statusCode = 409;
    response.end(JSON.stringify({ message: "container paused is paused" }));
  },
};

/** The path without the version of the API. */
const pathOf = ({ url }) => url.slice(url.indexOf("/", 1));

const server = createServer((request, response) => {
  const path = pathOf(request);
  const [, id, action] = /^\/exec\/([^/]+)\/(\w+)$/.exec(path) ?? [];
  const { Cmd } = id === undefined ? {} : JSON.parse(Buffer.from(id, "base64url").toString());
  if (action === "start" && Cmd[0] === "sleep") {
    // Like a daemon on Linux, whose output ends with the connection.
    request.socket.write("HTTP/1.1 200 OK\r\n\r\n");
    request.socket.write(frame(1, "zzz"));
    setTimeout(() => request.socket.end(), Cmd[1]);
  } else if (action === "start") {
    response.write(frame(2, "err"));
    response.end(frame(1, Buffer.from(id, "base64url").toString()));
  } else if (action === "json") {
    response.end(JSON.stringify({ ExitCode: Cmd[0] === "sleep" ? null : 3 }));
  } else {
    routes[`${request.method} ${path}`](request, response);
  }
});
// An exec with input. `cat` returns it; anything else exits without reading.
server.on("upgrade", (request, socket, head) => {
  const { Cmd } = JSON.parse(Buffer.from(pathOf(request).split("/")[2], "base64url").toString());
  socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
  if (Cmd[0] !== "cat") {
    socket.end(frame(1, "bye"));
    return;
  }
  // Whether the body of the request is still in the stream depends on the
  // version of Node.js.
  const body = '{"Detach":false,"Tty":false}';
  let started = false;
  socket.unshift(head);
  socket.on("data", (chunk) => {
    const hasBody = !started && chunk.toString().startsWith(body);
    started = true;
    socket.write(frame(1, hasBody ? chunk.subarray(body.length) : chunk));
  });
  socket.on("end", () => socket.end());
});
const connection = new Socket({ fd: 0, allowHalfOpen: true });
connection.on("close", () => process.exit());
server.emit("connection", connection);
