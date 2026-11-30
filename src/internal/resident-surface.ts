import {
  isInputRequiredResult,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  WebStandardStreamableHTTPServerTransport,
  type AuthInfo,
  type Implementation,
  type JSONRPCMessage,
  type RegisteredPrompt,
  type RegisteredResource,
  type RegisteredResourceTemplate,
  type RegisteredTool,
  type ResourceTemplate,
  type ServerCapabilities,
  type StandardSchemaWithJSON,
  type Transport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { InboundMcpEnvelope } from "../transport.js";
import type {
  SupabaseMcpAuthentication,
  SupabaseMcpContext,
  SupabaseMcpErrorEvent,
  SupabaseMcpServer,
  SupabaseMcpSurfaceProof,
} from "../types.js";
import {
  applyActiveProfile,
  createSurfaceProofFromTools,
  LIVE_CONTEXT_UNWRAP,
  normalizeError,
  resolveProfileInstructions,
  scopedServer,
  type LifecycleEmitter,
  type ResolvedActiveProfile,
  type ResultMiddlewareRunner,
} from "./mcp-engine.js";

const MAX_COMPILED_SLICES = 64;
const LEGACY_SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";
const CLIENT_CAPABILITIES_META_KEY =
  "io.modelcontextprotocol/clientCapabilities";
const TOOL_RESULT_FOREIGN_FAMILY_KEYS = [
  "task",
  "inputRequests",
  "requestState",
] as const;

interface AsyncContextStore<T> {
  run<R>(store: T, callback: () => R): R;
  getStore(): T | undefined;
}

type AsyncLocalStorageCtor = new <T>() => AsyncContextStore<T>;
let cachedAlsCtor: AsyncLocalStorageCtor | null | undefined;
let cachedAlsCtorPromise: Promise<AsyncLocalStorageCtor | null> | undefined;

async function loadAsyncLocalStorageCtor(): Promise<AsyncLocalStorageCtor | null> {
  if (cachedAlsCtor !== undefined) return cachedAlsCtor;
  if (!cachedAlsCtorPromise) {
    const specifier = "node:async_hooks";
    cachedAlsCtorPromise = import(specifier)
      .then((mod: { AsyncLocalStorage?: unknown }) => {
        const ctor =
          typeof mod?.AsyncLocalStorage === "function"
            ? (mod.AsyncLocalStorage as AsyncLocalStorageCtor)
            : null;
        cachedAlsCtor = ctor;
        return ctor;
      })
      .catch(() => {
        cachedAlsCtor = null;
        return null;
      });
  }
  return cachedAlsCtorPromise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonContentTypeHeader(value: string | null): boolean {
  if (!value) return false;
  const semi = value.indexOf(";");
  const essence = (semi === -1 ? value : value.slice(0, semi))
    .trim()
    .toLowerCase();
  return essence === "application/json";
}

function negotiateStatelessFormat(
  acceptHeader: string | null,
): "json" | "sse" | "unacceptable" {
  if (!acceptHeader || !acceptHeader.trim()) return "json";
  let acceptsJson = false;
  let acceptsSse = false;
  for (const part of acceptHeader.split(",")) {
    const [rawType, ...params] = part.trim().split(";");
    const type = rawType?.trim().toLowerCase();
    if (!type) continue;
    let q = 1;
    for (const param of params) {
      const [key, val] = param.split("=");
      if (key?.trim().toLowerCase() === "q" && val !== undefined) {
        const parsed = Number(val.trim());
        q = Number.isFinite(parsed) ? parsed : 0;
      }
    }
    if (q <= 0) continue;
    if (
      type === "application/json" ||
      type === "application/*" ||
      type === "*/*"
    ) {
      acceptsJson = true;
    } else if (type === "text/event-stream") {
      acceptsSse = true;
    }
  }
  if (acceptsJson) return "json";
  if (acceptsSse) return "sse";
  return "unacceptable";
}

function formatJsonRpcResponse(
  payloadJson: string,
  format: "json" | "sse",
  status = 200,
): Response {
  if (format === "sse" && status === 200) {
    return new Response(`event: message\ndata: ${payloadJson}\n\n`, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
      },
    });
  }
  return new Response(payloadJson, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function jsonRpcResultResponse(
  id: string | number | null,
  result: unknown,
  format: "json" | "sse",
): Response {
  return formatJsonRpcResponse(
    JSON.stringify({ jsonrpc: "2.0", id, result }),
    format,
    200,
  );
}

function jsonRpcPreSerializedResultResponse(
  id: string | number | null,
  resultJson: string,
  format: "json" | "sse",
): Response {
  return formatJsonRpcResponse(
    `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultJson}}`,
    format,
    200,
  );
}

function jsonRpcErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  format: "json" | "sse",
  status = 200,
  data?: unknown,
): Response {
  return formatJsonRpcResponse(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    }),
    format,
    status,
  );
}

function stampModernServerInfo<T extends Record<string, unknown>>(
  result: T,
  serverInfo: Implementation,
): T {
  const existingMeta = isRecord(result._meta) ? result._meta : undefined;
  if (existingMeta && SERVER_INFO_META_KEY in existingMeta) {
    return result;
  }
  return {
    ...result,
    _meta: {
      ...(existingMeta ?? {}),
      [SERVER_INFO_META_KEY]: serverInfo,
    },
  };
}

function isNonObjectJsonSchemaRoot(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  return schema.type !== undefined && schema.type !== "object";
}

function hasXMcpHeaderDeclaration(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  if (Array.isArray(schema)) {
    return schema.some((item) => hasXMcpHeaderDeclaration(item));
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === "x-mcp-header") return true;
    if (value && typeof value === "object" && hasXMcpHeaderDeclaration(value)) {
      return true;
    }
  }
  return false;
}

function normalizeSchemaForValidation(
  schema: unknown,
): StandardSchemaWithJSON | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  if ("~standard" in schema) return schema as StandardSchemaWithJSON;
  const values = Object.values(schema);
  if (
    values.length > 0 &&
    values.every(
      (entry) => entry && typeof entry === "object" && "_zod" in entry,
    )
  ) {
    return z.object(
      schema as Record<string, z.ZodType>,
    ) as unknown as StandardSchemaWithJSON;
  }
  return undefined;
}

async function validateWithStandardSchema(
  schema: StandardSchemaWithJSON,
  value: unknown,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string }
> {
  const result = await schema["~standard"].validate(value);
  if ("issues" in result && result.issues && result.issues.length > 0) {
    const message = result.issues
      .map((issue) => {
        const path =
          issue.path && issue.path.length > 0
            ? `${issue.path
                .map((segment) =>
                  typeof segment === "object" &&
                  segment !== null &&
                  "key" in segment
                    ? String(segment.key)
                    : String(segment),
                )
                .join(".")}: `
            : "";
        return `${path}${issue.message}`;
      })
      .join("; ");
    return { ok: false, message };
  }
  return { ok: true, value: (result as { value: unknown }).value };
}

function normalizeContentlessToolResult(value: unknown): unknown {
  if (
    !isRecord(value) ||
    value.content !== undefined ||
    TOOL_RESULT_FOREIGN_FAMILY_KEYS.some((key) => key in value)
  ) {
    return value;
  }
  return { ...value, content: [] };
}

function projectCallToolResultForEra(
  rawResult: Record<string, unknown>,
  era: "legacy" | "modern",
  outputSchemaNonObjectRoot: boolean,
): Record<string, unknown> {
  let result = rawResult;
  const sc = result.structuredContent;
  if (sc !== undefined) {
    const valueIsNonObject =
      typeof sc !== "object" || sc === null || Array.isArray(sc);
    if (valueIsNonObject) {
      const content = Array.isArray(result.content) ? result.content : [];
      const hasText = content.some(
        (block) => isRecord(block) && block.type === "text",
      );
      if (!hasText) {
        result = {
          ...result,
          content: [...content, { type: "text", text: JSON.stringify(sc) }],
        };
      }
    }
    if (era === "legacy" && (valueIsNonObject || outputSchemaNonObjectRoot)) {
      result = {
        ...result,
        structuredContent: { result: sc },
      };
    }
  }
  return result;
}

function requiredCapabilityForInputRequest(
  entry: unknown,
): "elicitationForm" | "elicitationUrl" | "sampling" | "roots" | null {
  if (!isRecord(entry) || typeof entry.method !== "string") return null;
  if (entry.method === "elicitation/create") {
    const mode = isRecord(entry.params) ? entry.params.mode : undefined;
    return mode === "url" ? "elicitationUrl" : "elicitationForm";
  }
  if (entry.method === "sampling/createMessage") return "sampling";
  if (entry.method === "roots/list") return "roots";
  return null;
}

function hasDeclaredCapabilityForInputRequest(
  declared: unknown,
  required: "elicitationForm" | "elicitationUrl" | "sampling" | "roots",
): boolean {
  if (!isRecord(declared)) return false;
  if (required === "sampling") return Boolean(declared.sampling);
  if (required === "roots") return Boolean(declared.roots);
  const elicitation = declared.elicitation;
  if (!isRecord(elicitation)) return false;
  if (required === "elicitationUrl") return Boolean(elicitation.url);
  // Bare `elicitation: {}` or `elicitation.form` counts as form support.
  return Boolean(elicitation.form) || Object.keys(elicitation).length === 0;
}

class InMemoryCompileTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private pending = new Map<
    string | number,
    (response: Record<string, unknown>) => void
  >();

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    if (isRecord(message) && ("result" in message || "error" in message)) {
      const id = message.id as string | number | undefined;
      if (id !== undefined) {
        const resolve = this.pending.get(id);
        if (resolve) {
          this.pending.delete(id);
          resolve(message);
        }
      }
    }
  }

  async close(): Promise<void> {
    this.pending.clear();
    this.onclose?.();
  }

  async request(
    id: number,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      this.pending.set(id, resolve);
      try {
        this.onmessage?.({
          jsonrpc: "2.0",
          id,
          method,
          params,
        } as JSONRPCMessage);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}

interface CompiledToolEntry {
  readonly name: string;
  readonly handle: RegisteredTool;
  readonly inputSchema?: StandardSchemaWithJSON;
  readonly outputSchema?: StandardSchemaWithJSON;
  readonly hasInputSchema: boolean;
  hasXMcpHeader: boolean;
  outputSchemaNonObjectRoot: boolean;
  readonly callback: (...args: unknown[]) => unknown;
}

interface CompiledResourceEntry {
  readonly uri: string;
  readonly handle: RegisteredResource;
  readonly readCallback: (uri: URL, ctx: unknown) => unknown;
}

interface CompiledResourceTemplateEntry {
  readonly name: string;
  readonly template: ResourceTemplate;
  readonly metadata: Record<string, unknown>;
  readonly handle: RegisteredResourceTemplate;
  readonly readCallback: (
    uri: URL,
    variables: Record<string, string | string[]>,
    ctx: unknown,
  ) => unknown;
}

interface CompiledPromptEntry {
  readonly name: string;
  readonly handle: RegisteredPrompt;
  readonly argsSchema?: StandardSchemaWithJSON;
  readonly hasArgsSchema: boolean;
  readonly callback: (...args: unknown[]) => unknown;
}

interface CompiledSurfaceSlice<Database> {
  readonly sliceKey: string;
  readonly profileId?: string;
  readonly als: AsyncContextStore<SupabaseMcpContext<Database>>;
  readonly capabilities: ServerCapabilities;
  readonly staticInstructions: string | undefined;
  readonly hasDynamicInstructions: boolean;
  readonly toolsByName: Map<string, CompiledToolEntry>;
  readonly resourcesByUri: Map<string, CompiledResourceEntry>;
  readonly resourceTemplates: CompiledResourceTemplateEntry[];
  readonly hasDynamicResourceTemplates: boolean;
  readonly promptsByName: Map<string, CompiledPromptEntry>;
  readonly advertisedTools: readonly unknown[];
  readonly legacyToolsListJson?: string;
  readonly modernToolsListJson?: string;
  readonly legacyResourcesListJson?: string;
  readonly modernResourcesListJson?: string;
  readonly legacyResourceTemplatesListJson?: string;
  readonly modernResourceTemplatesListJson?: string;
  readonly legacyPromptsListJson?: string;
  readonly modernPromptsListJson?: string;
  readonly staticResourcesList: readonly Record<string, unknown>[];
  readonly proofCache: Map<string, Promise<SupabaseMcpSurfaceProof | null>>;
}

export function shouldUseLegacyJsonResponse(
  request: Request,
  envelope: InboundMcpEnvelope,
  options: {
    readonly disableSubscriptions: boolean;
    readonly legacy?: "stateless" | "reject";
    readonly responseMode?: "auto" | "json" | "sse";
  },
): boolean {
  if (!options.disableSubscriptions) return false;
  if (options.legacy === "reject") return false;
  if (options.responseMode === "sse") return false;
  if (envelope.era !== "legacy" || request.method !== "POST") return false;
  if (!isJsonContentTypeHeader(request.headers.get("content-type"))) {
    return false;
  }
  return negotiateStatelessFormat(request.headers.get("accept")) === "json";
}

/**
 * Stateless 2025-era JSON fallback used when a server is dynamic or explicitly
 * configured with `surfaceCache: "per-request"`, so stateless endpoints return
 * `application/json` by default instead of upgrading to `text/event-stream`.
 */
export async function serveStatelessLegacyJson(
  createServer: () => Promise<McpServer>,
  request: Request,
  options: {
    readonly authInfo?: AuthInfo;
    readonly parsedBody?: unknown;
    readonly onError?: (error: Error) => void;
  } = {},
): Promise<Response> {
  try {
    const server = await createServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const teardown = () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    };
    request.signal?.addEventListener("abort", teardown, { once: true });
    try {
      return await transport.handleRequest(request, {
        ...(options.authInfo !== undefined
          ? { authInfo: options.authInfo }
          : {}),
        ...(options.parsedBody !== undefined
          ? { parsedBody: options.parsedBody }
          : {}),
      });
    } finally {
      teardown();
    }
  } catch (error) {
    options.onError?.(normalizeError(error));
    const parsedId =
      isRecord(options.parsedBody) &&
      (typeof options.parsedBody.id === "string" ||
        (typeof options.parsedBody.id === "number" &&
          Number.isFinite(options.parsedBody.id)))
        ? options.parsedBody.id
        : null;
    return jsonRpcErrorResponse(
      parsedId,
      ProtocolErrorCode.InternalError,
      "Internal server error",
      "json",
      500,
    );
  }
}

export interface ResidentSurfaceEngineOptions<
  Database = unknown,
  Context extends SupabaseMcpContext<Database> = SupabaseMcpContext<Database>,
> {
  readonly server: Implementation;
  readonly instructions?:
    | string
    | ((context: Context) => string | undefined | Promise<string | undefined>);
  readonly register: (
    server: SupabaseMcpServer,
    context: Context,
  ) => void | Promise<void>;
  readonly lifecycle?: LifecycleEmitter<Database>;
  readonly resultMiddleware?: ResultMiddlewareRunner<Database>;
  readonly legacy?: "stateless" | "reject";
  readonly responseMode?: "auto" | "json" | "sse";
  readonly disableSubscriptions: boolean;
  readonly surfaceCache?: "auto" | "per-request";
  readonly onError?: (event: SupabaseMcpErrorEvent) => void;
}

export interface ResidentDispatchOutcome {
  readonly response: Response;
  readonly initializeSucceeded?: boolean;
  readonly surfaceProof?: () => Promise<SupabaseMcpSurfaceProof | null>;
}

export interface ResidentSurfaceEngine<
  Database = unknown,
  Context extends SupabaseMcpContext<Database> = SupabaseMcpContext<Database>,
> {
  tryDispatch(input: {
    readonly request: Request;
    readonly envelope: InboundMcpEnvelope;
    readonly context: Context;
    readonly activeProfile?: ResolvedActiveProfile<Database>;
    readonly authInfo?: AuthInfo;
  }): Promise<ResidentDispatchOutcome | undefined>;
}

const SCOPE_SAFE_PROPS = new Set<string | symbol>([
  "scopes",
  "hasScope",
  "hasScopes",
  LIVE_CONTEXT_UNWRAP,
]);

export function createResidentSurfaceEngine<
  Database = unknown,
  Context extends SupabaseMcpContext<Database> = SupabaseMcpContext<Database>,
>(
  options: ResidentSurfaceEngineOptions<Database, Context>,
): ResidentSurfaceEngine<Database, Context> {
  const disabled =
    options.surfaceCache === "per-request" ||
    !options.disableSubscriptions ||
    options.responseMode === "sse";

  let detectedDynamic = false;
  const cache = new Map<string, CompiledSurfaceSlice<Database>>();

  function getCachedSlice(
    key: string,
  ): CompiledSurfaceSlice<Database> | undefined {
    const existing = cache.get(key);
    if (!existing) return undefined;
    // Touch LRU order.
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }

  function putCachedSlice(
    key: string,
    slice: CompiledSurfaceSlice<Database>,
  ): void {
    if (cache.has(key)) cache.delete(key);
    cache.set(key, slice);
    if (cache.size > MAX_COMPILED_SLICES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  async function compileSlice(
    sliceKey: string,
    context: Context,
    activeProfile: ResolvedActiveProfile<Database> | undefined,
  ): Promise<CompiledSurfaceSlice<Database> | null> {
    const AlsCtor = await loadAsyncLocalStorageCtor();
    if (!AlsCtor) {
      detectedDynamic = true;
      return null;
    }

    const als = new AlsCtor<SupabaseMcpContext<Database>>();
    const frozenScopes = Object.freeze([...context.scopes]);
    const scopeSet = new Set(frozenScopes);
    const hasScopeFn = (scope: string): boolean => scopeSet.has(scope);
    const hasScopesFn = (required: readonly string[]): boolean =>
      required.every((scope) => scopeSet.has(scope));

    let registrationActive = true;
    let contextDependent = false;
    let hasCustomLowLevelHandlers = false;

    const resolveLive = (): SupabaseMcpContext<Database> => {
      const active = als.getStore();
      if (!active) {
        throw new Error(
          "Request context is unavailable outside an active MCP request",
        );
      }
      return active;
    };

    const ctxProxy = new Proxy({} as Record<string | symbol, unknown>, {
      get(_target, prop) {
        if (prop === LIVE_CONTEXT_UNWRAP) return resolveLive;
        if (registrationActive) {
          if (prop === "scopes") return frozenScopes;
          if (prop === "hasScope") return hasScopeFn;
          if (prop === "hasScopes") return hasScopesFn;
          contextDependent = true;
        }
        const live = resolveLive();
        const value = Reflect.get(live, prop, live);
        return typeof value === "function" ? value.bind(live) : value;
      },
      has(_target, prop) {
        if (registrationActive && !SCOPE_SAFE_PROPS.has(prop)) {
          contextDependent = true;
        }
        return prop in resolveLive();
      },
      ownKeys() {
        if (registrationActive) contextDependent = true;
        return Reflect.ownKeys(resolveLive());
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (registrationActive && !SCOPE_SAFE_PROPS.has(prop)) {
          contextDependent = true;
        }
        const live = resolveLive();
        const desc = Object.getOwnPropertyDescriptor(live, prop);
        if (!desc) return undefined;
        return { ...desc, configurable: true };
      },
    }) as unknown as Context;

    const rawServer = new McpServer(options.server);
    const toolsByName = new Map<string, CompiledToolEntry>();
    const resourcesByUri = new Map<string, CompiledResourceEntry>();
    const resourceTemplates: CompiledResourceTemplateEntry[] = [];
    const promptsByName = new Map<string, CompiledPromptEntry>();

    const lowLevelProxy = new Proxy(rawServer.server, {
      get(target, prop) {
        if (prop === "setRequestHandler" || prop === "setNotificationHandler") {
          hasCustomLowLevelHandlers = true;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const recordingServer = new Proxy(rawServer, {
      get(target, prop) {
        if (prop === "server") return lowLevelProxy;
        if (prop === "registerTool") {
          return (
            name: string,
            config: Record<string, unknown>,
            callback: (...args: unknown[]) => unknown,
          ) => {
            const handle = target.registerTool(
              name,
              config as never,
              callback as never,
            );
            const inputSchema = normalizeSchemaForValidation(
              config?.inputSchema,
            );
            const outputSchema = normalizeSchemaForValidation(
              config?.outputSchema,
            );
            toolsByName.set(name, {
              name,
              handle,
              inputSchema,
              outputSchema,
              hasInputSchema: Boolean(config?.inputSchema),
              hasXMcpHeader: false,
              outputSchemaNonObjectRoot: false,
              callback,
            });
            return handle;
          };
        }
        if (prop === "registerResource") {
          return (
            name: string,
            uriOrTemplate: string | ResourceTemplate,
            config: Record<string, unknown>,
            readCallback: (...args: unknown[]) => unknown,
          ) => {
            const handle = target.registerResource(
              name,
              uriOrTemplate as never,
              config as never,
              readCallback as never,
            );
            if (typeof uriOrTemplate === "string") {
              resourcesByUri.set(uriOrTemplate, {
                uri: uriOrTemplate,
                handle: handle as RegisteredResource,
                readCallback: readCallback as (
                  uri: URL,
                  ctx: unknown,
                ) => unknown,
              });
            } else {
              const metadata = { ...config };
              delete metadata.cacheHint;
              resourceTemplates.push({
                name,
                template: uriOrTemplate,
                metadata,
                handle: handle as unknown as RegisteredResourceTemplate,
                readCallback: readCallback as (
                  uri: URL,
                  variables: Record<string, string | string[]>,
                  ctx: unknown,
                ) => unknown,
              });
            }
            return handle;
          };
        }
        if (prop === "registerPrompt") {
          return (
            name: string,
            config: Record<string, unknown>,
            callback: (...args: unknown[]) => unknown,
          ) => {
            const handle = target.registerPrompt(
              name,
              config as never,
              callback as never,
            );
            const argsSchema = normalizeSchemaForValidation(config?.argsSchema);
            promptsByName.set(name, {
              name,
              handle,
              argsSchema,
              hasArgsSchema: Boolean(config?.argsSchema),
              callback,
            });
            return handle;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const scoped = scopedServer(
      recordingServer,
      ctxProxy,
      options.lifecycle,
      options.resultMiddleware,
      { disableSubscriptions: options.disableSubscriptions },
    );
    const surfaceServer = applyActiveProfile(scoped, activeProfile);

    await als.run(context, async () => {
      await options.register(surfaceServer, ctxProxy);
    });
    registrationActive = false;

    if (contextDependent || hasCustomLowLevelHandlers) {
      detectedDynamic = true;
      return null;
    }

    const capabilities = structuredClone(rawServer.server.getCapabilities());
    const hasDynamicResourceTemplates = resourceTemplates.some(
      (entry) => entry.handle.enabled && Boolean(entry.template.listCallback),
    );

    const transport = new InMemoryCompileTransport();
    await rawServer.connect(transport);
    let advertisedTools: unknown[] = [];
    let legacyToolsListJson: string | undefined;
    let modernToolsListJson: string | undefined;
    let staticResourcesList: Record<string, unknown>[] = [];
    let legacyResourcesListJson: string | undefined;
    let modernResourcesListJson: string | undefined;
    let legacyResourceTemplatesListJson: string | undefined;
    let modernResourceTemplatesListJson: string | undefined;
    let legacyPromptsListJson: string | undefined;
    let modernPromptsListJson: string | undefined;
    let nextId = 1;

    try {
      if (capabilities.tools !== undefined) {
        const res = await transport.request(nextId++, "tools/list");
        if (isRecord(res.result) && Array.isArray(res.result.tools)) {
          advertisedTools = res.result.tools;
          const legacyTools = advertisedTools.map((tool) => {
            if (isRecord(tool) && typeof tool.name === "string") {
              const entry = toolsByName.get(tool.name);
              if (entry) {
                if (hasXMcpHeaderDeclaration(tool.inputSchema)) {
                  entry.hasXMcpHeader = true;
                }
                if (isNonObjectJsonSchemaRoot(tool.outputSchema)) {
                  entry.outputSchemaNonObjectRoot = true;
                  return {
                    ...tool,
                    outputSchema: {
                      type: "object",
                      properties: { result: tool.outputSchema },
                      required: ["result"],
                    },
                  };
                }
              }
            }
            return tool;
          });
          legacyToolsListJson = JSON.stringify({ tools: legacyTools });
          modernToolsListJson = JSON.stringify(
            stampModernServerInfo({ tools: advertisedTools }, options.server),
          );
        }
      }

      if (capabilities.resources !== undefined) {
        const tmplRes = await transport.request(
          nextId++,
          "resources/templates/list",
        );
        if (isRecord(tmplRes.result)) {
          legacyResourceTemplatesListJson = JSON.stringify(tmplRes.result);
          modernResourceTemplatesListJson = JSON.stringify(
            stampModernServerInfo(tmplRes.result, options.server),
          );
        }

        if (!hasDynamicResourceTemplates) {
          const listRes = await transport.request(nextId++, "resources/list");
          if (isRecord(listRes.result)) {
            staticResourcesList = Array.isArray(listRes.result.resources)
              ? (listRes.result.resources as Record<string, unknown>[])
              : [];
            legacyResourcesListJson = JSON.stringify(listRes.result);
            modernResourcesListJson = JSON.stringify(
              stampModernServerInfo(listRes.result, options.server),
            );
          }
        } else {
          // Extract static resources separately so dynamic templates can append cleanly.
          const listRes = await als.run(context, () =>
            transport.request(nextId++, "resources/list"),
          );
          if (
            isRecord(listRes.result) &&
            Array.isArray(listRes.result.resources)
          ) {
            staticResourcesList = (
              listRes.result.resources as Record<string, unknown>[]
            ).filter(
              (item) =>
                typeof item.uri === "string" && resourcesByUri.has(item.uri),
            );
          }
        }
      }

      if (capabilities.prompts !== undefined) {
        const promptRes = await transport.request(nextId++, "prompts/list");
        if (isRecord(promptRes.result)) {
          legacyPromptsListJson = JSON.stringify(promptRes.result);
          modernPromptsListJson = JSON.stringify(
            stampModernServerInfo(promptRes.result, options.server),
          );
        }
      }
    } finally {
      await rawServer.close().catch(() => {});
    }

    const instructionsSource =
      activeProfile?.profile.instructions !== undefined
        ? activeProfile.profile.instructions
        : options.instructions;
    const hasDynamicInstructions = typeof instructionsSource === "function";
    const staticInstructions = hasDynamicInstructions
      ? undefined
      : await resolveProfileInstructions(
          options.instructions,
          activeProfile,
          context,
        );

    const compiled: CompiledSurfaceSlice<Database> = {
      sliceKey,
      profileId: activeProfile?.id,
      als,
      capabilities,
      staticInstructions,
      hasDynamicInstructions,
      toolsByName,
      resourcesByUri,
      resourceTemplates,
      hasDynamicResourceTemplates,
      promptsByName,
      advertisedTools,
      legacyToolsListJson,
      modernToolsListJson,
      legacyResourcesListJson,
      modernResourcesListJson,
      legacyResourceTemplatesListJson,
      modernResourceTemplatesListJson,
      legacyPromptsListJson,
      modernPromptsListJson,
      staticResourcesList,
      proofCache: new Map(),
    };
    putCachedSlice(sliceKey, compiled);
    return compiled;
  }

  function getMemoizedSurfaceProof(
    slice: CompiledSurfaceSlice<Database>,
    authentication: SupabaseMcpAuthentication,
    protocolVersion: string | undefined,
  ): Promise<SupabaseMcpSurfaceProof | null> {
    const key = `${authentication.mode}\0${authentication.strategy}\0${protocolVersion ?? ""}`;
    let pending = slice.proofCache.get(key);
    if (!pending) {
      pending = createSurfaceProofFromTools(
        slice.advertisedTools,
        protocolVersion ? { protocolVersion } : {},
        options.server,
        authentication,
        slice.profileId,
      );
      slice.proofCache.set(key, pending);
    }
    return pending;
  }

  return {
    async tryDispatch({
      request,
      envelope,
      context,
      activeProfile,
      authInfo,
    }): Promise<ResidentDispatchOutcome | undefined> {
      if (disabled || detectedDynamic) return undefined;
      if (request.method !== "POST") return undefined;
      if (!isJsonContentTypeHeader(request.headers.get("content-type"))) {
        return undefined;
      }
      const body = envelope.parsedBody;
      if (!isRecord(body) || body.jsonrpc !== "2.0") return undefined;
      if (typeof body.method !== "string") return undefined;

      const isModern = envelope.era === "modern";
      if (!isModern && options.legacy === "reject") return undefined;

      const format = negotiateStatelessFormat(request.headers.get("accept"));
      if (format === "unacceptable") return undefined;

      const method = body.method;
      const params = isRecord(body.params) ? body.params : undefined;

      if (isModern) {
        const headerVersion = request.headers
          .get("mcp-protocol-version")
          ?.trim();
        if (headerVersion !== MODERN_PROTOCOL_VERSION) return undefined;
        const headerMethod = request.headers.get("mcp-method")?.trim();
        if (headerMethod && headerMethod !== method) return undefined;
        const headerName = request.headers.get("mcp-name")?.trim();
        if (
          headerName &&
          (method === "tools/call" || method === "prompts/get") &&
          params?.name !== headerName
        ) {
          return undefined;
        }
      }

      // JSON-RPC notifications (no id): accept immediately without compiling/running handlers.
      if (!("id" in body)) {
        if (
          method === "notifications/initialized" ||
          method === "notifications/cancelled" ||
          method === "notifications/roots/list_changed"
        ) {
          return { response: new Response(null, { status: 202 }) };
        }
        return undefined;
      }

      const rpcId =
        typeof body.id === "string" ||
        (typeof body.id === "number" && Number.isFinite(body.id))
          ? body.id
          : null;
      if (rpcId === null) return undefined;

      // Supported fast-path methods only; anything else falls back to createMcpHandler.
      const supportedMethod =
        method === "initialize" ||
        method === "server/discover" ||
        method === "ping" ||
        method === "tools/list" ||
        method === "tools/call" ||
        method === "resources/list" ||
        method === "resources/templates/list" ||
        method === "resources/read" ||
        method === "prompts/list" ||
        method === "prompts/get";
      if (!supportedMethod) return undefined;
      if (method === "initialize" && isModern) return undefined;
      if (method === "server/discover" && !isModern) return undefined;
      if (method === "ping" && isModern) return undefined;

      if (method === "ping") {
        return { response: jsonRpcResultResponse(rpcId, {}, format) };
      }

      const sortedScopes = [...context.scopes].sort().join("\0");
      const sliceKey = `${activeProfile?.id ?? ""}\0${sortedScopes}`;
      let slice = getCachedSlice(sliceKey);
      if (!slice) {
        let compiled: CompiledSurfaceSlice<Database> | null;
        try {
          compiled = await compileSlice(sliceKey, context, activeProfile);
        } catch (error) {
          options.onError?.({
            error: normalizeError(error),
            phase: "mcp",
            traceId: context.traceId,
          });
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InternalError,
              "Internal server error",
              format,
              500,
            ),
          };
        }
        if (!compiled) return undefined;
        slice = compiled;
      }

      const rawParamsMeta = isRecord(params?._meta) ? params._meta : undefined;
      const serverContext = {
        sessionId: context.sessionId ?? undefined,
        mcpReq: {
          id: rpcId,
          signal: request.signal,
          method,
          _meta: rawParamsMeta,
          ...(isModern ? { envelope: rawParamsMeta } : {}),
          ...(isModern && isRecord(params?.inputResponses)
            ? { inputResponses: params.inputResponses }
            : {}),
          requestState: () =>
            typeof params?.requestState === "string"
              ? params.requestState
              : undefined,
          notify: async () => {},
          log: async () => {},
        },
        http: {
          req: request,
          ...(authInfo ? { authInfo } : {}),
        },
      };

      if (method === "initialize") {
        const requestedVersion =
          typeof params?.protocolVersion === "string"
            ? params.protocolVersion
            : undefined;
        const protocolVersion =
          requestedVersion &&
          (LEGACY_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
            requestedVersion,
          )
            ? requestedVersion
            : LEGACY_SUPPORTED_PROTOCOL_VERSIONS[0];
        let instructions: string | undefined;
        try {
          instructions = slice.hasDynamicInstructions
            ? await resolveProfileInstructions(
                options.instructions,
                activeProfile,
                context,
              )
            : slice.staticInstructions;
        } catch (error) {
          options.onError?.({
            error: normalizeError(error),
            phase: "mcp",
            traceId: context.traceId,
          });
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InternalError,
              "Internal server error",
              format,
              500,
            ),
          };
        }
        return {
          response: jsonRpcResultResponse(
            rpcId,
            {
              protocolVersion,
              capabilities: slice.capabilities,
              serverInfo: options.server,
              ...(instructions ? { instructions } : {}),
            },
            format,
          ),
          initializeSucceeded: true,
        };
      }

      if (method === "server/discover") {
        let instructions: string | undefined;
        try {
          instructions = slice.hasDynamicInstructions
            ? await resolveProfileInstructions(
                options.instructions,
                activeProfile,
                context,
              )
            : slice.staticInstructions;
        } catch (error) {
          options.onError?.({
            error: normalizeError(error),
            phase: "mcp",
            traceId: context.traceId,
          });
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InternalError,
              "Internal server error",
              format,
              500,
            ),
          };
        }
        return {
          response: jsonRpcResultResponse(
            rpcId,
            stampModernServerInfo(
              {
                supportedVersions: [MODERN_PROTOCOL_VERSION],
                capabilities: slice.capabilities,
                ...(instructions ? { instructions } : {}),
              },
              options.server,
            ),
            format,
          ),
        };
      }

      if (method === "tools/list") {
        const preSerialized = isModern
          ? slice.modernToolsListJson
          : slice.legacyToolsListJson;
        if (!preSerialized) return undefined;
        return {
          response: jsonRpcPreSerializedResultResponse(
            rpcId,
            preSerialized,
            format,
          ),
          surfaceProof: () =>
            getMemoizedSurfaceProof(
              slice!,
              context.authentication,
              envelope.surfaceList?.protocolVersion,
            ),
        };
      }

      if (method === "resources/templates/list") {
        const preSerialized = isModern
          ? slice.modernResourceTemplatesListJson
          : slice.legacyResourceTemplatesListJson;
        if (!preSerialized) return undefined;
        return {
          response: jsonRpcPreSerializedResultResponse(
            rpcId,
            preSerialized,
            format,
          ),
        };
      }

      if (method === "resources/list") {
        if (slice.capabilities.resources === undefined) return undefined;
        if (!slice.hasDynamicResourceTemplates) {
          const preSerialized = isModern
            ? slice.modernResourcesListJson
            : slice.legacyResourcesListJson;
          if (!preSerialized) return undefined;
          return {
            response: jsonRpcPreSerializedResultResponse(
              rpcId,
              preSerialized,
              format,
            ),
          };
        }
        return slice.als.run(context, async () => {
          const dynamicResources: Record<string, unknown>[] = [];
          for (const entry of slice!.resourceTemplates) {
            if (!entry.handle.enabled || !entry.template.listCallback) continue;
            const listed = await entry.template.listCallback(
              serverContext as never,
            );
            for (const resource of listed.resources) {
              dynamicResources.push({
                ...entry.metadata,
                ...resource,
              });
            }
          }
          const result = {
            resources: [...slice!.staticResourcesList, ...dynamicResources],
          };
          return {
            response: jsonRpcResultResponse(
              rpcId,
              isModern ? stampModernServerInfo(result, options.server) : result,
              format,
            ),
          };
        });
      }

      if (method === "prompts/list") {
        const preSerialized = isModern
          ? slice.modernPromptsListJson
          : slice.legacyPromptsListJson;
        if (!preSerialized) return undefined;
        return {
          response: jsonRpcPreSerializedResultResponse(
            rpcId,
            preSerialized,
            format,
          ),
        };
      }

      if (method === "resources/read") {
        if (slice.capabilities.resources === undefined) return undefined;
        const rawUri = params?.uri;
        if (typeof rawUri !== "string") {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              "Invalid params: uri must be a string",
              format,
            ),
          };
        }
        let parsedUri: URL;
        try {
          parsedUri = new URL(rawUri);
        } catch {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              `Resource URI ${rawUri} is invalid`,
              format,
              200,
              { uri: rawUri, reason: "invalid_uri" },
            ),
          };
        }
        const canonicalUri = parsedUri.toString();
        const exact = slice.resourcesByUri.get(canonicalUri);
        if (exact) {
          if (!exact.handle.enabled) {
            return {
              response: jsonRpcErrorResponse(
                rpcId,
                ProtocolErrorCode.InvalidParams,
                `Resource ${canonicalUri} disabled`,
                format,
              ),
            };
          }
          return slice.als.run(context, async () => {
            try {
              const rawResult = (await exact.readCallback(
                parsedUri,
                serverContext,
              )) as Record<string, unknown>;
              const result = isModern
                ? stampModernServerInfo(rawResult, options.server)
                : rawResult;
              return {
                response: jsonRpcResultResponse(rpcId, result, format),
              };
            } catch (error) {
              if (error instanceof ProtocolError) {
                return {
                  response: jsonRpcErrorResponse(
                    rpcId,
                    error.code,
                    error.message,
                    format,
                    200,
                    error.data,
                  ),
                };
              }
              options.onError?.({
                error: normalizeError(error),
                phase: "mcp",
                traceId: context.traceId,
              });
              return {
                response: jsonRpcErrorResponse(
                  rpcId,
                  ProtocolErrorCode.InternalError,
                  error instanceof Error ? error.message : String(error),
                  format,
                ),
              };
            }
          });
        }
        for (const entry of slice.resourceTemplates) {
          if (!entry.handle.enabled) continue;
          const variables = entry.template.uriTemplate.match(canonicalUri);
          if (variables) {
            return slice.als.run(context, async () => {
              try {
                const rawResult = (await entry.readCallback(
                  parsedUri,
                  variables,
                  serverContext,
                )) as Record<string, unknown>;
                const result = isModern
                  ? stampModernServerInfo(rawResult, options.server)
                  : rawResult;
                return {
                  response: jsonRpcResultResponse(rpcId, result, format),
                };
              } catch (error) {
                if (error instanceof ProtocolError) {
                  return {
                    response: jsonRpcErrorResponse(
                      rpcId,
                      error.code,
                      error.message,
                      format,
                      200,
                      error.data,
                    ),
                  };
                }
                options.onError?.({
                  error: normalizeError(error),
                  phase: "mcp",
                  traceId: context.traceId,
                });
                return {
                  response: jsonRpcErrorResponse(
                    rpcId,
                    ProtocolErrorCode.InternalError,
                    error instanceof Error ? error.message : String(error),
                    format,
                  ),
                };
              }
            });
          }
        }
        return {
          response: jsonRpcErrorResponse(
            rpcId,
            -32002,
            `Resource ${rawUri} not found`,
            format,
            200,
            { uri: rawUri },
          ),
        };
      }

      if (method === "prompts/get") {
        if (slice.capabilities.prompts === undefined) return undefined;
        const promptName = params?.name;
        if (typeof promptName !== "string") {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              "Invalid params: name must be a string",
              format,
            ),
          };
        }
        const prompt = slice.promptsByName.get(promptName);
        if (!prompt) {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              `Prompt ${promptName} not found`,
              format,
            ),
          };
        }
        if (!prompt.handle.enabled) {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              `Prompt ${promptName} disabled`,
              format,
            ),
          };
        }
        return slice.als.run(context, async () => {
          try {
            let args: unknown = params?.arguments;
            if (prompt.argsSchema) {
              const parsed = await validateWithStandardSchema(
                prompt.argsSchema,
                args,
              );
              if (!parsed.ok) {
                return {
                  response: jsonRpcErrorResponse(
                    rpcId,
                    ProtocolErrorCode.InvalidParams,
                    `Invalid arguments for prompt ${promptName}: ${parsed.message}`,
                    format,
                  ),
                };
              }
              args = parsed.value;
            }
            const rawResult = (await (prompt.hasArgsSchema
              ? prompt.callback(args, serverContext)
              : prompt.callback(serverContext))) as Record<string, unknown>;
            const result = isModern
              ? stampModernServerInfo(rawResult, options.server)
              : rawResult;
            return { response: jsonRpcResultResponse(rpcId, result, format) };
          } catch (error) {
            if (error instanceof ProtocolError) {
              return {
                response: jsonRpcErrorResponse(
                  rpcId,
                  error.code,
                  error.message,
                  format,
                  200,
                  error.data,
                ),
              };
            }
            options.onError?.({
              error: normalizeError(error),
              phase: "mcp",
              traceId: context.traceId,
            });
            return {
              response: jsonRpcErrorResponse(
                rpcId,
                ProtocolErrorCode.InternalError,
                error instanceof Error ? error.message : String(error),
                format,
              ),
            };
          }
        });
      }

      if (method === "tools/call") {
        if (slice.capabilities.tools === undefined) return undefined;
        const toolName = params?.name;
        if (typeof toolName !== "string") {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              "Invalid tools/call request: name must be a string",
              format,
            ),
          };
        }
        const tool = slice.toolsByName.get(toolName);
        if (!tool) {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              `Tool ${toolName} not found`,
              format,
            ),
          };
        }
        if (!tool.handle.enabled) {
          return {
            response: jsonRpcErrorResponse(
              rpcId,
              ProtocolErrorCode.InvalidParams,
              `Tool ${toolName} disabled`,
              format,
            ),
          };
        }
        if (tool.hasXMcpHeader) {
          return undefined;
        }

        return slice.als.run(context, async () => {
          try {
            let validatedArgs: unknown = undefined;
            if (tool.inputSchema) {
              const parsed = await validateWithStandardSchema(
                tool.inputSchema,
                params?.arguments ?? {},
              );
              if (!parsed.ok) {
                throw new ProtocolError(
                  ProtocolErrorCode.InvalidParams,
                  `Input validation error: Invalid arguments for tool ${toolName}: ${parsed.message}`,
                );
              }
              validatedArgs = parsed.value;
            }

            const rawResult = await (tool.hasInputSchema
              ? tool.callback(validatedArgs, serverContext)
              : tool.callback(serverContext));

            if (isInputRequiredResult(rawResult)) {
              if (!isModern) {
                return {
                  response: jsonRpcResultResponse(
                    rpcId,
                    {
                      content: [
                        {
                          type: "text",
                          text: `Cannot request input on this stateless 2025-era connection`,
                        },
                      ],
                      isError: true,
                    },
                    format,
                  ),
                };
              }
              const inputRequests = rawResult.inputRequests;
              const hasInputRequests =
                inputRequests != null && Object.keys(inputRequests).length > 0;
              const hasRequestState =
                typeof rawResult.requestState === "string";
              if (!hasInputRequests && !hasRequestState) {
                return {
                  response: jsonRpcErrorResponse(
                    rpcId,
                    ProtocolErrorCode.InternalError,
                    `Handler for tools/call returned an input-required result with neither inputRequests nor requestState`,
                    format,
                  ),
                };
              }
              if (hasInputRequests) {
                const declared = rawParamsMeta?.[CLIENT_CAPABILITIES_META_KEY];
                for (const [key, entry] of Object.entries(inputRequests)) {
                  const required = requiredCapabilityForInputRequest(entry);
                  if (!required) {
                    return {
                      response: jsonRpcErrorResponse(
                        rpcId,
                        ProtocolErrorCode.InternalError,
                        `Handler for tools/call returned an invalid input request '${key}'`,
                        format,
                      ),
                    };
                  }
                  if (
                    !hasDeclaredCapabilityForInputRequest(declared, required)
                  ) {
                    return {
                      response: jsonRpcErrorResponse(
                        rpcId,
                        -32021,
                        `Cannot request input '${key}': client capabilities do not declare the required capability`,
                        format,
                        400,
                      ),
                    };
                  }
                }
              }
              const modernResult = stampModernServerInfo(
                rawResult as unknown as Record<string, unknown>,
                options.server,
              );
              return {
                response: jsonRpcResultResponse(rpcId, modernResult, format),
              };
            }

            const normalized = normalizeContentlessToolResult(rawResult);
            if (!isRecord(normalized)) {
              throw new ProtocolError(
                ProtocolErrorCode.InvalidParams,
                `Invalid tools/call result for tool ${toolName}`,
              );
            }

            if (tool.outputSchema && normalized.isError !== true) {
              if (normalized.structuredContent === undefined) {
                throw new ProtocolError(
                  ProtocolErrorCode.InvalidParams,
                  `Output validation error: Tool ${toolName} has an output schema but no structured content was provided`,
                );
              }
              const parsedOut = await validateWithStandardSchema(
                tool.outputSchema,
                normalized.structuredContent,
              );
              if (!parsedOut.ok) {
                throw new ProtocolError(
                  ProtocolErrorCode.InvalidParams,
                  `Output validation error: Invalid structured content for tool ${toolName}: ${parsedOut.message}`,
                );
              }
            }

            const projected = projectCallToolResultForEra(
              normalized,
              envelope.era,
              tool.outputSchemaNonObjectRoot,
            );
            const finalResult = isModern
              ? stampModernServerInfo(projected, options.server)
              : projected;
            return {
              response: jsonRpcResultResponse(rpcId, finalResult, format),
            };
          } catch (error) {
            if (
              error instanceof ProtocolError &&
              error.code === ProtocolErrorCode.UrlElicitationRequired
            ) {
              if (!isModern) {
                return {
                  response: jsonRpcErrorResponse(
                    rpcId,
                    error.code,
                    error.message,
                    format,
                    200,
                    error.data,
                  ),
                };
              }
              return {
                response: jsonRpcErrorResponse(
                  rpcId,
                  ProtocolErrorCode.InternalError,
                  `URL elicitation cannot be signalled by throwing UrlElicitationRequiredError on protocol revision ${MODERN_PROTOCOL_VERSION}`,
                  format,
                ),
              };
            }
            const toolError = {
              content: [
                {
                  type: "text",
                  text: error instanceof Error ? error.message : String(error),
                },
              ],
              isError: true,
            };
            return {
              response: jsonRpcResultResponse(
                rpcId,
                isModern
                  ? stampModernServerInfo(toolError, options.server)
                  : toolError,
                format,
              ),
            };
          }
        });
      }

      return undefined;
    },
  };
}
