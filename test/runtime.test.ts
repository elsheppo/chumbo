import { describe, expect, it } from "vitest";
import { z } from "zod";
import { acceptedContent, inputRequired } from "@modelcontextprotocol/server";
import { structuredResult } from "../src/results.js";
import { createSupabaseMcpInternal, runtimeUrls } from "../src/runtime.js";
import { PACKAGE_VERSION } from "../src/version.js";
import type {
  RuntimeDependencies,
  VerifiedSupabaseIdentity,
} from "../src/types.js";
import type { SupabaseClient } from "@supabase/supabase-js";

const RESOURCE_URL = "https://project.supabase.co/functions/v1/mcp";
const ISSUER = "https://project.supabase.co/auth/v1";

function identity(
  id: string,
  clientId?: string,
  scopes?: readonly string[],
): VerifiedSupabaseIdentity {
  return {
    token: id,
    userClaims: { id, email: `${id}@example.com`, role: "authenticated" },
    jwtClaims: {
      sub: id,
      email: `${id}@example.com`,
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...(clientId ? { client_id: clientId } : {}),
      ...(scopes ? { scope: scopes.join(" ") } : {}),
    },
  };
}

function dependencies(
  users: Record<string, VerifiedSupabaseIdentity> = {},
  rateLimit: {
    allowed?: boolean;
    currentCount?: number;
    error?: Error;
  } = {},
): RuntimeDependencies<any> {
  let sequence = 0;
  return {
    async verifyToken(token) {
      const found = users[token];
      if (!found) throw new Error("rejected token");
      return found;
    },
    createClient(token) {
      return { token } as unknown as SupabaseClient;
    },
    createAdminClient() {
      return {
        async rpc() {
          return {
            data: rateLimit.error
              ? null
              : [
                  {
                    allowed: rateLimit.allowed ?? true,
                    current_count: rateLimit.currentCount ?? 1,
                    reset_at: new Date(Date.now() + 60_000).toISOString(),
                  },
                ],
            error: rateLimit.error ?? null,
          };
        },
      } as unknown as SupabaseClient;
    },
    async fetch() {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        registration_endpoint: `${ISSUER}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
      });
    },
    now() {
      return Date.now();
    },
    randomUUID() {
      sequence += 1;
      return `trace-${sequence}`;
    },
  };
}

function request(
  method: string,
  token?: string,
  params: Record<string, unknown> = {},
  resourceUrl = RESOURCE_URL,
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "mcp-method": method,
    "mcp-protocol-version": "2026-07-28",
  });
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (typeof params.name === "string") headers.set("mcp-name", params.name);
  if (typeof params.uri === "string") headers.set("mcp-name", params.uri);
  return new Request(resourceUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "runtime-test",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {
            elicitation: { form: {} },
          },
        },
      },
    }),
  });
}

function legacyRequest(
  method: string,
  params: Record<string, unknown> = {},
): Request {
  return new Request(RESOURCE_URL, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params,
    }),
  });
}

describe("OAuth resource server", () => {
  it("returns a function-local protected-resource challenge", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        register() {},
      },
      dependencies(),
    );
    const response = await app.fetch(request("tools/list"));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      `${RESOURCE_URL}/.well-known/oauth-protected-resource`,
    );
    expect(response.headers.get("x-chumbo-version")).toBe(PACKAGE_VERSION);
    expect(response.headers.get("x-chumbo-auth-mode")).toBe("oauth");
    expect(response.headers.get("x-chumbo-resource-url")).toBe(RESOURCE_URL);
    expect(response.headers.get("x-chumbo-auth-strategy")).toBeNull();
    // Legacy headers remain during the package rename transition.
    expect(response.headers.get("x-supa-mcp-version")).toBe(PACKAGE_VERSION);
    expect(response.headers.get("x-supa-mcp-auth-mode")).toBe("oauth");
    expect(response.headers.get("x-supa-mcp-resource-url")).toBe(RESOURCE_URL);
    expect(response.headers.get("x-supa-mcp-auth-strategy")).toBeNull();
  });

  it("falls back to issuer-relative metadata when the RFC 8414 path is missing", async () => {
    // The local Supabase CLI gateway serves Auth metadata only below /auth/v1.
    const requested: string[] = [];
    const base = dependencies();
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        register() {},
      },
      {
        ...base,
        async fetch(input, init) {
          const url = String(input);
          requested.push(url);
          if (url.includes("/.well-known/oauth-authorization-server/auth/v1")) {
            return new Response("not found", { status: 404 });
          }
          return base.fetch(input, init);
        },
      },
    );
    const response = await app.fetch(
      new Request(runtimeUrls.resourceMetadata(RESOURCE_URL)),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      authorization_servers: [ISSUER],
    });
    expect(requested).toEqual([
      "https://project.supabase.co/.well-known/oauth-authorization-server/auth/v1",
      `${ISSUER}/.well-known/oauth-authorization-server`,
    ]);
  });

  it("does not fall back from an explicitly configured metadata URL", async () => {
    const requested: string[] = [];
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "oauth",
          authorizationServerMetadataUrl: "https://auth.example.com/metadata",
        },
        register() {},
      },
      {
        ...dependencies(),
        async fetch(input) {
          requested.push(String(input));
          return new Response("not found", { status: 404 });
        },
      },
    );
    const response = await app.fetch(
      new Request(runtimeUrls.resourceMetadata(RESOURCE_URL)),
    );
    expect(response.status).toBe(502);
    expect(requested).toEqual(["https://auth.example.com/metadata"]);
  });

  it("serves protected-resource and authorization-server metadata", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        register() {},
      },
      dependencies(),
    );
    const protectedResponse = await app.fetch(
      new Request(runtimeUrls.resourceMetadata(RESOURCE_URL)),
    );
    const protectedBody = await protectedResponse.json();
    expect(protectedBody).toMatchObject({
      resource: RESOURCE_URL,
      authorization_servers: [ISSUER],
    });

    const authorizationResponse = await app.fetch(
      new Request(runtimeUrls.authorizationMetadataMirror(RESOURCE_URL)),
    );
    expect(await authorizationResponse.json()).toMatchObject({
      issuer: ISSUER,
    });
  });

  it("serves metadata when Supabase strips the functions/v1 prefix", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        register() {},
      },
      dependencies(),
    );

    const response = await app.fetch(
      new Request(
        "http://project.supabase.co/mcp/.well-known/oauth-protected-resource",
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resource: RESOURCE_URL,
      authorization_servers: [ISSUER],
    });
  });

  it("returns 404 Not Found (never 405) on OAuth discovery paths when auth mode is public or static api-key", async () => {
    const publicApp = createSupabaseMcpInternal(
      {
        server: { name: "public-discovery", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register() {},
      },
      dependencies(),
    );
    const apiKeyApp = createSupabaseMcpInternal(
      {
        server: { name: "apikey-discovery", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "api-key", key: "secret-key" },
        register() {},
      },
      dependencies(),
    );

    const discoveryUrls = [
      "https://project.supabase.co/.well-known/oauth-protected-resource",
      "https://project.supabase.co/.well-known/oauth-protected-resource/functions/v1/mcp",
      `${RESOURCE_URL}/.well-known/oauth-protected-resource`,
      "https://project.supabase.co/.well-known/oauth-authorization-server",
      "https://project.supabase.co/.well-known/oauth-authorization-server/auth/v1",
      `${RESOURCE_URL}/.well-known/oauth-authorization-server`,
    ];

    for (const app of [publicApp, apiKeyApp]) {
      for (const url of discoveryUrls) {
        const getRes = await app.fetch(new Request(url, { method: "GET" }));
        expect(getRes.status, url).toBe(404);
        expect(getRes.headers.get("access-control-allow-origin")).toBe("*");
        expect(getRes.headers.get("cache-control")).toBe("public, max-age=300");

        const headRes = await app.fetch(new Request(url, { method: "HEAD" }));
        expect(headRes.status, `HEAD ${url}`).toBe(404);
        expect(await headRes.text()).toBe("");

        const optRes = await app.fetch(new Request(url, { method: "OPTIONS" }));
        expect(optRes.status, `OPTIONS ${url}`).toBe(204);
        expect(optRes.headers.get("access-control-allow-origin")).toBe("*");
      }
    }
  });

  it("emits Server-Timing and exposes server-timing in CORS headers", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "timed", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        cors: { origins: "*" },
        register(server) {
          server.registerTool("ping", { inputSchema: z.object({}) }, async () =>
            structuredResult({ pong: true }),
          );
        },
      },
      dependencies(),
    );

    const res = await app.fetch(
      new Request(RESOURCE_URL, {
        method: "POST",
        headers: {
          origin: "https://inspector.example.com",
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "t-1",
          method: "tools/list",
          params: {},
        }),
      }),
    );

    expect(res.status).toBe(200);
    const serverTiming = res.headers.get("server-timing");
    expect(serverTiming).toMatch(/chumbo;dur=\d+\.\d{2}/);
    const exposed =
      res.headers.get("access-control-expose-headers")?.toLowerCase() ?? "";
    expect(exposed).toContain("server-timing");
  });

  it("redacts token verification failures into an OAuth challenge", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        register() {},
      },
      dependencies(),
    );
    const response = await app.fetch(request("tools/list", "secret-bad-token"));
    const body = await response.text();
    expect(response.status).toBe(401);
    expect(body).toContain("invalid_token");
    expect(body).not.toContain("secret-bad-token");
    expect(body).not.toContain("rejected token");
  });

  it("rejects an expired verified identity", async () => {
    const expired = identity("expired");
    expired.jwtClaims.exp = Math.floor(Date.now() / 1000) - 60;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        register() {},
      },
      dependencies({ expired }),
    );

    const response = await app.fetch(request("tools/list", "expired"));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });
});

describe("request context", () => {
  it("authenticates a simple application API key without pretending it is a Supabase user", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "api-key", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "api-key",
          key: "mjx-secret",
          subject: "mjx-owner",
          scopes: ["blocks:read"],
        },
        register(server, context) {
          server.registerTool(
            "identity",
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                subject: context.subject,
                user: context.user,
                scopes: context.scopes,
                clientToken: (
                  context.supabase as unknown as { token: string | null }
                ).token,
              }),
          );
        },
      },
      dependencies(),
    );

    expect((await app.fetch(request("tools/list"))).status).toBe(401);
    const rejected = await app.fetch(request("tools/list", "wrong"));
    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("x-chumbo-auth-mode")).toBe("api-key");
    expect(rejected.headers.get("x-chumbo-auth-strategy")).toBe("static");
    expect(rejected.headers.get("x-supa-mcp-auth-mode")).toBe("api-key");
    expect(rejected.headers.get("x-supa-mcp-auth-strategy")).toBe("static");
    const response = await app.fetch(
      request("tools/call", "mjx-secret", {
        name: "identity",
        arguments: {},
      }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).result.structuredContent).toEqual({
      subject: "mjx-owner",
      user: null,
      scopes: ["blocks:read"],
      clientToken: null,
    });
  });

  it("lets an application verifier resolve API-key subjects and scopes", async () => {
    let sawAdmin = false;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "api-key-table", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "api-key",
          async verify({ token, supabaseAdmin }) {
            sawAdmin = Boolean(supabaseAdmin);
            return token === "member-key"
              ? { subject: "user-42", scopes: ["blocks:write"] }
              : null;
          },
        },
        register(server, context) {
          server
            .withScopes(["blocks:write"])
            .registerTool("write", { inputSchema: z.object({}) }, async () =>
              structuredResult({ subject: context.subject }),
            );
        },
      },
      dependencies(),
    );

    const response = await app.fetch(request("tools/list", "member-key"));
    expect(sawAdmin).toBe(true);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("x-chumbo-auth-strategy")).toBe("verifier");
    expect(response.headers.get("x-supa-mcp-auth-strategy")).toBe("verifier");
    expect((await response.json()).result.tools).toMatchObject([
      { name: "write" },
    ]);
  });

  it("serves Supabase users and application keys from one endpoint", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "composed", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "multi",
          strategies: [
            { mode: "oauth", strategy: "supabase-user" },
            {
              mode: "api-key",
              strategy: "application-key",
              tokenPrefix: "app_",
              async verify({ token }) {
                return token === "app_owner"
                  ? { subject: "owner", scopes: ["catalog:publish"] }
                  : null;
              },
            },
          ],
        },
        register(server, context) {
          server.registerTool(
            "identity",
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                principal: context.principal,
                authentication: context.authentication,
                user: context.user?.id ?? null,
                scopes: context.scopes,
                clientToken: (
                  context.supabase as unknown as { token: string | null }
                ).token,
              }),
          );
        },
      },
      dependencies({ alice: identity("alice") }),
    );

    const userResponse = await app.fetch(
      request("tools/call", "alice", { name: "identity", arguments: {} }),
    );
    expect(userResponse.headers.get("x-chumbo-auth-mode")).toBe("multi");
    expect(userResponse.headers.get("x-chumbo-auth-strategy")).toBe("composed");
    expect(userResponse.headers.get("x-supa-mcp-auth-mode")).toBe("multi");
    expect(userResponse.headers.get("x-supa-mcp-auth-strategy")).toBe(
      "composed",
    );
    expect((await userResponse.json()).result.structuredContent).toMatchObject({
      principal: {
        subject: "alice",
        authentication: { mode: "oauth", strategy: "supabase-user" },
      },
      authentication: { mode: "oauth", strategy: "supabase-user" },
      user: "alice",
      clientToken: "alice",
    });

    const keyResponse = await app.fetch(
      request("tools/call", "app_owner", {
        name: "identity",
        arguments: {},
      }),
    );
    expect((await keyResponse.json()).result.structuredContent).toMatchObject({
      principal: {
        subject: "owner",
        authentication: { mode: "api-key", strategy: "application-key" },
      },
      authentication: { mode: "api-key", strategy: "application-key" },
      user: null,
      scopes: ["catalog:publish"],
      clientToken: null,
    });

    const concurrent = await Promise.all(
      Array.from({ length: 20 }, (_, index) => {
        const token = index % 2 === 0 ? "alice" : "app_owner";
        return app
          .fetch(
            request("tools/call", token, {
              name: "identity",
              arguments: {},
            }),
          )
          .then((response) => response.json());
      }),
    );
    for (const [index, response] of concurrent.entries()) {
      const value = response.result.structuredContent;
      if (index % 2 === 0) {
        expect(value).toMatchObject({
          user: "alice",
          clientToken: "alice",
          authentication: { mode: "oauth" },
        });
      } else {
        expect(value).toMatchObject({
          user: null,
          clientToken: null,
          authentication: { mode: "api-key" },
        });
      }
    }
  });

  it("fails a matched application-key strategy without falling through to OAuth", async () => {
    let userVerifierCalls = 0;
    const deps = dependencies({ app_bad: identity("should-not-run") });
    const verifyToken = deps.verifyToken;
    deps.verifyToken = async (...args) => {
      userVerifierCalls += 1;
      return verifyToken(...args);
    };
    const app = createSupabaseMcpInternal(
      {
        server: { name: "composed", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "multi",
          strategies: [
            { mode: "oauth" },
            {
              mode: "api-key",
              tokenPrefix: "app_",
              async verify() {
                return null;
              },
            },
          ],
        },
        register() {},
      },
      deps,
    );

    const response = await app.fetch(request("tools/list", "app_bad"));
    expect(response.status).toBe(401);
    expect(userVerifierCalls).toBe(0);
  });

  it("keeps an opaque OAuth grant out of the Supabase user client", async () => {
    const clientTokens: Array<string | null> = [];
    const verifierInputs: unknown[] = [];
    const deps = dependencies();
    deps.verifyToken = async () => {
      throw new Error("Supabase JWT verifier must not run");
    };
    deps.createClient = (token) => {
      clientTokens.push(token);
      return { token } as unknown as SupabaseClient;
    };
    const app = createSupabaseMcpInternal(
      {
        server: { name: "opaque-oauth", version: "1.0.0" },
        resourceUrl: `${RESOURCE_URL}/`,
        auth: {
          mode: "oauth",
          issuer: `${ISSUER}/`,
          verify(context) {
            verifierInputs.push(context);
            const { token, resourceUrl, issuer } = context;
            if (resourceUrl !== RESOURCE_URL || issuer !== ISSUER) return null;
            return token === "opaque-valid"
              ? {
                  subject: "member-1",
                  clientId: "connection-1",
                  scopes: ["files:read"],
                  expiresAt: Math.floor(Date.now() / 1000) + 600,
                }
              : null;
          },
        },
        register(server, context) {
          server.registerTool(
            "identity",
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                subject: context.subject,
                clientId: context.clientId,
                user: context.user,
                jwtClaims: context.jwtClaims,
                scopes: context.scopes,
                clientToken: (
                  context.supabase as unknown as { token: string | null }
                ).token,
              }),
          );
        },
      },
      deps,
    );
    const allowed = await app.fetch(
      request("tools/call", "opaque-valid", {
        name: "identity",
        arguments: {},
      }),
    );
    expect(allowed.status).toBe(200);
    expect((await allowed.json()).result.structuredContent).toEqual({
      subject: "member-1",
      clientId: "connection-1",
      user: null,
      jwtClaims: null,
      scopes: ["files:read"],
      clientToken: null,
    });
    expect(clientTokens).toEqual([null]);
    expect(verifierInputs).toEqual([
      { token: "opaque-valid", resourceUrl: RESOURCE_URL, issuer: ISSUER },
    ]);
    expect((await app.fetch(request("tools/list", "opaque-bad"))).status).toBe(
      401,
    );
  });

  it("refuses expired opaque OAuth identities before registering tools", async () => {
    let registrations = 0;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "opaque-expired", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "oauth",
          issuer: ISSUER,
          verify: () => ({
            subject: "member-1",
            expiresAt: Math.floor(Date.now() / 1000) - 1,
          }),
        },
        register() {
          registrations += 1;
        },
      },
      dependencies(),
    );
    expect(
      (await app.fetch(request("tools/list", "opaque-expired"))).status,
    ).toBe(401);
    expect(registrations).toBe(0);
  });

  it("gives each opaque verifier its own exact resource", async () => {
    const verify = ({
      token,
      resourceUrl,
    }: {
      token: string;
      resourceUrl: string;
    }) =>
      token === "opaque-valid" && resourceUrl === RESOURCE_URL
        ? {
            subject: "member-1",
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          }
        : null;
    const createApp = (resourceUrl: string) =>
      createSupabaseMcpInternal(
        {
          server: { name: "resource-bound", version: "1.0.0" },
          resourceUrl,
          auth: { mode: "oauth", issuer: ISSUER, verify },
          register(server) {
            server.registerTool(
              "ping",
              { inputSchema: z.object({}) },
              async () => structuredResult({ ok: true }),
            );
          },
        },
        dependencies(),
      );
    expect(
      (
        await createApp(RESOURCE_URL).fetch(
          request("tools/list", "opaque-valid"),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await createApp(`${RESOURCE_URL}/other`).fetch(
          request("tools/list", "opaque-valid", {}, `${RESOURCE_URL}/other`),
        )
      ).status,
    ).toBe(401);
  });

  it("requires an explicit issuer for an opaque OAuth verifier", () => {
    expect(() =>
      createSupabaseMcpInternal(
        {
          server: { name: "opaque-issuer", version: "1.0.0" },
          resourceUrl: RESOURCE_URL,
          auth: { mode: "oauth", verify: async () => null } as never,
          register() {},
        },
        dependencies(),
      ),
    ).toThrow("An OAuth verifier requires an explicit issuer");
  });

  it("rejects ambiguous multi-auth configuration at startup", () => {
    expect(() =>
      createSupabaseMcpInternal(
        {
          server: { name: "ambiguous", version: "1.0.0" },
          resourceUrl: RESOURCE_URL,
          auth: {
            mode: "multi",
            strategies: [
              { mode: "oauth" },
              { mode: "api-key", verify: async () => null },
            ],
          },
          register() {},
        },
        dependencies(),
      ),
    ).toThrow("tokenPrefix");
  });

  it("keeps concurrent user contexts isolated", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        register(server, context) {
          server.registerTool(
            "current_user",
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                id: context.user?.id,
                clientToken: (context.supabase as unknown as { token: string })
                  .token,
              }),
          );
        },
      },
      dependencies({ alice: identity("alice"), bob: identity("bob") }),
    );

    const call = (token: string) =>
      app
        .fetch(
          request("tools/call", token, {
            name: "current_user",
            arguments: {},
          }),
        )
        .then((response) => response.json());

    const [alice, bob] = await Promise.all([call("alice"), call("bob")]);
    expect(alice.result.structuredContent).toEqual({
      id: "alice",
      clientToken: "alice",
    });
    expect(bob.result.structuredContent).toEqual({
      id: "bob",
      clientToken: "bob",
    });
  });

  it("does not expose an admin client", async () => {
    let contextKeys: string[] = [];
    const app = createSupabaseMcpInternal(
      {
        server: { name: "test", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        register(_server, context) {
          contextKeys = Object.keys(context);
        },
      },
      dependencies({ alice: identity("alice") }),
    );
    await app.fetch(request("tools/list", "alice"));
    expect(contextKeys).not.toContain("supabaseAdmin");
    expect(contextKeys).not.toContain("state");
  });

  it("exposes only the capability-limited state API on protected requests", async () => {
    const deps = dependencies({ alice: identity("alice") });
    deps.createAdminClient = () =>
      ({
        adminMarker: "must-never-escape",
        async rpc() {
          return { data: [], error: null };
        },
      }) as unknown as SupabaseClient;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "stateful", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        state: {
          hmacKey: "runtime-state-key-at-least-thirty-two-bytes",
          namespaces: { observations: { ttlSeconds: 60 } },
        },
        register(server, context) {
          server.registerTool(
            "context_surface",
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                contextKeys: Object.keys(context).sort(),
                stateKeys: Object.keys(context.state ?? {}).sort(),
                serializedState: JSON.stringify(context.state),
              }),
          );
        },
      },
      deps,
    );

    const response = await app.fetch(
      request("tools/call", "alice", {
        name: "context_surface",
        arguments: {},
      }),
    );
    const value = (await response.json()).result.structuredContent;
    expect(value.contextKeys).toContain("state");
    expect(value.contextKeys).not.toContain("supabaseAdmin");
    expect(value.stateKeys).toEqual(["delete", "get", "put"]);
    expect(value.serializedState).not.toContain("alice");
    expect(value.serializedState).not.toContain("hmac");
    expect(value.serializedState).not.toContain("adminMarker");
  });

  it("keeps OAuth verification and durable-state storage in separate Supabase environments", async () => {
    const authEnv = {
      url: "https://auth-project.supabase.co",
      publishableKeys: { current: "auth-publishable-key" },
    };
    const stateEnv = {
      url: "https://state-project.supabase.co",
      secretKeys: { current: "state-secret-key" },
    };
    const verificationEnvs: unknown[] = [];
    const contextEnvs: unknown[] = [];
    const adminEnvs: unknown[] = [];
    const stateRpcArgs: unknown[] = [];
    const deps = dependencies({ alice: identity("alice") });
    deps.verifyToken = async (token, env) => {
      verificationEnvs.push(env);
      if (token !== "alice") throw new Error("rejected token");
      return identity("alice");
    };
    deps.createClient = (_token, env) => {
      contextEnvs.push(env);
      return {} as SupabaseClient;
    };
    deps.createAdminClient = (env) => {
      adminEnvs.push(env);
      return {
        async rpc(_name: string, args: unknown) {
          stateRpcArgs.push(args);
          return { data: [], error: null };
        },
      } as unknown as SupabaseClient;
    };

    const app = createSupabaseMcpInternal(
      {
        server: { name: "split-state", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "oauth" },
        supabase: { env: authEnv },
        state: {
          hmacKey: "runtime-state-key-at-least-thirty-two-bytes",
          namespaces: { observations: { ttlSeconds: 60 } },
          supabase: { env: stateEnv },
        },
        register(server, context) {
          server.registerTool(
            "state_probe",
            { inputSchema: z.object({}) },
            async () =>
              structuredResult({
                state: await context.state?.get("observations", "document"),
              }),
          );
        },
      },
      deps,
    );

    const response = await app.fetch(
      request("tools/call", "alice", {
        name: "state_probe",
        arguments: {},
      }),
    );
    expect(response.status).toBe(200);
    expect(verificationEnvs).toEqual([authEnv]);
    expect(contextEnvs).toEqual([authEnv]);
    expect(adminEnvs).toEqual([stateEnv]);
    expect(JSON.stringify(verificationEnvs)).not.toContain("state-secret-key");
    expect(JSON.stringify(adminEnvs)).not.toContain("auth-publishable-key");
    expect(JSON.stringify(stateRpcArgs)).not.toContain("alice");
  });

  it("defaults durable-state storage to the application Supabase environment", async () => {
    const applicationEnv = { url: "https://same-project.supabase.co" };
    const adminEnvs: unknown[] = [];
    const deps = dependencies({ alice: identity("alice") });
    deps.createAdminClient = (env) => {
      adminEnvs.push(env);
      return {
        async rpc() {
          return { data: [], error: null };
        },
      } as unknown as SupabaseClient;
    };
    const app = createSupabaseMcpInternal(
      {
        server: { name: "same-project-state", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        supabase: { env: applicationEnv },
        state: {
          hmacKey: "runtime-state-key-at-least-thirty-two-bytes",
          namespaces: { observations: { ttlSeconds: 60 } },
        },
        register(server) {
          server.registerTool("ping", { inputSchema: z.object({}) }, async () =>
            structuredResult({ pong: true }),
          );
        },
      },
      deps,
    );

    expect((await app.fetch(request("tools/list", "alice"))).status).toBe(200);
    expect(adminEnvs).toEqual([applicationEnv]);
  });

  it("rejects durable state in public mode before serving requests", () => {
    expect(() =>
      createSupabaseMcpInternal(
        {
          server: { name: "public-state", version: "1.0.0" },
          resourceUrl: RESOURCE_URL,
          auth: { mode: "public" },
          state: {
            hmacKey: "runtime-state-key-at-least-thirty-two-bytes",
            namespaces: { observations: { ttlSeconds: 60 } },
          },
          register() {},
        },
        dependencies(),
      ),
    ).toThrow("protected authentication");
  });

  it("redacts privileged state setup failures from responses and logs", async () => {
    const errors: string[] = [];
    const deps = dependencies({ alice: identity("alice") });
    deps.createAdminClient = () => {
      throw new Error(
        "service-role=secret-admin-value token=alice hmac=secret-state-key",
      );
    };
    const app = createSupabaseMcpInternal(
      {
        server: { name: "stateful", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        state: {
          hmacKey: "runtime-state-key-at-least-thirty-two-bytes",
          namespaces: { observations: { ttlSeconds: 60 } },
        },
        register() {},
        onError(event) {
          errors.push(event.error.message);
        },
      },
      deps,
    );

    const response = await app.fetch(request("tools/list", "alice"));
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).not.toContain("alice");
    expect(body).not.toContain("secret");
    expect(errors).toEqual(["Durable state is unavailable."]);
  });

  it("supports an explicitly public stateless server", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "public", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register(server) {
          server.registerTool("ping", { inputSchema: z.object({}) }, async () =>
            structuredResult({ pong: true }),
          );
        },
      },
      dependencies(),
    );
    const response = await app.fetch(request("tools/list"));
    expect(response.status).toBe(200);
    expect((await response.json()).result.tools[0].name).toBe("ping");
  });
});

describe("progressive access controls", () => {
  it("keeps unscoped registration simple and filters scoped capabilities", async () => {
    let deniedCalls = 0;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "scoped", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        register(server, context) {
          expect(context.hasScope("projects:read")).toBe(true);
          expect(context.hasScopes(["projects:read"])).toBe(true);
          server.registerTool(
            "health",
            { inputSchema: z.object({}) },
            async () => structuredResult({ ok: true }),
          );
          server
            .withScopes(["projects:read"])
            .registerTool(
              "list_projects",
              { inputSchema: z.object({}) },
              async () => structuredResult({ projects: [] }),
            );
          server
            .withScopes(["projects:write"])
            .registerTool(
              "create_project",
              { inputSchema: z.object({}) },
              async () => {
                deniedCalls += 1;
                return structuredResult({ created: true });
              },
            );
        },
      },
      dependencies({
        reader: identity("reader", undefined, ["projects:read"]),
      }),
    );

    const response = await app.fetch(request("tools/list", "reader"));
    const names = (await response.json()).result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(names).toEqual(["health", "list_projects"]);

    const denied = await app.fetch(
      request("tools/call", "reader", {
        name: "create_project",
        arguments: {},
      }),
    );
    expect((await denied.json()).error).toBeDefined();
    expect(deniedCalls).toBe(0);
  });

  it("lets an application resolver supply authoritative scopes", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "resolved", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        access: {
          resolveScopes(context) {
            return context.user?.id === "writer" ? ["projects:write"] : [];
          },
        },
        register(server) {
          server
            .withScopes(["projects:write"])
            .registerTool(
              "create_project",
              { inputSchema: z.object({}) },
              async () => structuredResult({ created: true }),
            );
        },
      },
      dependencies({ writer: identity("writer") }),
    );

    const response = await app.fetch(request("tools/list", "writer"));
    expect((await response.json()).result.tools).toMatchObject([
      { name: "create_project" },
    ]);
  });

  it("redacts scope resolver failures", async () => {
    const errors: string[] = [];
    const app = createSupabaseMcpInternal(
      {
        server: { name: "resolved", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "bearer" },
        access: {
          resolveScopes() {
            throw new Error("private grant-table failure");
          },
        },
        register() {},
        onError(event) {
          errors.push(`${event.phase}:${event.error.message}`);
        },
      },
      dependencies({ reader: identity("reader") }),
    );

    const response = await app.fetch(request("tools/list", "reader"));
    const body = await response.text();
    expect(response.status).toBe(500);
    expect(body).not.toContain("private grant-table failure");
    expect(errors).toEqual(["runtime:private grant-table failure"]);
  });

  it("supports deliberately narrow public scopes", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "public-scoped", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public", scopes: ["catalog:read"] },
        register(server, context) {
          expect(context.hasScope("catalog:read")).toBe(true);
          server
            .withScopes(["catalog:read"])
            .registerTool("catalog", { inputSchema: z.object({}) }, async () =>
              structuredResult({ items: [] }),
            );
          server
            .withScopes(["catalog:read"])
            .registerResource(
              "catalog-help",
              "app://catalog-help",
              { mimeType: "text/plain" },
              async (uri) => ({
                contents: [{ uri: uri.href, text: "Catalog help" }],
              }),
            );
          server
            .withScopes(["catalog:write"])
            .registerResource(
              "catalog-admin",
              "app://catalog-admin",
              { mimeType: "text/plain" },
              async (uri) => ({
                contents: [{ uri: uri.href, text: "Admin" }],
              }),
            );
          server
            .withScopes(["catalog:read"])
            .registerPrompt(
              "summarize-catalog",
              { argsSchema: z.object({}) },
              () => ({
                messages: [
                  {
                    role: "user",
                    content: { type: "text", text: "Summarize the catalog" },
                  },
                ],
              }),
            );
          server
            .withScopes(["catalog:write"])
            .registerPrompt(
              "rewrite-catalog",
              { argsSchema: z.object({}) },
              () => ({
                messages: [
                  {
                    role: "user",
                    content: { type: "text", text: "Rewrite the catalog" },
                  },
                ],
              }),
            );
        },
      },
      dependencies(),
    );

    const response = await app.fetch(request("tools/list"));
    expect((await response.json()).result.tools[0].name).toBe("catalog");

    const resources = await app.fetch(request("resources/list"));
    expect(
      (await resources.json()).result.resources.map(
        (resource: { name: string }) => resource.name,
      ),
    ).toEqual(["catalog-help"]);

    const prompts = await app.fetch(request("prompts/list"));
    expect(
      (await prompts.json()).result.prompts.map(
        (prompt: { name: string }) => prompt.name,
      ),
    ).toEqual(["summarize-catalog"]);
  });

  it("rate limits a generated public server with standard retry headers", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "limited", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public", rateLimit: true },
        register() {},
      },
      dependencies({}, { allowed: false, currentCount: 61 }),
    );

    const response = await app.fetch(request("tools/list"));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeTruthy();
    expect(response.headers.get("x-ratelimit-limit")).toBe("60");
    expect(await response.json()).toEqual({ error: "rate_limit_exceeded" });
  });

  it("reports remaining public capacity on accepted requests", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "limited", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: {
          mode: "public",
          rateLimit: { requests: 10, windowSeconds: 30 },
        },
        register(server) {
          server.registerTool("ping", { inputSchema: z.object({}) }, async () =>
            structuredResult({ pong: true }),
          );
        },
      },
      dependencies({}, { allowed: true, currentCount: 4 }),
    );

    const response = await app.fetch(request("tools/list"));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-ratelimit-limit")).toBe("10");
    expect(response.headers.get("x-ratelimit-remaining")).toBe("6");
    expect(response.headers.get("x-ratelimit-reset")).toBeTruthy();
  });

  it("fails closed when the configured public limiter is unavailable", async () => {
    const errors: string[] = [];
    const app = createSupabaseMcpInternal(
      {
        server: { name: "limited", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public", rateLimit: true },
        register() {},
        onError(event) {
          errors.push(`${event.phase}:${event.error.message}`);
        },
      },
      dependencies({}, { error: new Error("missing limiter function") }),
    );

    const response = await app.fetch(request("tools/list"));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "rate_limit_unavailable" });
    expect(errors).toEqual(["rate-limit:missing limiter function"]);
  });
});

describe("result helpers", () => {
  it("returns model-readable markdown and structured JSON", () => {
    expect(structuredResult([1, 2])).toEqual({
      content: [],
      structuredContent: [1, 2],
    });
  });
});

describe("protocol eras and malformed requests", () => {
  it("serves a stateless 2025-era tools/list by default", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "legacy", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register(server) {
          server.registerTool("ping", { inputSchema: z.object({}) }, async () =>
            structuredResult({ pong: true }),
          );
        },
      },
      dependencies(),
    );

    const response = await app.fetch(legacyRequest("tools/list"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(body.result.tools[0]?.name).toBe("ping");

    // Clients requesting SSE exclusively (without application/json) still receive SSE framing.
    const sseOnlyRequest = new Request(RESOURCE_URL, {
      method: "POST",
      headers: {
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "sse-1",
        method: "tools/list",
        params: {},
      }),
    });
    const sseResponse = await app.fetch(sseOnlyRequest);
    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get("content-type")).toContain(
      "text/event-stream",
    );
    const ssePayload = (await sseResponse.text())
      .split("\n")
      .find((line) => line.startsWith("data: "))
      ?.slice("data: ".length);
    expect(JSON.parse(ssePayload ?? "{}").result.tools[0].name).toBe("ping");
  });

  it("does not silently downgrade a malformed modern request", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "modern", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register() {},
      },
      dependencies(),
    );
    const malformed = legacyRequest("tools/list");
    malformed.headers.set("mcp-protocol-version", "2026-07-28");
    malformed.headers.set("mcp-method", "tools/list");

    const response = await app.fetch(malformed);
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.error.code).toBe(-32602);
  });
});

describe("server instructions", () => {
  async function initializeResult(app: {
    fetch(request: Request): Promise<Response>;
  }) {
    const response = await app.fetch(
      legacyRequest("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "instructions-test", version: "1.0.0" },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as {
      result: { instructions?: string };
    };
    return body.result;
  }

  it("returns static instructions from initialize", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "guided", version: "1.0.0" },
        instructions: "Call list_projects before mutating anything.",
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register() {},
      },
      dependencies(),
    );
    const result = await initializeResult(app);
    expect(result.instructions).toBe(
      "Call list_projects before mutating anything.",
    );
  });

  it("resolves per-request instructions with the request context", async () => {
    let sawAnonymousUser = false;
    const app = createSupabaseMcpInternal(
      {
        server: { name: "guided", version: "1.0.0" },
        instructions(context) {
          sawAnonymousUser = context.user === null;
          return `Trace ${context.traceId} is anonymous.`;
        },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register() {},
      },
      dependencies(),
    );
    const result = await initializeResult(app);
    expect(result.instructions).toMatch(/^Trace trace-\d+ is anonymous\.$/);
    expect(sawAnonymousUser).toBe(true);
  });

  it("omits instructions when not configured", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "silent", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register() {},
      },
      dependencies(),
    );
    const result = await initializeResult(app);
    expect(result.instructions).toBeUndefined();
  });
});

describe("MCP capability breadth", () => {
  it("serves discovery, resources, prompts, and a multi-round-trip tool", async () => {
    const app = createSupabaseMcpInternal(
      {
        server: { name: "breadth", version: "1.0.0" },
        resourceUrl: RESOURCE_URL,
        auth: { mode: "public" },
        register(server) {
          server.registerResource(
            "readme",
            "app://readme",
            { mimeType: "text/plain" },
            async (uri) => ({
              contents: [{ uri: uri.href, text: "hello resource" }],
            }),
          );
          server.registerPrompt(
            "hello",
            { argsSchema: z.object({ name: z.string() }) },
            ({ name }) => ({
              messages: [
                {
                  role: "user",
                  content: { type: "text", text: `Hello ${name}` },
                },
              ],
            }),
          );
          server.registerTool(
            "confirm",
            { inputSchema: z.object({}) },
            async (_args, context) => {
              const response = acceptedContent<{ ok: boolean }>(
                context.mcpReq.inputResponses,
                "answer",
              );
              return response?.ok
                ? structuredResult({ confirmed: true })
                : inputRequired({
                    inputRequests: {
                      answer: inputRequired.elicit({
                        message: "Continue?",
                        requestedSchema: z.object({ ok: z.boolean() }),
                      }),
                    },
                  });
            },
          );
        },
      },
      dependencies(),
    );

    const invoke = async (method: string, params = {}) => {
      const response = await app.fetch(request(method, undefined, params));
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    };

    const discovery = await invoke("server/discover");
    expect(discovery.result.capabilities).toMatchObject({
      tools: {},
      resources: {},
      prompts: {},
    });
    const resource = await invoke("resources/read", { uri: "app://readme" });
    expect(resource.result.contents[0].text).toBe("hello resource");
    const prompt = await invoke("prompts/get", {
      name: "hello",
      arguments: { name: "Ada" },
    });
    expect(prompt.result.messages[0].content.text).toBe("Hello Ada");

    const first = await invoke("tools/call", {
      name: "confirm",
      arguments: {},
    });
    expect(first.result.resultType).toBe("input_required");
    expect(first.result.inputRequests.answer.method).toBe("elicitation/create");

    const second = await invoke("tools/call", {
      name: "confirm",
      arguments: {},
      inputResponses: {
        answer: { action: "accept", content: { ok: true } },
      },
    });
    expect(second.result.structuredContent).toEqual({ confirmed: true });
  });
});
