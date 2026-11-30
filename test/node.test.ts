import http from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineMcpApp, registerMcpApp } from "../src/mcp-apps.js";
import { serve, toNodeHandler, type RunningNodeApp } from "../src/node.js";
import { textResult } from "../src/results.js";
import { createSupabaseMcpInternal } from "../src/runtime.js";
import type {
  RuntimeDependencies,
  VerifiedSupabaseIdentity,
} from "../src/types.js";
import type { SupabaseClient } from "@supabase/supabase-js";

function rawHttpRequest(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<{
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const running: RunningNodeApp[] = [];

async function start(
  app: Parameters<typeof serve>[0],
): Promise<RunningNodeApp> {
  const server = await serve(app, { port: 0, hostname: "127.0.0.1" });
  running.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

describe("toNodeHandler", () => {
  it("passes method, URL, headers, and a streamed body through", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const server = await start({
      async fetch(request) {
        seen.push({
          method: request.method,
          url: request.url,
          echo: request.headers.get("x-echo"),
          body: await request.text(),
        });
        return Response.json({ ok: true });
      },
    });

    const response = await fetch(`${server.url}/mcp/deep/path?q=1`, {
      method: "POST",
      headers: { "x-echo": "echoed", "content-type": "text/plain" },
      body: "streamed body",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(seen).toEqual([
      {
        method: "POST",
        url: `${server.url}/mcp/deep/path?q=1`,
        echo: "echoed",
        body: "streamed body",
      },
    ]);
  });

  it("reconstructs the public URL from reverse-proxy forwarding headers", async () => {
    let observed: string | undefined;
    const server = await start({
      async fetch(request) {
        observed = request.url;
        return new Response(null, { status: 204 });
      },
    });

    await fetch(`${server.url}/mcp/.well-known/oauth-protected-resource`, {
      headers: {
        "x-forwarded-proto": "https",
        "x-forwarded-host": "app.example.com",
      },
    });

    expect(observed).toBe(
      "https://app.example.com/mcp/.well-known/oauth-protected-resource",
    );
  });

  it("writes every set-cookie header separately", async () => {
    const server = await start({
      async fetch() {
        const headers = new Headers();
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");
        return new Response("ok", { headers });
      },
    });

    const response = await fetch(server.url);
    expect(response.headers.getSetCookie()).toEqual([
      "a=1; Path=/",
      "b=2; Path=/",
    ]);
  });

  it("streams a server-sent-event body progressively", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const server = await start({
      async fetch() {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode("data: first\n\n"));
            await gate;
            controller.enqueue(encoder.encode("data: second\n\n"));
            controller.close();
          },
        });
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    const response = await fetch(server.url);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("data: first");
    release?.();
    const second = await reader.read();
    expect(new TextDecoder().decode(second.value)).toContain("data: second");
    expect((await reader.read()).done).toBe(true);
  });

  it("answers 500 without leaking details when the app throws", async () => {
    const server = await start({
      async fetch() {
        throw new Error("private failure detail");
      },
    });

    const response = await fetch(server.url);
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain("server_error");
    expect(body).not.toContain("private failure detail");
  });

  it("is exported for embedding into an existing Node server", () => {
    const handler = toNodeHandler({
      async fetch() {
        return new Response("ok");
      },
    });
    expect(typeof handler).toBe("function");
  });
});

describe("serving a Chumbo MCP app over node:http", () => {
  function dependencies(): RuntimeDependencies<any> {
    return {
      async verifyToken(): Promise<VerifiedSupabaseIdentity> {
        throw new Error("rejected token");
      },
      createClient(token) {
        return { token } as unknown as SupabaseClient;
      },
      createAdminClient() {
        return {} as unknown as SupabaseClient;
      },
      async fetch() {
        throw new Error("no outbound calls expected");
      },
      randomUUID: () => crypto.randomUUID(),
    };
  }

  it("completes an authenticated MCP round trip through a real socket", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "node-host", version: "1.0.0" },
        resourceUrl: "http://127.0.0.1/mcp",
        auth: { mode: "api-key", key: "node-secret", subject: "node-owner" },
        register(server, context) {
          server.registerTool(
            "whoami",
            { inputSchema: z.object({}) },
            async () => textResult(`Connected as ${context.subject}.`),
          );
        },
      },
      dependencies(),
    );
    const server = await start(app);

    const unauthenticated = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-method": "tools/list",
        "mcp-protocol-version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "node-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("x-chumbo-auth-mode")).toBe("api-key");

    const call = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer node-secret",
        "content-type": "application/json",
        "mcp-method": "tools/call",
        "mcp-name": "whoami",
        "mcp-protocol-version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "2",
        method: "tools/call",
        params: {
          name: "whoami",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": {
              name: "node-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    expect(call.status).toBe(200);
    const body = (await call.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    expect(body.result?.content?.[0]?.text).toBe("Connected as node-owner.");
    await app.close();
  });

  it("negotiates Brotli and Gzip compression with exact Content-Length and Vary on large tools/list and ui:// HTML responses", async () => {
    const largeHtml = `<!doctype html><html><head><title>View</title></head><body><script id="mcp-app-presentation" type="application/json">__MCP_APP_PRESENTATION__</script>${"<section class='panel'>Dashboard content row</section>".repeat(80)}</body></html>`;
    const viewApp = defineMcpApp({
      name: "dashboard-view",
      uri: "ui://demo/dashboard.html",
      title: "Dashboard",
      description: "Interactive dashboard view",
      html: largeHtml,
    });
    const app = createSupabaseMcpInternal(
      {
        server: { name: "compressed-host", version: "1.0.0" },
        resourceUrl: "http://127.0.0.1/mcp",
        auth: { mode: "public" },
        cors: { origins: "*" },
        register(server) {
          registerMcpApp(server, viewApp);
          for (let i = 0; i < 8; i++) {
            server.registerTool(
              `inspect_resource_${i}`,
              {
                title: `Inspect resource ${i}`,
                description:
                  "Detailed inspection tool returning structured diagnostics and metadata for the requested record.",
                inputSchema: z.object({
                  record_id: z.string().describe("Stable record identifier"),
                  include_history: z
                    .boolean()
                    .optional()
                    .describe("Include recent history entries"),
                }),
              },
              async () => textResult("ok"),
            );
          }
        },
      },
      dependencies(),
    );
    const server = await start(app);

    const listBody = JSON.stringify({
      jsonrpc: "2.0",
      id: "list-1",
      method: "tools/list",
      params: {},
    });

    const brList = await rawHttpRequest(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        origin: "https://inspector.example.com",
        accept: "application/json, text/event-stream",
        "accept-encoding": "br, gzip",
        "content-type": "application/json",
      },
      body: listBody,
    });
    expect(brList.status).toBe(200);
    expect(brList.headers["content-encoding"]).toBe("br");
    expect(String(brList.headers.vary).toLowerCase()).toContain(
      "accept-encoding",
    );
    expect(Number(brList.headers["content-length"])).toBe(
      brList.rawBody.byteLength,
    );
    expect(String(brList.headers["server-timing"])).toMatch(
      /chumbo;dur=\d+\.\d{2}/,
    );
    expect(
      String(brList.headers["access-control-expose-headers"]).toLowerCase(),
    ).toContain("server-timing");
    const decodedBr = JSON.parse(
      brotliDecompressSync(brList.rawBody).toString("utf8"),
    );
    expect(decodedBr.result.tools).toHaveLength(8);
    expect(brList.rawBody.byteLength).toBeLessThan(
      Buffer.byteLength(JSON.stringify(decodedBr)),
    );

    const gzipList = await rawHttpRequest(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "accept-encoding": "gzip",
        "content-type": "application/json",
      },
      body: listBody,
    });
    expect(gzipList.status).toBe(200);
    expect(gzipList.headers["content-encoding"]).toBe("gzip");
    expect(Number(gzipList.headers["content-length"])).toBe(
      gzipList.rawBody.byteLength,
    );
    const decodedGzip = JSON.parse(
      gunzipSync(gzipList.rawBody).toString("utf8"),
    );
    expect(decodedGzip).toEqual(decodedBr);

    const readRes = await rawHttpRequest(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "accept-encoding": "br",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "read-1",
        method: "resources/read",
        params: { uri: "ui://demo/dashboard.html" },
      }),
    });
    expect(readRes.status).toBe(200);
    expect(readRes.headers["content-encoding"]).toBe("br");
    const decodedHtml = JSON.parse(
      brotliDecompressSync(readRes.rawBody).toString("utf8"),
    );
    expect(decodedHtml.result.contents[0].text).toContain("Dashboard content");

    // HEAD responses never carry a body or Content-Encoding.
    const headRes = await rawHttpRequest(
      `${server.url}/.well-known/oauth-protected-resource`,
      {
        method: "HEAD",
        headers: { "accept-encoding": "br, gzip" },
      },
    );
    expect(headRes.status).toBe(404);
    expect(headRes.headers["content-encoding"]).toBeUndefined();
    expect(headRes.rawBody.byteLength).toBe(0);

    await app.close();
  });
});
