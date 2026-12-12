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

### Routing & Composition Rules
1. `createIpc({ transports: [t1, t2, ...] })` resolves `(op, kind)` by picking the **first** transport where `capabilities[kind] === true` and (`services === null || manifestHas(services, op, kind)`).
2. If none matches: `ipc.has(...)` is `false`, and calling/streaming/subscribing fails locally without network I/O with `IpcError("UNSUPPORTED", { outcome: "not-sent" })`.
3. **One owner per operation, zero silent failover:** once dispatched to an adapter, a failure surfaces to the caller with its exact `outcome` (`"not-sent" | "rejected" | "unknown"`). The library never replays a mutation onto another transport or turns a dead signal into hidden polling.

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
| `ok` | ← | `id`, `v?`, `f?` | Successful call result `v`. |
| `stream` | → | `id`, `op`, `i?`, `f?` | Start ordered stream `op` with initial credit window `32`. |
| `sub` | → | `id`, `op`, `i?`, `f?` | Subscribe to signal `op` (optional topic `i`). |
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
3. **One terminal frame:** every `call` gets one `ok` or `err`; every `stream` or `sub` gets zero or more `item`s and at most one `end` or `err`. Late frames for retired IDs are ignored.
4. **Drop fails in-flight work:** pipe close aborts backend handlers and rejects client ops with `DISCONNECTED` (`outcome: "unknown"`).
5. **Stream backpressure:** a pipe stream starts with `32` item credits (`DEFAULT_STREAM_CREDITS = 32`); the client sends `{ t: "credit", id, n: 16 }` as the consumer drains items, preventing unbounded queue buildup on slow WebView/Electron/Tauri renderers. Bun WebSockets additionally pause on `ws.send() === -1` until `drain`.
6. **Host owns `window`; parent stamps `f`:** the backend never reads `window` from client payloads. On relayed frames, the parent overwrites `f` with its assigned frame name and enforces any `only` allowlist before forwarding.
7. **Unknown frames/fields ignored:** unknown `t` or extra fields are ignored; unknown `op` returns `err` with `UNSUPPORTED`.
8. **Version check:** `v: 1`. Mismatched major version answers `hello` with `error: { code: "VERSION" }`.

---

## 3. HTTP, SSE & File Routes (`backend.web({ base: "/ipc" })`)

Every HTTP route uses standard Fetch `Request`/`Response` (works on Bun, Node, Deno, Cloudflare Workers; only the `websocket` hook is Bun-shaped):

| # | Purpose | Request | Response |
|---|---|---|---|
| 1 | **Discovery** | `GET /ipc` | `200` `{ v: 1, services, http: true, sse?: "/ipc/events", ws?: "/ipc/ws" }` |
| 2 | **Call** | `POST /ipc/call/<op>`<br/>body = JSON input (or empty) | `200` JSON output (or `204` void)<br/>`4xx/5xx` `{ error: WireError }` |
| 3 | **Stream** | `POST /ipc/stream/<op>`<br/>body = JSON input | `200 application/x-ndjson` — one JSON line per frame (`{"t":"item","v":...}`, then `{"t":"end"}` or `{"t":"err","e":...}`). Closing request cancels generator. |
| 4a | **Multiplexed SSE** *(HTTP+SSE)* | `GET /ipc/events?client=<id>`<br/>`POST /ipc/sub` `{ id, op, i? }`<br/>`POST /ipc/cancel` `{ id }`<br/>`POST /ipc/frame-close` `{ f }` | **ONE** `text/event-stream` per tab (shared across all 3 iframes!). Emits `data: <WireFrame>\n\n`: `hello`, then `item`/`end`/`err` (with `f?`). |
| 4b | **Pure-GET SSE** *(SSE-only, zero POST)* | `GET /ipc/events/<op>?topic=<json>&client=<id>` | Standalone `text/event-stream` emitting `hello`, then `item`/`end`/`err`. Zero `POST` endpoints required! |
| 5 | **WebSocket** | `GET /ipc/ws?client=<id>` | Upgrades to the exact 11-frame Pipe protocol above. |
| 6 | **Giant Files** | `GET /ipc/file/<token>/<name>` | `200` or `206 Partial Content` (`Accept-Ranges: bytes`, suffix & slice ranges, `416` out-of-range, `404` unknown/revoked token). |

### Correlation Headers & Practical Web Notes
- **`x-ipc-client: <uuid>`** is sent on HTTP calls, NDJSON streams, and SSE control requests, matching `?client=<uuid>` on `GET /ipc/events` — so `emit(..., { to: ctx.client.id })` works **even across HTTP + SSE**!
- **`x-ipc-frame: <name>`** is stamped by the parent iframe bridge on relayed HTTP/SSE calls so iframes share the parent's single SSE stream while preserving frame-level targeting (`ctx.client.frame`) and `frame_close` cleanup.
- **Why `fetch`-stream SSE instead of native `EventSource`:** `EventSource` cannot send custom `Authorization` headers and swallows HTTP status codes (401/403 vs network drop). Reading `text/event-stream` via `fetch` works identically in browsers and Bun, sends auth headers cleanly, and is ~35 lines of code — while still emitting standard SSE readable by `curl -N` and `EventSource`.
- **Idle timeouts & proxies:** `backend.web()` disables Bun's idle timeout on SSE and NDJSON stream requests (`server.timeout(req, 0)`), sets `Cache-Control: no-cache` and `X-Accel-Buffering: no`, and sends `: ping\n\n` every 15 s so reverse proxies never drop quiet streams.
- **Origin guard:** same-origin by default (matches Sweetview's `wsHost`), with opt-in `origins: [...]` for cross-origin apps.

### Standard Error Codes

| Code | HTTP Status | Default `outcome` | Produced when |
|---|:---:|---|---|
| `UNSUPPORTED` | `404` | `"not-sent"` / `"rejected"` | Operation not served or unsupported by active transport |
| `BAD_INPUT` | `400` | `"not-sent"` (client) / `"rejected"` (server) | Optional input schema rejected payload |
| `UNAUTHENTICATED` | `401` | `"rejected"` | `context()` hook rejected credentials |
| `FORBIDDEN` | `403` | `"rejected"` | Origin blocked, iframe `only` allowlist blocked, or app ACL refused |
| `NOT_FOUND` | `404` | `"rejected"` | App resource missing |
| `CONFLICT` | `409` | `"rejected"` | App optimistic-concurrency revision mismatch |
| `CANCELLED` | — | `"not-sent"` (pre-abort) / `"unknown"` (in-flight) | Caller's `AbortSignal` aborted |
| `TIMEOUT` | — | `"unknown"` | Call/stream exceeded `timeoutMs` |
| `DISCONNECTED` | — | `"not-sent"` (offline) / `"unknown"` (dropped) | Transport closed before completion |
| `INTERNAL` | `500` | `"unknown"` | Unhandled backend exception |
