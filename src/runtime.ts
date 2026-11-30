import {
  McpServer,
  OAuthError,
  OAuthErrorCode,
  buildOAuthProtectedResourceMetadata,
  createMcpHandler,
  requireBearerAuth,
  type AuthInfo,
  type OAuthMetadata,
} from "@modelcontextprotocol/server";
import {
  createAdminClient,
  createContextClient,
  verifyCredentials,
} from "@supabase/server/core";
import type { JWTClaims, SupabaseEnv, UserClaims } from "@supabase/server";
import { resolveMcpClientContext } from "./client-context.js";
import {
  applyActiveProfile,
  checkAccessGates,
  contextWithScopes,
  createLifecycleEmitter,
  createResultMiddlewareRunner,
  createRunSlot,
  createSurfaceProof,
  formatServerTimingMetric,
  normalizeError,
  normalizedScopes,
  resolveActiveProfile,
  resolveProfileInstructions,
  responseWithMergedHeaders,
  scopedServer,
  type PartialContextInput,
  type ResolvedActiveProfile,
  type RunSlot,
} from "./internal/mcp-engine.js";
import {
  createResidentSurfaceEngine,
  serveStatelessLegacyJson,
  shouldUseLegacyJsonResponse,
} from "./internal/resident-surface.js";
import { getRunCorrelationInternals } from "./internal/run-correlation.js";
import { sha256Hex } from "./internal/surface-canonical.js";
import { issueMcpSessionId, mcpSessionId } from "./session-state.js";
import {
  createSupabaseMcpStateFactory,
  SupabaseMcpStateUnavailableError,
} from "./state.js";
import {
  applyMcpCorsPreflight,
  applyMcpTransportArmor,
  decorateMcpCorsResponse,
  inspectInboundMcpEnvelope,
  isSuccessfulJsonRpcResponse,
  type EvaluatedCorsOrigin,
  type InboundMcpEnvelope,
} from "./transport.js";
import type {
  CreateSupabaseMcpOptions,
  RuntimeDependencies,
  SupabaseMcpApiKeyAuth,
  SupabaseMcpApp,
  SupabaseMcpAuthentication,
  SupabaseMcpContext,
  SupabaseMcpPostgresRateLimit,
  SupabaseMcpProtectedAuth,
  VerifiedSupabaseIdentity,
} from "./types.js";
import { PACKAGE_VERSION } from "./version.js";

const IDENTITY_KEY = "createSupabaseMcpIdentity";
const CONTEXT_KEY = "createSupabaseMcpContext";
const DEFAULT_SCOPES = ["openid", "email", "profile", "phone"] as const;
const DEFAULT_RATE_LIMIT = {
  requests: 60,
  windowSeconds: 60,
  functionName: "supa_mcp_rate_limit",
} as const;
const REMOTE_JWKS_TTL_MS = 60_000;
const MAX_JWKS_BYTES = 64 * 1024;
type InlineJwks = Exclude<NonNullable<SupabaseEnv["jwks"]>, URL>;
const remoteJwksCache = new Map<
  string,
  { expiresAt: number; value: Promise<InlineJwks> }
>();

interface RequestIdentity<Database> {
  token: string;
  userClaims: UserClaims | null;
  jwtClaims: JWTClaims | null;
  supabase: SupabaseMcpContext<Database>["supabase"];
  subject: string;
  clientId?: string;
  scopes: string[];
  authentication: SupabaseMcpContext<Database>["authentication"];
}

function strategyName<Database>(
  strategy: SupabaseMcpProtectedAuth<Database>,
): string {
  return strategy.strategy?.trim() || strategy.mode;
}

function protectedStrategies<Database>(
  auth: CreateSupabaseMcpOptions<Database>["auth"],
): readonly SupabaseMcpProtectedAuth<Database>[] {
  if (!auth || auth.mode === "public") return [];
  return auth.mode === "multi" ? auth.strategies : [auth];
}

function validateStrategies<Database>(
  strategies: readonly SupabaseMcpProtectedAuth<Database>[],
  multi: boolean,
): void {
  if (multi && strategies.length < 2) {
    throw new Error("Multi auth requires at least two strategies");
  }
  const userStrategies = strategies.filter(
    (strategy) => strategy.mode === "oauth" || strategy.mode === "bearer",
  );
  if (userStrategies.length > 1) {
    throw new Error("Multi auth accepts at most one OAuth or bearer strategy");
  }
  const names = strategies.map(strategyName);
  if (new Set(names).size !== names.length) {
    throw new Error("Authentication strategy names must be unique");
  }
  const prefixes: string[] = [];
  const staticKeys: string[] = [];
  for (const strategy of strategies) {
    if (strategy.mode !== "api-key") continue;
    if (typeof strategy.key === "string" && strategy.key.length === 0) {
      throw new Error("API-key mode requires a non-empty key");
    }
    if (typeof strategy.key === "string") staticKeys.push(strategy.key);
    if (strategy.tokenPrefix !== undefined && !strategy.tokenPrefix.trim()) {
      throw new Error("API-key tokenPrefix must be non-empty");
    }
    if (
      multi &&
      typeof strategy.verify === "function" &&
      !strategy.tokenPrefix
    ) {
      throw new Error(
        "Verifier-backed API keys require tokenPrefix in multi auth",
      );
    }
    if (strategy.tokenPrefix) prefixes.push(strategy.tokenPrefix);
  }
  if (new Set(staticKeys).size !== staticKeys.length) {
    throw new Error("Static API keys must be unique in multi auth");
  }
  if (new Set(prefixes).size !== prefixes.length) {
    throw new Error("API-key tokenPrefix values must be unique");
  }
  for (const prefix of prefixes) {
    if (
      prefixes.some((other) => other !== prefix && other.startsWith(prefix))
    ) {
      throw new Error("API-key tokenPrefix values must not overlap");
    }
  }
}

function trimTrailingSlash(url: URL): URL {
  const copy = new URL(url);
  copy.hash = "";
  copy.search = "";
  copy.pathname = copy.pathname.replace(/\/+$/, "");
  return copy;
}

function appendPath(url: URL, suffix: string): URL {
  const base = trimTrailingSlash(url);
  base.pathname = `${base.pathname}/${suffix.replace(/^\/+/, "")}`;
  return base;
}

function metadataUrlForIssuer(issuer: URL): URL {
  const result = new URL(issuer.origin);
  result.pathname = `/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/+$/, "")}`;
  return result;
}

function scopesFromClaims(claims: JWTClaims): string[] {
  const value = claims.scope;
  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.filter((scope): scope is string => typeof scope === "string");
  }
  return [];
}

function actualClientId(claims: JWTClaims): string | undefined {
  return typeof claims.client_id === "string" ? claims.client_id : undefined;
}

function callerAddress(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    request.headers.get("x-real-ip") ??
    "unknown"
  );
}

interface RateLimitRow {
  allowed: boolean;
  current_count: number;
  reset_at: string;
}

function rateLimitConfig(
  configured: true | SupabaseMcpPostgresRateLimit,
): Required<SupabaseMcpPostgresRateLimit> {
  const value = configured === true ? {} : configured;
  const requests = value.requests ?? DEFAULT_RATE_LIMIT.requests;
  const windowSeconds = value.windowSeconds ?? DEFAULT_RATE_LIMIT.windowSeconds;
  if (!Number.isSafeInteger(requests) || requests < 1) {
    throw new Error("Public rateLimit.requests must be a positive integer");
  }
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 1) {
    throw new Error(
      "Public rateLimit.windowSeconds must be a positive integer",
    );
  }
  return {
    requests,
    windowSeconds,
    functionName: value.functionName ?? DEFAULT_RATE_LIMIT.functionName,
  };
}

function jsonResponse(value: unknown, status = 200, cache = false): Response {
  return Response.json(value, {
    status,
    headers: {
      "access-control-allow-origin": "*",
      "cache-control": cache ? "public, max-age=300" : "no-store",
    },
  });
}

function metadataPreflight(request: Request): Response | undefined {
  if (request.method !== "OPTIONS") return undefined;
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
    },
  });
}

const OAUTH_PROTECTED_RESOURCE_SEGMENT =
  "/.well-known/oauth-protected-resource";
const OAUTH_AUTHORIZATION_SERVER_SEGMENT =
  "/.well-known/oauth-authorization-server";

function isWellKnownDiscoveryPath(pathname: string, segment: string): boolean {
  return (
    pathname === segment ||
    pathname.startsWith(`${segment}/`) ||
    pathname.endsWith(segment)
  );
}

function runtimeVariable(name: string): string | undefined {
  const runtimeGlobal = globalThis as typeof globalThis & {
    Deno?: { env?: { get(variable: string): string | undefined } };
    process?: { env?: Record<string, string | undefined> };
  };
  const denoValue = runtimeGlobal.Deno?.env?.get(name);
  if (denoValue) return denoValue;
  return runtimeGlobal.process?.env?.[name];
}

function runtimeKeyMap(
  pluralName: string,
  singularName: string,
  legacyName: string,
): Record<string, string> | undefined {
  const pluralValue = runtimeVariable(pluralName);
  if (pluralValue) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(pluralValue);
    } catch {
      throw new Error(`${pluralName} must be valid JSON`);
    }
    if (
      !parsed ||
      Array.isArray(parsed) ||
      typeof parsed !== "object" ||
      Object.values(parsed).some((value) => typeof value !== "string")
    ) {
      throw new Error(`${pluralName} must be a JSON object of string values`);
    }
    const keys = parsed as Record<string, string>;
    if (Object.keys(keys).length > 0) return keys;
  }
  const singleValue =
    runtimeVariable(singularName) ?? runtimeVariable(legacyName);
  return singleValue ? { default: singleValue } : undefined;
}

function compatibleSupabaseEnv(
  env?: Partial<SupabaseEnv>,
): Partial<SupabaseEnv> | undefined {
  const resolved = { ...env };
  if (!resolved.url) {
    resolved.url = runtimeVariable("SUPABASE_URL");
  }
  resolved.publishableKeys ??= runtimeKeyMap(
    "SUPABASE_PUBLISHABLE_KEYS",
    "SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_ANON_KEY",
  );
  resolved.secretKeys ??= runtimeKeyMap(
    "SUPABASE_SECRET_KEYS",
    "SUPABASE_SECRET_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
  );
  if (resolved.jwks === undefined) {
    const jwks = runtimeVariable("SUPABASE_JWKS");
    if (jwks) {
      try {
        resolved.jwks = JSON.parse(jwks) as InlineJwks;
      } catch {
        throw new Error("SUPABASE_JWKS must be valid JSON");
      }
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

async function loadRemoteJwks(url: URL): Promise<InlineJwks> {
  const key = url.href;
  const now = Date.now();
  const cached = remoteJwksCache.get(key);
  if (cached && cached.expiresAt > now) return cached.value;

  const value = fetch(url, {
    headers: { accept: "application/json" },
  }).then(async (response) => {
    if (!response.ok) {
      throw new Error(`JWKS endpoint returned HTTP ${response.status}`);
    }
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > MAX_JWKS_BYTES) {
      throw new Error("JWKS response exceeds 64 KiB");
    }
    const parsed = JSON.parse(text) as Partial<InlineJwks>;
    if (!Array.isArray(parsed.keys)) {
      throw new Error("JWKS response has no keys array");
    }
    return { keys: parsed.keys };
  });
  remoteJwksCache.set(key, {
    expiresAt: now + REMOTE_JWKS_TTL_MS,
    value,
  });
  value.catch(() => {
    if (remoteJwksCache.get(key)?.value === value) remoteJwksCache.delete(key);
  });
  return value;
}

async function verificationEnv(
  env?: Partial<SupabaseEnv>,
): Promise<Partial<SupabaseEnv> | undefined> {
  if (!(env?.jwks instanceof URL)) return env;
  return { ...env, jwks: await loadRemoteJwks(env.jwks) };
}

export const defaultRuntimeDependencies: RuntimeDependencies = {
  async verifyToken(token, env) {
    const resolvedEnv = await verificationEnv(compatibleSupabaseEnv(env));
    const result = await verifyCredentials(
      { token, apikey: null },
      { auth: "user", env: resolvedEnv },
    );
    if (result.error || !result.data.userClaims || !result.data.jwtClaims) {
      throw new OAuthError(
        OAuthErrorCode.InvalidToken,
        "Invalid or expired access token",
      );
    }
    return {
      token,
      userClaims: result.data.userClaims,
      jwtClaims: result.data.jwtClaims,
    };
  },
  createClient(token, env) {
    return createContextClient({
      auth: { token },
      env: compatibleSupabaseEnv(env),
    });
  },
  createAdminClient(env) {
    return createAdminClient({ env: compatibleSupabaseEnv(env) });
  },
  fetch: globalThis.fetch.bind(globalThis),
  now: () => Date.now(),
  randomUUID: () => crypto.randomUUID(),
};

export function createSupabaseMcpInternal<Database = unknown>(
  options: CreateSupabaseMcpOptions<Database>,
  dependencies: RuntimeDependencies<Database>,
): SupabaseMcpApp {
  const auth = options.auth ?? { mode: "oauth" as const };
  if (auth.mode === "public" && options.state) {
    throw new Error("Durable state requires protected authentication");
  }
  const strategies = protectedStrategies(auth);
  validateStrategies(strategies, auth.mode === "multi");
  const stateFactory = options.state
    ? createSupabaseMcpStateFactory(options.state)
    : undefined;
  const runSlotByContext = new WeakMap<object, RunSlot>();
  const lifecycle = createLifecycleEmitter(options, dependencies, (context) =>
    runSlotByContext.get(context),
  );
  const resultMiddleware = createResultMiddlewareRunner(options);
  const subscriptions = options.protocol?.subscriptions ?? "disabled";
  const disableSubscriptions = subscriptions === "disabled";
  const sessionIdMode = options.protocol?.sessionId ?? "stateless";
  const customBus =
    subscriptions !== "disabled" && subscriptions !== "in-memory"
      ? subscriptions
      : undefined;

  const oauthStrategy = strategies.find(
    (strategy) => strategy.mode === "oauth",
  );
  if (oauthStrategy?.verify && !oauthStrategy.issuer) {
    throw new Error("An OAuth verifier requires an explicit issuer");
  }
  const resourceUrl = trimTrailingSlash(new URL(options.resourceUrl));
  const resourceMetadataUrl = appendPath(
    resourceUrl,
    ".well-known/oauth-protected-resource",
  );
  const authorizationMetadataMirrorUrl = appendPath(
    resourceUrl,
    ".well-known/oauth-authorization-server",
  );
  const issuer = oauthStrategy
    ? trimTrailingSlash(
        new URL(oauthStrategy.issuer ?? `${resourceUrl.origin}/auth/v1`),
      )
    : undefined;
  const authorizationServerMetadataUrl = oauthStrategy
    ? new URL(
        oauthStrategy.authorizationServerMetadataUrl ??
          metadataUrlForIssuer(issuer!),
      )
    : undefined;
  const advertisedScopes = oauthStrategy
    ? [...(oauthStrategy.scopes ?? DEFAULT_SCOPES)]
    : [];
  const publicRateLimit =
    auth.mode === "public" && auth.rateLimit
      ? rateLimitConfig(auth.rateLimit)
      : undefined;
  const runtimeHeaders: Record<string, string> = {
    "x-chumbo-version": PACKAGE_VERSION,
    "x-chumbo-auth-mode": auth.mode,
    "x-chumbo-resource-url": resourceUrl.href,
    "x-supa-mcp-version": PACKAGE_VERSION,
    "x-supa-mcp-auth-mode": auth.mode,
    "x-supa-mcp-resource-url": resourceUrl.href,
    ...(auth.mode === "api-key"
      ? {
          "x-chumbo-auth-strategy":
            typeof auth.key === "string" ? "static" : "verifier",
          "x-supa-mcp-auth-strategy":
            typeof auth.key === "string" ? "static" : "verifier",
        }
      : auth.mode === "multi"
        ? {
            "x-chumbo-auth-strategy": "composed",
            "x-supa-mcp-auth-strategy": "composed",
          }
        : {}),
  };

  async function buildContext(
    value: PartialContextInput<Database>,
    initialScopes: readonly string[],
    runSlot: RunSlot,
    lazySupabase?: () => SupabaseMcpContext<Database>["supabase"],
  ): Promise<SupabaseMcpContext<Database>> {
    const initial = contextWithScopes(
      value,
      initialScopes,
      runSlot,
      lazySupabase,
    );
    const resolved = options.access?.resolveScopes
      ? await options.access.resolveScopes(initial)
      : initialScopes;
    const finalized = contextWithScopes(value, resolved, runSlot, lazySupabase);
    runSlotByContext.set(finalized, runSlot);
    return finalized;
  }

  let oauthMetadataPromise: Promise<OAuthMetadata> | undefined;
  const loadOAuthMetadata = (): Promise<OAuthMetadata> => {
    if (!authorizationServerMetadataUrl) {
      return Promise.reject(new Error("OAuth metadata is not configured"));
    }
    const fetchMetadata = (url: URL) =>
      dependencies.fetch(url, { headers: { accept: "application/json" } });
    oauthMetadataPromise ??= fetchMetadata(authorizationServerMetadataUrl)
      .then((response) =>
        // The local Supabase CLI gateway serves Auth metadata only below the
        // issuer path. Fall back to it unless the URL was configured explicitly.
        response.status === 404 &&
        !oauthStrategy?.authorizationServerMetadataUrl
          ? fetchMetadata(
              appendPath(issuer!, ".well-known/oauth-authorization-server"),
            )
          : response,
      )
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            `Authorization server metadata returned HTTP ${response.status}`,
          );
        }
        const metadata = (await response.json()) as OAuthMetadata;
        if (metadata.issuer !== issuer!.href.replace(/\/$/, "")) {
          throw new Error("Authorization server metadata issuer mismatch");
        }
        return metadata;
      })
      .catch((error) => {
        oauthMetadataPromise = undefined;
        throw error;
      });
    return oauthMetadataPromise;
  };

  const runCorrelationInternals = getRunCorrelationInternals(
    options.runCorrelation,
  );
  const lastPublicContext = new WeakMap<
    Request,
    SupabaseMcpContext<Database>
  >();
  const activeProfileByContext = new WeakMap<
    SupabaseMcpContext<Database>,
    ResolvedActiveProfile<Database>
  >();

  const residentEngine = createResidentSurfaceEngine<Database>({
    server: options.server,
    instructions: options.instructions,
    register: options.register,
    lifecycle,
    resultMiddleware,
    legacy: options.protocol?.legacy ?? "stateless",
    responseMode:
      options.protocol?.responseMode ??
      (disableSubscriptions ? "json" : "auto"),
    disableSubscriptions,
    surfaceCache: options.protocol?.surfaceCache ?? "auto",
    onError: options.onError,
  });

  const mcpHandler = createMcpHandler(
    async (mcpContext) => {
      const request = mcpContext.requestInfo;
      if (!request) throw new Error("MCP HTTP request context is unavailable");

      let context: SupabaseMcpContext<Database>;
      if (auth.mode === "public") {
        const stored = lastPublicContext.get(request);
        if (!stored) {
          throw new Error("Public request context is unavailable");
        }
        context = stored;
      } else {
        const extra = mcpContext.authInfo?.extra;
        const stored = extra?.[CONTEXT_KEY] as
          | SupabaseMcpContext<Database>
          | undefined;
        if (!stored)
          throw new Error("Authenticated request context is unavailable");
        context = stored;
      }

      const activeProfile = activeProfileByContext.get(context);
      const instructions = await resolveProfileInstructions(
        options.instructions,
        activeProfile,
        context,
      );
      const server = new McpServer(
        options.server,
        instructions ? { instructions } : undefined,
      );
      const scoped = scopedServer(
        server,
        context,
        lifecycle,
        resultMiddleware,
        {
          disableSubscriptions,
        },
      );
      await options.register(
        applyActiveProfile(scoped, activeProfile),
        context,
      );
      return server;
    },
    {
      legacy: options.protocol?.legacy ?? "stateless",
      responseMode: options.protocol?.responseMode ?? "auto",
      ...(disableSubscriptions
        ? { maxSubscriptions: 0, keepAliveMs: 0 }
        : customBus
          ? { bus: customBus }
          : {}),
      onerror(error) {
        options.onError?.({ error, phase: "mcp" });
      },
    },
  );

  const reportSurfaceFailure = (error: unknown): void => {
    try {
      options.onError?.({ error: normalizeError(error), phase: "surface" });
    } catch {
      // An operator hook must not change the successful discovery response.
    }
  };

  async function fetchMcp(
    request: Request,
    envelope: InboundMcpEnvelope,
    context: SupabaseMcpContext<Database>,
    authInfo?: AuthInfo,
  ): Promise<Response> {
    const refused = applyMcpTransportArmor(request, envelope, {
      subscriptions,
      sessionId: sessionIdMode,
    });
    if (refused) return refused;

    const accessCheck = await checkAccessGates(
      context,
      options.access,
      oauthStrategy ? resourceMetadataUrl.href : undefined,
    );
    if (!accessCheck.allowed && accessCheck.response) {
      return accessCheck.response;
    }

    let activeProfile: ResolvedActiveProfile<Database> | undefined;
    if (options.profiles) {
      try {
        activeProfile = await resolveActiveProfile(options.profiles, context);
        if (activeProfile) activeProfileByContext.set(context, activeProfile);
      } catch (error) {
        options.onError?.({
          error: normalizeError(error),
          phase: "runtime",
          traceId: context.traceId,
        });
        return jsonResponse(
          { error: "server_error", traceId: context.traceId },
          500,
        );
      }
    }

    const buildPerRequestServer = async (): Promise<McpServer> => {
      const instructions = await resolveProfileInstructions(
        options.instructions,
        activeProfile,
        context,
      );
      const server = new McpServer(
        options.server,
        instructions ? { instructions } : undefined,
      );
      const scoped = scopedServer(
        server,
        context,
        lifecycle,
        resultMiddleware,
        { disableSubscriptions },
      );
      await options.register(
        applyActiveProfile(scoped, activeProfile),
        context,
      );
      return server;
    };

    const resident = await residentEngine.tryDispatch({
      request,
      envelope,
      context,
      activeProfile,
      authInfo,
    });
    let response: Response;
    if (resident) {
      response = resident.response;
    } else if (
      shouldUseLegacyJsonResponse(request, envelope, {
        disableSubscriptions,
        legacy: options.protocol?.legacy ?? "stateless",
        responseMode: options.protocol?.responseMode,
      })
    ) {
      response = await serveStatelessLegacyJson(
        buildPerRequestServer,
        request,
        {
          ...(authInfo ? { authInfo } : {}),
          ...(envelope.parsedBody !== undefined
            ? { parsedBody: envelope.parsedBody }
            : {}),
          onError(error) {
            options.onError?.({ error, phase: "mcp" });
          },
        },
      );
    } else {
      response = authInfo
        ? await mcpHandler.fetch(request, {
            authInfo,
            ...(envelope.parsedBody !== undefined
              ? { parsedBody: envelope.parsedBody }
              : {}),
          })
        : await mcpHandler.fetch(
            request,
            envelope.parsedBody !== undefined
              ? { parsedBody: envelope.parsedBody }
              : undefined,
          );
    }

    if (
      envelope.method === "initialize" &&
      response.ok &&
      runCorrelationInternals?.sessionHeaderName &&
      !response.headers.get(runCorrelationInternals.sessionHeaderName)
    ) {
      try {
        const handle =
          await runCorrelationInternals.issueSessionHeader(context);
        const headerName = runCorrelationInternals.sessionHeaderName;
        response = responseWithMergedHeaders(
          response,
          { [headerName]: handle },
          [headerName],
        );
      } catch (error) {
        options.onError?.({ error: normalizeError(error), phase: "runtime" });
      }
    }

    if (
      sessionIdMode === "stateless" &&
      envelope.era === "legacy" &&
      envelope.method === "initialize" &&
      (resident?.initializeSucceeded === true ||
        (!resident && (await isSuccessfulJsonRpcResponse(response))))
    ) {
      response = issueMcpSessionId(
        response,
        context.client.supports,
        dependencies.randomUUID,
      );
    }

    if (!envelope.surfaceList || !options.onSurface) return response;
    try {
      const proof = resident?.surfaceProof
        ? await resident.surfaceProof()
        : await createSurfaceProof(
            response,
            envelope.surfaceList,
            options.server,
            context.authentication,
            activeProfile?.id,
          );
      if (!proof) return response;
      try {
        const pending = options.onSurface(proof);
        void Promise.resolve(pending).catch(reportSurfaceFailure);
      } catch (error) {
        reportSurfaceFailure(error);
      }
    } catch (error) {
      reportSurfaceFailure(error);
    }
    return response;
  }

  const bearerGate =
    auth.mode === "public"
      ? undefined
      : requireBearerAuth({
          resourceMetadataUrl: oauthStrategy
            ? resourceMetadataUrl.href
            : undefined,
          verifier: {
            async verifyAccessToken(token: string): Promise<AuthInfo> {
              let failurePhase: "auth" | "runtime" = "auth";
              try {
                const apiKeyStrategies = strategies.filter(
                  (strategy): strategy is SupabaseMcpApiKeyAuth<Database> =>
                    strategy.mode === "api-key",
                );
                let selected = apiKeyStrategies.find(
                  (strategy) =>
                    typeof strategy.key === "string" && strategy.key === token,
                );
                selected ??= apiKeyStrategies.find(
                  (strategy) =>
                    Boolean(strategy.tokenPrefix) &&
                    token.startsWith(strategy.tokenPrefix!),
                );
                const userStrategy = strategies.find(
                  (strategy) =>
                    strategy.mode === "oauth" || strategy.mode === "bearer",
                );
                if (
                  !selected &&
                  !userStrategy &&
                  apiKeyStrategies.length === 1
                ) {
                  selected = apiKeyStrategies[0];
                }

                if (selected) {
                  const verified =
                    typeof selected.key === "string"
                      ? (await sha256Hex(token)) ===
                        (await sha256Hex(selected.key))
                        ? {
                            subject: selected.subject ?? "api-key",
                            scopes: selected.scopes,
                          }
                        : null
                      : await (async () => {
                          failurePhase = "runtime";
                          const supabaseAdmin = dependencies.createAdminClient(
                            options.supabase?.env,
                          );
                          failurePhase = "auth";
                          return selected.verify({ token, supabaseAdmin });
                        })();
                  if (!verified) {
                    throw new OAuthError(
                      OAuthErrorCode.InvalidToken,
                      "Invalid API key",
                    );
                  }
                  const subject = verified.subject.trim();
                  if (!subject) {
                    throw new Error(
                      "API-key verifier returned an empty subject",
                    );
                  }
                  failurePhase = "runtime";
                  const supabase = dependencies.createClient(
                    null,
                    options.supabase?.env,
                  );
                  const requestIdentity: RequestIdentity<Database> = {
                    token,
                    userClaims: null,
                    jwtClaims: null,
                    supabase,
                    subject,
                    clientId: verified.clientId,
                    scopes: normalizedScopes(
                      verified.scopes ?? selected.scopes ?? [],
                    ),
                    authentication: {
                      mode: "api-key",
                      strategy: strategyName(selected),
                    },
                  };
                  return {
                    token,
                    clientId: requestIdentity.clientId ?? subject,
                    scopes: requestIdentity.scopes,
                    // The MCP bearer middleware requires an expiry timestamp.
                    // Application keys are non-expiring unless their verifier
                    // rejects them, so represent that contract explicitly.
                    expiresAt: Number.MAX_SAFE_INTEGER,
                    extra: { [IDENTITY_KEY]: requestIdentity },
                  };
                }
                if (!userStrategy) {
                  throw new OAuthError(
                    OAuthErrorCode.InvalidToken,
                    "Invalid access token",
                  );
                }
                if (userStrategy.mode === "oauth" && userStrategy.verify) {
                  const verified = await userStrategy.verify({
                    token,
                    resourceUrl: resourceUrl.href,
                    issuer: issuer!.href,
                  });
                  const subject = verified?.subject.trim();
                  const nowSeconds = Math.floor(
                    (dependencies.now?.() ?? Date.now()) / 1000,
                  );
                  if (
                    !subject ||
                    !Number.isSafeInteger(verified?.expiresAt) ||
                    verified!.expiresAt <= nowSeconds ||
                    (verified!.clientId !== undefined &&
                      !verified!.clientId.trim())
                  ) {
                    throw new OAuthError(
                      OAuthErrorCode.InvalidToken,
                      "Invalid or expired access token",
                    );
                  }
                  failurePhase = "runtime";
                  const requestIdentity: RequestIdentity<Database> = {
                    token,
                    userClaims: null,
                    jwtClaims: null,
                    // An opaque MCP grant has no Supabase user session. In
                    // particular its bearer must never become a Data API token.
                    supabase: dependencies.createClient(
                      null,
                      options.supabase?.env,
                    ),
                    subject,
                    clientId: verified!.clientId,
                    scopes: normalizedScopes(verified!.scopes ?? []),
                    authentication: {
                      mode: "oauth",
                      strategy: strategyName(userStrategy),
                    },
                  };
                  return {
                    token,
                    clientId: requestIdentity.clientId ?? subject,
                    scopes: requestIdentity.scopes,
                    expiresAt: verified!.expiresAt,
                    extra: { [IDENTITY_KEY]: requestIdentity },
                  };
                }
                const identity = await dependencies.verifyToken(
                  token,
                  options.supabase?.env,
                );
                const exp = identity.jwtClaims.exp;
                if (typeof exp !== "number") {
                  throw new OAuthError(
                    OAuthErrorCode.InvalidToken,
                    "Access token has no expiration",
                  );
                }
                failurePhase = "runtime";
                const supabase = dependencies.createClient(
                  token,
                  options.supabase?.env,
                );
                const requestIdentity: RequestIdentity<Database> = {
                  ...identity,
                  supabase,
                  subject: identity.userClaims.id,
                  clientId: actualClientId(identity.jwtClaims),
                  scopes: scopesFromClaims(identity.jwtClaims),
                  authentication: {
                    mode: userStrategy.mode,
                    strategy: strategyName(userStrategy),
                  },
                };
                return {
                  token,
                  clientId: requestIdentity.clientId ?? identity.userClaims.id,
                  scopes: requestIdentity.scopes,
                  expiresAt: exp,
                  extra: { [IDENTITY_KEY]: requestIdentity },
                };
              } catch (error) {
                options.onError?.({
                  error: normalizeError(error),
                  phase: failurePhase,
                });
                if (error instanceof OAuthError) throw error;
                if (failurePhase === "runtime") {
                  throw new OAuthError(
                    OAuthErrorCode.ServerError,
                    "Authentication runtime unavailable",
                  );
                }
                throw new OAuthError(
                  OAuthErrorCode.InvalidToken,
                  "Invalid or expired access token",
                );
              }
            },
          },
        });

  async function serveMetadata(
    request: Request,
  ): Promise<Response | undefined> {
    const pathname = new URL(request.url).pathname.replace(/\/+$/, "");
    const protectedPath = resourceMetadataUrl.pathname.replace(/\/+$/, "");
    const authorizationPath = authorizationMetadataMirrorUrl.pathname.replace(
      /\/+$/,
      "",
    );
    // Match canonical external paths, RFC 9728/8414 origin-prefixed forms
    // (`/.well-known/.../<mount>`), and path-suffixed forms so hosted gateways
    // that strip prefixes and strict OAuth clients both resolve reliably.
    const protectedRoute =
      pathname === protectedPath ||
      isWellKnownDiscoveryPath(pathname, OAUTH_PROTECTED_RESOURCE_SEGMENT);
    const authorizationRoute =
      pathname === authorizationPath ||
      isWellKnownDiscoveryPath(pathname, OAUTH_AUTHORIZATION_SERVER_SEGMENT);
    if (!protectedRoute && !authorizationRoute) {
      return undefined;
    }
    const preflight = metadataPreflight(request);
    if (preflight) return preflight;
    if (!oauthStrategy) {
      if (request.method === "GET" || request.method === "HEAD") {
        return new Response(
          request.method === "HEAD"
            ? null
            : JSON.stringify({ error: "not_found" }),
          {
            status: 404,
            headers: {
              "content-type": "application/json",
              "access-control-allow-origin": "*",
              "cache-control": "public, max-age=300",
            },
          },
        );
      }
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, HEAD, OPTIONS" },
      });
    }
    if (request.method !== "GET") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, OPTIONS" },
      });
    }
    try {
      const metadata = await loadOAuthMetadata();
      if (authorizationRoute) return jsonResponse(metadata, 200, true);
      return jsonResponse(
        buildOAuthProtectedResourceMetadata({
          oauthMetadata: metadata,
          resourceServerUrl: resourceUrl,
          resourceName: options.server.name,
          scopesSupported: advertisedScopes,
        }),
        200,
        true,
      );
    } catch (error) {
      options.onError?.({ error: normalizeError(error), phase: "metadata" });
      return jsonResponse(
        { error: "authorization_server_metadata_unavailable" },
        502,
      );
    }
  }

  async function fetchRequest(request: Request): Promise<{
    readonly response: Response;
    readonly cors?: EvaluatedCorsOrigin;
  }> {
    const metadata = await serveMetadata(request);
    if (metadata) return { response: metadata };

    let evaluatedCors: EvaluatedCorsOrigin | undefined;
    if (options.cors) {
      const preflight = applyMcpCorsPreflight(request, options.cors);
      evaluatedCors = preflight.evaluated;
      if (preflight.shortCircuit) {
        return { response: preflight.shortCircuit };
      }
    }

    let rateHeaders: Record<string, string> | undefined;
    if (publicRateLimit && request.method === "POST") {
      try {
        const admin = dependencies.createAdminClient(options.supabase?.env);
        const key = await sha256Hex(
          `${resourceUrl.href}|${callerAddress(request)}`,
        );
        const { data, error } = await admin.rpc(
          publicRateLimit.functionName as never,
          {
            p_key: key,
            p_limit: publicRateLimit.requests,
            p_window_seconds: publicRateLimit.windowSeconds,
          } as never,
        );
        if (error) throw error;
        const row = (Array.isArray(data) ? data[0] : data) as
          | RateLimitRow
          | undefined;
        if (!row || typeof row.allowed !== "boolean") {
          throw new Error("Rate-limit RPC returned an invalid result");
        }
        const resetSeconds = Math.max(
          1,
          Math.ceil((Date.parse(row.reset_at) - Date.now()) / 1000),
        );
        const resetAt = String(Math.ceil(Date.parse(row.reset_at) / 1000));
        if (!row.allowed) {
          return {
            response: Response.json(
              { error: "rate_limit_exceeded" },
              {
                status: 429,
                headers: {
                  "access-control-allow-origin": "*",
                  "cache-control": "no-store",
                  "retry-after": String(resetSeconds),
                  "x-ratelimit-limit": String(publicRateLimit.requests),
                  "x-ratelimit-remaining": "0",
                  "x-ratelimit-reset": resetAt,
                },
              },
            ),
            cors: evaluatedCors,
          };
        }
        rateHeaders = {
          "x-ratelimit-limit": String(publicRateLimit.requests),
          "x-ratelimit-remaining": String(
            Math.max(0, publicRateLimit.requests - row.current_count),
          ),
          "x-ratelimit-reset": resetAt,
        };
      } catch (error) {
        options.onError?.({
          error: normalizeError(error),
          phase: "rate-limit",
        });
        return {
          response: jsonResponse({ error: "rate_limit_unavailable" }, 503),
          cors: evaluatedCors,
        };
      }
    }

    if (!bearerGate) {
      const envelope = await inspectInboundMcpEnvelope(request);
      const sessionId = mcpSessionId(request);
      const client = resolveMcpClientContext(request, envelope, {
        sessionId,
        clientPolicy: options.clientPolicy,
      });
      const traceId = dependencies.randomUUID();
      const runSlot = createRunSlot(Boolean(options.runCorrelation));
      let cachedPublicSupabase:
        | SupabaseMcpContext<Database>["supabase"]
        | undefined;
      let publicSupabaseInitialized = false;
      const lazyPublicSupabase =
        (): SupabaseMcpContext<Database>["supabase"] => {
          if (!publicSupabaseInitialized) {
            cachedPublicSupabase = dependencies.createClient(
              null,
              options.supabase?.env,
            );
            publicSupabaseInitialized = true;
          }
          return cachedPublicSupabase!;
        };
      let context: SupabaseMcpContext<Database>;
      try {
        context = await buildContext(
          {
            request,
            user: null,
            jwtClaims: null,
            principal: null,
            authentication: { mode: "public", strategy: "public" },
            traceId,
            client,
            sessionId,
          },
          auth.mode === "public" ? (auth.scopes ?? []) : [],
          runSlot,
          lazyPublicSupabase,
        );
      } catch (error) {
        options.onError?.({
          error: normalizeError(error),
          phase: "runtime",
          traceId,
        });
        return {
          response: jsonResponse({ error: "server_error", traceId }, 500),
          cors: evaluatedCors,
        };
      }
      lastPublicContext.set(request, context);
      const response = await fetchMcp(request, envelope, context);
      return {
        response: rateHeaders
          ? responseWithMergedHeaders(response, rateHeaders)
          : response,
        cors: evaluatedCors,
      };
    }

    const authInfo = await bearerGate(request);
    if (authInfo instanceof Response) {
      return { response: authInfo, cors: evaluatedCors };
    }

    const identity = authInfo.extra?.[IDENTITY_KEY] as
      | RequestIdentity<Database>
      | undefined;
    if (!identity) {
      options.onError?.({
        error: new Error("Verified identity was not attached"),
        phase: "runtime",
      });
      return {
        response: jsonResponse({ error: "server_error" }, 500),
        cors: evaluatedCors,
      };
    }
    const envelope = await inspectInboundMcpEnvelope(request);
    const sessionId = mcpSessionId(request);
    const client = resolveMcpClientContext(request, envelope, {
      sessionId,
      clientPolicy: options.clientPolicy,
    });
    const traceId = dependencies.randomUUID();
    const runSlot = createRunSlot(Boolean(options.runCorrelation));
    let context: SupabaseMcpContext<Database>;
    try {
      let state: SupabaseMcpContext<Database>["state"];
      let sessionState: SupabaseMcpContext<Database>["sessionState"];
      if (stateFactory) {
        try {
          const adminClient = dependencies.createAdminClient(
            options.state?.supabase?.env ?? options.supabase?.env,
          );
          state = await stateFactory.create(
            {
              credential: identity.token,
              authentication: identity.authentication,
            },
            adminClient,
          );
          if (sessionId) {
            sessionState = await stateFactory.create(
              {
                credential: identity.token,
                authentication: identity.authentication,
                sessionId,
              },
              adminClient,
            );
          }
        } catch {
          throw new SupabaseMcpStateUnavailableError();
        }
      }
      context = await buildContext(
        {
          request,
          supabase: identity.supabase,
          user: identity.userClaims,
          jwtClaims: identity.jwtClaims,
          subject: identity.subject,
          clientId: identity.clientId,
          principal: {
            subject: identity.subject,
            ...(identity.clientId ? { clientId: identity.clientId } : {}),
            authentication: identity.authentication,
          },
          authentication: identity.authentication,
          traceId,
          client,
          sessionId,
          ...(state ? { state } : {}),
          ...(sessionState ? { sessionState } : {}),
        },
        identity.scopes,
        runSlot,
      );
    } catch (error) {
      options.onError?.({
        error: normalizeError(error),
        phase: "runtime",
        traceId,
      });
      return {
        response: jsonResponse({ error: "server_error", traceId }, 500),
        cors: evaluatedCors,
      };
    }
    authInfo.extra = { ...authInfo.extra, [CONTEXT_KEY]: context };
    return {
      response: await fetchMcp(request, envelope, context, authInfo),
      cors: evaluatedCors,
    };
  }

  return {
    async fetch(request) {
      const startedAt = performance.now();
      const { response, cors } = await fetchRequest(request);
      const timing = formatServerTimingMetric(
        "chumbo",
        performance.now() - startedAt,
      );
      let decorated = responseWithMergedHeaders(
        response,
        { ...runtimeHeaders, "server-timing": timing },
        options.cors?.exposeHeaders,
      );
      if (cors && options.cors) {
        decorated = decorateMcpCorsResponse(decorated, cors, options.cors);
      }
      return decorated;
    },
    close: mcpHandler.close,
    notify: mcpHandler.notify,
  };
}

export function createSupabaseMcp<Database = unknown>(
  options: CreateSupabaseMcpOptions<Database>,
): SupabaseMcpApp {
  return createSupabaseMcpInternal(
    options,
    defaultRuntimeDependencies as RuntimeDependencies<Database>,
  );
}

export const oauthDefaults = Object.freeze({
  scopes: DEFAULT_SCOPES,
});

export const runtimeUrls = {
  resourceMetadata(resourceUrl: string | URL): URL {
    return appendPath(
      trimTrailingSlash(new URL(resourceUrl)),
      ".well-known/oauth-protected-resource",
    );
  },
  authorizationMetadataMirror(resourceUrl: string | URL): URL {
    return appendPath(
      trimTrailingSlash(new URL(resourceUrl)),
      ".well-known/oauth-authorization-server",
    );
  },
  authorizationServerMetadata(issuer: string | URL): URL {
    return metadataUrlForIssuer(trimTrailingSlash(new URL(issuer)));
  },
};
