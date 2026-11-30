import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { mergeHeaderTokens } from "./transport.js";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const MIN_COMPRESS_BYTES = 1024;
const BROTLI_FAST_QUALITY = 4;

/**
 * The minimal shape `chumbo/node` serves: any app exposing a web-standard
 * fetch handler, such as the result of `createSupabaseMcp`.
 */
export interface NodeFetchApp {
  fetch(request: Request): Response | Promise<Response>;
}

export type NodeRequestHandler = (
  request: IncomingMessage,
  response: ServerResponse,
) => void;

export interface NodeHandlerOptions {
  /**
   * Compress buffered JSON, HTML, and text responses (`>= 1024` bytes) using
   * Brotli or Gzip when negotiated via `Accept-Encoding`. Defaults to `true`.
   */
  compression?: boolean;
}

export interface ServeOptions extends NodeHandlerOptions {
  /** TCP port to listen on. Defaults to 8080, Cloud Run's conventional port. */
  port?: number;
  /** Bind address. Defaults to 0.0.0.0 so containers accept external traffic. */
  hostname?: string;
}

export interface RunningNodeApp {
  /** A URL that reaches the server from the local machine. */
  url: string;
  server: Server;
  /** Stop listening and end every open connection, including SSE streams. */
  close(): Promise<void>;
}

function requestUrl(request: IncomingMessage): URL {
  const forwardedProtocol = request.headers["x-forwarded-proto"];
  const protocol =
    (Array.isArray(forwardedProtocol)
      ? forwardedProtocol[0]
      : forwardedProtocol
    )
      ?.split(",")[0]
      ?.trim() || "http";
  const forwardedHost = request.headers["x-forwarded-host"];
  const host =
    (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ??
    request.headers.host ??
    "localhost";
  return new URL(request.url ?? "/", `${protocol}://${host}`);
}

function requestHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

function mediaTypeEssence(contentType: string | null): string {
  if (!contentType) return "";
  const semi = contentType.indexOf(";");
  return (semi === -1 ? contentType : contentType.slice(0, semi))
    .trim()
    .toLowerCase();
}

function isCompressibleMediaType(essence: string): boolean {
  if (!essence) return false;
  if (
    essence === "application/json" ||
    essence.endsWith("+json") ||
    essence === "text/html" ||
    essence === "text/plain" ||
    essence === "text/css" ||
    essence === "text/javascript" ||
    essence === "application/javascript" ||
    essence === "image/svg+xml"
  ) {
    return true;
  }
  return false;
}

function negotiateEncoding(
  acceptEncoding: string | string[] | undefined,
): "br" | "gzip" | null {
  const raw = Array.isArray(acceptEncoding)
    ? acceptEncoding.join(", ")
    : (acceptEncoding ?? "");
  if (!raw.trim()) return null;

  let brWeight = -1;
  let gzipWeight = -1;
  let wildcardWeight = -1;

  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [tokenRaw, ...params] = trimmed.split(";");
    const token = tokenRaw?.trim().toLowerCase();
    if (!token) continue;
    let weight = 1;
    for (const param of params) {
      const [key, value] = param.split("=");
      if (key?.trim().toLowerCase() === "q" && value !== undefined) {
        const parsed = Number(value.trim());
        weight = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (token === "br") brWeight = weight;
    else if (token === "gzip" || token === "x-gzip") gzipWeight = weight;
    else if (token === "*") wildcardWeight = weight;
  }

  const effectiveBr = brWeight >= 0 ? brWeight : wildcardWeight;
  const effectiveGzip = gzipWeight >= 0 ? gzipWeight : wildcardWeight;
  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  return effectiveBr >= effectiveGzip ? "br" : "gzip";
}

function applyResponseHeaders(
  response: Response,
  outgoing: ServerResponse,
  overrides?: {
    readonly contentEncoding?: "br" | "gzip";
    readonly contentLength?: number;
    readonly varyAcceptEncoding?: boolean;
  },
): void {
  outgoing.statusCode = response.status;
  let existingVary: string | null = null;
  for (const [name, value] of response.headers) {
    if (name === "set-cookie") continue;
    if (name === "vary") {
      existingVary = existingVary ? `${existingVary}, ${value}` : value;
      continue;
    }
    if (overrides?.contentLength !== undefined && name === "content-length") {
      continue;
    }
    if (
      overrides?.contentEncoding !== undefined &&
      name === "content-encoding"
    ) {
      continue;
    }
    if (overrides?.contentEncoding !== undefined && name === "etag") {
      // Weakening strong ETag avoids mismatched validators after content-coding changes.
      outgoing.setHeader("etag", value.startsWith("W/") ? value : `W/${value}`);
      continue;
    }
    outgoing.setHeader(name, value);
  }
  if (overrides?.varyAcceptEncoding) {
    outgoing.setHeader(
      "vary",
      mergeHeaderTokens(existingVary, ["Accept-Encoding"]),
    );
  } else if (existingVary) {
    outgoing.setHeader("vary", existingVary);
  }
  if (overrides?.contentEncoding) {
    outgoing.setHeader("content-encoding", overrides.contentEncoding);
  }
  if (overrides?.contentLength !== undefined) {
    outgoing.setHeader("content-length", String(overrides.contentLength));
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) outgoing.setHeader("set-cookie", cookies);
}

async function writeResponse(
  method: string,
  acceptEncoding: string | string[] | undefined,
  response: Response,
  outgoing: ServerResponse,
  compressionEnabled: boolean,
): Promise<void> {
  if (!response.body || method === "HEAD") {
    if (response.body) {
      void response.body.cancel().catch(() => {});
    }
    applyResponseHeaders(response, outgoing);
    outgoing.end();
    return;
  }

  const essence = mediaTypeEssence(response.headers.get("content-type"));
  if (essence === "text/event-stream") {
    applyResponseHeaders(response, outgoing);
    await pipeline(
      Readable.fromWeb(
        response.body as import("node:stream/web").ReadableStream,
      ),
      outgoing,
    );
    return;
  }

  const raw = Buffer.from(await response.arrayBuffer());
  if (outgoing.destroyed || outgoing.writableEnded) return;
  const alreadyEncoded = response.headers.has("content-encoding");
  const compressible =
    compressionEnabled && !alreadyEncoded && isCompressibleMediaType(essence);

  if (compressible && raw.byteLength >= MIN_COMPRESS_BYTES) {
    const encoding = negotiateEncoding(acceptEncoding);
    if (encoding === "br" || encoding === "gzip") {
      const compressed =
        encoding === "br"
          ? await brotliCompressAsync(raw, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_FAST_QUALITY,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
              },
            })
          : await gzipAsync(raw, { level: 6 });
      if (outgoing.destroyed || outgoing.writableEnded) return;
      if (compressed.byteLength < raw.byteLength) {
        applyResponseHeaders(response, outgoing, {
          contentEncoding: encoding,
          contentLength: compressed.byteLength,
          varyAcceptEncoding: true,
        });
        outgoing.end(compressed);
        return;
      }
    }
  }

  if (outgoing.destroyed || outgoing.writableEnded) return;
  applyResponseHeaders(response, outgoing, {
    contentLength: raw.byteLength,
    varyAcceptEncoding: compressible,
  });
  outgoing.end(raw);
}

/**
 * Adapt a fetch-handler app to a Node `http` request listener, for embedding
 * a Chumbo MCP app in an existing Node server.
 *
 * The request URL is reconstructed from `x-forwarded-proto` and
 * `x-forwarded-host` when a reverse proxy provides them, so advertised
 * OAuth discovery paths stay correct behind load balancers.
 */
export function toNodeHandler(
  app: NodeFetchApp,
  options: NodeHandlerOptions = {},
): NodeRequestHandler {
  const compressionEnabled = options.compression ?? true;
  return (incoming, outgoing) => {
    const abortController = new AbortController();
    const onDisconnect = () => {
      if (!outgoing.writableEnded) {
        abortController.abort();
      }
    };
    incoming.once("aborted", onDisconnect);
    outgoing.once("close", onDisconnect);

    void (async () => {
      const method = (incoming.method ?? "GET").toUpperCase();
      const body =
        method === "GET" || method === "HEAD"
          ? undefined
          : (Readable.toWeb(incoming) as ReadableStream);
      const request = new Request(requestUrl(incoming), {
        method,
        headers: requestHeaders(incoming),
        signal: abortController.signal,
        ...(body ? { body, duplex: "half" } : {}),
      } as RequestInit);
      const response = await app.fetch(request);
      if (abortController.signal.aborted || outgoing.destroyed) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      await writeResponse(
        method,
        incoming.headers["accept-encoding"],
        response,
        outgoing,
        compressionEnabled,
      );
    })()
      .catch((error: unknown) => {
        if (abortController.signal.aborted || outgoing.destroyed) {
          if (!outgoing.destroyed) outgoing.destroy();
          return;
        }
        if (!outgoing.headersSent) {
          outgoing.statusCode = 500;
          outgoing.setHeader("content-type", "application/json");
          outgoing.end(JSON.stringify({ error: "server_error" }));
        } else {
          outgoing.destroy(
            error instanceof Error ? error : new Error("Response failed"),
          );
        }
      })
      .finally(() => {
        incoming.off("aborted", onDisconnect);
        outgoing.off("close", onDisconnect);
      });
  };
}

/**
 * Serve a fetch-handler app over Node's built-in HTTP server. Suitable for
 * Cloud Run, Fly, Railway, or any container platform:
 *
 * ```ts
 * import { serve } from "chumbo/node";
 * const running = await serve(app, { port: Number(process.env.PORT ?? 8080) });
 * ```
 */
export async function serve(
  app: NodeFetchApp,
  options: ServeOptions = {},
): Promise<RunningNodeApp> {
  const hostname = options.hostname ?? "0.0.0.0";
  const server = createServer(
    toNodeHandler(app, {
      ...(options.compression !== undefined
        ? { compression: options.compression }
        : {}),
    }),
  );
  server.listen(options.port ?? 8080, hostname);
  await once(server, "listening");
  const address = server.address();
  const port =
    address && typeof address === "object" ? address.port : (options.port ?? 0);
  const reachableHost =
    hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
  return {
    url: `http://${reachableHost}:${port}`,
    server,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
