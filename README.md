<p align="center">
  <a href="https://chumbo.dev">
    <img src="https://raw.githubusercontent.com/elsheppo/chumbo/main/docs/assets/readme/chumbo-readme-hero.png" alt="Chumbo – The headless product framework for Supabase." width="100%">
  </a>
</p>

Chumbo is the headless product framework for Supabase. It turns an existing
Supabase project into a Streamable HTTP MCP server, inline `ui://` chat apps,
and a project-branded terminal CLI – running on Supabase Edge Functions,
Next.js App Router, or standalone Node. Your application keeps its Auth,
Postgres data, Row Level Security, Storage, and authorization model. You choose
what agents can do. Chumbo handles the protocol and operational layer around it.

<p align="center">
  <a href="https://chumbo.dev">Website</a> ·
  <a href="https://chumbo.dev/docs/">Docs</a> ·
  <a href="https://chumbo.dev/recipes/">Guides</a> ·
  <a href="https://chumbo.dev/cloud/">Cloud</a> ·
  <a href="https://www.npmjs.com/package/chumbo">npm</a>
</p>

<img src="https://raw.githubusercontent.com/elsheppo/chumbo/main/docs/assets/readme/chapter-01-start.png" alt="" width="100%">

## Start in one command

From a repository that already contains `supabase/config.toml`:

```sh
npx chumbo setup
```

For agent-assisted development, install the version-matched project skill too:

```sh
npx chumbo skill install
```

It gives the agent the ordinary setup, capability, auth, result, local proof,
deployment, and upgrade paths without replacing your project instructions.

Setup asks who may connect, previews every file it will write, generates the
Edge Function and tests, and reports the remaining deployment or OAuth steps in
order. It is resumable and does not overwrite application-authored
capabilities.

Requirements: Node 22+, the Supabase CLI, and preferably Deno for the generated
local type-check and tests.

Chumbo shares Zod with its host application through a `^4.2.0` peer dependency
(Zod 4.2 or newer within major version 4). When installing Chumbo in a Node or
Next.js project, install Zod alongside it: `npm install chumbo zod@^4.2.0`.
Generated Edge Functions and source-reference tests pin Zod 4.6.7 for
reproducibility. The compatibility gate installs the packed package with both
4.2.0 and 4.6.7 using npm and pnpm, then checks schema composition, TypeScript
inference, and MCP discovery and calls. Zod 3 and 5 are outside this contract.

The generated server lives at:

```text
supabase/functions/mcp/
├── index.ts
├── capabilities.ts
├── deno.json
├── index_test.ts
└── README.md
```

### Adopt onto an official `@supabase/server` function (`chumbo/middleware`)

Already running an official `@supabase/server` MCP function with `withSupabase`
and `withOAuthProtectedResource`? Layer Chumbo's transport armor, CORS,
compiled stateless surfaces, result middleware, lifecycle events, and durable
state directly into your `@supabase/middleware` pipeline – or let
`npx chumbo setup` detect and adopt an existing official function safely:

```ts
import { pipeline } from "npm:@supabase/middleware@1.0.0";
import {
  withOAuthProtectedResource,
  withSupabase,
} from "npm:@supabase/server@1.9.2";
import {
  chumboMcpHandler,
  withChumbo,
  withMcpTransportArmor,
} from "npm:chumbo/middleware";
import { textResult } from "npm:chumbo";

const app = pipeline(
  [
    withMcpTransportArmor(),
    withOAuthProtectedResource(),
    withSupabase({ auth: "user" }),
    withChumbo(),
  ],
  chumboMcpHandler(
    { name: "my-supabase-app", version: "1.0.0" },
    (server, ctx) => {
      server.registerTool(
        "whoami",
        {
          description: "Return the signed-in Supabase user ID.",
          annotations: { readOnlyHint: true },
        },
        async () => textResult(`Signed in as ${ctx.subject ?? "anonymous"}`),
      );
    },
  ),
);

Deno.serve(app);
```

### Write one capability

Edit the generated `capabilities.ts`. Chumbo uses the official MCP SDK's
registration API, so your capabilities remain ordinary MCP tools, Resources,
and prompts.

```ts
import {
  collectionInputSchema,
  collectionResult,
  type SupabaseMcpContext,
  type SupabaseMcpServer,
} from "chumbo";
import { z } from "zod";

export function registerCapabilities(
  server: SupabaseMcpServer,
  ctx: SupabaseMcpContext,
) {
  const taskSummary = z.object({
    id: z.string().uuid(),
    title: z.string(),
    status: z.string(),
  });
  server.registerTool(
    "list_tasks",
    {
      description:
        "Browse tasks visible to the connected user in stable ID order.",
      inputSchema: collectionInputSchema({ cursorSchema: z.string().uuid() }),
    },
    async ({ limit, cursor }) => {
      let query = ctx.supabase
        .from("tasks")
        .select("id, title, status")
        .order("id")
        .limit(limit + 1);
      if (cursor) query = query.gt("id", cursor);
      const { data, error } = await query;
      if (error) throw error;
      return collectionResult({
        items: data ?? [],
        limit,
        hasMore: false,
        itemSchema: taskSummary,
        project: ({ id, title, status }) => ({ id, title, status }),
        cursorFor: ({ id }) => id,
        tool: "list_tasks",
        arguments: cursor ? { cursor } : {},
        render: ({ items }) =>
          items.length
            ? items
                .map((task) => `- ${task.title} – ${task.status} (${task.id})`)
                .join("\n")
            : "No tasks are visible to the connected user.",
      });
    },
  );
}
```

The important part is `ctx.supabase`. With Supabase user tokens, it is a fresh
client carrying the connected user's access token. The same Postgres grants
and RLS policies used by the rest of the application apply to every tool call.
With an application-owned OAuth verifier, `ctx.supabase` is anonymous and
capability code must enforce the caller's application permissions.

You choose the application operations worth exposing and shape each result for
its real consumer. For composite keyset cursors, filter-drift protection, and
automatic key projection, pair `defineCursor` with `registerCollection`; for
recoverable PostgREST errors (including missing `42501` Data API grants in
local development), map errors through `fromSupabaseError`. Chumbo handles the
protocol and request-authority boundary around that application code.

### Render interactive chat views (`ui://` MCP Apps)

When plain text is not enough – review queues, side-by-side diffs, or
multi-step approvals – register a single-file `ui://` MCP App that renders
inline inside Claude, ChatGPT, and compatible hosts while calling back through
the same authenticated `ctx.supabase` tool boundary:

```sh
npx chumbo app add review-queue
npx chumbo app build
npx chumbo dev --function mcp --workbench --app review-queue
```

`defineMcpApp` and `registerMcpApp` pre-bake tenant presentation metadata,
derive strict CSP headers, and pair with `chumbo/app` (`createAppWorkspace`,
`callAppTool`, `createAppMutation`) inside the sandboxed browser view so writes
remain idempotent across host retries. See
[Interactive MCP Apps on Supabase](./docs/patterns/mcp-apps-on-supabase) for a
complete runnable pattern.

### Project capabilities into a branded CLI and client onboarding

A capability can carry an optional command projection while remaining an
ordinary MCP tool. Define and register it inside the request-scoped
`registerCapabilities` function so the handler retains the same `ctx.supabase`
user and RLS authority:

```ts
import {
  defineCapability,
  registerCapability,
  structuredResult,
  type SupabaseMcpContext,
  type SupabaseMcpServer,
} from "chumbo";
import { z } from "zod";

export function registerCapabilities(
  server: SupabaseMcpServer,
  ctx: SupabaseMcpContext,
) {
  registerCapability(
    server,
    defineCapability({
      id: "tasks.get",
      mcpName: "get_task",
      title: "Get task",
      description: "Get one task visible to the signed-in user.",
      inputSchema: z.object({ id: z.string().uuid() }),
      outputSchema: z.object({ id: z.string(), title: z.string() }),
      scopes: ["tasks:read"],
      risk: "read",
      idempotent: true,
      cli: { command: ["tasks", "get"] },
      async handler({ id }) {
        const { data, error } = await ctx.supabase
          .from("tasks")
          .select("id, title")
          .eq("id", id)
          .single();
        if (error) throw error;
        return structuredResult(data);
      },
    }),
  );
}
```

Authenticated MCP clients still discover `get_task`. A project-branded CLI can
render the same visible tool as `acme tasks get --id ...`, call the same MCP
endpoint, and return human output or a stable `--json` receipt. Tools registered
directly with `server.registerTool()` remain available through the explicit
`acme run <tool-name> --args '{}'` fallback.

The Node-only `chumbo/cli-host` entry provides browser PKCE login, OS-keychain
credential storage partitioned by authorization-server issuer, headless
`<BINARY>_TOKEN` / `--token-stdin` authentication, built-in `<binary> skill`
and `<binary> completions`, authenticated command discovery, logout, and
fail-closed write confirmation. Scaffold, render, and smoke-test a project CLI
locally with `npx chumbo cli init --bin acme` and `npx chumbo cli try`. The
`chumbo/cli-package` entry renders a tiny project-owned npm package whose
package name, binary, display name, endpoint, support URL, and optional
“powered by” attribution are configuration. Rendering does not publish a
package or put Chumbo Cloud in the application's data path.

To generate copy-ready, auth-mode-aware connection instructions for Claude,
ChatGPT, Claude Code, Cursor (with one-click deeplinks), and your branded CLI,
use the zero-dependency `chumbo/connect` subpath (`describeAgentConnections`
and `renderConnectMarkdown`).

<img src="https://raw.githubusercontent.com/elsheppo/chumbo/main/docs/assets/readme/chapter-02-ship.png" alt="" width="100%">

## Run, deploy, and verify

Start Supabase, serve the generated function, then prove the real MCP boundary
before deploying. Keep `chumbo dev` running in one terminal:

```sh
supabase start
npx chumbo dev --function mcp
```

For public mode, run `supabase migration up --local` after `supabase start`
and before serving the function so the generated local rate limiter is ready.
For generated API-key mode, put `MCP_API_KEY` in the gitignored file
`supabase/functions/.env.local` and add
`--env-file supabase/functions/.env.local` to the `chumbo dev` command.

In another terminal, run the generated contract test and invoke the starter:

```sh
deno task --config supabase/functions/mcp/deno.json test
npx chumbo doctor \
  --function mcp \
  --url http://127.0.0.1:API_PORT/functions/v1/mcp \
  --call-tool whoami
```

Use the exact Local MCP URL printed by `chumbo dev`. `API_PORT` comes from
`[api].port` in `supabase/config.toml` and defaults to `54321` when omitted.

Add `--token <MCP_API_KEY>` to doctor for generated API-key mode or
`--token <LOCAL_USER_JWT>` for bearer or OAuth mode. Chumbo does not add a local
authentication bypass. Doctor reports initialization, tool discovery, and the
explicit tool call separately. If the stack or function is stopped, it prints
the next recovery command. The locally served files are the same files deployed
below.

Then deploy and probe the hosted endpoint:

```sh
supabase functions deploy mcp --no-verify-jwt

npx chumbo doctor \
  --url https://PROJECT_REF.supabase.co/functions/v1/mcp
```

The generated function sets `verify_jwt = false` at the Supabase gateway so the
function can issue the MCP OAuth challenge itself. Protected servers still
authenticate the request inside the Chumbo runtime.

Your MCP URL is:

```text
https://PROJECT_REF.supabase.co/functions/v1/mcp
```

### Test multi-persona RLS and lock your tool surface in CI

Prove caller isolation in-process with `chumbo/testing` (`createMcpTestClient`,
`createTestAuthHarness`, `assertRlsIsolation`, `lintUnmountedToolReferences`)
or run two-persona comparisons and deterministic catalog checks from the CLI:

```sh
npx chumbo try list_tasks --as alice,bob --json
npx chumbo surface snapshot --yes
npx chumbo surface diff
```

`mcp-surface.lock.json` is Git-committable so CI catches accidental tool
removals, authority-widening scope changes, or cold-start token regressions
before deploy.

### Verify any Supabase MCP

`chumbo doctor` works against any Supabase-backed MCP server, including one
built from Supabase's own guide with `withSupabase` and
`withOAuthProtectedResource`. Pass the endpoint and, to see the server as two
different users, a token for each:

```sh
npx chumbo doctor \
  --url https://PROJECT_REF.supabase.co/functions/v1/mcp \
  --token <USER_A_JWT> \
  --second-token <USER_B_JWT>
```

Discovery sends only GET requests and never registers a client. With
`--second-token`, doctor calls only tools your server marks `readOnlyHint: true`
and trusts that mark; `--call-tool` calls exactly the tool you name. Doctor
sends your tokens only to the `--url` endpoint and never follows a redirect
with them. Besides initialization and tool discovery, it catches:

- **`protected-resource-metadata`:** finds the metadata the way MCP clients do:
  the `resource_metadata` URL in the 401 challenge, then the well-known
  locations. It says which one served it, and fails if metadata exists only at a
  location the challenge does not name.
- **`authorization-server-metadata` and `issuer-match`:** the sign-in server
  publishes metadata where MCP clients look, and its issuer equals, character
  for character, the URL your server advertises. A Supabase custom domain is the
  usual cause of a mismatch that makes clients stop at discovery.
- **`client-registration`:** whether clients such as Claude and ChatGPT can
  register themselves (advisory).
- **`signing-keys`:** the project publishes asymmetric signing keys. Supabase's
  MCP guide requires ES256 or RS256 keys, so a legacy HS256 project cannot use
  it: rotate under Project Settings → JWT Keys. A secret key in the public key
  set fails immediately, because it lets anyone forge tokens.
- **`user-isolation`:** calls read-only tools that take no required input as
  both users, removes each user's id and email from the results, and flags any
  tool that returns the same data to each. Mark read-only tools with
  `readOnlyHint`. This is a heuristic, not proof. Doctor always reports whether
  it ran and why not.
- **`data-api-grants`:** a failed tool call that reports a Postgres permission
  error. From 2026-10-30, new tables in `public` are not exposed to the Data API
  until you grant them, including tables recreated by a local `supabase db reset`
  and by preview branches, so put the grant in a migration. See [Breaking Change: Tables not exposed to Data and GraphQL API automatically](https://supabase.com/changelog/45329-breaking-change-tables-not-exposed-to-data-and-graphql-api-automatically)
  (advisory).
- **`tool-surface`:** missing or short descriptions, missing `readOnlyHint`,
  undescribed inputs, and results over 16 KiB (advisory).
- **`context-budget`:** deterministic estimate of the cold-start token footprint
  advertised by `tools/list`, so oversized catalogs are caught before they crowd
  agent context windows (advisory).

Checks that only apply to a Chumbo runtime are left out for other servers. An
endpoint that never asks for sign-in is probed as an open MCP server, so a page
that is not an MCP server fails. Only blocking failures set a failing exit
code, and `--json` keeps the same check names.

### Choose who can connect

| Access mode | Use it when                                                                          | Request authority                                                                    |
| ----------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| **OAuth**   | Your users should connect their own accounts. Recommended for a user-facing product. | Supabase user token and RLS by default; application authority with a custom verifier |
| **API key** | You want the shortest authenticated start or already maintain application keys.      | Application subject and scopes; `ctx.supabase` uses the `anon` role                  |
| **Bearer**  | Your own client already holds a Supabase user access token.                          | Supabase user token and existing RLS                                                 |
| **Public**  | The capability is intentionally anonymous.                                           | Supabase `anon` role plus a generated Postgres rate-limit guardrail                  |

Run `npx chumbo setup` interactively, or choose directly:

```sh
npx chumbo setup --auth oauth
npx chumbo setup --auth api-key
npx chumbo setup --auth bearer
npx chumbo setup --auth public
```

Start with OAuth for an end-user product and API key for a prototype or trusted
machine caller. One endpoint can also compose Supabase-user and application-key
strategies without merging their identities or database behavior.

An application with its own OAuth authorization server can set `issuer` and
supply an `oauth` verifier. Chumbo passes the token, canonical resource URL, and
configured issuer to `verify({ token, resourceUrl, issuer })`. The verifier must
check the issuer, exact resource, expiry, and revocation, then return a subject,
optional client ID and scopes, and the expiry in Unix seconds. Return `null`
for an invalid token. Chumbo exposes an anonymous Supabase client for these
requests; it does not send the opaque MCP bearer to Supabase. Omitting `verify`
retains the ordinary Supabase JWT path.

[Choose an access mode](./docs/reference/auth-modes) explains the tradeoffs.
[Different capability surfaces](./docs/patterns/privileged-capabilities) shows
ordinary and privileged identities receiving different MCP surfaces from one
Edge Function.

### Connect a real client

For Claude Code:

```sh
claude mcp add --transport http my-app \
  https://PROJECT_REF.supabase.co/functions/v1/mcp
```

OAuth mode opens the application's sign-in and consent flow. API-key and bearer
clients send their credential as an `Authorization: Bearer` header.

For claude.ai or Claude Desktop, open **Settings → Connectors → Add custom
connector** and paste the endpoint URL. Hosted custom connectors require OAuth
with dynamic client registration enabled.

Cursor, MCP Inspector, and other Streamable HTTP clients use the same endpoint.
See [Connect your MCP client](./docs/reference/connect-clients) for exact setup
and verified combinations.

### Host it where your app runs

A Chumbo app is a web-standard fetch handler. The Supabase Edge Function is
the default home, not a requirement: your Supabase project stays authoritative
for auth and data wherever the handler runs.

```sh
npx chumbo setup --target next   # App Router route handler in your Next.js app
npx chumbo setup --target node   # standalone server for Cloud Run, Fly, Railway
```

`--target next` generates a colocated `app/mcp/` scaffold whose route handler
serves `/mcp` and its OAuth discovery suffixes alongside the rest of your
application. `--target node` generates a server entry that listens on `PORT`
through `chumbo/node`. Both share the same `capabilities.ts` seam, access
modes, and result contracts as the Edge Function path, and
`npx chumbo doctor --url <MCP_URL>` verifies any of them.

[Host targets](./docs/reference/host-targets) covers environment configuration,
deployment verification, and when to prefer a proxy to the Edge Function
instead.

<img src="https://raw.githubusercontent.com/elsheppo/chumbo/main/docs/assets/readme/chapter-03-stay-in-control.png" alt="" width="100%">

## What stays in your hands

- **Supabase-native authority.** Auth, RLS, Postgres, Storage, and Edge
  Functions remain authoritative.
- **Request isolation and compiled stateless surfaces.** Every request receives
  an isolated normalized principal and Supabase client – caller identity never
  lives in shared mutable module state. On stateless endpoints, Chumbo compiles
  and caches capability surfaces per `(profile, scopes)` slice while isolating
  per-request caller context through `AsyncLocalStorage` (automatically falling
  back to per-request registration when `register` reads request-varying context,
  with `protocol.surfaceCache: "per-request"` as an explicit opt-out). Stateless
  endpoints default to compact `application/json` responses when clients accept
  JSON, return `404 Not Found` (and `204` on CORS preflight) on
  `/.well-known/oauth-*` probes when OAuth is unconfigured, and emit
  `Server-Timing: chumbo;dur=<ms>` metrics.
- **Deliberate authentication.** Supabase users receive an RLS-aware client.
  Application keys retain their application-owned subject and scopes.
- **Rotation-safe verification.** Supabase-token OAuth and bearer requests use
  Supabase's public JWKS. Remote JWKS configuration is cached briefly per
  runtime to avoid adding a key-network round trip to every MCP request while
  still observing signing-key rotation quickly. An application-owned OAuth
  verifier handles its issuer's token validity and revocation.
- **Protocol-native capabilities.** Tools, Resources, prompts, instructions,
  and multi-round-trip flows use the official MCP SDK surface.
- **Deployable defaults.** Setup is previewable, resumable, conflict-aware, and
  usable non-interactively by agents and CI. `doctor` verifies the real remote
  MCP boundary.
- **No required Chumbo service.** The runtime deploys into an ordinary Supabase
  project. Public mode's default guardrail is Postgres-backed.

The boundary stays simple:

```text
MCP client
    ↓
Supabase Edge Function
    ↓
fresh request-scoped identity and mode-appropriate Supabase client
    ↓
your capabilities, application checks, grants, and RLS policies
```

### Choose the result for its consumer

| Helper                            | Use it for                                                                 |
| --------------------------------- | -------------------------------------------------------------------------- |
| `textResult(text)`                | Purpose-written output for agents and people                               |
| `structuredResult(value)`         | Typed clients or UI consumers; declare the matching tool `outputSchema`    |
| `renderResult(value, render)`     | A deliberate text and structured-data hybrid                               |
| `guidedResult(options)`           | Dual-lane result with bounded `next` / `warnings` operational guidance     |
| `resourceResult(text, link)`      | A concise reading card whose full body is served through MCP Resources     |
| `fromSupabaseError(error, map?)`  | Domain-explicit recovery from PostgREST/Auth errors (plus dev `42501` aid) |
| `errorResult(message, nextStep?)` | A failure that tells the agent how to recover                              |
| `appendResultText(result, text)`  | Optional model-facing guidance after a successful authored result          |
| `prependResultText(result, text)` | Optional model-facing context before a successful authored result          |

Shape each result around the consumer's next reasoning or interaction step.
Preserve useful identifiers, omit internal fields, and use Resources or
pagination for large payloads.

Successful results can carry an optional follow-up without rebuilding their
structured data or metadata:

```ts
return appendResultText(
  structuredResult({ draftId: draft.id }),
  "Optional follow-up: call review_draft with this draftId when you want to review it.",
);
```

For cross-cutting guidance, `resultMiddleware` may return bounded `prepend` or
`append` content for successful tools. Every middleware receives the same
read-only authored-result snapshot, and a middleware failure leaves that
result unchanged and reaches `onError` with `phase: "results"`.

This guidance is ordinary model-facing tool-result content. It is not a system
message and cannot require the client to call another tool.

The [capability and result showcase](./docs/patterns/model-facing-results)
keeps tools, Resources, prompts, elicitation, and all result patterns
executable without loading them into the generated starter.

<img src="https://raw.githubusercontent.com/elsheppo/chumbo/main/docs/assets/readme/chapter-04-go-deeper.png" alt="" width="100%">

## Observe capability execution

Add `onEvent` when your application needs audit, usage, or operational data.
Chumbo emits versioned `capability.started` and `capability.finished` events for
invoked tools, Resources, and prompts. Each event contains the request trace,
server and capability identity, normalized principal and authentication,
timestamp, and terminal outcome. Arguments, results, credentials, and thrown
exception text are excluded by construction.

```ts
const app = createSupabaseMcp({
  // server, resourceUrl, auth, and register...
  onEvent(event) {
    return applicationEvents.write(event);
  },
  onError({ phase, error, traceId }) {
    applicationLogger.error({ phase, error, traceId });
  },
});
```

The sink is optional and application-owned. Chumbo observes a returned promise
for failure but does not await it, so a slow or unavailable sink never changes
the MCP response. Use the deployment platform's background-work primitive when
delivery must continue after the response. Sink failures reach `onError` with
`phase: "events"` and never recursively produce another event.

### Capture the advertised tool surface

Add `onSurface` when your application needs durable evidence of the tool
catalog an authenticated client can actually discover:

```ts
const app = createSupabaseMcp({
  // server, resourceUrl, auth, and register...
  onSurface(proof) {
    return applicationSurfaceProofs.write(proof);
  },
});
```

Chumbo calls the sink only after a complete successful `tools/list`. The
versioned proof contains normalized tool names, descriptions, supported
annotations, input and output schemas, truthful server/runtime/auth metadata,
the requested protocol version when available, and a stable SHA-256 content
digest. Tools disabled for the current request are
absent, so protected callers can prove different effective surfaces without
exporting the caller, scopes, credentials, headers, arguments, results,
prompts, errors, cursors, or arbitrary `_meta`.

The callback is optional and application-owned. Its returned promise is
observed but not awaited, and failures reach `onError` with `phase: "surface"`
without changing discovery. When `onSurface` is absent, the runtime performs no
request cloning, response inspection, hashing, delivery, account, or network
work for surface proofs.

### Correlate an application run

Some products need several tool calls to belong to one application-defined run
or work order. Configure `createRunCorrelation` only for that advanced case:

```ts
import { createRunCorrelation, createSupabaseMcp, textResult } from "chumbo";
import { z } from "zod";

const runs = createRunCorrelation({
  currentKey: {
    version: "2026-08",
    secret: Deno.env.get("CHUMBO_RUN_HMAC_KEY")!,
  },
  scope(ctx) {
    return {
      installation: "my-supabase-project",
      surface: "primary-mcp",
      partition: ctx.subject ?? "public",
    };
  },
});

const app = createSupabaseMcp({
  // server, resourceUrl, auth...
  runCorrelation: runs,
  register(server, ctx) {
    server.registerTool(
      "draft_post",
      {
        inputSchema: z.object({
          run_id: z.string().optional(),
          idea: z.string(),
        }),
      },
      async (args, mcpCtx) => {
        const run = await runs.resolve(ctx, {
          serverContext: mcpCtx,
          toolArguments: args,
        });
        return textResult(run ? `Drafted in ${run.id}.` : "Drafted.");
      },
    );
  },
});
```

A builder-authored begin tool can call `runs.mint(ctx)` and return its opaque
`handle` (minting during a tool's first call is also reflected on that call's
`capability.finished` event). Generic MCP clients pass that handle through
`run_id` only on the tools that deliberately expose the field, or you can enable
`sessionHeader: true` to issue and verify an HMAC-signed `Mcp-Session-Id`
header automatically on MCP sessions. Set `onInvalidHandle: "ignore"` when
expired or malformed handles should degrade to `run: null` (with `runRejected`
recorded on `capability.finished`) instead of stopping before application code.

### Self-hosted Insights (`chumbo/insights`)

Run `npx chumbo setup --insights` to scaffold the `chumbo-telemetry@2` Postgres
migration, wire `createTelemetrySink` from `"chumbo/insights"`, and generate a
standalone Supabase Auth dashboard (`insights/index.html`) inside your own
project. Prompts, arguments, and results are never stored; when you also pair
with Chumbo Cloud, `chumbo cloud setup` composes both sinks via
`composeEventSinks(...)`.

When configured, lifecycle events use schema v2 and contain the same bounded
opaque run fact or `run: null`. Without `runCorrelation`, Chumbo continues to
emit lifecycle v1 exactly as before. A run handle is correlation, not
authorization or execution. Auth, scopes, grants, RLS, and your application's
data-plane checks remain authoritative.

### Connect to Chumbo Cloud (optional)

When you pair a project with [Chumbo Cloud](https://chumbo.dev/cloud/) for
hosted payload-free analytics, run timelines, surface inspection, or branded
CLI workflows, finish wiring from your repository with:

```sh
npx chumbo cloud setup
npx chumbo cloud setup --deploy --yes
```

The CLI displays a short PKCE-bound pairing code for browser approval without
copying a browser session or Supabase credential to your terminal, previews the
exact analytics-hook addition (`--plan` / `--json` supported for agents), and
composes cleanly alongside self-hosted Insights.

### Opt into small durable state

Most Chumbo servers should remain stateless. An authenticated capability that
genuinely needs request-to-request coordination can explicitly generate one
allowlisted namespace:

```sh
npx chumbo setup \
  --auth oauth \
  --state-namespace file-ide.observations
```

This adds one opt-in migration and state configuration. Apply the migration and
set a unique deployment secret of at least 32 random bytes:

```sh
supabase db push
supabase secrets set \
  CHUMBO_STATE_HMAC_KEY="replace-with-at-least-32-random-bytes"
```

Capability code then receives only `get`, revision-checked `put`, and
revision-checked `delete`:

```ts
const receipt = await ctx.state?.get(
  "file-ide.observations",
  `project:${projectId}:document:${documentId}`,
);
```

The runtime derives an opaque partition from the exact credential with a
deployment-secret HMAC and keeps its service-role state client
closure-confined. Public mode never receives state. Same-project storage is the
default. Advanced compositions can set `state.supabase.env` to keep receipts in
a separate Supabase project without moving authentication or `ctx.supabase`
there.

State CAS protects coordination records, not application rows. Use immutable,
scoped resource IDs, keep the capability's total keyspace bounded, and retain
RLS or an atomic application-level version precondition for real mutations.

See [Observation before action](./docs/patterns/observation-before-action) for
the complete executable read-before-edit pattern, safe cross-database ordering,
credential-rotation behavior, and split-project runbook. This is coordination
storage, not a resident actor or Durable Object runtime.

### Package exports and CLI workflows

Chumbo keeps Edge Function runtimes lightweight by separating server, client, testing, and CLI surfaces into explicit subpaths:

- `chumbo` – server runtime (`createSupabaseMcp`), result and guidance contracts (`guidedResult`, `fromSupabaseError`, `collectionResult`, `defineCursor`, `registerCollection`), capability profiles (`defineProfiles`, `withProfile`, `projectInputFields`, `scopedGuidance`), stateful coordination (`observeResource`, `requireObserved`, `mintPreview`, `consumePreview`, `registerUseWorkspace`), and MCP Apps (`defineMcpApp`, `registerMcpApp`).
- `chumbo/middleware` – `@supabase/middleware` pipeline entries (`withChumbo`, `chumboMcpHandler`, `withMcpCors`, `withMcpTransportArmor`) for composing Chumbo onto an official `@supabase/server` MCP function.
- `chumbo/testing` – in-process multi-persona test client (`createMcpTestClient`, `createTestAuthHarness`, `lintUnmountedToolReferences`, `assertRlsIsolation`, `estimateCatalogTokens`, `diffSurfaceSnapshots`).
- `chumbo/app` – browser MCP App workspace helpers (`createAppWorkspace`, `readAppPresentation`, `applyAppPresentation`, `callAppTool`, `createAppMutation`).
- `chumbo/connect` – zero-dependency, auth-mode-aware connection descriptors (`describeAgentConnections`, `renderConnectMarkdown`) for Claude, ChatGPT, Claude Code, Cursor, and project CLIs.
- `chumbo/cli-host` & `chumbo/cli-package` – project-branded CLI runtime (OAuth PKCE keychain, headless `<BINARY>_TOKEN` / `--token-stdin`, HMAC-partitioned discovery cache, `<binary> skill`, `<binary> completions`) and manifest-backed safe-update package planning.
- `chumbo/insights` – payload-free self-hosted telemetry sinks (`createTelemetrySink`, `composeEventSinks`, `buildRunTimeline`, `createSupabaseInsightsAdapter`).
- `chumbo/node` – standalone Node HTTP server adapter (`toNodeHandler`, `serve`) with automatic Brotli/Gzip wire compression (`>= 1024` bytes, configurable via `compression`), single-buffer writes, and progressive SSE streaming.

Local developer CLI commands support `--plan`, `--yes`, and `--json` for non-interactive automation:

```sh
npx chumbo try <tool> --as user-a,user-b     # Compare local multi-persona RLS results
npx chumbo surface snapshot --yes            # Lock mcp-surface.lock.json for CI diffing
npx chumbo surface diff                      # Detect breaking, authority-widening, or token regressions
npx chumbo app add <name> && npx chumbo app build
npx chumbo cli init --bin <name> --plan      # Preview a project-owned branded CLI package
npx chumbo test scaffold --from-run <file>   # Generate a contract test from a run timeline
```

### Advanced patterns

The ordinary path remains one Edge Function with builder-authored capabilities.
The same library also supports more demanding applications without changing
that starting point:

- [Many MCPs from one function](./docs/patterns/many-mcps-one-function)
- [Authenticated tools with RLS](./docs/patterns/authenticated-tools)
- [Observation before action](./docs/patterns/observation-before-action)
- [Different capability surfaces](./docs/patterns/privileged-capabilities)
- [Interactive MCP Apps on Supabase](./docs/patterns/mcp-apps-on-supabase)
- [Self-hosted Insights](./docs/patterns/self-hosted-insights)
- [Clean client-facing URLs](./docs/reference/clean-urls)
- Project-local capability guidance with `npx chumbo skill install`

These are composition patterns, not additional frameworks or required product
architecture.

### Reference project and public docs MCP

This repository includes an open-source Supabase reference project whose
patterns run through the real MCP transport against local Postgres across
two-user RLS isolation, explicit result contracts, row-defined MCP surfaces,
composed user and application identities, and interactive MCP Apps.

Chumbo's public Streamable HTTP documentation and skill MCP is available at:

```text
https://chumbo.dev/mcp
```

Connect any MCP client (`claude mcp add --transport http chumbo-docs https://chumbo.dev/mcp`)
to search Chumbo's 26 engineering guides, fetch complete Markdown recipes, or
read the version-matched `SKILL.md` and API reference.

To rebuild the reference project from a clean clone:

```sh
pnpm install --frozen-lockfile
pnpm reference:check
```

## Bounded list and search responses

`collectionInputSchema`, `collectionOutputSchema`, `collectionResult`,
`defineCursor`, and `registerCollection` make compact, navigable pages easy to
implement while you keep control of queries, authorization, and response
meaning.

The `list_tasks` capability above demonstrates the default text contract.
Defaults are 20 records per page, at most 100, and 16 KiB for the complete
serialized result. Fetch one extra record (`limit + 1`) to detect continuation.
The helper bounds the returned prefix by count and bytes and includes an exact
next call from the last returned cursor. Bind active filters into composite
keyset cursors with `defineCursor` so filter drift fails closed instead of
silently scrambling pages. A first item that cannot fit returns an explicit
recoverable error; add `onOversizedItem` to point to your detail tool or
Resource.

Text is the default and requires a deliberate renderer. For typed clients use
`mode: "structured"` with `collectionOutputSchema(taskSummary)`; for both
consumers use `mode: "hybrid"` plus that output schema. Both lanes describe the
same page, and additive result middleware respects the complete collection
budget.

Each page uses the current caller's authority; a cursor never grants access or
promises a snapshot. The shipped
[result-design guide](./skills/chumbo/references/results.md) covers filters,
live-data consistency, details, mutation receipts, and recovery.

## Documentation

- [API and CLI reference (`chumbo.dev/docs`)](https://chumbo.dev/docs/)
- [Engineering guides and recipes (`chumbo.dev/recipes`)](https://chumbo.dev/recipes/)
- [Agent overview (`chumbo.dev/llms.txt`)](https://chumbo.dev/llms.txt)
- [Five-step getting started guide](./docs/reference/getting-started)
- [Choose an access mode](./docs/reference/auth-modes)
- [Connect an MCP client](./docs/reference/connect-clients)
- [Host targets (Edge Functions, Next.js, Node)](./docs/reference/host-targets)
- [Give an MCP a clean product URL](./docs/reference/clean-urls)
- [Runnable patterns](./docs/patterns)
- [Examples](./examples)
- [Architecture and protocol contract](./SPEC.md)
- [Roadmap](./ROADMAP.md)
- [Changelog](./CHANGELOG.md)
- [Security policy](./SECURITY.md)

For automation, use `npx chumbo setup --plan --json` to inspect changes and
`--yes --json` to apply them without prompts. Run `npx chumbo --help` for the
complete command reference.

## Development

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm format:check
pnpm reference:check
npm pack --dry-run
```

Released under the [MIT License](./LICENSE).
