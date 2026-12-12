# 04 — Ordered Duplex Pipe Protocol, State Machines, Readiness, and Recovery (`@mrowr/ipc`)

This document defines **Core Wire Interoperability** for every ordered duplex carrier — Unix domain sockets, Windows named pipes, subprocess/worker channels, native desktop WebView bridges, iframe `MessagePort` relays, WebSockets (`@mrowr/ipc.web`), and in-memory test pairs (`createMemoryPipePair`). Independent implementations in any language claiming Pipe or WebSocket interoperability MUST obey the exact wire formats, composite operation ID scoping, ordering guarantees, and state transitions specified here.

---

## 1. The `Pipe` Contract (Ordered Duplex Pipe Profile)

TypeScript declaration: [`api.d.ts`](./api.d.ts) §6 (`Pipe`).

Every ordered duplex carrier implements `Pipe` (`send`, `onMessage`, optional `onClose`, optional `close`) with four mandatory invariants:

1. **FIFO ordering:** Messages delivered via `onMessage` MUST arrive in the exact order sent by the peer's `send`.
2. **Whole-frame delivery:** One `send(text)` produces exactly one `onMessage(text)` callback with the complete UTF-8 JSON string.
3. **Post-close safety:** `send(text)` after close MUST be a safe no-op (never throw synchronously). `close()` MUST be idempotent.
4. **Single close delivery:** Registered `onClose` callbacks MUST be invoked at most once when the pipe terminates. Hosts that cannot signal close through the pipe itself MUST arrange explicit retirement via the detach function returned by `backend.attach(...)`.

---

## 2. The 11-Frame JSON Wire Protocol (Protocol Version `1`)

Every message on a `Pipe` (and every `data:` event on SSE streams in [`05-web.md`](./05-web.md)) is a single UTF-8 JSON object discriminated by string field `type`. All JSON properties and frame discriminator values use camelCase and align 1:1 with the public TypeScript API terminology.

### 2.1 Normative Wire Frame Schemas

```ts
type ClientHelloFrame = {
  type: "hello";
  version: number;                         // MUST be 1
  clientId?: string;                       // Logical client UUID (correlation only, never authentication)
  authentication?: Record<string, string>; // Optional credentials (e.g. { authorization: "Bearer ..." })
};

type ServerHelloFrame = {
  type: "hello";
  version: 1;
  client?: ClientInfo;                     // Present on success
  services?: ServiceManifest | null;       // Present on success; null = wildcard
  capabilities?: TransportCapabilities;    // Optional capability intersection (relays)
  connectionId?: string;                   // REQUIRED on multiplexed SSE hello; unique per physical SSE stream
  error?: WireError;                       // Present ONLY on handshake rejection
};

type WireFrame =
  | ClientHelloFrame
  | ServerHelloFrame
  | { type: "call";       id: number; operation: string; input?: unknown; frame?: string; frameDocumentId?: string }
  | { type: "stream";     id: number; operation: string; input?: unknown; frame?: string; frameDocumentId?: string }
  | { type: "subscribe";  id: number; operation: string; topic?: unknown; frame?: string; frameDocumentId?: string }
  | { type: "ok";         id: number; value?: unknown; frame?: string; frameDocumentId?: string }
  | { type: "item";       id: number; value?: unknown; frame?: string; frameDocumentId?: string }
  | { type: "end";        id: number; frame?: string; frameDocumentId?: string }
  | { type: "error";      id: number; error: WireError; frame?: string; frameDocumentId?: string }
  | { type: "cancel";     id: number; frame?: string; frameDocumentId?: string }
  | { type: "credit";     id: number; credits: number; frame?: string; frameDocumentId?: string }
  | { type: "closeFrame"; frame: string; frameDocumentId?: string };
```

**Representative serialized JSON frames:**

```json
{"type":"call","id":1,"operation":"notes.get","input":{"id":"123"}}
{"type":"subscribe","id":2,"operation":"notes.changed","topic":{"noteId":"123"}}
{"type":"ok","id":2}
{"type":"item","id":2,"value":{"title":"Hello"}}
{"type":"credit","id":3,"credits":16}
{"type":"error","id":1,"error":{"code":"NOT_FOUND","message":"Missing note","outcome":"rejected"}}
{"type":"closeFrame","frame":"inspector","frameDocumentId":"doc-2"}
```

### 2.2 Frame Summary (`→` Client to Backend, `←` Backend to Client)

| `type` | Dir | Required | Optional | Meaning |
|---|---|---|---|---|
| `hello` | → | `version` | `clientId`, `authentication` | Opens or resets a pipe session. Client MUST speak first. |
| `hello` | ← | `version` | `client`, `services`, `capabilities`, `connectionId`, `error` | Confirms session + manifest (and physical `connectionId` token on multiplexed SSE), or rejects handshake with `error`. |
| `call` | → | `id`, `operation` | `input`, `frame`, `frameDocumentId` | Starts a single-reply call. Omitted `input` = `undefined`. `frame` = frame name, `frameDocumentId` = unique frame-document ID (both present on relayed frames). |
| `stream` | → | `id`, `operation` | `input`, `frame`, `frameDocumentId` | Starts a caller-only ordered stream with `32` implicit initial credits. |
| `subscribe` | → | `id`, `operation` | `topic`, `frame`, `frameDocumentId` | Requests registration of a signal subscription. Omitted `topic` = zero-topic (`undefined`). |
| `ok` | ← | `id` | `value`, `frame`, `frameDocumentId` | Terminal reply for `call` (omitted `value` = `undefined`), **OR** registration confirmation for `subscribe` (`value` omitted; MUST precede any `item` or `end` for that subscription). |
| `item` | ← | `id` | `value`, `frame`, `frameDocumentId` | One yielded item of a `stream` OR one delivered event/snapshot of a confirmed `subscribe`. Omitted `value` = `undefined`. |
| `end` | ← | `id` | `frame`, `frameDocumentId` | Explicit clean completion of a `stream` or finite `subscribe`. |
| `error` | ← | `id`, `error` | `frame`, `frameDocumentId` | Terminal error for a `call`, `stream`, or `subscribe` (`error.outcome` REQUIRED). |
| `cancel` | → | `id` | `frame`, `frameDocumentId` | Cancels an active `call`, stops a `stream`, or unsubscribes a `subscribe`. |
| `credit` | → | `id`, `credits` | `frame`, `frameDocumentId` | Grants `credits` (`credits > 0` integer) additional item credits to an active `stream`. |
| `closeFrame` | → | `frame` | `frameDocumentId` | Retires ONLY the relayed frame document `(frame, frameDocumentId)` (or `frame` if `frameDocumentId` omitted) on this connection. |

### 2.3 Composite Operation Identity, Attachment Isolation, and Reload Rules

1. **Monotonic non-reusable operation IDs & composite key (REQUIRED):**
   - Within a live physical connection/session and frame-document namespace `(frame ?? "", frameDocumentId ?? "")`, every client-allocated operation ID (`call`, `stream`, `subscribe`) MUST be a positive integer (`1 <= id <= Number.MAX_SAFE_INTEGER`) that is **NEVER reused** for the lifetime of that connection/session and frame-document namespace.
   - A strictly monotonically increasing counter starting at `1` (incremented on every new `call`, `stream`, or `subscribe`) satisfies this requirement.
   - Because IDs are never reused within a live connection/frame-document, a delayed reply (`ok`, `item`, `end`, `error`) for a timed-out or cancelled operation can NEVER accidentally settle a newer operation.
   - Both endpoints MUST key EVERY operation — including calls, streams, subscriptions, replies (`ok`, `item`, `end`, `error`), cancellations (`cancel`), and stream credits (`credit`) — by the full composite identity:
     **`(attachmentId, frame ?? "", frameDocumentId ?? "", id)`** — NEVER by `id` alone and NEVER by `(frame ?? "", id)` without `frameDocumentId` and `attachmentId`. On relayed frames, distinct `frameDocumentId` prevents a reloaded document starting at `id = 1` from colliding with late frames of the previous document occupying the same frame name `frame`.
2. **Physical attachment isolation:**
   - Every live connection (Pipe, WebSocket, Multiplexed SSE stream, Pure-GET SSE stream) and every registration attempt has a distinct internal lifetime (`attachmentId`).
   - Late messages, closes, `context()` resolutions, acknowledgements, or HTTP control responses from a closed or superseded connection MUST be ignored and MUST NEVER cancel, mutate, or remove work belonging to a replacement connection or another active connection of the same logical client.
3. **Client speaks first & version check:**
   - All non-`hello` frames received before a successful `hello` handshake MUST be ignored.
   - If `hello.version !== 1`, backend MUST reply `{ type: "hello", version: 1, error: { code: "VERSION", message: ..., outcome: "rejected" } }` and refuse the session.
4. **Second `hello` = Document Reload:**
   - Receiving a second `hello` on an already-open Pipe signifies a document reload on that bridge.
   - The backend MUST first retire the **entire** previous document attachment on that pipe (root frame and all relayed `(frame, frameDocumentId)` frames — aborting all in-flight calls/streams, disposing all subscriptions, and clearing document-owned state) BEFORE resolving `context()` and establishing a fresh attachment with the new document's logical identity.
   - Any late replies or async cleanup from the retired document MUST NOT leak onto the replacement document.
5. **Malformed, unknown, or retired frames:**
   - Invalid JSON, non-object payloads, missing string `type`, unknown `type`, unknown extra fields, and any frame (`ok`, `item`, `end`, `error`, `cancel`, `credit`) targeting an unknown or retired composite key **`(attachmentId, frame ?? "", frameDocumentId ?? "", id)`** (including frames belonging to a retired `frameDocumentId` or a superseded connection `attachmentId`) MUST be silently ignored without tearing down the connection.
6. **Failed initial handshake:**
   - If initial `connect()` fails (transport error or `hello.error`), the client transport MUST close the pipe, transition to `state = "closed"`, reject `connect()` / `ipc.ready`, and MUST NOT start a background reconnect loop.

---

## 3. Operation State Machines & Flow Control

### 3.1 `call`

- **Single execution:** Each `call` invocation causes at most one dispatch and at most one backend handler execution, settling its Promise exactly once.
- **Pre-dispatch failures (always `outcome: "not-sent"`):** invalid `timeoutMs` (`BAD_INPUT`), client input schema failure (`BAD_INPUT`), non-portable input (`BAD_INPUT`), pre-aborted `AbortSignal` (`CANCELLED`), unsupported operation (`UNSUPPORTED`), transport `"reconnecting"` (`OFFLINE`), transport `"closed"` (`DISCONNECTED`).
- **Post-dispatch settlement (matched strictly by composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`):**
  - `{ type: "ok", id, value?, frame?, frameDocumentId? }` → validate optional output schema (failure rejects with `BAD_INPUT`/`unknown`), resolve with `value` (`undefined` if omitted).
  - `{ type: "error", id, error, frame?, frameDocumentId? }` → normalize missing, invalid, or `"not-sent"` `error.outcome` to `"unknown"` (`01` §4.2), reject with revived `IpcError`.
  - Abort / `timeoutMs` → send `{ type: "cancel", id, frame?, frameDocumentId? }` (or abort underlying transport request), reject `CANCELLED`/`TIMEOUT` (`outcome: "unknown"`).
  - Unexpected disconnect → reject `DISCONNECTED` (`outcome: "unknown"`). **MUST NEVER replay.**
- **Backend cancellation:** On `{ type: "cancel", id, frame?, frameDocumentId? }` matching `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`, matching `closeFrame`, reload, or disconnect, backend MUST abort `context.signal` and suppress any subsequent `ok`/`error`.

### 3.2 `stream` (Single-Use, Explicit Completion, and Credit Pacing)

1. **Single-use, lazy start:**
   - A `stream` invocation returns a **single-use** `AsyncIterable<Item>`.
   - Work (waiting for `ipc.ready`, validating input, dispatching, starting `timeoutMs`) MUST begin upon **first iteration** (`[Symbol.asyncIterator]()` / first `next()`), validating input once and dispatching once even when both input and item schemas are attached.
   - Attempting to obtain a **second** iterator from the same `AsyncIterable` run MUST fail synchronously or on first `next()` with `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`.
2. **Explicit completion required (Premature EOF = Failure):**
   - Clean completion (`{ done: true }`) requires positive evidence that the producer finished: an explicit `{ type: "end", id, frame?, frameDocumentId? }` frame matching `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` under the Pipe profile, or `{"type":"end"}` under the HTTP NDJSON profile (`05-web.md`).
   - If a pipe closes or an HTTP NDJSON response body reaches EOF without an explicit `end` frame — even after delivering valid items — the client MUST fail the iterator with `IpcError("DISCONNECTED", ..., { outcome: "unknown" })`. Implementations MUST NEVER convert a truncated stream into normal completion.
3. **Early exit & cancellation:**
   - Leaving iteration early (`break`, `return`, consumer throw → `iterator.return()`), `AbortSignal`, or `timeoutMs` MUST immediately stop local delivery, send `{ type: "cancel", id, frame?, frameDocumentId? }` (or cancel an HTTP stream reader), and NOT manufacture an unhandled error on normal `break`.
   - On matching `{ type: "cancel", id, frame?, frameDocumentId? }`, matching `closeFrame`, reload, or disconnect, backend MUST abort `context.signal`, unblock any credit/drain wait, and invoke `await iterator.return?.()` so the generator's `finally` block ALWAYS runs.
   - Streams MUST NEVER automatically restart on reconnect.
4. **Bounded buffering & credit pacing (`INITIAL_STREAM_CREDITS = 32`):**
   - Each hop (backend → pipe, parent relay → child pipe) MUST maintain bounded buffering.
   - Under the Pipe profile, `{ type: "stream", id, operation, input?, frame?, frameDocumentId? }` implicitly grants `32` item credits to the stream keyed by `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` per hop.
   - Backend decrements `credits` by `1` per `{ type: "item", id, value?, frame?, frameDocumentId? }` sent and MUST pause calling `iterator.next()` while `credits <= 0` until `{ type: "credit", id, credits, frame?, frameDocumentId? }` matching the exact composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` adds `floor(max(0, credits))` credits or `context.signal` aborts. Credits targeting an unknown or retired `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` MUST be silently ignored.
   - Client increments its consumed counter ONLY when an item is yielded to the caller (NOT merely received into a buffer) and sends `{ type: "credit", id, credits: 16, frame?, frameDocumentId? }` (carrying the stream's `frame` and `frameDocumentId` when relayed) after every `16` consumed items (or earlier, provided outstanding unconsumed items cannot exceed `32`).
   - Signals MUST NOT consume stream credits.
   - If a duplex carrier pauses sends due to write-buffer backpressure (e.g. Bun `socket.send() === -1`), when the carrier drains it MUST wake **ALL** paused streams on that connection (not merely one stored callback).

### 3.3 `signal` Recovery Policy

| Primitive | Unexpected Disconnection Behavior |
|---|---|
| `call` | In-flight rejects `DISCONNECTED`/`unknown`. Calls while `"reconnecting"` reject `OFFLINE`/`not-sent`. **Never replayed.** |
| `signal` | Logically active across transient drops until unsubscribed, aborted, permanently rejected, ended by server, or closed. Automatically restored and independently re-confirmed on reconnect. |
| `stream` | Active run fails `DISCONNECTED`/`unknown`. Streams while `"reconnecting"` fail `OFFLINE`/`not-sent`. **Never restarted.** |

**Reconnection rules:**
1. **Defaults:** `pipeTransport` with a factory opts in (`reconnect: true | ReconnectOptions`); a fixed `Pipe` cannot reconnect; `reconnect: false` disables recovery. Web transports (`webSocketTransport`, `sseTransport` in `05-web.md`) recover automatically by default (`reconnect: true`). Transport-level `reconnect` overrides client-level `reconnect`.
2. **Backoff:** Default `initialMs = 250`, `maxMs = 5000`; exponential delay `min(maxMs, initialMs * 2^min(attempt, 10))` with optional jitter capped at `maxMs` (`>= 10ms`). `attempt` resets to `0` ONLY after confirmed recovery (`hello` success on Pipe/WebSocket/multiplexed SSE; `{ type: "ok", id: 1 }` confirmation on pure-GET SSE).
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
   - Backends MUST validate availability, topic, and permission, complete `onSubscribe`, and stage any items produced during `onSubscribe` BEFORE confirming registration (`03-backend-api.md` §4).
   - Backends MUST emit `{ type: "ok", id, frame?, frameDocumentId? }` **before** flushing staged `{ type: "item", id, value?, frame?, frameDocumentId? }` frames or admitting broadcast emissions.
   - If registration fails or is cancelled at any point during async validation or `onSubscribe`, ALL staged items MUST be discarded — a failed or cancelled registration MUST produce **zero** consumer callbacks.
   - For a clean one-shot signal calling `sink.end()` during successful `onSubscribe`, the exact wire & observable order MUST be: confirm (`ok`) → deliver staged items in FIFO order (`item`…) → close cleanly (`end`).
   - Ordinary event signals with no `onSubscribe` hook and no initial snapshot MUST still confirm with `{ type: "ok", id, frame?, frameDocumentId? }`.
3. **Consumer microtask & FIFO delivery ordering:**
   - On initial confirmation, `sub.ready` MUST resolve AND already-attached `sub.ready` continuations (`await sub.ready` / `sub.ready.then(...)`) MUST run **before** the first `listener(payload)` callback is invoked.
   - Items received after confirmation MUST be delivered in strict FIFO order, including across asynchronous payload schema validation (`01` §5).
   - On every reconnect, the new registration attempt MUST independently confirm `{ type: "ok", id, frame?, frameDocumentId? }` matching its active composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` before any items from that new attempt are delivered; items staged or sent by a lost attempt MUST NEVER leak into its replacement.
4. **Settlement Matrix:**

| Event | `sub.ready` (if still pending) | `sub.closed` |
|---|---|---|
| Backend confirms registration (`ok`) | Resolve once | Remains pending |
| Startup or registration fails permanently (`error` / `4xx` / `UNSUPPORTED` / `BAD_INPUT`) | Reject with that `IpcError` | Resolve with same `IpcError` |
| Unsubscribe (`sub()`), `AbortSignal`, `ipc.close()`, or `closeFrame` | Reject with `CANCELLED` | Resolve with `undefined` |
| Transient disconnect on a reconnecting transport | **Remains pending** | **Remains pending** |
| Unexpected disconnect without recovery (`reconnect: false` / fixed pipe) | Reject with `DISCONNECTED` | Resolve with `DISCONNECTED` |
| Clean server end (`end`) after confirmed registration | Already resolved | Resolve with `undefined` |
| Premature `end` from non-compliant peer without prior `ok` | Reject with `DISCONNECTED` | Resolve with `DISCONNECTED` |
| Server failure, revocation, refused restoration, or invalid incoming payload | Reject (if never confirmed) | Resolve with that `IpcError` |

5. **Zero unhandled promise rejections:** Ignoring `sub.ready` or `sub.closed` MUST NEVER cause an unhandled promise rejection. `sub.closed` NEVER rejects.
6. **`onError` callback:** If supplied in `SignalOptions`, MUST be invoked **at most once** — only when `sub.closed` resolves with a non-undefined `IpcError`, NEVER on normal `sub()`, `AbortSignal`, `ipc.close()`, or intermediate reconnect retries.
7. **No resurrection:** Calling `sub()` or aborting `options.signal` MUST stop callbacks immediately and prevent registration even if invoked during `ipc.ready` wait (including discovery), async topic validation, async `onSubscribe`, or reconnect backoff. If cancellation races with a wire `subscribe` request, both sides MUST converge to zero active registrations for that handle.

### 4.2 Core Carrier Registration Confirmation Rules

An adapter MUST NEVER falsely claim registration confirmation (sending a request, opening a socket/pipe, `hello`, or receiving a child relay frame are all **insufficient**). An adapter incapable of genuine backend confirmation MUST leave signals unavailable (`capabilities.signals = false`).

| Carrier | Authoritative Confirmation Mechanism | Forbidden Premature Triggers | Reconnection & Race Handling |
|---|---|---|---|
| **Ordered Duplex Pipe (`pipeTransport`)** | Client sends `{ type: "subscribe", id, operation, topic?, frame?, frameDocumentId? }` (monotonic `id` within `(attachmentId, frame ?? "", frameDocumentId ?? "")`). Backend completes staged `startSubscription` and emits `{ type: "ok", id, frame?, frameDocumentId? }` before any `{ type: "item", id, value?, frame?, frameDocumentId? }` or `{ type: "end", id, frame?, frameDocumentId? }`. Client resolves `sub.ready` ONLY on matching `{ type: "ok", id, frame?, frameDocumentId? }` for the active composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`. | Sending `subscribe`, `hello`, or receiving `item`. | Disconnect clears `wireId` and `confirmed`; factory-backed reconnect allocates a fresh monotonic `id` on the new `attachmentId` and independently awaits `{ type: "ok", id, frame?, frameDocumentId? }`; fixed pipe terminates with `DISCONNECTED`. |
| **Core Relay (`ipc.relayPipe`)** | Parent checks `only` allowlist (`FORBIDDEN` if denied) and subscribes upstream with `{ frame: name, frameDocumentId }`. Parent forwards `{ type: "ok", id }` to child **ONLY after upstream `sub.ready` resolves**, strictly BEFORE forwarding any `{ type: "item", id, value? }` or `{ type: "end", id }` frames (`02` §5). | Receiving child `subscribe` or calling upstream `subscribe()`. | Transient parent disconnect before initial `ok` keeps both parent and child `sub.ready` pending until backend confirms on reconnect; post-ready reconnects independently re-confirm upstream by full composite key and forward any `error` to child. |
| **Custom `onSignal` (`customRoutes`)** | Adapter constructs `Unsubscribe` via `makeUnsubscribe(stop, ready, closed)` and resolves `ready` ONLY upon genuine remote registration confirmation. | Local listener installation or request dispatch. | Adapter-defined (MUST uphold §4.1 guarantees). |

*(WebSocket, Multiplexed SSE, and Pure-GET SSE confirmation rules live in [`05-web.md`](./05-web.md) §5.3.)*
