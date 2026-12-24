import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { invalidConfig } from "../errors.ts";
import type { PortSpec } from "../options.ts";
import { parsePort } from "../ports.ts";
import { checkPositive } from "../validate.ts";
import {
  checkWaitOptions,
  poll,
  requireDeclared,
  type WaitOptions,
  type WaitStrategy,
} from "./strategy.ts";

const REQUEST_TIMEOUT_MS = 3_000;
const MAX_BODY_BYTES = 64 * 1024;

export type HttpWaitOptions = WaitOptions & {
  /** Defaults to the first exposed TCP port. */
  readonly port?: PortSpec;
  readonly method?: string;
  /** Defaults to any 2xx. Redirects are not followed. */
  readonly status?: number | ((status: number) => boolean);
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  /** Judges the first 64 KiB of the response body. */
  readonly response?: (body: string) => boolean;
  /** Use HTTPS; `{ rejectUnauthorized: false }` accepts any certificate. */
  readonly tls?: boolean | { readonly ca?: string; readonly rejectUnauthorized?: boolean };
  /** Limits a single request. Defaults to 3 seconds. */
  readonly requestTimeoutMs?: number;
};

/** Ready once an HTTP request gets an acceptable response. */
export function forHttp(path: string, options: HttpWaitOptions = {}): WaitStrategy {
  checkWaitOptions(options);
  if (!path.startsWith("/")) {
    throw invalidConfig("forHttp path", 'must start with "/"');
  }
  if (options.port !== undefined && parsePort("forHttp port", options.port).protocol !== "tcp") {
    throw invalidConfig("forHttp port", "must be a TCP port");
  }
  const what = `forHttp(${path})`;
  const requestTimeoutMs = checkPositive(
    "forHttp requestTimeoutMs",
    options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
  );
  const { status = (code: number) => code >= 200 && code < 300 } = options;
  const accepts = typeof status === "number" ? (code: number) => code === status : status;

  return {
    validate: (_backend, ports) => requireDeclared(what, options.port, ports),
    waitUntilReady: (container, signal) =>
      poll(what, container, signal, options, async (deadline) => {
        const { host, port } = await container.endpoint(options.port, { signal: deadline });
        const limit = AbortSignal.any([deadline, AbortSignal.timeout(requestTimeoutMs)]);
        const response = await send(host, port, path, options, limit);
        if (!accepts(response.status)) {
          throw new Error(`unexpected status ${response.status}`);
        }
        return options.response?.(response.body) ?? true;
      }),
  };
}

function send(
  host: string,
  port: number,
  path: string,
  options: HttpWaitOptions,
  signal: AbortSignal,
): Promise<{ status: number; body: string }> {
  const settings: RequestOptions = {
    host,
    port,
    path,
    method: options.method ?? "GET",
    headers: options.headers ?? {},
    signal,
    // Do not keep a pool of connections to a container that may go away.
    agent: false,
    ...(typeof options.tls === "object" && options.tls),
  };
  return new Promise((resolve, reject) => {
    const request = options.tls ? httpsRequest(settings) : httpRequest(settings);
    request.once("error", reject);
    request.once("response", (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = (): void => {
        const body = Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8");
        resolve({ status: response.statusCode!, body });
        request.destroy();
      };
      response.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= MAX_BODY_BYTES) {
          finish();
        }
      });
      response.once("end", finish);
      response.once("error", reject);
    });
    request.end(options.body);
  });
}
