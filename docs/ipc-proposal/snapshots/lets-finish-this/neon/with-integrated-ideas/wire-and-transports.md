# Layer 1: Transports, Composition & Wire Protocol

This is the complete specification of everything underneath `defineService` and `ipc.use`. It fits on one page so a second backend (Rust, C++, Go) or a new host adapter (Electron, Tauri 2, Qt) can be written cleanly in an afternoon.

---

## 1. The Operation-Level `Transport` SPI (Layer 1A)

A transport does **not** have to pretend to be a stateful duplex socket. It declares only the operation kinds it can actually carry:

```ts
export interface TransportCapabilities {
  readonly calls: boolean;
  readonly streams: boolean;
  readonly signals: boolean;
}

export interface Transport {
  readonly label: string;                      // diagnostics only: "http", "sse", "ws", "host", "iframe", "memory"
  readonly capabilities: TransportCapabilities;
  readonly services: ServiceManifest | null;   // null = wildcard for supported kinds; object = advertised ops
  readonly client?: ClientInfo;
  readonly state: "connecting" | "open" | "reconnecting" | "closed";

  connect?(): Promise<void>;
  onStateChange?(cb: () => void): () => void;
  call?(op: string, input: unknown, opts: DispatchOpts): Promise<unknown>;
  stream?(op: string, input: unknown, opts: DispatchOpts): AsyncIterable<unknown>;
  subscribe?(op: string, topic: unknown, onItem: (v: unknown) => void, opts: { signal?: AbortSignal; frame?: string }): Unsubscribe;
  closeFrame?(frame: string): void;
  close?(): void;
}
```

### Routing & Ownership Rules
1. **Explicit per-member ownership (`via(t).only(...)`, `.calls(...)`, `.signals(...)`, `.streams(...)`, `.all(...)`, and `customRoutes(...)`):** every explicitly assigned member has **exactly one** owning transport. Assigning the same member twice or assigning a member to a transport whose `capabilities[kind]` is `false` throws `IpcError("CONFIG_ERROR", { outcome: "not-sent" })` synchronously during `createIpc(...)`.
2. **Wildcard fallback (`via(t).fallback()` or a bare `Transport`):** handles unassigned operations of its supported kinds. At most one fallback transport may claim each kind (`call`, `stream`, `signal`); two fallbacks supporting the same kind throw `CONFIG_ERROR` synchronously during `createIpc(...)`.
3. **Order-independent resolution:** explicit owners always take precedence over fallbacks regardless of array order, and reordering entries in `transports: [...]` cannot change where any operation executes.
4. **No match & zero silent migration:** if neither an explicit owner nor a matching fallback serves `(op, kind)` (or its advertised `services` manifest omits the op), `ipc.has(...)` is `false` and invoking fails locally without network I/O with `IpcError("UNSUPPORTED", { outcome: "not-sent" })`. Once resolved to a transport, a failure or server refusal never silently migrates or replays onto another transport.
5. **Auto-discovery (`createIpc({ url })`):** remains available for cooperating backends via `GET /ipc`, registering the discovered transport(s) through the same conflict-checked routing table.

---

## 2. The Pipe Protocol — 11 JSON Frames (Layer 1B)

Every bidirectional carrier — **WebSocket, Sweetview webview bridge, Electron IPC, Tauri 2 `invoke` + `Channel`, Rust `wry`, C++ Qt `QWebChannel`, iframe `MessagePort`, and in-memory tests** — only supplies a 3-method ordered text `Pipe`:

```ts
export interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): (() => void) | void;
  onClose?(cb: (reason?: string) => void): (() => void) | void;
  close?(reason?: string): void;
}
```

### Frame Table (`→` page to backend, `←` backend to page)

One JSON object per message. Operations are named `<service>.<member>` (no dots inside service names). All three active operation kinds (`call`, `stream`, `sub`) share one `(f, id)` table and cancel with one `cancel` frame:

| `t` | Dir | Fields | Meaning |
|---|---|---|---|
| `hello` | → | `v: 1`, `client?`, `auth?` | First frame on a pipe. `client` is a stable UUID chosen by the page; `auth` carries headers/tokens. |
| `hello` | ← | `v: 1`, `client`, `services`, `caps?` (or `error`) | Backend confirms resolved `ClientInfo` (`{ id, transport, window?, frame? }`) and advertised `ServiceManifest`, or rejects with `error`. |
| `call` | → | `id`, `op`, `i?`, `f?` | Invoke call `op` with input `i`. Optional `f` is stamped by a parent page relaying an iframe. |
| `ok` | ← | `id`, `v?`, `f?` | Successful call result `v`, **or** backend confirmation that `sub` registration succeeded (`v` omitted). |
| `stream` | → | `id`, `op`, `i?`, `f?` | Start ordered stream `op` with initial credit window `32`. |
| `sub` | → | `id`, `op`, `i?`, `f?` | Subscribe to signal `op` (optional topic `i`). Confirmed by `ok` once registered on the backend. |
| `item` | ← | `id`, `v`, `f?` | One item of a `stream` **or** one event/snapshot of a `sub`. |
| `end` | ← | `id`, `f?` | Clean completion of a `stream` or finite `sub`. |
| `err` | ← | `id`, `e`, `f?` | Terminal error `{ code, message, outcome?, data? }` for a `call`, `stream`, or `sub`. |
| `cancel` | → | `id`, `f?` | Cancel in-flight `call`, stop `stream` (runs generator `finally`), or unsubscribe `sub`. |
| `credit` | → | `id`, `n`, `f?` | Refill `n` items of flow-control credit for an active pipe `stream` (sent when half the 32-item window is consumed). |
| `frame_close` | → | `f` | Parent notifies backend that relayed iframe `f` reloaded or unmounted; abort ONLY `f`'s ops & subs. |

### Annotated Session Transcript

```text
→ {"t":"hello","v":1,"client":"c9a1..."}
← {"t":"hello","v":1,"client":{"id":"c9a1...","transport":"native","window":"win-1"},
   "services":{"notes":{"get":"call","rename":"call","changed":"signal","export":"stream"}}}

→ {"t":"sub","id":1,"op":"notes.changed","i":{"noteId":"n1"}}
← {"t":"ok","id":1}                                                        # backend confirmed sub registration -> sub.ready resolves!
← {"t":"item","id":1,"v":{"id":"n1","title":"Draft","rev":1}}              # initial snapshot from onSubscribe

→ {"t":"call","id":2,"op":"notes.rename","i":{"id":"n1","title":"Final","ifRev":1},"f":"iframe-2"}
← {"t":"item","id":1,"v":{"id":"n1","title":"Final","rev":2}}              # live update to main frame
← {"t":"ok","id":2,"v":{"id":"n1","title":"Final","rev":2},"f":"iframe-2"} # reply routed to iframe-2

→ {"t":"stream","id":3,"op":"notes.export","i":{"noteId":"n1"}}
← {"t":"item","id":3,"v":{"pct":25}}
← {"t":"item","id":3,"v":{"pct":50}}
→ {"t":"cancel","id":3}                                                    # stops generator & runs finally

→ {"t":"frame_close","f":"iframe-2"}                                       # tears down ONLY win-1:iframe-2
```

### Protocol Rules (8 rules total)
1. **Page speaks first:** a pipe always opens with client `hello`.
2. **Reload safety without native hooks:** a second `hello` on an existing pipe means the page reloaded — the backend cancels all old calls, streams, and subscriptions before answering.
3. **Explicit confirmation & one terminal frame:** every `call` gets one `ok` or `err`; every `stream` gets zero or more `item`s and one `end` or `err`; every `sub` gets one `ok` upon confirmed backend registration (after allowlist check, op lookup, topic validation, and `onSubscribe` completion — or `err` if registration fails), plus zero or more `item`s and at most one terminal `end` or `err`. If `onSubscribe` ends cleanly during setup (`out.end()`), the backend sends `ok` immediately before `end`. Late frames for retired IDs are ignored.
4. **Disconnect recovery split:** pipe close aborts backend handlers, fails in-flight `call`s and `stream`s with `DISCONNECTED` (`outcome: "unknown"`) — **never replayed or restarted** — and while reconnecting rejects new calls/streams fast with `OFFLINE` (`outcome: "not-sent"`). On reconnecting transports (`wsTransport`, `sseTransport`, or `pipeTransport` with `reconnect`), active `signal` subscriptions remain logically active and automatically re-subscribe with fresh IDs after reconnect, independently confirming `ok` on each new connection.
5. **Stream backpressure:** a pipe stream starts with `32` item credits (`DEFAULT_STREAM_CREDITS = 32`); the client sends `{ t: "credit", id, n: 16 }` as the consumer drains items, preventing unbounded queue buildup on slow WebView/Electron/Tauri renderers. Bun WebSockets additionally pause on `ws.send() === -1` until `drain`.
6. **Host owns `window`; parent stamps `f`:** the backend never reads `window` from client payloads. On relayed frames, the parent overwrites `f` with its assigned frame name and enforces any `only` allowlist before forwarding.
7. **Unknown frames/fields ignored:** unknown `t` or extra fields are ignored; unknown `op` returns `err` with `UNSUPPORTED`.
8. **Version check:** `v: 1`. Mismatched major version answers `hello` with `error: { code: "VERSION" }`.

---

## 3. Subscription Readiness (`sub.ready`) & Reconnection Semantics

Every remote signal subscription returns a callable `Unsubscribe` handle exposing both `sub.ready: Promise<void>` and `sub.closed: Promise<IpcError | undefined>`.

### Lifecycle Guarantees
- **`ipc.ready` vs `sub.ready`:** `ipc.ready` settles when the IPC client is initialized; `sub.ready` resolves only when the backend has confirmed registration of that specific subscription (never merely on sending the request).
- **Works for event-only signals:** the backend sends `{ t: "ok" }` for every registered signal, including ordinary event signals with no `onSubscribe` hook, no initial snapshot, and zero emitted events.
- **Registration failure:** rejects `sub.ready` and resolves `sub.closed` with the exact `IpcError`.
- **Early unsubscribe / abort / close:** unsubscribing (or aborting `opts.signal` or calling `ipc.close()`) before registration completes rejects `sub.ready` with `IpcError("CANCELLED")` and resolves `sub.closed` with `undefined`.
- **Safe to ignore:** ignoring `sub.ready` never produces an unhandled promise rejection (internal rejection handler marks the promise handled without altering its rejected state for callers that do `await` or `.catch` it).
- **Transient disconnect before initial confirmation:** on reconnecting transports, a drop before initial `{ t: "ok" }` leaves `sub.ready` pending while automatic recovery proceeds.
- **Confirmed once, re-confirmed on every reconnect:** once resolved, `sub.ready` stays resolved; every subsequent reconnection independently sends a fresh subscription request and waits for `{ t: "ok" }` on the new connection (terminating `sub.closed` with `err` if re-registration is rejected, e.g. revoked permission).

### Per-Transport Registration Confirmation (Zero False Confirmations)

An adapter must **never** resolve `sub.ready` on send, on HTTP `200`, on `hello`, or on relay receipt.

| Transport | How registration is confirmed | Behavior on transient drop before initial `ok` | Behavior on reconnect after `ready` resolved |
|---|---|---|---|
| **WebSocket (`wsTransport`)** | Client sends `{ t: "sub", id, op, i?, f? }`. Backend validates & completes `onSubscribe`, joins subscriber set, and replies `{ t: "ok", id, f? }`. Client resolves `sub.ready` only on matching `{ t: "ok" }`. | Stays pending; reconnects with exponential backoff + jitter (`250ms`–`5000ms`), re-sends `sub` with a fresh `id`, resolves on new `{ t: "ok" }`. | `sub.ready` stays resolved; new connection resets per-connection confirmation and waits for fresh `{ t: "ok" }` (or permanently fails `sub.closed` on `{ t: "err" }`). |
| **Desktop Pipes (`pipeTransport`: Sweetview, Electron, Tauri 2, `wry`, Qt, `memory`)** | Identical `{ t: "sub" }` → `{ t: "ok" }` pipe confirmation. | If constructed with a reconnecting pipe factory, stays pending until recovery confirms `ok`; otherwise fails `ready` and `closed` with `DISCONNECTED`. | Same as WebSocket if reconnecting; permanent `DISCONNECTED` otherwise. |
| **Multiplexed SSE (`GET /ipc/events` + `POST /ipc/sub`)** | Client sends `POST /ipc/sub` `{ id, op, i? }`. Backend registers and writes `data: {"t":"ok","id":...,"f?":...}\n\n` onto the active SSE stream (returning `204`, or `4xx/5xx` JSON `{ error }` + SSE `err` on failure). Client resolves `sub.ready` **only when `{ t: "ok" }` arrives on the SSE stream**, not when `POST /ipc/sub` returns `204`. | Transient `410` or network drop keeps `sub.ready` pending; new SSE stream receives `hello`, re-POSTs `/ipc/sub` with a fresh `id`, and resolves on SSE `{ t: "ok" }`. | `sub.ready` stays resolved; new SSE stream re-POSTs `/ipc/sub` and independently confirms `{ t: "ok" }` on the new stream. |
| **Pure-GET SSE (`GET /ipc/events/<op>?topic=<json>`)** | Server sends HTTP `200`, writes `hello`, validates & completes `onSubscribe`, then writes `data: {"t":"ok","id":1}\n\n` (or `err` and closes). Client resolves `sub.ready` **only on `{ t: "ok", id: 1 }`** — never on HTTP `200` or `hello`. | Stream EOF/5xx/network error before `ok` keeps `sub.ready` pending and retries with backoff until a stream delivers `{ t: "ok", id: 1 }`. HTTP `4xx` or `{ t: "err" }` fails permanently. | `sub.ready` stays resolved; re-opened stream independently waits for `{ t: "ok", id: 1 }` before marking the connection healthy (or closes permanently on `4xx` / `err`). |
| **Iframe Relays (`relayPipe` / `relayIframe` / `enableIframeBridge`)** | Parent checks `only` allowlist (sending `{ t: "err", FORBIDDEN }` on denial) and subscribes upstream with `{ frame }`. Parent **never** synthesizes `ok` on receipt; it sends `{ t: "ok", id }` to the child **only after upstream `sub.ready` resolves** (preserving `ok` before `end` on clean one-shot signals). | Parent's upstream `sub.ready` stays pending across reconnect, so child's `sub.ready` stays pending until the backend confirms `ok` and parent forwards it. | Child's `sub.ready` stays resolved; parent's upstream transport automatically restores and independently re-confirms `{ t: "ok" }` for `{ frame }` with the backend (forwarding `err` to child if rejected). |
| **Custom `onSignal` (`customRoutes`)** | Adapter constructs `Unsubscribe` via `makeUnsubscribe(unsub, ready, closed)` and resolves `ready` only when the underlying backend confirms registration. | Adapter-defined (must never resolve early). | Adapter-defined. |

### Reconnection Matrix by Primitive

| Primitive | Unexpected disconnection behavior |
|---|---|
| `call` | In-flight rejects with `DISCONNECTED` (`outcome: "unknown"`). Calls while reconnecting reject immediately with `OFFLINE` (`outcome: "not-sent"`). **Never replayed.** |
| `signal` | Logically active across transient drops; automatically re-subscribed & re-confirmed on reconnect until unsubscribed, aborted, permanently rejected, ended by server, or closed. |
| `stream` | Active iterator fails with `DISCONNECTED` (`outcome: "unknown"`). Streams while reconnecting fail immediately with `OFFLINE` (`outcome: "not-sent"`). **Never restarted.** |

---

## 4. HTTP, SSE & File Routes (`backend.web({ base: "/ipc" })`)

Every HTTP route uses standard Fetch `Request`/`Response` (works on Bun, Node, Deno, Cloudflare Workers; only the `websocket` hook is Bun-shaped):

| # | Purpose | Request | Response |
|---|---|---|---|
| 1 | **Discovery** | `GET /ipc` | `200` `{ v: 1, services, http: true, sse?: "/ipc/events", ws?: "/ipc/ws" }` |
| 2 | **Call** | `POST /ipc/call/<op>`<br/>body = JSON input (or empty) | `200` JSON output (or `204` void)<br/>`4xx/5xx` `{ error: WireError }` |
| 3 | **Stream** | `POST /ipc/stream/<op>`<br/>body = JSON input | `200 application/x-ndjson` — one JSON line per frame (`{"t":"item","v":...}`, then `{"t":"end"}` or `{"t":"err","e":...}`). Closing request cancels generator. |
| 4a | **Multiplexed SSE** *(HTTP+SSE)* | `GET /ipc/events?client=<id>`<br/>`POST /ipc/sub` `{ id, op, i? }`<br/>`POST /ipc/cancel` `{ id }`<br/>`POST /ipc/frame-close` `{ f }` | **ONE** `text/event-stream` per tab (shared across all 3 iframes!). Emits `data: <WireFrame>\n\n`: `hello`, then `ok`/`item`/`end`/`err` (with `f?`). `POST /ipc/sub` returns `204` on registration or `4xx/5xx` `{ error }` on failure (`410` if channel gone). |
| 4b | **Pure-GET SSE** *(SSE-only, zero POST)* | `GET /ipc/events/<op>?topic=<json>&client=<id>` | Standalone `text/event-stream` emitting `hello`, then `ok` (registration confirmed), then `item`/`end`/`err`. Malformed `?topic=` returns `400 BAD_INPUT`. Zero `POST` endpoints required! |
| 5 | **WebSocket** | `GET /ipc/ws?client=<id>` | Upgrades to the exact 11-frame Pipe protocol above. |
| 6 | **Giant Files** | `GET /ipc/file/<token>/<name>` | `200` or `206 Partial Content` (`Accept-Ranges: bytes`, suffix & slice ranges, `416` out-of-range, `404` unknown/revoked token). |

### Correlation Headers & Practical Web Notes
- **`x-ipc-client: <uuid>`** is sent on HTTP calls, NDJSON streams, and SSE control requests, matching `?client=<uuid>` on `GET /ipc/events` — so `emitTo(ctx.client.id)` works **even across HTTP + SSE**!
- **`x-ipc-frame: <name>`** is stamped by the parent iframe bridge on relayed HTTP/SSE calls so iframes share the parent's single SSE stream while preserving frame-level targeting (`ctx.client.frame`) and `frame_close` cleanup.
- **Why `fetch`-stream SSE instead of native `EventSource`:** `EventSource` cannot send custom `Authorization` headers and swallows HTTP status codes (401/403 vs network drop). Reading `text/event-stream` via `fetch` works identically in browsers and Bun, sends auth headers cleanly, and is ~45 lines of code — while still emitting standard SSE readable by `curl -N` and `EventSource`.
- **Idle timeouts & proxies:** `backend.web()` disables Bun's idle timeout on SSE and NDJSON stream requests (`server.timeout(req, 0)`), sets `Cache-Control: no-cache` and `X-Accel-Buffering: no`, and sends `: ping\n\n` every 15 s so reverse proxies never drop quiet streams.
- **Origin guard:** same-origin by default (matches Sweetview's `wsHost`), with opt-in `origins: [...]` for cross-origin apps.

### Standard Error Codes

| Code | HTTP Status | Default `outcome` | Produced when |
|---|:---:|---|---|
| `CONFIG_ERROR` | — | `"not-sent"` | Conflicting explicit transport ownership, ambiguous fallback, or transport capability mismatch in `createIpc(...)` |
| `UNSUPPORTED` | `404` | `"not-sent"` / `"rejected"` | Operation not served or unsupported by active transport |
| `BAD_INPUT` | `400` | `"not-sent"` (client) / `"rejected"` (server) | Optional input schema rejected payload or malformed `?topic=` JSON |
| `UNAUTHENTICATED` | `401` | `"rejected"` | `context()` hook rejected credentials |
| `FORBIDDEN` | `403` | `"rejected"` | Origin blocked, iframe `only` allowlist blocked, or app ACL refused |
| `NOT_FOUND` | `404` | `"rejected"` | App resource missing |
| `CONFLICT` | `409` | `"rejected"` | App optimistic-concurrency revision mismatch |
| `CANCELLED` | — | `"not-sent"` (pre-abort) / `"unknown"` (in-flight) | Caller's `AbortSignal` aborted, or signal unsubscribed/closed before `sub.ready` confirmed |
| `TIMEOUT` | — | `"unknown"` | Call/stream exceeded `timeoutMs` |
| `OFFLINE` | — | `"not-sent"` | Call or stream attempted while its owning transport is `"reconnecting"` |
| `DISCONNECTED` | — | `"not-sent"` (closed) / `"unknown"` (dropped) | Transport closed before completion |
| `INTERNAL` | `500` | `"unknown"` | Unhandled backend exception |
