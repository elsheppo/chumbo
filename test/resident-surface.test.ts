import { pipeline } from "@supabase/middleware";
import { withSupabase } from "@supabase/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineMcpApp, registerMcpApp } from "../src/mcp-apps.js";
import { chumboMcpHandler, withChumbo } from "../src/middleware.js";
import { defineProfiles } from "../src/profiles.js";
import { renderResult, structuredResult, textResult } from "../src/results.js";
import { createRunCorrelation } from "../src/run-correlation.js";
import { createSupabaseMcpInternal } from "../src/runtime.js";
import { createTestAuthHarness } from "../src/testing.js";
import type {
  RuntimeDependencies,
  SupabaseMcpLifecycleEvent,
  SupabaseMcpSurfaceProof,
  VerifiedSupabaseIdentity,
} from "../src/types.js";

const RESOURCE_URL = "https://project.supabase.co/functions/v1/mcp";

function userIdentity(
  subject: string,
  scopes: string[] = ["items:read"],
): VerifiedSupabaseIdentity {
  return {
    token: `token-${subject}`,
    userClaims: {
      id: subject,
      email: `${subject}@example.com`,
      role: "authenticated",
    },
    jwtClaims: {
      sub: subject,
      scope: scopes.join(" "),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
  };
}

function makeDeps(
  users: Readonly<Record<string, VerifiedSupabaseIdentity>> = {},
  onCreateClient?: (token: string | null) => void,
): RuntimeDependencies<any> {
  let seq = 0;
  return {
    async verifyToken(token) {
      const found = users[token];
      if (!found) throw new Error("invalid token");
      return found;
    },
    createClient(token) {
      onCreateClient?.(token);
      return { token } as unknown as SupabaseClient;
    },
    createAdminClient() {
      return {} as SupabaseClient;
    },
    fetch: globalThis.fetch.bind(globalThis),
    randomUUID() {
      seq += 1;
      return `trace-${seq}`;
    },
  };
}

function rpcRequest(
  method: string,
  params: Record<string, unknown> = {},
  options: { readonly token?: string; readonly id?: string | number } = {},
): Request {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  return new Request(RESOURCE_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: options.id ?? "req-1",
      method,
      params,
    }),
  });
}

function percentile50(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

describe("resident compiled surface engine", () => {
  it("compiles once per (profile, scopes) slice and reuses across initialize, tools/list, resources/read, and tools/call", async () => {
    let registerCalls = 0;
    const profiles = defineProfiles({
      reader: {
        tools: ["read_item"],
        instructions: "Use read_item for lookups.",
      },
      editor: {
        tools: ["read_item", "write_item"],
        instructions: "Use read_item and write_item.",
      },
    });

    const app = createSupabaseMcpInternal(
      {
        server: { name: "resident-slices", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        profiles: {
          catalog: profiles,
          select: (ctx) => (ctx.hasScope("items:write") ? "editor" : "reader"),
        },
        register(server, ctx) {
          registerCalls += 1;
          server
            .withScopes(["items:read"])
            .registerTool(
              "read_item",
              { inputSchema: z.object({ id: z.string() }) },
              async ({ id }) =>
                structuredResult({
                  id,
                  subject: ctx.subject,
                  token: (ctx.supabase as unknown as { token: string }).token,
                }),
            );
          server
            .withScopes(["items:write"])
            .registerTool(
              "write_item",
              { inputSchema: z.object({ id: z.string() }) },
              async ({ id }) => structuredResult({ id, writer: ctx.subject }),
            );
        },
      },
      makeDeps({
        "token-alice": userIdentity("alice", ["items:read"]),
        "token-bob": userIdentity("bob", ["items:read"]),
        "token-carol": userIdentity("carol", ["items:read", "items:write"]),
      }),
    );

    // Alice compiles (reader, items:read).
    const initRes = await app.fetch(
      rpcRequest(
        "initialize",
        {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
        { token: "token-alice" },
      ),
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("content-type")).toContain("application/json");
    expect(initRes.headers.get("mcp-session-id")).toMatch(/^cs1_/);
    expect(registerCalls).toBe(1);

    // Bob shares the exact same (reader, items:read) compiled slice without re-registering.
    const bobList = await (
      await app.fetch(rpcRequest("tools/list", {}, { token: "token-bob" }))
    ).json();
    expect(bobList.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "read_item",
    ]);
    expect(registerCalls).toBe(1);

    const bobCall = await (
      await app.fetch(
        rpcRequest(
          "tools/call",
          { name: "read_item", arguments: { id: "doc-1" } },
          { token: "token-bob" },
        ),
      )
    ).json();
    expect(bobCall.result.structuredContent).toEqual({
      id: "doc-1",
      subject: "bob",
      token: "token-bob",
    });
    expect(registerCalls).toBe(1);

    // Carol has a different (profile, scopes) slice -> compiles once for editor.
    const carolList = await (
      await app.fetch(rpcRequest("tools/list", {}, { token: "token-carol" }))
    ).json();
    expect(carolList.result.tools.map((t: { name: string }) => t.name)).toEqual(
      ["read_item", "write_item"],
    );
    expect(registerCalls).toBe(2);

    // Repeated Carol call reuses her compiled slice.
    const carolCall = await (
      await app.fetch(
        rpcRequest(
          "tools/call",
          { name: "write_item", arguments: { id: "doc-2" } },
          { token: "token-carol" },
        ),
      )
    ).json();
    expect(carolCall.result.structuredContent).toEqual({
      id: "doc-2",
      writer: "carol",
    });
    expect(registerCalls).toBe(2);
  });

  it("strictly isolates concurrent callers across AsyncLocalStorage, lifecycle events, run correlation, and resultMiddleware", async () => {
    const events: SupabaseMcpLifecycleEvent[] = [];
    const users: Record<string, VerifiedSupabaseIdentity> = {};
    for (let i = 0; i < 16; i++) {
      users[`token-user-${i}`] = userIdentity(`user-${i}`, ["work:read"]);
    }

    const runCorrelation = createRunCorrelation({
      currentKey: {
        version: "v1",
        secret: "resident-surface-isolation-secret-32-bytes",
      },
      sessionHeader: true,
      scope: (ctx) => ({
        installation: "inst-1",
        surface: "iso",
        partition: ctx.subject ?? "anon",
      }),
    });

    const app = createSupabaseMcpInternal(
      {
        server: { name: "concurrent-iso", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        runCorrelation,
        onEvent(event) {
          events.push(event);
        },
        resultMiddleware({ context }) {
          return {
            append: [
              {
                type: "text",
                text: `mw:${context.subject}:${context.traceId}`,
              },
            ],
          };
        },
        register(server, ctx) {
          server
            .withScopes(["work:read"])
            .registerTool(
              "whoami",
              { inputSchema: z.object({ delayMs: z.number() }) },
              async ({ delayMs }) => {
                const beforeSubject = ctx.subject;
                const beforeTrace = ctx.traceId;
                const beforeToken = (
                  ctx.supabase as unknown as { token: string }
                ).token;
                const minted = await runCorrelation.mint(ctx);
                await new Promise((resolve) => setTimeout(resolve, delayMs));
                const afterSubject = ctx.subject;
                const afterTrace = ctx.traceId;
                const afterToken = (
                  ctx.supabase as unknown as { token: string }
                ).token;
                return structuredResult({
                  beforeSubject,
                  afterSubject,
                  beforeTrace,
                  afterTrace,
                  beforeToken,
                  afterToken,
                  runId: minted.run.id,
                });
              },
            );
        },
      },
      makeDeps(users),
    );

    const results = await Promise.all(
      Array.from({ length: 16 }, async (_, i) => {
        const res = await app.fetch(
          rpcRequest(
            "tools/call",
            { name: "whoami", arguments: { delayMs: (16 - i) % 5 } },
            { token: `token-user-${i}`, id: `call-${i}` },
          ),
        );
        return { index: i, body: await res.json() };
      }),
    );

    for (const { index, body } of results) {
      const sc = body.result.structuredContent;
      expect(sc.beforeSubject).toBe(`user-${index}`);
      expect(sc.afterSubject).toBe(`user-${index}`);
      expect(sc.beforeToken).toBe(`token-user-${index}`);
      expect(sc.afterToken).toBe(`token-user-${index}`);
      expect(sc.beforeTrace).toBe(sc.afterTrace);
      const mwText = body.result.content.find(
        (b: { type: string; text?: string }) =>
          b.type === "text" && b.text?.startsWith("mw:"),
      )?.text;
      expect(mwText).toBe(`mw:user-${index}:${sc.beforeTrace}`);

      const finished = events.find(
        (e) => e.type === "capability.finished" && e.traceId === sc.beforeTrace,
      );
      expect(finished?.principal?.subject).toBe(`user-${index}`);
      if (finished && finished.schemaVersion === 2) {
        expect(finished.run?.id).toBe(sc.runId);
      }
    }
  });

  it("automatically falls back to per-request registration when register reads request-varying context properties", async () => {
    let registerCalls = 0;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "dynamic-surface", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        register(server, ctx) {
          registerCalls += 1;
          // Eagerly destructuring ctx.subject & ctx.supabase makes this surface context-dependent.
          const { subject, supabase } = ctx;
          server.registerTool(
            `tool_for_${subject}`,
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                subject,
                token: (supabase as unknown as { token: string }).token,
              }),
          );
        },
      },
      makeDeps({
        "token-alice": userIdentity("alice"),
        "token-bob": userIdentity("bob"),
      }),
    );

    const aliceList = await (
      await app.fetch(rpcRequest("tools/list", {}, { token: "token-alice" }))
    ).json();
    const bobList = await (
      await app.fetch(rpcRequest("tools/list", {}, { token: "token-bob" }))
    ).json();
    expect(aliceList.result.tools.map((t: { name: string }) => t.name)).toEqual(
      ["tool_for_alice"],
    );
    expect(bobList.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "tool_for_bob",
    ]);

    const bobCall = await (
      await app.fetch(
        rpcRequest(
          "tools/call",
          { name: "tool_for_bob", arguments: {} },
          { token: "token-bob" },
        ),
      )
    ).json();
    expect(bobCall.result.structuredContent).toEqual({
      subject: "bob",
      token: "token-bob",
    });
    expect(registerCalls).toBeGreaterThanOrEqual(3);
  });

  it("honors explicit protocol.surfaceCache: 'per-request'", async () => {
    let registerCalls = 0;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "explicit-per-request", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        protocol: { surfaceCache: "per-request" },
        register(server) {
          registerCalls += 1;
          server.registerTool("ping", { inputSchema: z.object({}) }, async () =>
            textResult("pong"),
          );
        },
      },
      makeDeps(),
    );

    await app.fetch(rpcRequest("tools/list"));
    await app.fetch(rpcRequest("tools/list"));
    expect(registerCalls).toBe(2);
  });

  it("lazily constructs ctx.supabase on auth: { mode: 'public' } only when accessed", async () => {
    let createClientCalls = 0;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "lazy-public", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register(server, ctx) {
          server.registerTool(
            "no_db",
            { inputSchema: z.object({}) },
            async () => structuredResult({ ok: true }),
          );
          server.registerTool(
            "uses_db",
            { inputSchema: z.object({}) },
            async () => {
              const first = ctx.supabase;
              const second = ctx.supabase;
              return structuredResult({ sameInstance: first === second });
            },
          );
        },
      },
      makeDeps({}, () => {
        createClientCalls += 1;
      }),
    );

    await app.fetch(
      rpcRequest("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "c", version: "1.0.0" },
      }),
    );
    await app.fetch(rpcRequest("tools/list"));
    await app.fetch(rpcRequest("tools/call", { name: "no_db", arguments: {} }));
    expect(createClientCalls).toBe(0);

    const dbRes = await (
      await app.fetch(
        rpcRequest("tools/call", { name: "uses_db", arguments: {} }),
      )
    ).json();
    expect(dbRes.result.structuredContent).toEqual({ sameInstance: true });
    expect(createClientCalls).toBe(1);
  });

  it("memoizes onSurface proofs in memory across repeated tools/list calls", async () => {
    const proofs: SupabaseMcpSurfaceProof[] = [];
    const digestSpy = vi.spyOn(crypto.subtle, "digest");
    try {
      const app = createSupabaseMcpInternal(
        {
          server: { name: "memoized-proof", version: "1.0.0" },
          resourceUrl: RESOURCE_URL,
          auth: { mode: "public" },
          register(server) {
            server.registerTool(
              "lookup",
              {
                description: "Look up an item",
                inputSchema: z.object({ id: z.string() }),
              },
              async () => structuredResult({ ok: true }),
            );
          },
          onSurface(proof) {
            proofs.push(proof);
          },
        },
        makeDeps(),
      );

      for (let i = 0; i < 8; i++) {
        const res = await app.fetch(rpcRequest("tools/list", {}, { id: i }));
        expect(res.status).toBe(200);
      }

      expect(proofs).toHaveLength(8);
      expect(digestSpy).toHaveBeenCalledTimes(1);
      for (const proof of proofs) {
        expect(proof).toBe(proofs[0]);
      }
    } finally {
      digestSpy.mockRestore();
    }
  });

  it("compiles resident surfaces through withChumbo + chumboMcpHandler pipelines", async () => {
    const auth = await createTestAuthHarness({
      supabaseUrl: "https://pipe.supabase.co",
    });
    const aliceToken = await auth.mintUserToken({
      id: "alice-pipe",
      scopes: ["notes:read"],
    });
    const bobToken = await auth.mintUserToken({
      id: "bob-pipe",
      scopes: ["notes:read"],
    });

    let registerCalls = 0;
    const handler = pipeline(
      [
        withSupabase({ auth: "user", cors: "disabled", env: auth.supabaseEnv }),
        withChumbo({
          server: { name: "pipe-resident", version: "1.0.0" },
          resourceUrl: "https://pipe.supabase.co/functions/v1/mcp",
        }),
      ],
      chumboMcpHandler({
        server: { name: "pipe-resident", version: "1.0.0" },
        register(server, ctx) {
          registerCalls += 1;
          server
            .withScopes(["notes:read"])
            .registerTool("whoami", { inputSchema: z.object({}) }, async () =>
              structuredResult({ subject: ctx.subject }),
            );
        },
      }),
    );

    const [aRes, bRes] = await Promise.all([
      handler(
        rpcRequest(
          "tools/call",
          { name: "whoami", arguments: {} },
          { token: aliceToken, id: "a" },
        ),
      ),
      handler(
        rpcRequest(
          "tools/call",
          { name: "whoami", arguments: {} },
          { token: bobToken, id: "b" },
        ),
      ),
    ]);
    expect(aRes.status).toBe(200);
    expect(aRes.headers.get("content-type")).toContain("application/json");
    expect(aRes.headers.get("server-timing")).toMatch(/chumbo;dur=\d+\.\d{2}/);
    expect((await aRes.json()).result.structuredContent).toEqual({
      subject: "alice-pipe",
    });
    expect((await bRes.json()).result.structuredContent).toEqual({
      subject: "bob-pipe",
    });
    expect(registerCalls).toBeLessThanOrEqual(2);

    // Subsequent call definitely hits the warm cached surface.
    const countBefore = registerCalls;
    const cRes = await handler(
      rpcRequest(
        "tools/call",
        { name: "whoami", arguments: {} },
        { token: aliceToken, id: "c" },
      ),
    );
    expect((await cRes.json()).result.structuredContent).toEqual({
      subject: "alice-pipe",
    });
    expect(registerCalls).toBe(countBefore);
  });

  it("keeps warm p50 framework overhead sub-millisecond and dramatically faster than per-request registration", async () => {
    const viewHtml = `<!doctype html><html><head><title>Bench</title></head><body><script id="mcp-app-presentation" type="application/json">__MCP_APP_PRESENTATION__</script>${"<div>Item row</div>".repeat(200)}</body></html>`;
    const benchView = defineMcpApp({
      name: "bench-view",
      uri: "ui://bench/view.html",
      title: "Bench View",
      description: "Static UI view for benchmark",
      html: viewHtml,
    });

    const createBenchApp = (surfaceCache: "auto" | "per-request") =>
      createSupabaseMcpInternal(
        {
          server: { name: "bench-mcp", version: "1.0.0" },
          resourceUrl: RESOURCE_URL,
          auth: { mode: "public" },
          protocol: { surfaceCache },
          resultMiddleware: () => ({
            append: [{ type: "text", text: "mw-footer" }],
          }),
          onSurface() {},
          register(server) {
            const mounted = registerMcpApp(server, benchView, {
              presentation: {
                schemaVersion: 1,
                productName: "Bench",
                hubUrl: "https://bench.example.com",
              },
            });
            mounted.openTool(
              "open_bench",
              {
                description: "Open bench view",
                inputSchema: z.object({ filter: z.string().optional() }),
                outputSchema: z.object({ ok: z.boolean(), count: z.number() }),
              },
              async () =>
                renderResult({ ok: true, count: 42 }, () => "Bench opened"),
            );
            for (let i = 0; i < 8; i++) {
              server.registerTool(
                `bench_tool_${i}`,
                {
                  title: `Bench tool ${i}`,
                  description: `Benchmark tool ${i} with full Zod v4 input and output schemas.`,
                  inputSchema: z.object({
                    id: z.string().describe("Item identifier"),
                    limit: z.number().int().min(1).max(100).optional(),
                    tags: z.array(z.string()).optional(),
                  }),
                  outputSchema: z.object({
                    id: z.string(),
                    items: z.array(
                      z.object({ key: z.string(), score: z.number() }),
                    ),
                  }),
                },
                async ({ id }) =>
                  structuredResult({
                    id,
                    items: [{ key: "a", score: 1 }],
                  }),
              );
            }
          },
        },
        makeDeps(),
      );

    const residentApp = createBenchApp("auto");
    const perRequestApp = createBenchApp("per-request");

    const measure = async (
      target: { fetch(request: Request): Promise<Response> },
      buildRequest: () => Request,
      iterations = 40,
    ): Promise<number> => {
      for (let i = 0; i < 5; i++) {
        const res = await target.fetch(buildRequest());
        expect(res.status).toBe(200);
      }
      const samples: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const req = buildRequest();
        const start = performance.now();
        const res = await target.fetch(req);
        const elapsed = performance.now() - start;
        expect(res.status).toBe(200);
        samples.push(elapsed);
      }
      return percentile50(samples);
    };

    const initP50 = await measure(residentApp, () =>
      rpcRequest("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "bench", version: "1.0.0" },
      }),
    );
    const listP50 = await measure(residentApp, () => rpcRequest("tools/list"));
    const readP50 = await measure(residentApp, () =>
      rpcRequest("resources/read", { uri: "ui://bench/view.html" }),
    );
    const callP50 = await measure(residentApp, () =>
      rpcRequest("tools/call", {
        name: "bench_tool_0",
        arguments: { id: "item-1", limit: 10 },
      }),
    );
    const perRequestListP50 = await measure(
      perRequestApp,
      () => rpcRequest("tools/list"),
      10,
    );

    // Allow headroom on contended multi-worker CI runners while keeping strict
    // sub-0.3 ms local enforcement and a mandatory >=4x speedup over per-request.
    const maxP50Ms = process.env.CI ? 2.0 : 0.3;
    expect(initP50).toBeLessThan(maxP50Ms);
    expect(listP50).toBeLessThan(maxP50Ms);
    expect(readP50).toBeLessThan(maxP50Ms);
    expect(callP50).toBeLessThan(maxP50Ms);
    expect(listP50).toBeLessThan(perRequestListP50 * 0.25);
  });
});
