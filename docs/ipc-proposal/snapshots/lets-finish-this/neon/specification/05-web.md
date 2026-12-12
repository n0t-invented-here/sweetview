# 05 — Web Transports, HTTP Discovery, and Web Hosting (`@mrowr/ipc.web`)

**Package:** `@mrowr/ipc.web`  
**Authoritative TypeScript declarations:** [`web.d.ts`](./web.d.ts)  
**Dependencies:** `@mrowr/ipc` (and optionally `@mrowr/ipc.resources` for Range file serving). Zero mandatory `bun-types` or browser DOM element dependencies.

This document defines `@mrowr/ipc.web`'s client transports (`httpTransport`, `sseTransport`, `webSocketTransport`), HTTP discovery (`webTransports`), portable web hosting (`createWebHost` + `WebHost` + structural `bunOptions()`), and all standardized HTTP / SSE / WebSocket wire profiles for cross-language interoperability.

---

## 1. Client Transports & Deferred HTTP Discovery

### 1.1 Explicit Web Transports

- **`httpTransport({ baseUrl, services?, calls?, streams?, clientId?, authentication? })`:**
  - `calls` defaults to `true`; `streams` defaults to `false` (plain HTTP JSON-only by default — zero streaming decoders or persistent connections).
  - Advertises `capabilities: { calls: Boolean(calls), signals: false, streams: Boolean(streams) }`.
  - When `services` is omitted (`services === null`), reports optimistic kind-level availability per `02-client-api-and-routing.md` §4.3.
- **`sseTransport({ baseUrl, services?, multiplex?, reconnect?, clientId?, authentication? })`:**
  - `multiplex` defaults to `true` (1 shared `GET /events` stream + `POST /subscribe`, `/cancel`, `/frame-close`); `multiplex: false` uses Pure-GET `GET /events/<operation>` (zero `POST` endpoints).
  - `reconnect` defaults to `true`.
  - Advertises `capabilities: { calls: false, signals: true, streams: false }`.
- **`webSocketTransport(url, { capabilities?, reconnect?, clientId?, authentication? })`:**
  - Speaks the 11-frame JSON Pipe protocol (`04-pipe-protocol.md`) over WebSocket (`ws://` or `wss://`).
  - `reconnect` defaults to `true`.

**Complete examples (with imports):**

```ts
// Plain HTTP JSON-only client (zero discovery, zero persistent connections)
import { call, createIpc, defineService } from "@mrowr/ipc";
import { httpTransport } from "@mrowr/ipc.web";

const Notes = defineService("notes", {
  get: call<{ id: string }, { id: string; title: string }>(),
});

export const ipc = createIpc({
  transports: httpTransport({ baseUrl: "/ipc" }),
});

export async function loadNote(id: string) {
  return ipc.use(Notes).get({ id });
}
```

```ts
// Explicit HTTP + SSE split client (shared logical clientId automatically)
import { call, createIpc, defineService, signal } from "@mrowr/ipc";
import { httpTransport, sseTransport } from "@mrowr/ipc.web";

const Notes = defineService("notes", {
  get: call<{ id: string }, { id: string; title: string }>(),
  changed: signal<{ id: string }, { id: string; title: string }>(),
});

export const ipc = createIpc({
  transports: [
    httpTransport({ baseUrl: "/ipc" }),
    sseTransport({ baseUrl: "/ipc" }),
  ],
});

export async function watchNote(id: string, render: (title: string) => void) {
  const notes = ipc.use(Notes);
  const sub = notes.on.changed({ id }, (note) => render(note.title));
  await sub.ready;
  render((await notes.get({ id })).title);
  return sub;
}
```

### 1.2 Deferred HTTP Discovery (`webTransports`)

`webTransports({ url, authentication?, reconnect? })` returns a core `TransportDiscovery` function (`02-client-api-and-routing.md` §4.1):

```ts
import { call, createIpc, defineService } from "@mrowr/ipc";
import { webTransports } from "@mrowr/ipc.web";

const Notes = defineService("notes", {
  get: call<{ id: string }, { id: string; title: string }>(),
});

export const ipc = createIpc({
  transports: webTransports({ url: "/ipc" }),
});

export async function loadNote(id: string) {
  return ipc.use(Notes).get({ id });
}
```

**Normative `webTransports` behavior:**
1. Resolves `effectiveAuthentication = options.authentication ?? discoveryOptions.authentication` and `effectiveReconnect = options.reconnect ?? discoveryOptions.reconnect`.
2. Issues `GET <base>` with `Accept: application/json`, `signal: discoveryOptions.signal`, and `await effectiveAuthentication?.()` headers (Route 1 below).
3. Validates `version === 1` (else rejects with `IpcError("VERSION", ..., { outcome: "rejected" })`).
4. Builds the resulting `readonly TransportEntry[]` array:
   - If discovery field `webSocket` is present: returns `[webSocketTransport(resolveWebSocketUrl(url, webSocket), { authentication: effectiveAuthentication, reconnect: effectiveReconnect })]`.
   - Else builds an array of **real, distinct transports** (NEVER a fake composite wrapper):
     - If `http === true || streams === true`: push `httpTransport({ baseUrl: base, calls: Boolean(http), streams: Boolean(streams), authentication: effectiveAuthentication, services })`.
     - If `sse` is present: push `sseTransport({ baseUrl: base, multiplex: Boolean(http), authentication: effectiveAuthentication, services, reconnect: effectiveReconnect })`.
   - If zero usable facilities were advertised, rejects with `IpcError("DISCONNECTED", ..., { outcome: "not-sent" })`.
5. Executes at most once per `createIpc` initialization; individual resulting transports manage their own reconnections without re-running `webTransports`.

---

## 2. Web Hosting (`createWebHost`, `WebHost`, and `web.bunOptions()`)

`createWebHost(backend, options?)` creates a `WebHost` instance owning `base`, `match(request)`, `fetch(request)`, `attach(pipe, request)`, and `bunOptions(options?)` — without mutating `backend` or adding `web()` onto core `Backend`.

```ts
// server/main.ts
import { call, createBackend, defineService, implement } from "@mrowr/ipc";
import { createResources } from "@mrowr/ipc.resources";
import { createWebHost } from "@mrowr/ipc.web";

const Notes = defineService("notes", {
  get: call<{ id: string }, { id: string; title: string; attachmentUrl: string }>(),
});

const resources = createResources({ baseUrl: "/ipc/file" });

const notesService = implement(Notes, () => ({
  get({ id }, context) {
    return {
      id,
      title: `Note for ${String(context.userId ?? "guest")}`,
      attachmentUrl: resources.fileUrl(`/data/notes/${id}.pdf`),
    };
  },
}));

const backend = createBackend([notesService]);

const web = createWebHost(backend, {
  base: "/ipc",
  http: true,
  streams: true,
  sse: true,
  webSocket: true,
  resources,
  context: async ({ request, authentication }) => ({
    userId: authentication.authorization ? "authenticated-user" : request.headers.get("x-demo-user") ?? "guest",
  }),
});

export const server = Bun.serve({
  port: 3000,
  ...web.bunOptions(),
});
```

### 2.1 Core Backend Integration & Web Request Context

1. **Dispatch boundary (`backend.dispatcher` & `backend.attach`):**
   - `POST /call/<operation>` dispatches directly through `backend.dispatcher.call(...)` — zero persistent socket emulation and zero `backend.clients()` presence entries.
   - `POST /stream/<operation>` dispatches directly through `backend.dispatcher.stream(...)` so pre-stream failures return structured JSON errors (`4xx`/`5xx`) before committing `200 application/x-ndjson`.
   - Multiplexed SSE (`GET /events`) and Pure-GET SSE (`GET /events/<operation>`) open real attachments via `backend.dispatcher.openAttachment(...)` and dispatch subscriptions through `attachment.subscribe(...)` / `cancel(...)` / `closeFrame(...)` / `close()`.
   - WebSocket upgrades (`web.attach(pipe, request)`) attach via `backend.attach(pipe, { transport: "websocket", only, authentication, context })`.
2. **Web request admission & `WebHostOptions.context`:**
   - When `WebHostOptions.context({ request, authentication, client })` is provided, `createWebHost` MUST invoke it BEFORE dispatching HTTP calls, HTTP streams, SSE connections, or WebSocket upgrades.
   - If `WebHostOptions.context` throws (for example, `IpcError("UNAUTHENTICATED", ...)`), the request/upgrade MUST be refused immediately before touching `backend`.
   - Properties returned by `WebHostOptions.context` are passed as `context` into `backend.dispatcher.*` / `backend.attach(...)` and merged into `HandlerContext` (`03-backend-api.md` §5) so handlers access application-level request attributes (e.g., `context.userId`) without exposing Fetch `Request` in core `@mrowr/ipc`.
3. **Coexisting with existing HTTP servers & frameworks:**
   - `web.base` is the normalized prefix with any trailing `/` stripped (default `"/ipc"`).
   - `web.match(request)` MUST return `true` iff `pathname === base || pathname.startsWith(base + "/")` OR (`options.resources?.match(request) === true`).
   - Any Fetch-compatible framework (Node HTTP adapter, Hono, Cloudflare Workers, Deno, custom `Bun.serve`) can test `if (web.match(request)) return web.fetch(request)` alongside unrelated routes.
4. **`web.bunOptions({ fallback? })`:**
   - Returns structural `BunServeOptions` (`fetch` + `websocket` handlers) requiring ZERO `bun-types` dependency in `@mrowr/ipc.web`.
   - For WebSocket upgrade requests matching `GET <base>/websocket`: enforces `origins` guard BEFORE calling `server.upgrade(request, { data })`; rejects disallowed origins with `403 FORBIDDEN`.
   - For SSE and NDJSON streaming responses: calls `server.timeout?.(request, 0)` to disable Bun's idle timeout.
   - For WebSocket backpressure (`socket.send() === -1`): buffers and wakes **ALL** paused streams on that socket when `websocket.drain(socket)` fires.
   - For unmatched routes: calls `fallback(request, server)` if provided, otherwise returns `404 Not Found`.

---

## 3. Origin Guard, CORS, Correlation, and Authentication Headers

### 3.1 Origin Guard and CORS

1. On `OPTIONS` matching `base` (or `resources`), respond `204 No Content` with applicable CORS headers.
2. When an inbound request (including WebSocket upgrades passed to `web.attach(pipe, request)`) carries an `Origin` header:
   - Permitted iff `Origin === new URL(request.url).origin` OR `Origin` is listed in `options.origins`.
   - Otherwise respond `403 Forbidden` with `{ error: { code: "FORBIDDEN", message: "Origin not allowed", outcome: "rejected" } }` (and refuse upgrade).
3. When `Origin` matches an entry in `options.origins`, set:
   - `Access-Control-Allow-Origin: <origin>`
   - `Access-Control-Allow-Headers: content-type, authorization, x-ipc-client-id, x-ipc-connection-id, x-ipc-frame, x-ipc-frame-document-id`
   - `Access-Control-Allow-Methods: GET, POST, OPTIONS`
   - `Vary: Origin`

### 3.2 Correlation and Authentication Headers

| Concept | Pipe / Discovery JSON | HTTP Header / Query / Route |
|---|---|---|
| Operation identifier | `operation` | Path segment `/call/<operation>`, `/stream/<operation>`, `/events/<operation>` |
| Logical client identity | `clientId` (`ServerHelloFrame.client.id`) | `x-ipc-client-id`, query `?clientId=<id>` |
| Physical SSE connection identity | `ServerHelloFrame.connectionId` | `x-ipc-connection-id` |
| Relayed iframe name | `frame` | `x-ipc-frame` |
| Relayed iframe document identity | `frameDocumentId` | `x-ipc-frame-document-id` |
| Credentials | `authentication` | Standard HTTP headers `authorization`, `cookie` |
| WebSocket endpoint | Discovery field `webSocket` | Endpoint `<base>/websocket` |

- **`x-ipc-client-id`:** Logical root `clientId` matching `?clientId=<id>` on `GET /events`, `GET /events/<operation>`, and `GET /websocket`. Correlation only — NEVER authentication.
- **`x-ipc-connection-id`:** Physical multiplexed SSE connection identifier returned in `ServerHelloFrame.connectionId` from `GET <base>/events`. REQUIRED on `POST <base>/subscribe`, `POST <base>/cancel`, and `POST <base>/frame-close` so delayed control POSTs from a closed/replaced SSE stream can NEVER affect its replacement.
- **`x-ipc-frame` & `x-ipc-frame-document-id`:** Stable frame name and unique per-document ID stamped by a parent relay (`02-client-api-and-routing.md` §5, `06-browser.md`) on HTTP calls, NDJSON streams, Pure-GET SSE requests, and multiplexed SSE control POSTs. Backend constructs the relayed logical client ID as `${rootId}:${frame}:${frameDocumentId}` (or `${rootId}:${frame}` only if `frameDocumentId` is omitted by a non-reloading custom peer) with `client.frame = frame`.
- **`authorization` & `cookie`:** Standard HTTP headers extracted as lowercase keys into `authentication`. On WebSocket `hello`, `{ ...upgradeAuthentication, ...(hello.authentication ?? {}) }` is passed so browser WebSockets can supply Bearer tokens via `hello.authentication`.

---

## 4. The Standardized Web Routes

Every `<operation>` path segment MUST be encoded with `encodeURIComponent(operation)` and decoded with `decodeURIComponent`.

### Route 1 — Discovery (`GET <base>`)
- **Optional for explicit clients:** Clients using explicit `transports` (e.g., standalone HTTP JSON, standalone WebSocket, or Pure-GET SSE) MUST NOT require this route to exist.
- **Response (`200 OK`, `Cache-Control: no-store`):**
  ```json
  {
    "version": 1,
    "services": { "notes": { "get": "call", "changed": "signal", "export": "stream" } },
    "http": true,
    "streams": false,
    "sse": "/ipc/events",
    "webSocket": "/ipc/websocket"
  }
  ```
  - `version`: number — MUST be `1`.
  - `http`: boolean — `true` iff Route 2 (`POST <base>/call/<operation>`) is enabled.
  - `streams`: boolean — `true` iff Route 3 (`POST <base>/stream/<operation>`) is enabled (default `false`; if omitted by a server, clients MUST treat it as `false`).
  - `sse`: string path (`${base}/events`) present ONLY when SSE is enabled.
  - `webSocket`: string path (`${base}/websocket`) present ONLY when `WebHostOptions.webSocket !== false`.
  - A server MUST advertise ONLY the facilities it actually enables and serves (filtered by `only` when configured).

### Route 2 — HTTP JSON Call (`POST <base>/call/<operation>`) — *HTTP JSON-Only Profile*
- **Enabled when:** `http !== false` (default `true`).
- Requires **zero** persistent connections, **zero** streaming decoders, **zero** SSE/WebSocket/NDJSON support.
- **Request:** `POST <base>/call/<encodeURIComponent(operation)>`, optional `x-ipc-client-id`, optional `x-ipc-frame` + `x-ipc-frame-document-id`, body = UTF-8 JSON input or 0-byte empty body (`undefined`). Server MUST accept a 0-byte body regardless of `Content-Type`; malformed non-empty JSON MUST return `400 Bad Request` (`BAD_INPUT`/`rejected`).
- **Response:**
  - `result === undefined`: `204 No Content`, empty body.
  - Defined `result` (including `null`): `200 OK`, `Content-Type: application/json`, body = JSON.
  - Failure: status from `01` §4.3 (unknown custom code: `500` if `outcome === "unknown"`, else `400`), JSON body `{ error: WireError }` (with required `outcome`).

### Route 3 — HTTP NDJSON Stream (`POST <base>/stream/<operation>`) — *HTTP NDJSON Profile*
- **Enabled when:** `streams === true` (default `false`; independently configurable from `http`).
- **Request:** Same headers & body rules as Route 2 (including `400 BAD_INPUT` on malformed JSON).
- **Pre-stream refusal** (`only` allowlist, unknown operation, `context()`, input schema `BAD_INPUT`): JSON error response (`4xx/5xx`, `{ error }`) before starting stream.
- **Streaming response (`200 OK`):**
  - Headers: `Content-Type: application/x-ndjson; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Idle timeout MUST be disabled.
  - Server MUST pull from the generator lazily via response stream backpressure (`pull()`).
  - Lines (`\n`-delimited JSON): `{"type":"item","value":...}\n` (omitting `value` when `undefined`), then MUST terminate with `{"type":"end"}\n` or `{"type":"error","error":...}\n`.
  - Premature EOF without `{"type":"end"}` MUST fail the client iterator with `DISCONNECTED`/`unknown` (`04-pipe-protocol.md` §3.2).
  - Cancelling one stream response MUST abort its backend generator without affecting other requests or subscriptions.

### Route 4a — Multiplexed SSE (`GET <base>/events` + `POST /subscribe`, `/cancel`, `/frame-close`) — *Multiplexed SSE Profile*
- **Enabled when:** `sse !== false` and `http !== false` (or control POSTs enabled).
- **`GET <base>/events?clientId=<id>`:**
  - Runs `WebHostOptions.context()` (if set) and opens a `BackendAttachment` via `backend.dispatcher.openAttachment(...)` BEFORE opening the stream.
  - Assigns a fresh, unique, opaque connection identifier `connectionId` (e.g., CSPRNG UUID). If a previous multiplexed SSE channel exists for the same `clientId`, tears down ONLY that prior SSE channel's attachment (NEVER touching an unrelated WebSocket attachment for the same `clientId`).
  - Headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Idle timeout disabled.
  - Emits `data: {"type":"hello","version":1,"client":...,"services":...,"connectionId":"<connectionId>"}\n\n`, then `: ping\n\n` keepalives (default `ssePingMs = 15000`, ignored by clients), and `data: <WireFrame>\n\n` for `ok`, `item`, `end`, `error` (carrying `frame?`, `frameDocumentId?`).
- **`POST <base>/subscribe`, `POST <base>/cancel`, `POST <base>/frame-close`:**
  - MUST include BOTH `x-ipc-client-id` AND `x-ipc-connection-id`.
  - Server MUST verify that an active multiplexed SSE channel exists for `x-ipc-client-id` **AND** that `x-ipc-connection-id` matches that channel's exact current `connectionId`. If missing, unknown, or stale (belonging to a closed/replaced SSE connection), the server MUST reject with **`410 Gone`** (`{ error: { code: "DISCONNECTED", message: ..., outcome: "unknown" } }`) and MUST NOT mutate the replacement SSE channel.
  - Optional `x-ipc-frame` + `x-ipc-frame-document-id` identify the relayed iframe document peer `${rootId}:${frame}:${frameDocumentId}` with `client.frame = frame`.
  - `POST /subscribe` `{ id, operation, topic? }`: runs staged `startSubscription` (`03-backend-api.md` §4) keyed by `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`, writing `ok` → staged `item`s (→ `end`) or `error` (carrying `frame?`, `frameDocumentId?`) onto the matching SSE channel; responds `204` on registration or `{ error }` (`4xx/5xx`) on registration failure.
  - `POST /cancel` `{ id }`: tears down subscription `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` on the matching SSE channel, returns `204`.
  - `POST /frame-close` `{ frame, frameDocumentId? }`: tears down ONLY the peer matching `(frame, frameDocumentId)` (or `frame` if `frameDocumentId` omitted) on the matching SSE channel, returns `204`.

### Route 4b — Pure-GET SSE (`GET <base>/events/<operation>?clientId=<id>&topic=<json>`) — *Pure-GET SSE Profile*
- **Enabled when:** `sse !== false`. Requires **zero** `POST` routes.
- Supports optional `x-ipc-frame` and `x-ipc-frame-document-id` headers when a parent relay forwards a Pure-GET SSE subscription (deriving `{ id: "${rootId}:${frame}:${frameDocumentId}", transport: "http", frame }`).
- Malformed `?topic=` JSON MUST return `400 Bad Request` (`BAD_INPUT`/`rejected`).
- Authenticates via `WebHostOptions.context()` and `backend.dispatcher.openAttachment(...)` BEFORE opening the stream.
- Registers `request.signal` abort cleanup BEFORE awaiting `attachment.subscribe(...)`.
- Opens `text/event-stream` (`Cache-Control: no-cache`, `X-Accel-Buffering: no`), emits `hello`, then executes staged `startSubscription` (wire `id = 1`), emitting `ok` → staged `item`s → live `item`s → terminal `end` or `error` (closing stream and attachment on `end`/`error`).
- Each GET stream is an independent physical attachment; closing one leaves sibling GET subscriptions intact. Closing the client MUST abort every active GET stream.

### Route 5 — WebSocket (`GET <base>/websocket?clientId=<id>`) — *WebSocket Profile*
- **Enabled when:** `WebHostOptions.webSocket !== false` (default `true`).
- Upgrades to the 11-frame Pipe protocol (`04-pipe-protocol.md`). Works standalone with `{ http: false, streams: false, sse: false, webSocket: true }` (zero HTTP RPC endpoints).
- Host upgrades the connection and passes `(pipe, originalUpgradeRequest)` to `web.attach(pipe, request)` (applying `origins`, `only`, and `WebHostOptions.context()` identically to HTTP routes).

### Route 6 — Resource Delegation (`options.resources`)
- When `WebHostOptions.resources` is provided (`@mrowr/ipc.resources`, [`07-resources.md`](./07-resources.md)), `web.match(request)` and `web.fetch(request)` MUST delegate matching requests to `resources.fetch(request)`.

---

## 5. Client SSE Parsing, HTTP Error Revival Precedence, and Web Readiness Rules

### 5.1 Client SSE Reader

Clients MUST read `text/event-stream` via `fetch` + `ReadableStream` (not browser `EventSource`, which omits custom authentication headers and hides HTTP status codes). The reader MUST normalize `\r\n` → `\n`, join consecutive `data:` lines with `\n`, dispatch on blank line, ignore comment lines (`: ...`), and immediately cancel its `ReadableStreamDefaultReader` when the abort signal fires.

### 5.2 HTTP Error Revival Precedence

When `!response.ok`, web clients MUST evaluate the response in this exact order:

1. **Recognizable structured IPC error (checked FIRST):** Attempt to parse the body as JSON. If the parsed JSON is an object whose `error` property is a plain object containing a non-empty string `code` and a string `message`, revive it as an `IpcError` per [`01-data-model-and-contracts.md`](./01-data-model-and-contracts.md) §4.2: preserve `code`, `message`, and optional `data` verbatim; preserve `outcome` iff it is `"rejected"` or `"unknown"`; normalize any missing, invalid, or `"not-sent"` `outcome` to `"unknown"`.
   - *Example:* HTTP `409 Conflict` with body `{"error":{"code":"CONFLICT","message":"Stale revision"}}` MUST revive as `IpcError("CONFLICT", "Stale revision", { outcome: "unknown" })`, preserving `code` and `message`. It MUST NOT fall through to the generic HTTP `4xx` mapping below.
2. **HTTP status-based proxy error mapping (fallback ONLY when Step 1 does not match):** ONLY when the non-2xx body is empty, non-JSON (such as an HTML gateway error page), or does not contain a recognizable `{ error: { code: string, message: string } }` object, map the HTTP status to `IpcError`:
   - `401` → `UNAUTHENTICATED`/`rejected`
   - `403` → `FORBIDDEN`/`rejected`
   - `404` → `UNSUPPORTED`/`rejected`
   - `408`, `504` → `TIMEOUT`/`unknown`
   - `410`, `502`, `503` → `DISCONNECTED`/`unknown`
   - other `4xx` → `BAD_INPUT`/`rejected`
   - other `5xx` → `INTERNAL`/`unknown`
3. **Malformed `2xx` JSON:** If `response.ok` (excluding `204 No Content`) carries malformed JSON, fail with `INTERNAL`/`unknown`.
4. **Fetch network failures:** MUST be wrapped as `IpcError("DISCONNECTED", ..., { outcome: dispatched ? "unknown" : "not-sent" })`, never `"INTERNAL"`.

### 5.3 Per-Transport Web Registration Confirmation Rules (`sub.ready`)

| Transport | Authoritative Confirmation Mechanism | Forbidden Premature Triggers | Reconnection & Race Handling |
|---|---|---|---|
| **WebSocket (`webSocketTransport`)** | Client sends `{ type: "subscribe", id, operation, topic?, frame?, frameDocumentId? }` (monotonic `id` within `(attachmentId, frame ?? "", frameDocumentId ?? "")`). Backend completes staged `startSubscription` and emits `{ type: "ok", id, frame?, frameDocumentId? }` before any `item` or `end`. Client resolves `sub.ready` ONLY on matching `{ type: "ok", id, frame?, frameDocumentId? }` for the active composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`. | Sending `subscribe`, socket `open`, `hello`, or receiving `item`. | Disconnect clears `wireId` and `confirmed`; reconnect allocates a fresh monotonic `id` on the new `attachmentId` and independently awaits `{ type: "ok", id, frame?, frameDocumentId? }`. |
| **Multiplexed SSE (`GET /events` + `POST /subscribe`)** | Client opens `GET /events?clientId=<id>` and receives `hello` carrying unique `connectionId`. Client sends `POST /subscribe` `{ id, operation, topic? }` with `x-ipc-client-id`, `x-ipc-connection-id: <connectionId>` (plus `x-ipc-frame` and `x-ipc-frame-document-id` when relayed). Backend verifies `connectionId`, completes staged `startSubscription`, writes `data: {"type":"ok","id":...,"frame?":...,"frameDocumentId?":...}\n\n` (followed by staged `item`s / `end`) onto that SSE stream, and returns `204`. Client resolves `sub.ready` **ONLY upon receiving `{ type: "ok", id, frame?, frameDocumentId? }` matching the active composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` on that active SSE stream**. | Sending `POST /subscribe`, receiving HTTP `204`, or SSE `hello`. | If `POST /subscribe` fails transiently (network error, `5xx`, or `410` stale channel) for the **current** `connectionId` while the SSE reader has not observed EOF, the client MUST actively retry registration or trigger SSE channel recovery rather than hanging indefinitely. Any `410` or late error belonging to a **superseded** `connectionId` MUST be ignored. Unsubscribing while `POST /subscribe` is in flight MUST send `POST /cancel` (with the same `x-ipc-connection-id` and any `x-ipc-frame`/`x-ipc-frame-document-id`) upon completion so no server subscription leaks. |
| **Pure-GET SSE (`GET /events/<operation>?clientId=<id>&topic=...`)** | Server sends `200 text/event-stream` + `hello`, completes staged `startSubscription` (wire `id = 1`, with optional `x-ipc-frame` and `x-ipc-frame-document-id` when relayed), and writes `data: {"type":"ok","id":1}\n\n` before any staged `item`s / `end` (or `error` and closes). Client resolves `sub.ready` **ONLY on `{ type: "ok", id: 1 }`** matching the current GET `attachmentId`. | HTTP `200` headers or `hello`. | EOF / `5xx` / network error before `ok` keeps `sub.ready` pending across backoff until a fresh GET receives `{ type: "ok", id: 1 }`. HTTP `4xx` or `{ type: "error" }` is terminal. Subsequent reconnects independently await `{ type: "ok", id: 1 }`. |
