# 03 — Wire Protocol, Operation State Machines, Reconnection, Readiness, and Web Transports

This document specifies Layer 1B in full: the `Pipe` contract, the 11-frame JSON wire protocol, exact state machines for `call`, `stream`, and `signal`, stream backpressure credits, reconnection and recovery rules, per-transport `sub.ready` confirmation rules, and all 6 HTTP/SSE/WebSocket/Range routes.

---

## 1. The `Pipe` Contract

Every bidirectional transport (WebSocket, desktop native WebView bridges, iframe `MessagePort`, in-memory test pairs) implements a single ordered, text-only `Pipe` interface:

```ts
export interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): (() => void) | void;
  onClose?(cb: (reason?: string) => void): (() => void) | void;
  close?(reason?: string): void;
}
```

### Normative `Pipe` Guarantees

1. **FIFO ordering:** Messages delivered via `onMessage` MUST arrive in the exact order sent by the peer's `send`.
2. **Whole-frame delivery:** One `send(text)` call MUST produce exactly one `onMessage(text)` callback with the intact UTF-8 string (no partial frame fragmentation exposed to the protocol layer).
3. **Post-close safety:** Calling `send(text)` after close MUST be a safe no-op (MUST NOT throw synchronously). Calling `close()` multiple times MUST be idempotent.
4. **Close notification:** When a pipe closes (from either side or transport failure), registered `onClose` callbacks MUST be invoked at most once.

---

## 2. The 11-Frame JSON Wire Protocol (Protocol Version `1`)

Every message on a `Pipe` (and every `data:` payload on SSE streams) is a single UTF-8 JSON object with a string discriminator field `t`.

### 2.1 Frame Schemas

```ts
export type ClientHelloFrame = {
  t: "hello";
  v: number;                         // MUST be 1
  client?: string;                   // Stable client-chosen UUID (correlation only, never auth)
  auth?: Record<string, string>;     // Optional auth headers/tokens (e.g. { authorization: "Bearer ..." })
};

export type ServerHelloFrame = {
  t: "hello";
  v: 1;
  client?: ClientInfo;               // Present on success
  services?: ServiceManifest | null; // Present on success; null = wildcard
  caps?: TransportCapabilities;      // Optional capability intersection (used by iframe relays)
  error?: WireError;                 // Present ONLY on handshake rejection
};

export type WireFrame =
  | ClientHelloFrame
  | ServerHelloFrame
  | { t: "call";        id: number; op: string; i?: unknown; f?: string }
  | { t: "stream";      id: number; op: string; i?: unknown; f?: string }
  | { t: "sub";         id: number; op: string; i?: unknown; f?: string }
  | { t: "ok";          id: number; v?: unknown; f?: string }
  | { t: "item";        id: number; v?: unknown; f?: string }
  | { t: "end";         id: number; f?: string }
  | { t: "err";         id: number; e: WireError; f?: string }
  | { t: "cancel";      id: number; f?: string }
  | { t: "credit";      id: number; n: number; f?: string }
  | { t: "frame_close"; f: string };
```

### 2.2 Frame Summary Table (`→` Client to Backend, `←` Backend to Client)

| `t` | Dir | Required Fields | Optional Fields | Semantics |
|---|---|---|---|---|
| `hello` | → | `v` | `client`, `auth` | Opens or resets a pipe session. Client MUST speak first. |
| `hello` | ← | `v` | `client`, `services`, `caps`, `error` | Confirms session + manifest, or rejects handshake with `error`. |
| `call` | → | `id`, `op` | `i`, `f` | Starts a single-reply request. Absent `i` means `undefined`. |
| `stream` | → | `id`, `op` | `i`, `f` | Starts a caller-only ordered stream with `32` implicit initial credits. |
| `sub` | → | `id`, `op` | `i`, `f` | Requests registration of a signal subscription (absent `i` = zero-topic). |
| `ok` | ← | `id` | `v`, `f` | Terminal reply for `call` (absent `v` = `undefined`), **OR** registration confirmation for `sub` (`v` omitted). |
| `item` | ← | `id` | `v`, `f` | One yielded item of a `stream` OR one emitted snapshot/event of a `sub`. |
| `end` | ← | `id` | `f` | Clean terminal completion of a `stream` or finite `sub`. |
| `err` | ← | `id`, `e` | `f` | Terminal error for a `call`, `stream`, or `sub`. |
| `cancel` | → | `id` | `f` | Cancels an active `call`, stops a `stream`, or unsubscribes a `sub`. |
| `credit` | → | `id`, `n` | `f` | Grants `n` (`n > 0` integer) additional item credits to an active `stream`. |
| `frame_close` | → | `f` | — | Tears down all ops and subs belonging exclusively to relayed frame `f`. |

### 2.3 Core Protocol Rules

1. **Malformed JSON / unknown frames:** Receivers MUST silently ignore frames that fail JSON parsing, are not JSON objects, lack a string `t`, or carry an unrecognized `t` (forward compatibility). Unknown extra fields on recognized frames MUST be ignored.
2. **Client speaks first:** A pipe session MUST NOT accept `call`, `stream`, `sub`, `cancel`, `credit`, or `frame_close` frames before a successful `hello` handshake has completed; any frames received before `hello` MUST be ignored.
3. **Version negotiation:** Client sends `v: 1`. If `hello.v !== 1`, the backend MUST reply `{ t: "hello", v: 1, error: { code: "VERSION", message: ..., outcome: "rejected" } }` and MUST NOT establish the session.
4. **Second `hello` = Document Reload (mandatory teardown):** If a backend receives a second `hello` frame on a pipe that already has an active session (e.g., WebView page reload without a native lifecycle hook), the backend MUST first tear down **every** existing peer on that pipe (root frame and all relayed `f` frames — aborting all in-flight calls/streams and disposing all subscriptions) BEFORE resolving `context()` for the new `hello` and replying.
5. **Operation ID scoping:**
   - Clients MUST allocate positive integer IDs (`id >= 1`) that are unique among currently active operations sharing the same `(f ?? "")` namespace.
   - Backends and clients MUST key active operations and subscriptions by the composite key `(f ?? "", id)` — NEVER by `id` alone — so colliding local IDs across main and relayed frames never cross-talk.
   - Late frames (`ok`, `item`, `end`, `err`, `cancel`, `credit`) referencing an unknown or already-retired `(f ?? "", id)` MUST be silently ignored.
6. **Host-owned identity:** Backends MUST NOT trust `window` from client messages; `window` comes exclusively from the host's `attach(pipe, { transport, window })` call. On relayed frames, parents MUST overwrite `f` with the assigned frame name.
7. **Initial handshake failure (no zombie reconnect):** If the initial `connect()` handshake fails (transport connect error or `hello.error`), the client transport MUST close the underlying pipe, set `state = "closed"`, reject `connect()` / `ipc.ready`, and MUST NOT schedule background reconnection timers.

---

## 3. Operation State Machines & Flow Control

### 3.1 `call` Lifecycle

- **Pre-dispatch rejection (always `outcome: "not-sent"`):**
  - `opts.signal?.aborted` → reject `CANCELLED` (`outcome: "not-sent"`).
  - Client-side input schema failure → reject `BAD_INPUT` (`outcome: "not-sent"`).
  - Unresolved op → reject `UNSUPPORTED` (`outcome: "not-sent"`).
  - Transport `state === "reconnecting"` → reject `OFFLINE` (`outcome: "not-sent"`).
  - Transport `state === "closed"` or not `"open"` → reject `DISCONNECTED` (`outcome: "not-sent"`).
- **In-flight transitions (after dispatch):**
  - Receive `{ t: "ok", id, v? }` → resolve with `v` (after optional client output schema validation; output schema failure rejects with `BAD_INPUT`, `outcome: "unknown"`).
  - Receive `{ t: "err", id, e }` → reject with revived `IpcError` (fallback outcome `"rejected"`).
  - `opts.signal` aborts → send `{ t: "cancel", id, f? }`, reject `CANCELLED` (`outcome: "unknown"`).
  - `opts.timeoutMs` elapses → send `{ t: "cancel", id, f? }`, reject `TIMEOUT` (`outcome: "unknown"`).
  - Transport disconnects → reject `DISCONNECTED` (`outcome: "unknown"`). **MUST NEVER replay.**
- **Backend cancellation:** Upon receiving `cancel` (or `frame_close` or pipe close), the backend MUST abort the handler's `ctx.signal` and MUST NOT emit a subsequent `ok` or `err` for that `id`.

### 3.2 `stream` Lifecycle & Backpressure Credit Protocol

- **Pre-dispatch rejection:** Same `outcome: "not-sent"` rules as `call` (delivered as a rejection from the `AsyncIterator`'s `next()`).
- **Credit window (`INITIAL_STREAM_CREDITS = 32`):**
  1. Sending `{ t: "stream", id, op, i?, f? }` implicitly grants `32` item credits to the backend.
  2. For each `{ t: "item" }` frame sent by the backend, the backend MUST decrement its remaining `credits` by `1`.
  3. While `credits <= 0`, the backend MUST pause calling `iterator.next()` until a `{ t: "credit", id, n, f? }` frame adds `floor(max(0, n))` credits (or `ctx.signal` aborts).
  4. On WebSocket transports with write-buffer backpressure (e.g., Bun `ws.send() === -1`), the backend SHOULD additionally pause before calling `iterator.next()` until socket `drain` fires.
  5. On the client, credits MUST be replenished based on **items consumed by the caller** (yielded from `AsyncIterator.next()`), NOT merely items received into an internal buffer. The client MUST send `{ t: "credit", id, n, f? }` once consumed items reach `floor(32 / 2) = 16` (or earlier, provided unconsumed items in flight cannot exceed `32`).
- **Cancellation & Generator Cleanup:**
  - Early loop exit (`break`, `return`, consumer throw → `iterator.return()`), `opts.signal` abort, or `opts.timeoutMs` MUST immediately send `{ t: "cancel", id, f? }` (or abort the HTTP request on NDJSON streams).
  - On `cancel`, `frame_close`, or disconnect, the backend MUST abort `ctx.signal` AND invoke `await iterator.return?.()` so the backend generator's `finally` block ALWAYS executes.
- **Disconnect:** Terminates the client's `AsyncIterator` with `DISCONNECTED` (`outcome: "unknown"`). **MUST NEVER automatically restart.**

### 3.3 `signal` Lifecycle & Reconnection Recovery

| Primitive | Behavior following an unexpected disconnection |
|---|---|
| `call` | In-flight fails with `DISCONNECTED` (`outcome: "unknown"`). Calls attempted while reconnecting fail immediately with `OFFLINE` (`outcome: "not-sent"`). **Never replayed.** |
| `signal` | Remains logically active until unsubscribed (`sub()`), aborted (`opts.signal`), permanently rejected (`err` / permanent `hello` error / 4xx), cleanly ended by server (`end`), or closed (`ipc.close()` / `closeFrame`). Automatically restored with a fresh wire ID once connectivity returns. |
| `stream` | Active iterator terminates with `DISCONNECTED` (`outcome: "unknown"`). Streams attempted while reconnecting fail immediately with `OFFLINE` (`outcome: "not-sent"`). **Never restarted.** |

**Reconnection backoff & termination rules:**
1. Default backoff: `initialMs = 250`, `maxMs = 5000`, exponential delay `min(maxMs, initialMs * 2^min(attempt, 10))` with ±20% random jitter (`delay * (0.8 + random * 0.4)`), clamped to `>= 10ms`.
2. `attempt` resets to `0` ONLY upon successful connection confirmation (`hello` success on Pipe/WS/multiplexed SSE; `{ t: "ok" }` confirmation on pure-GET SSE).
3. **Permanent `hello` errors during reconnect:** If a reconnect handshake fails with `UNAUTHENTICATED`, `FORBIDDEN`, or `VERSION`, the transport MUST stop reconnecting, transition to `state = "closed"`, and permanently terminate all active subscriptions with that `IpcError` (rejecting any pending `sub.ready` and resolving `sub.closed(err)`).
4. **Transient errors during reconnect:** Network errors, socket closes, HTTP `5xx`, or `DISCONNECTED` keep the transport in `state = "reconnecting"` and schedule the next backoff attempt.
5. **Non-reconnecting transports (`reconnect: false`):** Any unexpected disconnect transitions `state = "closed"` and immediately terminates all active subscriptions with `DISCONNECTED` (`outcome: "unknown"`).
6. **State recovery vs transient events:** Stateful signals recover current state upon automatic resubscription via their backend `onSubscribe` / `current()` snapshot; transient signals MAY lose events emitted while disconnected (no durable event log is required).
7. **Subscriber listener exception isolation:** If a client's `onItem(payload)` callback throws synchronously, the transport MUST catch it (so it NEVER crashes the frame dispatch loop or affects sibling calls, streams, or subscriptions), unsubscribe that subscription (sending `cancel` if open), and resolve that subscription's `sub.closed` with the revived `IpcError` (`outcome: "unknown"`, invoking `opts.onError` if provided).
8. **Client `transport.closeFrame(frame)` behavior:** When invoked by a parent relay upon iframe detach/reload, the transport MUST fail all in-flight calls and streams scoped to `frame` with `CANCELLED` (`outcome: "unknown"`), cancel all active subscriptions scoped to `frame` (rejecting any pending `sub.ready` with `CANCELLED` and resolving `sub.closed(undefined)`), and if `state === "open"` send `{ t: "frame_close", f: frame }` (Pipe/WS) or `POST <base>/frame-close` `{ f: frame }` (Multiplexed SSE).

---

## 4. Subscription Readiness (`sub.ready`) Specification

Every signal subscription handle (`Unsubscribe`) MUST expose `sub.ready: Promise<void>` alongside `sub.closed: Promise<IpcError | undefined>` and callable `sub()`.

### 4.1 Normative Guarantees

1. **Distinct meanings:**
   - `ipc.ready` means the IPC client has initialized.
   - `sub.ready` means the **backend has confirmed registration** of this particular subscription.
2. **Confirmation required (never eager):**
   - `sub.ready` MUST resolve **only** upon genuine backend confirmation that the subscription is registered (allowlist checked, op exists, topic schema validated, `onSubscribe` completed without error, and subscriber added to the active broadcast set).
   - Sending the subscription request, receiving HTTP `200` headers, receiving a stream `hello`, receiving HTTP `204` on a separate control POST, or receiving a child frame at a relay is **insufficient**. An adapter MUST NEVER falsely claim confirmed registration.
3. **Ordinary event signals (no snapshot):**
   - Readiness MUST work for ordinary event signals that have no `onSubscribe` hook, emit no initial snapshot, and might never emit an event.
4. **Registration failure:**
   - Any registration rejection (`UNSUPPORTED`, `BAD_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, or any error thrown/passed to `out.fail()` during `onSubscribe`) MUST reject `sub.ready` with that `IpcError` AND resolve `sub.closed` with that same `IpcError`.
   - The backend MUST NOT send `{ t: "ok" }` for a failed registration.
5. **Early unsubscribe / abort / close:**
   - Calling `sub()`, aborting `opts.signal`, calling `ipc.close()`, or closing a relayed frame (`closeFrame`) BEFORE registration completes MUST reject `sub.ready` with `IpcError("CANCELLED")` (`outcome: "not-sent"` if not yet sent on the wire, `"unknown"` if already sent) AND resolve `sub.closed` normally with `undefined`.
6. **Zero unhandled promise rejections:**
   - Ignoring `sub.ready` (never awaiting or attaching `.catch()` to it) MUST NEVER produce an unhandled promise rejection in Bun, Node, or browsers, even when `sub.ready` rejects due to registration failure or early unsubscribe.
7. **Transient disconnect before initial registration completes:**
   - On a reconnecting transport, if the connection drops (or the subscription is created while `state === "reconnecting"`) before initial confirmation arrives, `sub.ready` MUST remain **pending** while automatic recovery proceeds, resolving only once a reconnected session receives genuine backend confirmation (or rejecting if recovery fails permanently or the caller unsubscribes).
8. **Idempotent initial `ready` + independent per-connection re-confirmation:**
   - Once resolved, `sub.ready` stays resolved permanently.
   - On every subsequent reconnect, automatic resubscription MUST reset per-connection confirmation state, send a fresh subscription request, and independently confirm registration with `{ t: "ok" }` on the new connection. If the backend rejects re-registration on the new connection (e.g., revoked permission), the client MUST permanently terminate the subscription and resolve `sub.closed` with that `IpcError`.
9. **Clean one-shot signals (`out.end()` during `onSubscribe`):**
   - If a backend `onSubscribe` handler ends cleanly (`out.end()`) without error before returning, the backend MUST emit `{ t: "ok" }` immediately before `{ t: "end" }` so `sub.ready` resolves cleanly and `sub.closed` resolves with `undefined`.
   - If a non-compliant endpoint sends `{ t: "end" }` without ever sending `{ t: "ok" }` while initial `sub.ready` is still pending, the client MUST reject `sub.ready` with `DISCONNECTED` (`outcome: "unknown"`) rather than falsely resolving `sub.ready`.
10. **Termination preserved:** `sub.closed` remains the sole permanent termination notification: resolves `undefined` on clean end, caller unsubscribe, `AbortSignal` abort, or `ipc.close()`; resolves with `IpcError` on permanent error.

### 4.2 Per-Transport Confirmation Rules

| Transport | Wire Mechanism Confirming Registration | Forbidden Premature Triggers | Reconnect Handling |
|---|---|---|---|
| **WebSocket (`wsTransport`)** | Client sends `{ t: "sub", id, op, i?, f? }`. Backend completes `startSub` and replies `{ t: "ok", id, f? }`. Client resolves `sub.ready` ONLY on matching `{ t: "ok" }`. | Sending `sub`, socket `open`, or `hello`. | Clears `wireId` and `confirmed = false` on close; sends fresh `sub` ID on reconnect and independently awaits fresh `{ t: "ok" }`. |
| **Desktop Pipes (`pipeTransport`: Sweetview, Electron, Tauri 2, `wry`, Qt, `memory`)** | Identical `{ t: "sub" }` → `{ t: "ok" }` Pipe handshake. | Sending `sub` or `hello`. | Same as WebSocket if created with reconnecting factory; otherwise fails `ready` & `closed` with `DISCONNECTED`. |
| **Multiplexed SSE (`GET /events` + `POST /sub`)** | Client sends `POST /sub` `{ id, op, i? }`. Backend completes `startSub`, writes `data: {"t":"ok","id":...,"f?":...}\n\n` onto the active SSE stream, and responds `204` (or `4xx/5xx` `{ error }` + SSE `err` on failure). Client resolves `sub.ready` **ONLY when `{ t: "ok" }` arrives on the SSE stream**. | Sending `POST /sub`, receiving HTTP `204` from `POST /sub`, or SSE `hello`. *(Waiting for SSE `ok` guarantees the live event stream itself is healthy and ordered!)* | `410` or network error on `POST /sub` while reconnecting is transient (keeps `ready` pending). On new SSE `hello`, re-POSTs `/sub` with a fresh `id` and awaits SSE `{ t: "ok" }`. If caller unsubscribes while `POST /sub` is in flight, client MUST follow up with `POST /cancel` once `POST /sub` finishes to prevent orphaned server subscriptions. |
| **Pure-GET SSE (`GET /events/<op>?topic=...`)** | Server responds `200 text/event-stream`, writes `hello`, runs `startSub`, and writes `data: {"t":"ok","id":1}\n\n` (or `err` and closes). Client resolves `sub.ready` **ONLY on `{ t: "ok", id: 1 }`**. | HTTP `200` headers or `hello` frame. | Stream EOF / `5xx` / network error before `ok` keeps `ready` pending and retries with backoff until a stream emits `{ t: "ok", id: 1 }`. HTTP `4xx` or `{ t: "err" }` terminates permanently. Subsequent reconnects reset `confirmed = false` and independently await `{ t: "ok", id: 1 }`. |
| **Iframe Relays (`relayPipe` / `relayIframe` / `enableIframeBridge`)** | Parent checks `only` allowlist (sending `{ t: "err", FORBIDDEN }` on denial) and calls upstream `subscribe(..., { frame })`. Parent sends `{ t: "ok", id }` to child **ONLY after upstream `sub.ready` resolves**, and registers `sub.ready.then` BEFORE `sub.closed.then` so `ok` always precedes `end` on one-shot signals. | Receiving child's `sub` frame or calling upstream `subscribe()`. | Parent's upstream `sub.ready` stays pending across transient disconnect, so child's `sub.ready` stays pending too. After initial confirmation, parent's upstream transport automatically restores and independently re-confirms `{ t: "ok" }` for `{ frame }`, forwarding `{ t: "err" }` to child if rejected on reconnect. |
| **Custom `onSignal` (`customRoutes`)** | Adapter creates `Unsubscribe` via `makeUnsubscribe(unsub, ready, closed)` and resolves `ready` only when the custom backend genuinely confirms registration. | Resolving `ready` synchronously before remote confirmation. | Adapter-defined (must uphold §4.1 guarantees). |

---

## 5. HTTP, SSE, WebSocket, and Range File Mount (`backend.web()`)

Let `base` be the configured mount prefix with any trailing `/` stripped (default `"/ipc"`). Path matching (`web.match(req)`) MUST match iff `pathname === base || pathname.startsWith(base + "/")` (so `/ipc` MUST NOT match `/ipc-other`). Every `op` path segment MUST be percent-encoded with `encodeURIComponent(op)` by clients and decoded with `decodeURIComponent` by servers.

### 5.1 Origin Guard and CORS

1. On `OPTIONS` requests matching `base`, the server MUST respond `204 No Content` with applicable CORS headers.
2. If the request carries an `Origin` header:
   - Allowed if `Origin === new URL(req.url).origin` (same-origin) OR `Origin` is in the configured `origins` allowlist.
   - Otherwise, the server MUST reject with HTTP `403 Forbidden` and `{ error: { code: "FORBIDDEN", message: "Origin not allowed", outcome: "rejected" } }`.
3. When `Origin` matches an explicit entry in `origins`, the server MUST set:
   - `Access-Control-Allow-Origin: <origin>`
   - `Access-Control-Allow-Headers: content-type, authorization, x-ipc-client, x-ipc-frame`
   - `Access-Control-Allow-Methods: GET, POST, OPTIONS`
   - `Vary: Origin`

### 5.2 Correlation and Auth Headers

| Header / Param | Direction | Purpose |
|---|---|---|
| `x-ipc-client` | Client → Server | Stable per-page UUID matching `?client=<uuid>` on `GET /events` and `GET /ws`. Enables `emitTo(ctx.client.id)` across HTTP and SSE. **Correlation only — NEVER trust as authentication.** |
| `x-ipc-frame` | Parent → Server | Relayed iframe name stamped on HTTP calls, NDJSON streams, and multiplexed SSE control POSTs. Backend forms `client.id = "${rootId}:${frame}"`, `client.frame = frame`. |
| `authorization`, `cookie` | Client → Server | Extracted into `auth: Record<string, string>` (lowercase keys `"authorization"`, `"cookie"`) and passed to `context()`. On WebSocket `hello`, `{ ...upgradeAuth, ...(hello.auth ?? {}) }` is passed so browser WebSockets can supply Bearer tokens via `hello.auth`. |

### 5.3 The 6 HTTP / WS Endpoints

#### Route 1 — Discovery (`GET <base>`)
- **Request:** `GET <base>`, `Accept: application/json`.
- **Response (`200 OK`, `Cache-Control: no-store`):**
  ```json
  {
    "v": 1,
    "services": { "notes": { "get": "call", "changed": "signal", "export": "stream" } },
    "http": true,
    "sse": "/ipc/events",
    "ws": "/ipc/ws"
  }
  ```
  - `http`: boolean (`true` if HTTP call/stream routes are mounted).
  - `sse`: string path (`${base}/events`) present ONLY when SSE is enabled; omitted when disabled.
  - `ws`: string path (`${base}/ws`) present ONLY when WebSocket is enabled; omitted when disabled.

#### Route 2 — HTTP Call (`POST <base>/call/<op>`)
- **Enabled when:** `http !== false`.
- **Request:** `POST <base>/call/<encodeURIComponent(op)>`, `Content-Type: application/json`, optional `x-ipc-client`, optional `x-ipc-frame`, body = JSON input (or 0-byte empty body for `undefined`). Server MUST accept 0-byte body as `undefined` regardless of `Content-Type`; if a non-empty body fails `JSON.parse`, server MUST respond `400 Bad Request` with `BAD_INPUT` (`outcome: "rejected"`).
- **Response:**
  - Success with `result === undefined`: `204 No Content`, empty body.
  - Success with defined `result` (including `null`): `200 OK`, `Content-Type: application/json`, body = `JSON.stringify(result)`.
  - Failure: HTTP status from `01` §4.3 (unknown custom error codes: `500` if `outcome === "unknown"`, else `400`), body = `JSON.stringify({ error: err.toJSON() })`.

#### Route 3 — HTTP NDJSON Stream (`POST <base>/stream/<op>`)
- **Enabled when:** `http !== false`.
- **Request:** Same headers & body convention as Route 2 (including `400 BAD_INPUT` on malformed non-empty JSON body).
- **Pre-stream error** (unmounted op, unknown op, auth `context()` error, input schema `BAD_INPUT`): standard JSON error response (`4xx/5xx`, `{ error: WireError }`) before starting the stream.
- **Streaming response (`200 OK`):**
  - Headers: `Content-Type: application/x-ndjson; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.
  - Server MUST disable idle request timeouts for the stream and drive `iterator.next()` via stream backpressure (`pull()`).
  - Body: newline-delimited JSON (`\n`):
    - Item: `{"t":"item","v":<value>}\n`
    - Clean end: `{"t":"end"}\n`
    - Mid-stream error: `{"t":"err","e":<WireError>}\n`
  - Client aborting/closing the HTTP response MUST abort `ctx.signal` and invoke `iterator.return()`. Client cancelling early (`break`) MUST cancel its `ReadableStreamDefaultReader` and abort the fetch `AbortController`.

#### Route 4a — Multiplexed SSE (`GET <base>/events` + `POST <base>/sub`, `/cancel`, `/frame-close`)
- **Enabled when:** `sse !== false`.
- **Event stream (`GET <base>/events?client=<id>`):**
  - Authenticates via `context()` before opening stream (failure returns JSON `{ error }` with `401`/`403`/etc.).
  - Replaces any stale SSE channel holding the same `client` ID (tearing down its old peers first).
  - Headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Idle timeout MUST be disabled.
  - Immediately emits: `data: {"t":"hello","v":1,"client":...,"services":...}\n\n`.
  - Emits keepalive comment `: ping\n\n` periodically (default every `15_000ms` when `ssePingMs > 0`).
  - Emits `data: <WireFrame>\n\n` for `ok`, `item`, `end`, and `err` frames (carrying `f` when scoped to a relayed iframe).
  - On stream abort/close: clears keepalive timer, removes channel, and tears down all peers (root + all relayed frames) on that channel.
- **Control routes (`POST <base>/sub`, `POST <base>/cancel`, `POST <base>/frame-close`):**
  - Require `x-ipc-client` matching an active SSE channel; if no active channel exists, MUST respond `410 Gone` with `{ error: { code: "DISCONNECTED", message: ..., outcome: "unknown" } }`.
  - Optional `x-ipc-frame` identifies a relayed iframe peer `${rootId}:${frame}`.
  - `POST <base>/sub` body `{ id, op, i? }`: runs `startSub(...)` writing `{ t: "ok" | "item" | "end" | "err", id, f? }` to the SSE stream. Returns `204 No Content` if registered cleanly, or `{ error: regErr.toJSON() }` with mapped status if registration failed.
  - `POST <base>/cancel` body `{ id }`: stops subscription `(frame, id)` and returns `204 No Content`.
  - `POST <base>/frame-close` body `{ f }`: tears down ONLY the peer for frame `f` on that channel and returns `204 No Content`.

#### Route 4b — Pure-GET SSE (`GET <base>/events/<op>?client=<id>&topic=<json>`)
- **Enabled when:** `sse !== false`. Requires **zero** `POST` routes on the server.
- Malformed `?topic=` JSON MUST respond `400 Bad Request` with `{ error: { code: "BAD_INPUT", ..., outcome: "rejected" } }`.
- Auth `context()` failure responds with JSON `{ error }` (`401`/`403`/etc.) before opening the SSE stream.
- Opens `text/event-stream` (`Cache-Control: no-cache`, `X-Accel-Buffering: no`, idle timeout disabled).
- Server MUST register `req.signal` abort cleanup BEFORE awaiting `startSub` (and abort immediately if `req.signal.aborted` is already true).
- Emits `data: {"t":"hello","v":1,"client":...,"services":...}\n\n`, then runs `startSub` with wire `id = 1`, emitting `ok` upon registration confirmation, followed by `item`s and terminal `end` or `err` (closing the stream on `end`/`err`).
- Emits `: ping\n\n` keepalive while open.

#### Route 5 — WebSocket (`GET <base>/ws?client=<id>`)
- **Enabled when:** `ws !== false`.
- Upgrades HTTP request to a WebSocket carrying the exact 11-frame Pipe protocol (§2).
- Extracts HTTP `authorization` and `cookie` headers from the upgrade request as `baseAuth`, merged with `hello.auth` during handshake.

#### Route 6 — Range-Capable File Serving (`GET <base>/file/<token>/<name>`)
- Unknown or revoked `<token>`, or missing file on disk → `404 Not Found`.
- Always sets `Accept-Ranges: bytes`, `Content-Type`, and `Cache-Control: private, max-age=60`.
- **No `Range` header:** `200 OK` with `Content-Length: <size>` and full file body.
- **`Range` header present:**
  - MUST parse `^bytes=(\d*)-(\d*)$` (trimmed):
    - `bytes=<start>-<end>`: `start = Number(m[1])`, `end = min(size - 1, Number(m[2]))`.
    - `bytes=<start>-`: `start = Number(m[1])`, `end = size - 1`.
    - `bytes=-<suffix>`: if `suffix <= 0` or `size === 0` → `416`; else `start = max(0, size - suffix)`, `end = size - 1`.
  - If syntax invalid, both bounds empty, `start > end`, or `start >= size` → `416 Range Not Satisfiable` with `Content-Range: bytes */<size>`.
  - Otherwise → `206 Partial Content` with `Content-Range: bytes <start>-<end>/<size>`, `Content-Length: <end - start + 1>`, and byte slice `[start, end + 1)`.

### 5.4 Client SSE Parsing & Non-JSON HTTP Proxy Error Mapping

1. **SSE parser:** Clients MUST consume SSE via `fetch` + `ReadableStream` (not browser `EventSource`, which drops custom auth headers and HTTP status codes). The parser MUST normalize `\r\n` to `\n`, accumulate consecutive `data:` lines joined by `\n`, dispatch JSON frame on blank line, ignore comment lines (`: ...`), and immediately cancel its `ReadableStreamDefaultReader` when the abort signal fires.
2. **Non-JSON HTTP error revival (reverse proxies like nginx / Cloudflare):** When an HTTP response has `!res.ok` and its body is NOT a valid JSON `{ error: WireError }` object, clients MUST synthesize an `IpcError` according to status:
   - `401` → `UNAUTHENTICATED` (`outcome: "rejected"`)
   - `403` → `FORBIDDEN` (`outcome: "rejected"`)
   - `404` → `UNSUPPORTED` (`outcome: "rejected"`)
   - `408` / `504` → `TIMEOUT` (`outcome: "unknown"`)
   - `410` / `502` / `503` → `DISCONNECTED` (`outcome: "unknown"`)
   - other `4xx` → `BAD_INPUT` (`outcome: "rejected"`)
   - other `5xx` → `INTERNAL` (`outcome: "unknown"`)
   - When `res.ok` is `true` (not `204`) and body fails `JSON.parse` → `INTERNAL` (`outcome: "unknown"`).
3. **Network errors on `fetch`:** If `fetch()` rejects due to network failure (not client abort/timeout), clients MUST wrap it as `IpcError("DISCONNECTED", ..., { outcome: dispatched ? "unknown" : "not-sent" })` (never `"INTERNAL"`), so multiplexed SSE `POST /sub` network blips are recognized as transient during reconnection.
