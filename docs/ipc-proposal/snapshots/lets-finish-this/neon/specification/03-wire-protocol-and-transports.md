# 03 — Wire Protocol, Operation State Machines, Readiness, Recovery, and Transport Profiles

This document defines **Layer 2 (Wire Interoperability)** and **Layer 3 (Transport-Specific Profiles)**. Independent implementations claiming interoperability over a profile MUST obey the exact wire formats, composite operation ID scoping, ordering guarantees, and state transitions specified here.

---

## 1. The `Pipe` Contract (Ordered Duplex Pipe Profile)

TypeScript declaration: [`api.d.ts`](./api.d.ts) §6 (`Pipe`).

Every ordered duplex carrier (WebSocket, native desktop WebView bridges, iframe `MessagePort`, in-memory test pairs) implements `Pipe` (`send`, `onMessage`, optional `onClose`, optional `close`) with four mandatory invariants:

1. **FIFO ordering:** Messages delivered via `onMessage` MUST arrive in the exact order sent by the peer's `send`.
2. **Whole-frame delivery:** One `send(text)` produces exactly one `onMessage(text)` callback with the complete UTF-8 JSON string.
3. **Post-close safety:** `send(text)` after close MUST be a safe no-op (never throw synchronously). `close()` MUST be idempotent.
4. **Single close delivery:** Registered `onClose` callbacks MUST be invoked at most once when the pipe terminates. Hosts that cannot signal close through the pipe itself MUST arrange explicit retirement via the detach function returned by `backend.attach(...)`.

---

## 2. The 11-Frame JSON Wire Protocol (Protocol Version `1`)

Every message on a `Pipe` (and every `data:` event on SSE streams) is a single UTF-8 JSON object discriminated by string field `t`. Wire field names are intentionally compact and remain fixed across implementations regardless of host-language API naming.

### 2.1 Normative Wire Frame Schemas

```ts
type ClientHelloFrame = {
  t: "hello";
  v: number;                         // MUST be 1
  client?: string;                   // Logical client UUID (correlation only, never authentication)
  auth?: Record<string, string>;     // Optional credentials (e.g. { authorization: "Bearer ..." })
};

type ServerHelloFrame = {
  t: "hello";
  v: 1;
  client?: ClientInfo;               // Present on success
  services?: ServiceManifest | null; // Present on success; null = wildcard
  caps?: TransportCapabilities;      // Optional capability intersection (iframe relays)
  conn?: string;                     // REQUIRED on multiplexed SSE hello; unique per physical SSE stream
  error?: WireError;                 // Present ONLY on handshake rejection
};

type WireFrame =
  | ClientHelloFrame
  | ServerHelloFrame
  | { t: "call";        id: number; op: string; i?: unknown; f?: string; fd?: string }
  | { t: "stream";      id: number; op: string; i?: unknown; f?: string; fd?: string }
  | { t: "sub";         id: number; op: string; i?: unknown; f?: string; fd?: string }
  | { t: "ok";          id: number; v?: unknown; f?: string; fd?: string }
  | { t: "item";        id: number; v?: unknown; f?: string; fd?: string }
  | { t: "end";         id: number; f?: string; fd?: string }
  | { t: "err";         id: number; e: WireError; f?: string; fd?: string }
  | { t: "cancel";      id: number; f?: string; fd?: string }
  | { t: "credit";      id: number; n: number; f?: string; fd?: string }
  | { t: "frame_close"; f: string; fd?: string };
```

### 2.2 Frame Summary & Public TypeScript API ↔ Wire Field Mapping

**Frame summary (`→` Client to Backend, `←` Backend to Client):**

| `t` | Dir | Required | Optional | Meaning |
|---|---|---|---|---|
| `hello` | → | `v` | `client`, `auth` | Opens or resets a pipe session. Client MUST speak first. |
| `hello` | ← | `v` | `client`, `services`, `caps`, `conn`, `error` | Confirms session + manifest (and physical `conn` token on multiplexed SSE), or rejects handshake with `error`. |
| `call` | → | `id`, `op` | `i`, `f`, `fd` | Starts a single-reply call. Omitted `i` = `undefined`. `f` = frame name, `fd` = unique frame-document ID (both present on relayed frames). |
| `stream` | → | `id`, `op` | `i`, `f`, `fd` | Starts a caller-only ordered stream with `32` implicit initial credits. |
| `sub` | → | `id`, `op` | `i`, `f`, `fd` | Requests registration of a signal subscription. Omitted `i` = zero-topic (`undefined`). |
| `ok` | ← | `id` | `v`, `f`, `fd` | Terminal reply for `call` (omitted `v` = `undefined`), **OR** registration confirmation for `sub` (`v` omitted; MUST precede any `item` or `end` for that `sub`). |
| `item` | ← | `id` | `v`, `f`, `fd` | One yielded item of a `stream` OR one delivered event/snapshot of a confirmed `sub`. |
| `end` | ← | `id` | `f`, `fd` | Explicit clean completion of a `stream` or finite `sub`. |
| `err` | ← | `id`, `e` | `f`, `fd` | Terminal error for a `call`, `stream`, or `sub` (`e.outcome` REQUIRED). |
| `cancel` | → | `id` | `f`, `fd` | Cancels an active `call`, stops a `stream`, or unsubscribes a `sub`. |
| `credit` | → | `id`, `n` | `f`, `fd` | Grants `n` (`n > 0` integer) additional item credits to an active `stream`. |
| `frame_close` | → | `f` | `fd` | Retires ONLY the relayed frame document `(f, fd)` (or frame `f` if `fd` omitted) on this connection. |

**Public TypeScript API ↔ Serialized Wire Mapping:**

| Public TypeScript API (`api.d.ts`) | Wire Pipe / Discovery JSON | HTTP Header / Route / Query |
|---|---|---|
| `operation` (`BoundMember.operation`, `CustomBinding.operation`, `call`/`stream`/`subscribe` arg) | `op` | Path segment `/call/<op>`, `/stream/<op>`, `/events/<op>` |
| `capabilities` (`IpcClient.capabilities`, `Transport.capabilities`) | `ServerHelloFrame.caps` | — |
| `frame` (`ClientInfo.frame`, `SubscriptionDispatchOptions.frame`) | `f` | `x-ipc-frame` |
| `frameDocumentId` (`SubscriptionDispatchOptions.frameDocumentId`, `Transport.closeFrame`) | `fd` | `x-ipc-frame-doc` |
| `authentication` (`IpcClientOptions.authentication`, `TransportOptions.authentication`, `BackendOptions.context`) | `ClientHelloFrame.auth` | `authorization`, `cookie` |
| `webSocket` (`WebMountOptions.webSocket`, `webSocketTransport`) | Discovery field `ws` | Endpoint `<base>/ws` |
| `clientId` (`SubscriptionDispatchOptions.clientId`, `TransportOptions.clientId`) | `ClientHelloFrame.client` | `x-ipc-client`, query `?client=<id>` |
| Physical multiplexed SSE connection identity (internal) | `ServerHelloFrame.conn` | `x-ipc-conn` |

### 2.3 Composite Operation Identity, Attachment Isolation, and Reload Rules

1. **Monotonic non-reusable operation IDs & composite key (REQUIRED):**
   - Within a live physical connection/session and frame-document namespace `(f ?? "", fd ?? "")`, every client-allocated operation ID (`call`, `stream`, `sub`) MUST be a positive integer (`1 <= id <= Number.MAX_SAFE_INTEGER`) that is **NEVER reused** for the lifetime of that connection/session and frame-document namespace.
   - A strictly monotonically increasing counter starting at `1` (incremented on every new `call`, `stream`, or `sub`) satisfies this requirement.
   - Because IDs are never reused within a live connection/frame-document, a delayed reply (`ok`, `item`, `end`, `err`) for a timed-out or cancelled operation can NEVER accidentally settle a newer operation.
   - Both endpoints MUST key EVERY operation — including calls, streams, subscriptions, replies (`ok`, `item`, `end`, `err`), cancellations (`cancel`), and stream credits (`credit`) — by the full composite identity:
     `(attachmentId, frame, frameDocumentId, operationId)` — represented on the wire as **`(attachmentId, f ?? "", fd ?? "", id)`** — NEVER by `id` alone and NEVER by `(f ?? "", id)` without `fd` and `attachmentId`. On relayed frames, distinct `fd` prevents a reloaded iframe starting at `id = 1` from colliding with late frames of the previous document occupying the same frame name `f`.
2. **Physical attachment isolation:**
   - Every live connection (Pipe, WebSocket, Multiplexed SSE stream, Pure-GET SSE stream) and every registration attempt has a distinct internal lifetime (`attachmentId`).
   - Late messages, closes, `context()` resolutions, acknowledgements, or HTTP control responses from a closed or superseded connection MUST be ignored and MUST NEVER cancel, mutate, or remove work belonging to a replacement connection or another active connection of the same logical client.
3. **Client speaks first & version check:**
   - All non-`hello` frames received before a successful `hello` handshake MUST be ignored.
   - If `hello.v !== 1`, backend MUST reply `{ t: "hello", v: 1, error: { code: "VERSION", message: ..., outcome: "rejected" } }` and refuse the session.
4. **Second `hello` = Document Reload:**
   - Receiving a second `hello` on an already-open Pipe signifies a document reload on that bridge.
   - The backend MUST first retire the **entire** previous document attachment on that pipe (root frame and all relayed `(f, fd)` frames — aborting all in-flight calls/streams, disposing all subscriptions, and clearing document-owned state) BEFORE resolving `context()` and establishing a fresh attachment with the new document's logical identity.
   - Any late replies or async cleanup from the retired document MUST NOT leak onto the replacement document.
5. **Malformed, unknown, or retired frames:**
   - Invalid JSON, non-object payloads, missing string `t`, unknown `t`, unknown extra fields, and any frame (`ok`, `item`, `end`, `err`, `cancel`, `credit`) targeting an unknown or retired composite key **`(attachmentId, f ?? "", fd ?? "", id)`** (including frames belonging to a retired `frameDocumentId` `fd` or a superseded connection `attachmentId`) MUST be silently ignored without tearing down the connection.
6. **Failed initial handshake:**
   - If initial `connect()` fails (transport error or `hello.error`), the client transport MUST close the pipe, transition to `state = "closed"`, reject `connect()` / `ipc.ready`, and MUST NOT start a background reconnect loop.

---

## 3. Operation State Machines & Flow Control

### 3.1 `call`

- **Single execution:** Each `call` invocation causes at most one dispatch and at most one backend handler execution, settling its Promise exactly once.
- **Pre-dispatch failures (always `outcome: "not-sent"`):** invalid `timeoutMs` (`BAD_INPUT`), client input schema failure (`BAD_INPUT`), non-portable input (`BAD_INPUT`), pre-aborted `AbortSignal` (`CANCELLED`), unsupported operation (`UNSUPPORTED`), transport `"reconnecting"` (`OFFLINE`), transport `"closed"` (`DISCONNECTED`).
- **Post-dispatch settlement (matched strictly by composite key `(attachmentId, f ?? "", fd ?? "", id)`):**
  - `{ t: "ok", id, v?, f?, fd? }` → validate optional output schema (failure rejects with `BAD_INPUT`/`unknown`), resolve with `v` (`undefined` if omitted).
  - `{ t: "err", id, e, f?, fd? }` → normalize missing, invalid, or `"not-sent"` `e.outcome` to `"unknown"` (`01` §4.2), reject with revived `IpcError`.
  - Abort / `timeoutMs` → send `{ t: "cancel", id, f?, fd? }` (or abort HTTP fetch), reject `CANCELLED`/`TIMEOUT` (`outcome: "unknown"`).
  - Unexpected disconnect → reject `DISCONNECTED` (`outcome: "unknown"`). **MUST NEVER replay.**
- **Backend cancellation:** On `{ t: "cancel", id, f?, fd? }` matching `(attachmentId, f ?? "", fd ?? "", id)`, matching `frame_close`, reload, or disconnect, backend MUST abort `context.signal` and suppress any subsequent `ok`/`err`.

### 3.2 `stream` (Single-Use, Explicit Completion, and Credit Pacing)

1. **Single-use, lazy start:**
   - A `stream` invocation returns a **single-use** `AsyncIterable<Item>`.
   - Work (waiting for `ipc.ready`, validating input, dispatching, starting `timeoutMs`) MUST begin upon **first iteration** (`[Symbol.asyncIterator]()` / first `next()`), validating input once and dispatching once even when both input and item schemas are attached.
   - Attempting to obtain a **second** iterator from the same `AsyncIterable` run MUST fail synchronously or on first `next()` with `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`.
2. **Explicit completion required (Premature EOF = Failure):**
   - Clean completion (`{ done: true }`) requires positive evidence that the producer finished: an explicit `{ t: "end", id, f?, fd? }` frame matching `(attachmentId, f ?? "", fd ?? "", id)` under the Pipe profile, or `{"t":"end"}` under the HTTP NDJSON profile.
   - If a pipe closes or an HTTP NDJSON response body reaches EOF without an explicit `end` frame — even after delivering valid items — the client MUST fail the iterator with `IpcError("DISCONNECTED", ..., { outcome: "unknown" })`. Implementations MUST NEVER convert a truncated stream into normal completion.
3. **Early exit & cancellation:**
   - Leaving iteration early (`break`, `return`, consumer throw → `iterator.return()`), `AbortSignal`, or `timeoutMs` MUST immediately stop local delivery, cancel any active HTTP response reader / send `{ t: "cancel", id, f?, fd? }`, and NOT manufacture an unhandled error on normal `break`.
   - On matching `{ t: "cancel", id, f?, fd? }`, matching `frame_close`, reload, or disconnect, backend MUST abort `context.signal`, unblock any credit/drain wait, and invoke `await iterator.return?.()` so the generator's `finally` block ALWAYS runs.
   - Streams MUST NEVER automatically restart on reconnect.
4. **Bounded buffering & credit pacing (`INITIAL_STREAM_CREDITS = 32`):**
   - Each hop (backend → pipe, parent relay → child iframe) MUST maintain bounded buffering.
   - Under the Pipe profile, `{ t: "stream", id, op, i?, f?, fd? }` implicitly grants `32` item credits to the stream keyed by `(attachmentId, f ?? "", fd ?? "", id)` per hop.
   - Backend decrements `credits` by `1` per `{ t: "item", id, v?, f?, fd? }` sent and MUST pause calling `iterator.next()` while `credits <= 0` until `{ t: "credit", id, n, f?, fd? }` matching the exact composite key `(attachmentId, f ?? "", fd ?? "", id)` adds `floor(max(0, n))` credits or `context.signal` aborts. Credits targeting an unknown or retired `(attachmentId, f ?? "", fd ?? "", id)` MUST be silently ignored.
   - Client increments its consumed counter ONLY when an item is yielded to the caller (NOT merely received into a buffer) and sends `{ t: "credit", id, n: 16, f?, fd? }` (carrying the stream's `f` and `fd` when relayed) after every `16` consumed items (or earlier, provided outstanding unconsumed items cannot exceed `32`).
   - Signals MUST NOT consume stream credits.
   - If a duplex transport pauses sends due to socket write-buffer backpressure (e.g. Bun `ws.send() === -1`), when the socket drains it MUST wake **ALL** paused streams on that connection (not merely one stored callback).

### 3.3 `signal` Recovery Policy

| Primitive | Unexpected Disconnection Behavior |
|---|---|
| `call` | In-flight rejects `DISCONNECTED`/`unknown`. Calls while `"reconnecting"` reject `OFFLINE`/`not-sent`. **Never replayed.** |
| `signal` | Logically active across transient drops until unsubscribed, aborted, permanently rejected, ended by server, or closed. Automatically restored and independently re-confirmed on reconnect. |
| `stream` | Active run fails `DISCONNECTED`/`unknown`. Streams while `"reconnecting"` fail `OFFLINE`/`not-sent`. **Never restarted.** |

**Reconnection rules:**
1. **Defaults:** `webSocketTransport` and `sseTransport` recover automatically by default (`reconnect: true`); `pipeTransport` with a factory opts in (`reconnect: true | ReconnectOptions`); a fixed `Pipe` cannot reconnect; `reconnect: false` disables recovery. Transport-level `reconnect` overrides client-level `reconnect`.
2. **Backoff:** Default `initialMs = 250`, `maxMs = 5000`; exponential delay `min(maxMs, initialMs * 2^min(attempt, 10))` with optional jitter capped at `maxMs` (`>= 10ms`). `attempt` resets to `0` ONLY after confirmed recovery (`hello` success on Pipe/WebSocket/multiplexed SSE; `{ t: "ok", id: 1 }` confirmation on pure-GET SSE).
3. **Authentication refresh:** Re-evaluate `authentication()` on every reconnect attempt.
4. **Permanent vs transient handshake errors:**
   - Permanent (`UNAUTHENTICATED`, `FORBIDDEN`, `VERSION`): stop reconnecting immediately, transition transport to `"closed"`, remove its capabilities from `ipc.has(...)`, and terminate all active subscriptions on that transport with that `IpcError`.
   - Transient (network error, socket close, `5xx`, `DISCONNECTED`): remain `"reconnecting"` and schedule next backoff attempt.
5. **No duplicate restoration:** A logical subscription has at most one active wire registration per connection. A subscription created synchronously inside an `onState("open")` observer is already fresh work and MUST NOT be restored twice.
6. **Listener exception isolation:** If a subscriber's `listener(payload)` callback throws synchronously, the transport MUST catch it (never crashing the connection or affecting other operations), cancel that subscription remotely if open, and terminate ONLY that subscription with `IpcError("INTERNAL", ..., { outcome: "unknown" })` (invoking `onError` once if supplied).

---

## 4. Subscription Readiness (`sub.ready`) and Staged Delivery Ordering

Every signal subscription returns an `Unsubscribe` handle (`api.d.ts` §4) that is callable (`sub()`) and exposes `sub.ready: Promise<void>` and `sub.closed: Promise<IpcError | undefined>`.

### 4.1 Normative Guarantees (Client, Backend, and Relays)

1. **`ipc.ready` vs `sub.ready`:** `ipc.ready` means the client is initialized; `sub.ready` means the backend confirmed registration of this specific subscription.
2. **Confirmation before any item (Staged Registration):**
   - Backends MUST validate availability, topic, and permission, complete `onSubscribe`, and stage any items produced during `onSubscribe` BEFORE confirming registration (`04` §4).
   - Backends MUST emit `{ t: "ok", id, f?, fd? }` **before** flushing staged `{ t: "item", id, v?, f?, fd? }` frames or admitting broadcast emissions.
   - If registration fails or is cancelled at any point during async validation or `onSubscribe`, ALL staged items MUST be discarded — a failed or cancelled registration MUST produce **zero** consumer callbacks.
   - For a clean one-shot signal calling `sink.end()` during successful `onSubscribe`, the exact wire & observable order MUST be: confirm (`ok`) → deliver staged items in FIFO order (`item`…) → close cleanly (`end`).
   - Ordinary event signals with no `onSubscribe` hook and no initial snapshot MUST still confirm with `{ t: "ok", id, f?, fd? }`.
3. **Consumer microtask & FIFO delivery ordering:**
   - On initial confirmation, `sub.ready` MUST resolve AND already-attached `sub.ready` continuations (`await sub.ready` / `sub.ready.then(...)`) MUST run **before** the first `listener(payload)` callback is invoked.
   - Items received after confirmation MUST be delivered in strict FIFO order, including across asynchronous payload schema validation (`01` §5).
   - On every reconnect, the new registration attempt MUST independently confirm `{ t: "ok", id, f?, fd? }` matching its active composite key `(attachmentId, f ?? "", fd ?? "", id)` before any items from that new attempt are delivered; items staged or sent by a lost attempt MUST NEVER leak into its replacement.
4. **Settlement Matrix:**

| Event | `sub.ready` (if still pending) | `sub.closed` |
|---|---|---|
| Backend confirms registration (`ok`) | Resolve once | Remains pending |
| Startup or registration fails permanently (`err` / `4xx` / `UNSUPPORTED` / `BAD_INPUT`) | Reject with that `IpcError` | Resolve with same `IpcError` |
| Unsubscribe (`sub()`), `AbortSignal`, `ipc.close()`, or `closeFrame` | Reject with `CANCELLED` | Resolve with `undefined` |
| Transient disconnect on a reconnecting transport | **Remains pending** | **Remains pending** |
| Unexpected disconnect without recovery (`reconnect: false` / fixed pipe) | Reject with `DISCONNECTED` | Resolve with `DISCONNECTED` |
| Clean server end (`end`) after confirmed registration | Already resolved | Resolve with `undefined` |
| Premature `end` from non-compliant peer without prior `ok` | Reject with `DISCONNECTED` | Resolve with `DISCONNECTED` |
| Server failure, revocation, refused restoration, or invalid incoming payload | Reject (if never confirmed) | Resolve with that `IpcError` |

5. **Zero unhandled promise rejections:** Ignoring `sub.ready` or `sub.closed` MUST NEVER cause an unhandled promise rejection. `sub.closed` NEVER rejects.
6. **`onError` callback:** If supplied in `SignalOptions`, MUST be invoked **at most once** — only when `sub.closed` resolves with a non-undefined `IpcError`, NEVER on normal `sub()`, `AbortSignal`, `ipc.close()`, or intermediate reconnect retries.
7. **No resurrection:** Calling `sub()` or aborting `options.signal` MUST stop callbacks immediately and prevent registration even if invoked during `ipc.ready` wait, async topic validation, async `onSubscribe`, or reconnect backoff. If cancellation races with a wire `sub` request, both sides MUST converge to zero active registrations for that handle.

### 4.2 Per-Transport Registration Confirmation Rules

An adapter MUST NEVER falsely claim registration confirmation (sending a request, opening a socket, HTTP `200`, `hello`, HTTP `204` on a control POST, or receiving a child relay frame are all **insufficient**). An adapter incapable of genuine backend confirmation MUST leave signals unavailable (`capabilities.signals = false`).

| Transport | Authoritative Confirmation Mechanism | Forbidden Premature Triggers | Reconnection & Race Handling |
|---|---|---|---|
| **WebSocket (`webSocketTransport`)** | Client sends `{ t: "sub", id, op, i?, f?, fd? }` (monotonic `id` within `(attachmentId, f ?? "", fd ?? "")`). Backend completes staged `startSub` and emits `{ t: "ok", id, f?, fd? }` before any `{ t: "item", id, v?, f?, fd? }` or `{ t: "end", id, f?, fd? }`. Client resolves `sub.ready` ONLY on matching `{ t: "ok", id, f?, fd? }` for the active composite key `(attachmentId, f ?? "", fd ?? "", id)`. | Sending `sub`, socket `open`, `hello`, or receiving `item`. | Disconnect clears `wireId` and `confirmed`; reconnect allocates a fresh monotonic `id` on the new `attachmentId` and independently awaits `{ t: "ok", id, f?, fd? }` matching the new composite key. |
| **Desktop Pipes (`pipeTransport`)** | Identical `{ t: "sub", id, op, i?, f?, fd? }` → `{ t: "ok", id, f?, fd? }` Pipe handshake matched by `(attachmentId, f ?? "", fd ?? "", id)`. | Sending `sub`, `hello`, or `item`. | Factory-backed reconnecting pipe matches WebSocket; fixed pipe terminates with `DISCONNECTED`. |
| **Multiplexed SSE (`GET /events` + `POST /sub`)** | Client opens `GET /events?client=<id>` and receives `hello` carrying unique physical connection token `conn`. Client sends `POST /sub` `{ id, op, i? }` with headers `x-ipc-client`, `x-ipc-conn: <conn>` (plus `x-ipc-frame` and `x-ipc-frame-doc` when relayed). Backend verifies `conn` matches the active SSE stream, completes staged `startSub` keyed by `(attachmentId, f ?? "", fd ?? "", id)`, writes `data: {"t":"ok","id":...,"f?":...,"fd?":...}\n\n` (followed by staged `item`s / `end`) onto that SSE stream, and returns `204` (or `4xx/5xx` `{ error }` on failure). Client resolves `sub.ready` **ONLY upon receiving `{ t: "ok", id, f?, fd? }` matching the active composite key `(attachmentId, f ?? "", fd ?? "", id)` on that active SSE stream**. | Sending `POST /sub`, receiving HTTP `204`, or SSE `hello`. | If `POST /sub` fails transiently (network error, `5xx`, or `410` stale channel) for the **current** `conn` while the SSE reader has not yet observed EOF, the client MUST actively retry registration or trigger SSE channel recovery rather than hanging indefinitely waiting for an unrelated future disconnect. Any `410` or late error belonging to a **superseded** `conn` MUST be ignored. If caller unsubscribes while `POST /sub` is in flight, client MUST send `POST /cancel` (with the same `x-ipc-conn` and any `x-ipc-frame`/`x-ipc-frame-doc`) once `POST /sub` completes so no server subscription leaks. |
| **Pure-GET SSE (`GET /events/<op>?topic=...`)** | Server sends `200 text/event-stream` + `hello`, completes staged `startSub` (wire `id = 1`, with optional `x-ipc-frame` and `x-ipc-frame-doc` when relayed), and writes `data: {"t":"ok","id":1}\n\n` before any staged `item`s / `end` (or `err` and closes). Client resolves `sub.ready` **ONLY on `{ t: "ok", id: 1 }`** matching the current GET `attachmentId`. | HTTP `200` headers or `hello`. | EOF / `5xx` / network error before `ok` keeps `sub.ready` pending across backoff until a fresh GET receives `{ t: "ok", id: 1 }`. HTTP `4xx` or `{ t: "err" }` is terminal. Subsequent reconnects independently await `{ t: "ok", id: 1 }`. |
| **Iframe Relays (`relayPipe` / `relayIframe` / `enableIframeBridge`)** | Parent checks `only` allowlist (`FORBIDDEN` if denied) and subscribes upstream with `{ frame: name, frameDocumentId }`. Parent forwards `{ t: "ok", id }` to child **ONLY after upstream `sub.ready` resolves**, strictly BEFORE forwarding any `{ t: "item", id, v? }` or `{ t: "end", id }` frames (`05` §2.2). | Receiving child `sub` or calling upstream `subscribe()`. | Transient parent disconnect before initial `ok` keeps both parent and child `sub.ready` pending until backend confirms on reconnect; post-ready reconnects independently re-confirm upstream by full composite key and forward any `err` to child. |
| **Custom `onSignal` (`customRoutes`)** | Adapter constructs `Unsubscribe` via `makeUnsubscribe(stop, ready, closed)` and resolves `ready` ONLY upon genuine remote registration confirmation. | Local listener installation or request dispatch. | Adapter-defined (MUST uphold §4.1 guarantees). |

---

## 5. Web Transport Profiles & HTTP / SSE / WebSocket / Range Routes

Let `base` be the configured mount prefix with any trailing `/` stripped (default `"/ipc"`).
`mount.match(request)` MUST return `true` iff `pathname === base || pathname.startsWith(base + "/")`.
Every `op` path segment MUST be encoded with `encodeURIComponent(operation)` and decoded with `decodeURIComponent`.

### 5.1 Origin Guard and CORS

1. On `OPTIONS` matching `base`, respond `204 No Content` with applicable CORS headers.
2. When an inbound request (including WebSocket upgrades passed to `mount.attach(pipe, request)`) carries an `Origin` header:
   - Permitted iff `Origin === new URL(request.url).origin` OR `Origin` is listed in `options.origins`.
   - Otherwise respond `403 Forbidden` with `{ error: { code: "FORBIDDEN", message: "Origin not allowed", outcome: "rejected" } }` (and refuse upgrade).
3. When `Origin` matches an entry in `options.origins`, set:
   - `Access-Control-Allow-Origin: <origin>`
   - `Access-Control-Allow-Headers: content-type, authorization, x-ipc-client, x-ipc-conn, x-ipc-frame, x-ipc-frame-doc`
   - `Access-Control-Allow-Methods: GET, POST, OPTIONS`
   - `Vary: Origin`

### 5.2 Correlation and Authentication Headers

- **`x-ipc-client`:** Logical root `clientId` matching `?client=<id>` on `GET /events` and `GET /ws`. Correlation only — NEVER authentication.
- **`x-ipc-conn`:** Physical multiplexed SSE connection identifier returned in `ServerHelloFrame.conn` from `GET <base>/events`. REQUIRED on `POST <base>/sub`, `POST <base>/cancel`, and `POST <base>/frame-close` so delayed control POSTs from a closed/replaced SSE stream can NEVER affect its replacement.
- **`x-ipc-frame` & `x-ipc-frame-doc`:** Stable human-readable frame name (`x-ipc-frame`) and parent-assigned unique per-document identifier (`x-ipc-frame-doc`, corresponding to `SubscriptionDispatchOptions.frameDocumentId`) stamped by a parent iframe relay on HTTP calls, NDJSON streams, Pure-GET SSE requests, and multiplexed SSE control POSTs. Backend constructs the relayed logical client ID as `${rootId}:${frame}:${frameDocumentId}` (or `${rootId}:${frame}` only if `frameDocumentId` is omitted by a non-reloading custom peer) with `client.frame = frame`.
- **`authorization` & `cookie`:** Extracted as lowercase keys into `info.authentication` and passed to `BackendOptions.context(...)`. On WebSocket `hello`, `{ ...upgradeAuthentication, ...(hello.auth ?? {}) }` is passed so browser WebSockets can supply Bearer tokens via wire `hello.auth`.

### 5.3 The 6 Web Routes

#### Route 1 — Discovery (`GET <base>`)
- **Optional for explicit clients:** Clients using explicit `transports: [...]` (e.g., legacy HTTP JSON, standalone WebSocket, or GET-only SSE) MUST NOT require this route to exist.
- **Response (`200 OK`, `Cache-Control: no-store`):**
  ```json
  {
    "v": 1,
    "services": { "notes": { "get": "call", "changed": "signal", "export": "stream" } },
    "http": true,
    "streams": false,
    "sse": "/ipc/events",
    "ws": "/ipc/ws"
  }
  ```
  - `http`: boolean — `true` iff Route 2 (`POST <base>/call/<op>`) is enabled.
  - `streams`: boolean — `true` iff Route 3 (`POST <base>/stream/<op>`) is enabled (default `false`; if omitted by a server, clients MUST treat it as `false`).
  - `sse`: string path (`${base}/events`) present ONLY when SSE is enabled.
  - `ws`: string path (`${base}/ws`) present ONLY when `WebMountOptions.webSocket !== false`.
  - A server MUST advertise ONLY the facilities it actually enables and serves.

#### Route 2 — HTTP JSON Call (`POST <base>/call/<op>`) — *HTTP JSON-Only Profile*
- **Enabled when:** `http !== false` (default `true`).
- Requires **zero** persistent connections, **zero** streaming decoders, **zero** SSE/WebSocket/NDJSON support.
- **Request:** `POST <base>/call/<encodeURIComponent(operation)>`, optional `x-ipc-client`, optional `x-ipc-frame` + `x-ipc-frame-doc`, body = UTF-8 JSON input or 0-byte empty body (`undefined`). Server MUST accept a 0-byte body regardless of `Content-Type`; malformed non-empty JSON MUST return `400 Bad Request` (`BAD_INPUT`/`rejected`).
- **Response:**
  - `result === undefined`: `204 No Content`, empty body.
  - Defined `result` (including `null`): `200 OK`, `Content-Type: application/json`, body = JSON.
  - Failure: status from `01` §4.3 (unknown custom code: `500` if `outcome === "unknown"`, else `400`), JSON body `{ error: WireError }` (with required `outcome`).

#### Route 3 — HTTP NDJSON Stream (`POST <base>/stream/<op>`) — *HTTP NDJSON Profile*
- **Enabled when:** `streams === true` (default `false`; independently configurable from `http`).
- **Request:** Same headers & body rules as Route 2 (including `400 BAD_INPUT` on malformed JSON).
- **Pre-stream refusal** (`only` allowlist, unknown operation, `context()`, input schema `BAD_INPUT`): JSON error response (`4xx/5xx`, `{ error }`) before starting stream.
- **Streaming response (`200 OK`):**
  - Headers: `Content-Type: application/x-ndjson; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Idle timeout MUST be disabled.
  - Server MUST pull from the generator lazily via response stream backpressure (`pull()`).
  - Lines (`\n`-delimited JSON): `{"t":"item","v":...}\n`, then MUST terminate with `{"t":"end"}\n` or `{"t":"err","e":...}\n`.
  - Premature EOF without `{"t":"end"}` MUST fail the client iterator with `DISCONNECTED`/`unknown` (§3.2).
  - Cancelling one stream response MUST abort its backend generator without affecting other requests or subscriptions.

#### Route 4a — Multiplexed SSE (`GET <base>/events` + `POST /sub`, `/cancel`, `/frame-close`) — *Multiplexed SSE Profile*
- **Enabled when:** `sse !== false` and `http !== false` (or control POSTs enabled).
- **`GET <base>/events?client=<id>`:**
  - Authenticates via `context()` before opening stream.
  - Creates a new physical attachment (`attachmentId`) with a fresh, unique, opaque connection identifier `conn` (e.g., CSPRNG UUID). If a previous multiplexed SSE channel exists for the same `client` ID, tears down ONLY that prior SSE channel's attachment (NEVER touching an unrelated WebSocket attachment for the same `client` ID).
  - Headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`. Idle timeout disabled.
  - Emits `data: {"t":"hello","v":1,"client":...,"services":...,"conn":"<connId>"}\n\n`, then `: ping\n\n` keepalives (default `ssePingMs = 15000`, ignored by clients), and `data: <WireFrame>\n\n` for `ok`, `item`, `end`, `err` (carrying `f?`, `fd?`).
- **`POST <base>/sub`, `POST <base>/cancel`, `POST <base>/frame-close`:**
  - MUST include BOTH `x-ipc-client` AND `x-ipc-conn`.
  - Server MUST verify that an active multiplexed SSE channel exists for `x-ipc-client` **AND** that `x-ipc-conn` matches that channel's exact current `conn` identifier. If missing, unknown, or stale (belonging to a closed/replaced SSE connection), the server MUST reject with **`410 Gone`** (`{ error: { code: "DISCONNECTED", message: ..., outcome: "unknown" } }`) and MUST NOT mutate the replacement SSE channel.
  - Optional `x-ipc-frame` + `x-ipc-frame-doc` identify the relayed iframe document peer `${rootId}:${frame}:${frameDocumentId}` with `client.frame = frame`.
  - `POST /sub` `{ id, op, i? }`: runs staged `startSub` (`04` §4) keyed by `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`, writing `ok` → staged `item`s (→ `end`) or `err` (carrying `f?`, `fd?`) onto the matching SSE channel; responds `204` on registration or `{ error }` (`4xx/5xx`) on registration failure.
  - `POST /cancel` `{ id }`: tears down subscription `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` on the matching SSE channel, returns `204`.
  - `POST /frame-close` `{ f, fd? }`: tears down ONLY the peer matching `(f, fd)` (or frame `f` if `fd` omitted) on the matching SSE channel, returns `204`.

#### Route 4b — Pure-GET SSE (`GET <base>/events/<op>?client=<id>&topic=<json>`) — *Pure-GET SSE Profile*
- **Enabled when:** `sse !== false`. Requires **zero** `POST` routes.
- Supports optional `x-ipc-frame` and `x-ipc-frame-doc` headers when a parent iframe relay forwards a Pure-GET SSE subscription (deriving the exact logical `ClientInfo` `{ id: "${rootId}:${frame}:${frameDocumentId}", transport: "http", frame }`).
- Malformed `?topic=` JSON MUST return `400 Bad Request` (`BAD_INPUT`/`rejected`).
- Authenticates via `context()` before opening stream.
- Registers `request.signal` abort cleanup BEFORE awaiting `startSub`.
- Opens `text/event-stream` (`Cache-Control: no-cache`, `X-Accel-Buffering: no`), emits `hello`, then executes staged `startSub` (wire `id = 1`), emitting `ok` → staged `item`s → live `item`s → terminal `end` or `err` (closing stream on `end`/`err`).
- Each GET stream is an independent physical attachment; closing one leaves sibling GET subscriptions intact. Closing the client MUST abort every active GET stream.

#### Route 5 — WebSocket (`GET <base>/ws?client=<id>`) — *WebSocket Profile*
- **Enabled when:** `WebMountOptions.webSocket !== false` (default `true`).
- Upgrades to the 11-frame Pipe protocol (§2). Works standalone with `{ http: false, streams: false, sse: false, webSocket: true }` (zero HTTP RPC endpoints).
- Host upgrades the connection and passes `(pipe, originalUpgradeRequest)` to `mount.attach(pipe, request)` (applying `origins`, `only`, and `context()` authentication extraction identically to HTTP routes).

#### Route 6 — Range-Capable File Serving (`GET <base>/file/<token>/<name>`) — *Resource URL Profile*
- Unknown/revoked `<token>` or missing file → `404 Not Found`.
- Sets `Accept-Ranges: bytes`, `Content-Type`, and `Cache-Control: private, max-age=60`.
- **No `Range` header:** `200 OK`, `Content-Length: <size>`, full file body.
- **`Range` header present:**
  - Single byte-range grammar `^bytes=(\d*)-(\d*)$` (trimmed):
    - `bytes=<start>-<end>` → `start = Number(m[1])`, `end = min(size - 1, Number(m[2]))`.
    - `bytes=<start>-` → `start = Number(m[1])`, `end = size - 1`.
    - `bytes=-<suffix>` → if `suffix <= 0` or `size === 0`, return `416`; else `start = max(0, size - suffix)`, `end = size - 1`.
  - Invalid syntax, empty bounds, `start > end`, or `start >= size` → `416 Range Not Satisfiable` with `Content-Range: bytes */<size>`.
  - Valid range → `206 Partial Content`, `Content-Range: bytes <start>-<end>/<size>`, `Content-Length: <end - start + 1>`, byte slice `[start, end + 1)`.

### 5.4 Client SSE Parsing, HTTP Error Revival Precedence, and Proxy Errors

1. **Client SSE reader:** MUST read `text/event-stream` via `fetch` + `ReadableStream` (not browser `EventSource`, which omits custom authentication headers and hides HTTP status codes). MUST normalize `\r\n` → `\n`, join consecutive `data:` lines with `\n`, dispatch on blank line, ignore comment lines (`: ...`), and immediately cancel its `ReadableStreamDefaultReader` when the abort signal fires.
2. **HTTP error revival precedence (structured IPC error BEFORE HTTP status mapping):** When `!response.ok`, the client MUST evaluate the response in this exact order:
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
3. **Fetch network failures:** MUST be wrapped as `IpcError("DISCONNECTED", ..., { outcome: dispatched ? "unknown" : "not-sent" })`, never `"INTERNAL"`.
