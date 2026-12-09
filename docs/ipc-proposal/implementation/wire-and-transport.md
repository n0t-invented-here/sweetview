# Wire Protocol, Flow Control & Transports

Every transport carries the same two message kinds: **UTF-8 JSON text** for control, RPC, signals and reverse calls, and **one raw binary kind (`0x01` `STREAM_CHUNK`)** for stream chunks. The transports are WebSocket (browser ↔ Bun/Node), the JS desktop shell channel, the sandboxed-iframe `MessagePort` (child ↔ parent proxy), and `MemoryPair`. This document is normative for every runtime. Detailed per-transition behavior lives in the `spec/vectors/runtime/` transcript suites and their recorded frame sequences (conformance §1). The prose below states the rules those transcripts encode.

---

## 1. Transport SPI

```ts
// @mrowr/desktop-common-ipc
export interface Transport {
  /** Accepts the frame (always — it is never dropped) and returns false when the adapter's own buffer crossed its
   *  high-water mark. Callers then hold further frames until onDrain. Adapters without a buffer always return true. */
  send(msg: string | Uint8Array): boolean;
  onDrain(cb: () => void): () => void;
  onMessage(cb: (msg: string | Uint8Array) => void): () => void;
  onClose(cb: (reason?: string) => void): () => void;
  close(reason?: string): void;
}
```

### Invariants (every adapter)
1. **FIFO across text and binary** per direction. A text `stream_end` never overtakes an earlier `0x01` chunk.
2. **Ownership:** `send(bytes)` does not retain or detach the caller's buffer, and the peer receives exactly the view's bytes, never the rest of its underlying `ArrayBuffer`. `onMessage(bytes)` hands over an owned buffer. An adapter that transfers buffers (the iframe `MessagePort`) therefore copies first: `const owned = bytes.slice(); port.postMessage(owned, [owned.buffer])` (runtime §4).
3. **Early events are not lost:** inbound frames and a close that arrive before `onMessage`/`onClose` are installed are buffered and replayed. A close that already happened fires `onClose` on the next microtask after the listener is attached.
4. **Close:** `onClose` fires at most once; `close()` is idempotent and closes both directions. A graceful `close()` delivers every frame its side already accepted through `send()` before the peer's `onClose` fires (a WS close frame or TCP `FIN` behaves the same), so a `sessionRevoked` flushed before the close is never lost. Only an abrupt drop (network loss, `MemoryPair.disconnect()`) may lose frames in flight. A graceful close is **bounded**: a server WS adapter whose close handshake has not completed `CLOSE_GRACE` (1 s) after `close()` calls `terminate()` on the socket (a peer that stopped reading never completes it). The router never waits for that: when it closes a connection itself (revocation, expiry, slow consumer, protocol error), it **detaches** the connection in the same turn (unregisters it from targeting and the `TopicRegistry`, aborts its handlers' `signal`s and fires `onConnectionClosed`) and ignores anything the transport still delivers.

### Adapters

| Adapter | `send()` → `false` | `onDrain` | Liveness |
| :--- | :--- | :--- | :--- |
| **Bun server WS** (`-ws/bun`) | `ws.send()` returns `-1`: Bun enqueued the frame but could not write all of it (backpressure). Bun's `backpressureLimit` is set to 4 MiB. The writer stops at the first `-1` and sends again only after a `drain` with `getBufferedAmount() < DATA_HIGH_WATER`, so Bun buffers at most one frame (≤ 1 MiB) beyond `DATA_HIGH_WATER`, below `backpressureLimit`, and a legal frame is never dropped. A return of `0` (dropped, which Bun does only above `backpressureLimit`) is a bug guard: it closes the socket | Bun `drain(ws)`, but the adapter fires `onDrain` only once `ws.getBufferedAmount() < DATA_HIGH_WATER` (a partial drain keeps waiting for the next `drain`) | Bun built-ins `idleTimeout: 120` + `sendPings: true`, plus app `heartbeat` (§2) |
| **Node server WS** (`-ws/node`) | `ws.bufferedAmount >= DATA_HIGH_WATER` after send | `ws.send(data, cb)` completion brings `bufferedAmount < DATA_HIGH_WATER / 2` | `ws` README heartbeat: `ping` every 30 s, terminate if no `pong` before the next tick; app `heartbeat` |
| **Browser WS client** (root) | `socket.bufferedAmount >= DATA_HIGH_WATER` | 50 ms poll until `< DATA_HIGH_WATER / 2` (a hidden tab's throttled timers stretch the poll to ≥ 1 s, which only slows that tab's own uploads) | A plain silence timer, as in Socket.IO: no server frame for 75 s → treat the socket as dead and reconnect. A spurious reconnect after OS sleep or in a throttled background tab is seamless (subscriptions replay, queued calls wait), so there is no sleep detection |
| **Desktop shell channel** (`-webview`) | Never | Never fires | Document navigation, unload or renderer crash closes the document's transports (shell events). A deliberate `close()` on either end reaches the other end's `onClose` through the channel itself (Electron: a close sentinel, §8 requirement 3) |
| **Iframe `MessagePort`** (child ↔ parent proxy) | Never | Never fires | `pagehide` → `closing`; unmount → `detached` (see runtime §4) |
| **`MemoryPair`** (`/testing`) | Only while the test calls `pauseServerTx()` | `resumeServerTx()` | None (no timers, no handshake timeout) |

Adapters that never return `false` copy Electron `MessagePort`, Tauri IPC and VS Code webview `postMessage`. They add no byte-credit layer. Memory stays bounded by stream credit (§5) and concurrency caps. The slow-consumer close (§5) therefore never applies to in-process shells or iframes (only to WS, and to a `MemoryPair` a test has paused), so **a backgrounded or DevTools-paused WebView is never disconnected by the IPC layer.**

---

## 2. Messages

### Constants (fixed in v0.1)

| Constant | Value | Meaning |
| :--- | :--- | :--- |
| `MAX_FRAME_BYTES` | `1 MiB` | Max text frame (UTF-8 bytes) or binary frame. Every receiver checks it before parsing, on every transport (§3, layer 1); WS servers also set `maxPayloadLength`/`maxPayload` to this |
| `CHUNK_SIZE` | `64 KiB` | Max stream chunk payload |
| `STREAM_WINDOW` | `16` chunks (1 MiB) | Per-stream receive window, one fixed constant on every transport (nothing is announced on the wire). The sender of `s2c` data starts with 16 credits; a `c2s` sender's first credit is the server's `stream_credit(16)`. The receiver grants `8` more after its consumer takes 8 chunks. ~10 MiB/s at 100 ms RTT |
| `MAX_CALLS` / `MAX_STREAMS` / `MAX_SUBS` | `128` / `16` / `256` | Concurrent ops per connection (callers queue locally above these). `MAX_CALLS` applies **per direction**: client→server calls and server→client reverse calls each have their own 128 |
| `DATA_HIGH_WATER` | `2 MiB` | Writer level above which stream chunk pumps and client opens wait (§5) |
| `OUTBOUND_HARD_LIMIT` | `16 MiB` | Total bytes a server may hold queued for one connection; above it the connection is closed (slow consumer, §5). WS, and a `MemoryPair` while a test holds it paused |
| `SUBSCRIBE_TIMEOUT` | `10 s` | Server deadline for one subscribe attempt, **from receipt of `sub_open`** through middleware, the capability check, the topic codec and `onSubscribe`; when it passes, the subscription fails with `sub_ack(ok=false, TIMEOUT)` (§6). The client keeps no subscribe timer |
| `MAX_JSON_DEPTH` | `64` | Max nesting inside any `t.json()` value |
| `HANDSHAKE_TIMEOUT` | `10 s` | Transport open → `welcome` (server); connect attempt incl. `authProvider()` (client). Disabled on `MemoryPair` (both ends: the router and the client recognize a pair's transports through the internal test-hooks `WeakMap`, runtime §1) and in iframe children (the parent proxy's own client enforces it on the real connection, and `detached` is the child's terminal signal) |
| `HEARTBEAT_INTERVAL` / browser silence | `30 s` / `75 s` | WS only |
| `CLOSE_GRACE` | `1 s` | WS server adapters only: after a graceful `close()`, a socket whose close handshake has not completed is `terminate()`d (§1, invariant 4) |

### JSON text messages

| `t` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `hello` | C→S | `{ t, proto: 1, docId, auth? }` | First and only client frame before `welcome`. `docId`: 1–64 characters in `0x21..=0x7E` (printable ASCII, no space), generated with `crypto.getRandomValues()` (works in non-secure contexts). **Authority:** when the host assigns the endpoint (`PeerMeta.endpoint` on shells and `MemoryPair`), its `docId` is authoritative and `hello.docId` is ignored; on WS (no `PeerMeta.endpoint`) the router uses `hello.docId`. `welcome.endpoint.docId` always carries the `docId` the router uses for `onReady`, `revealView` and targeting. `auth` is the `authProvider()` result with `null`/`undefined` entries removed, and is **omitted** when nothing remains |
| `welcome` | S→C | `{ t, proto: 1, ok: true, endpoint, session, services }` / `{ t, proto: 1, ok: false, error }` | `proto !== 1` → `ok: false, VERSION_MISMATCH` then close. `authenticate()` returning `null` → `ok: false, UNAUTHENTICATED` then close. `authenticate()` throwing or rejecting → logged, and the transport closes **without** `welcome`, so the client retries with backoff (§7) instead of entering terminal `closed` |
| `ctrl` | per op | `{ t, op, ... }` | 6 ops below; valid only after `welcome(ok=true)` |
| `call` | both | `{ t, id, s, v, m, i? }` | `i` omitted for zero-input calls |
| `reply` | both | `{ t, id, ok: true, o? }` / `{ t, id, ok: false, e }` | Terminal for `call` and `c2s` streams, and for a rejected `stream_open`. `o` omitted for unit output |
| `cancel` | both | `{ t, id }` | Caller requests cancellation of its own `call` or stream |
| `stream_open` | C→S | `{ t, id, dir: 's2c' \| 'c2s', s, v, m, i? }` | `s2c`: the server starts with `STREAM_WINDOW` (16) credits. `c2s`: the client sends nothing more for this stream until the server's first `stream_credit` |
| `stream_credit` | both | `{ t, id, chunks: 1..=16 }` | Receiver grants credit. Outstanding credit above `STREAM_WINDOW` is a protocol error |
| `stream_end` | both | `{ t, id, e? }` | Clean EOF (no `e`) from either sender; server `s2c` error (`e`). Terminal for `s2c`. A client `stream_end` with `e` is a protocol error |
| `sub_open` | C→S | `{ t, id, s, v, n, topic }` | Subscribe to signal `n` with typed `topic` |
| `sub_ack` | S→C | `{ t, id, ok: true }` / `{ t, id, ok: false, e }` | `ok: false` is terminal |
| `sub_event` | S→C | `{ t, id, p }` | Only after `sub_ack(ok)` |
| `sub_close` | both | `{ t, id, e? }` | Client unsubscribe (no `e`): nothing is owed back for an active subscription, while a pending one still gets its one `sub_ack` (§6). Server revocation (`e`, terminal) |

### `ctrl` ops

| `op` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `ready` | C→S | — | Sent by `lifecycle.ready()` and automatically re-sent on every reconnect once called. **The router always answers `readyAck`**, with or without shell hooks installed |
| `readyAck` | S→C | — | Resolves `lifecycle.ready()` |
| `deepLink` | S→C | `{ route: { path, query, hash } }` | Route strings ≤ 4096 UTF-8 bytes. Fire-and-forget, like Electron `open-url` (§7) |
| `appState` | S→C | `{ state: 'active' \| 'background' \| 'suspended' }` | App lifecycle |
| `sessionRevoked` | S→C | `{ reason }` | Best-effort notice before the server closes the connection (`reason` ≤ 256 bytes) |
| `heartbeat` | S→C | — | WS only, sent after 30 s without other server frames |

### Core objects
- **`EndpointId`:** `{ viewId, docId, windowId, frameId, viewKind: 'window' | 'tab' | 'dialog' | 'iframe', origin }`. The server only ever sees top-level endpoints (`frameId: 'main'`). Shells and `MemoryPair` assign them through `PeerMeta.endpoint`. On WS the router derives `{ viewId: docId, docId, windowId: docId, frameId: 'main', viewKind: 'tab', origin }` from `hello.docId`, so a browser document keeps its `viewId` across reconnects. `viewKind: 'iframe'` and `origin: 'null'` appear only in an iframe child's own `endpoint` bridge, synthesized by the parent proxy.
- **`PrincipalSnapshot`** (`welcome.session`, `session.current`): `{ userId: string | null, tenantId: string | null, roles: string[] }`. A principal's server-only `sessionId`, `expiresAt` and `claims` (runtime §5) are never sent.
- **`ServicesMap`** (`welcome.services`): `Record<name, { version, members: string[] }>`. `members` lists the calls, streams, signals and (top-level views only) client calls that are enabled.
- **`RpcError`:** `{ code, message, retryable, details? }`. `new RpcError(code, message, opts?)` defaults `retryable` to `false`; the runtime sets `retryable: true` on the `DISCONNECTED`, `TIMEOUT` and `RATE_LIMITED` errors it produces.

### Binary frame
```text
0x01 STREAM_CHUNK:  [0x01, 0x00, 0x00, 0x00][stream id: u32 LE][1..=65536 raw bytes]   (max 65,544 bytes)
Non-zero bytes 1..4, unknown kind, 0-byte or > 65,536-byte payload → protocol error.
```

---

## 3. Parsing, Validation & Value Rules

### Three layers, three dispositions
1. **Size, then `JSON.parse(text)`.** A frame above `MAX_FRAME_BYTES` (a text frame's UTF-8 length, or a binary frame's total length) is a **protocol error**, checked **before** parsing on every transport: WS servers also cap it at the socket, and the shell channel, the iframe port and `MemoryPair` check it here. Then any `JSON.parse` throw, including engine `RangeError` on absurd nesting inside the 1 MiB cap, is a **protocol error** that closes the connection.
2. **Envelope check:** `t` is known; `id` is an integer `1..=0xFFFF_FFFF` where required; `s`/`m`/`n`/`op` are strings; `v` is an integer `1..=0xFFFF_FFFF`; `ok` is a boolean; `e` and `welcome.error` (when `ok: false`) have the `RpcError` shape (`code` a non-empty well-formed string, `message` a well-formed string, `retryable` a boolean when present, `details` a plain object when present); `welcome(ok=true)` carries a well-formed `endpoint` (`EndpointId`: every field a string, `viewKind` one of its four values), `session` (`PrincipalSnapshot`: `userId` and `tenantId` strings or `null`, `roles` an array of strings) and `services` (a plain object without a `__proto__` key whose entries are `{ version, members }`, `version` an integer `1..=0xFFFF_FFFF` and `members` an array of strings); `chunks` is an integer in `1..=16`; `hello.proto` is an integer (a value other than `1` gets `VERSION_MISMATCH`, §2), `hello.docId` is 1–64 characters in `0x21..=0x7E` and `hello.auth`, when present, is a plain object (not `null`, not an array) of well-formed string values with well-formed keys and no `__proto__` key; `stream_open.dir` is `'s2c'` or `'c2s'`; each `ctrl` op carries exactly its own fields (`op` known for the direction, `deepLink.route` with string `path`/`query`/`hash` ≤ 4096 bytes, `appState.state` one of its three values, `sessionRevoked.reason` a string ≤ 256 bytes); and the frame is legal in the current phase (§4). A failure is a **protocol error**.
3. **Payload codec:** `i`, `o`, `topic`, `p` and `e.details` are decoded by the operation's **contract codec**, i.e. Zod 4 `decode` over the wire schemas `defineService` derives (contracts §2). It rejects unknown keys in requests, topics and reverse-call replies, and strips them from replies, reverse-call inputs, events and error `details` (server output, so a newer server never breaks an older client), non-finite numbers, ill-formed strings (`!str.isWellFormed()`), out-of-range integers and `t.json()` values deeper than 64. Requests fail **only that operation** with `INVALID_INPUT`. On the client, a reply that fails decoding rejects that call with `INTERNAL` (logged), and an event that fails decoding is dropped (logged).

Outbound payloads are encoded by the operation's **encode** wire schema (Zod 4 `encode`; an omitted `.default()` field stays omitted and the receiver's `decode` applies the default, contracts §2) and then `JSON.stringify`'d. A frame larger than `MAX_FRAME_BYTES` is never sent, and the outcome is the same in every component:
- **Caller-side** (a client call or stream input, a `sub_open` topic, an `emit`/`emitTo`/`router.emit` payload, a `callClient` input): that operation rejects locally with `PAYLOAD_TOO_LARGE`.
- **Callee-side** (a handler's reply or `s2c` error, a client reverse-call handler's reply, the iframe proxy's reply to its child): it is an internal error. The server routes it through `onInternalError` and sends the returned `RpcError` (normally `INTERNAL`); if `onInternalError` throws, returns something other than an `RpcError`, or returns one that is itself too large to send, the router logs it and sends a bare `INTERNAL` (`'Internal error'`) instead (runtime §5). A client reverse-call reply and an iframe proxy reply are replaced by `INTERNAL` (runtime §4).

Nothing that would kill the peer connection is ever sent.

### Value rules
- **`int53`:** JSON integer; decode checks `Number.isSafeInteger`. `-0` is encoded as `0`, as for `f64`.
- **`int64`:** canonical decimal string matching `/^(?:0|-?[1-9][0-9]*)$/` within `[-2^63, 2^63-1]` (no leading zeros, `-0`, `+`, whitespace or trailing newline). It decodes to `bigint` and encodes from `bigint`, **in both directions and in domain error `details`**.
- **`f64`:** finite JSON number. `-0` is encoded as `0`.
- **`json` (`t.json()`):** any finite JSON value, depth ≤ 64, no `__proto__` keys, IEEE-754 double semantics (exact 64-bit integers must use `t.int64()`). Forbidden inside signal topics.
- **Strings:** well-formed UTF-16 on both encode and decode.
- **Records** (`z.record(z.string(), T)`): keys are well-formed strings and `__proto__` is rejected, as in `t.json()`; values follow `T`.
- **Optional vs nullable:** `.optional()` means the key may be absent; explicit `null` is rejected unless the inner schema is `.nullable()` or `t.json()`. `.nullable()` means `null` is a valid value.
- **Unit:** zero-input calls omit `i`; unit outputs omit `o`. An empty topic is `{}` and rejects unknown keys.
- **Duplicate keys:** senders never emit them; receivers use `JSON.parse` last-wins.
- **`TopicKey`:** one canonical form, the topic's **canonical wire value** `JSON.stringify`'d with object keys sorted at every nesting level (a nested topic object is sorted recursively; array order is kept). It is built with the topic's own wire schemas (contracts §2), so it normalizes exactly what the contract declares (a `t.trimmedString()` field is trimmed, a plain `z.string()` field is not; `-0 → 0`; `int64` as a decimal string; an omitted defaulted field gets its frozen default). There are two entry points, and both end in the same `canonicalWire`:
  - **From the wire** (`sub_open`): `domain = strictDecode(wireTopic)`, then `canonicalWire = encode(domain)`.
  - **From a TS domain value** (`ctx.emit`, `ctx.emitTo`, `ctx.revokeSubscriptions`, `router.emit`, `router.emitTo`, `router.revokeSubscriptions`): `wire1 = encode(tsTopic)`, `domain = strictDecode(wire1)`, then `canonicalWire = encode(domain)`.

  So for `room: t.trimmedString()`, `{ room: ' a ' }` ≡ `{ room: 'a' }`; for `seq: t.int64()`, `5n` from a handler ≡ `"5"` from the wire; and for `limit: t.int53({ default: 50 })`, an omitted `limit` ≡ `limit: 50`.
- **Streams carry bytes only:** v0.1 stream chunks are raw `Uint8Array`s, which keeps one binary frame kind on the wire. A **request-scoped** typed feed (one call's LLM tokens, one job's progress) is an `s2c` stream of UTF-8 NDJSON lines, so it inherits the stream's auth, credit and cancellation (the guides show the recipe). **Broadcast** feeds (presence, list changes) are signals (`ctx.emit`); a presence feed emits departures from `RouterOptions.onConnectionClosed` (runtime §5).

---

## 4. Connection Phases & IDs

- **Phases:** `PreHello` (only `hello` accepted) → `Authenticating` (any client frame is a protocol error) → `Open` → `Closing` (inbound frames ignored).
- **ID spaces:** each peer allocates IDs for the operations it initiates, monotonically from `1`. A frame's ID space follows from its type and direction:
  - `call` and `cancel` use the **sender's** ID space.
  - `reply` uses the **receiver's** ID space, because it answers the receiver's `call` or stream.
  - All `stream_*`, `sub_*` and `0x01` frames use the **client's** ID space, because only clients open streams and subscriptions.
- **Opens** (`call`, `stream_open`, `sub_open`) whose ID is already active → protocol error. An open is active from receipt.
- **Continuations for an unknown or retired ID are silently ignored.** This covers late `cancel`, `stream_credit`, `0x01` and `sub_close` frames that cross a terminal frame in flight.
- **Stream direction:** on an **active** stream, `0x01` chunks and a clean `stream_end` come only from that stream's data sender (the server for `s2c`, the client for `c2s`), and `stream_credit` only from its data receiver. One of these frames from the wrong side for an active stream ID is a **protocol error** (for an unknown or retired ID it is ignored, as above).
- A peer whose next ID would exceed `0xFFFF_FFFF` closes the connection instead: a client then reconnects (IDs restart at `1`), and a server that runs out of reverse-call IDs closes the connection, which the client also treats as a drop and reconnects.

---

## 5. Outbound Writer & Flow Control

Each connection has **one FIFO writer** in front of `transport.send()`. Frames enter it in the order they are produced. While the transport is backpressured (`send()` returned `false` and `onDrain` has not fired) the writer holds them and counts `queuedBytes` (frame byte length).
- **Only producers that can pause wait.** Stream chunk pumps (both directions) wait *before producing* each chunk while the transport is backpressured or `queuedBytes ≥ DATA_HIGH_WATER`. On the client, `call` and `stream_open` opens wait the same way (their caller is already awaiting). After the wait the task re-checks `signal.aborted` and connection state. **ID allocation, pending-map registration and enqueue then happen in the same synchronous turn**, so IDs reach the wire in increasing order.
- **Everything else is enqueued immediately:** server replies, signal events, server→client calls, `hello`, `welcome`, `ctrl`, `sub_*`, `cancel`, `stream_credit` and `stream_end`. A `stream_end` is produced by its stream's own pump after the last chunk, so FIFO keeps it behind them.
- **Slow consumer (server):** if `queuedBytes` would exceed `OUTBOUND_HARD_LIMIT` (16 MiB), the server closes the connection (detaching it at once; the WS adapter terminates the socket after `CLOSE_GRACE`, §1); the client reconnects and its live views resync (`useSyncedResource` reloads). This one total cap bounds everything a server queues for a peer that stops reading: events, reverse calls, `ctrl`, replies, and the `RATE_LIMITED` replies to a flood of over-cap opens. It sits far above `DATA_HIGH_WATER`, so a dashboard reloading ten 1 MiB snapshots over a slow but draining link (about 10 MiB queued) is never disconnected, while a reader that stops is cut off at 16 MiB. The server always processes inbound frames at once and never holds opens. Clients never self-close: their opens and chunks wait, and everything else they enqueue immediately (cancels, credits, reverse-call replies) is bounded by the concurrency caps.
- This close can only happen on WS peers (and on a `MemoryPair` while a test holds it with `pauseServerTx()`, which is how the test suite reaches it), because the other adapters never return `false` and never queue.
- **Stream credit:** a sender may have at most `STREAM_WINDOW` (16) unacknowledged chunks per stream (§2). The receiver queues ≤ 16 chunks and grants 8 more after its consumer takes 8. Per-stream memory is 1 MiB per direction on every transport, which keeps a 100 MiB SaaS upload at ~1 MiB per round trip. A server's worst case is `MAX_STREAMS × 1 MiB = 16 MiB` of upload buffers per connection, reached only while its handlers stop reading.
- **Concurrency caps** (`MAX_CALLS`, `MAX_STREAMS`, `MAX_SUBS`) are counted from open until the **terminal frame** (§6), or for an active subscription until the client unsubscribes. Clients queue locally above them and honor `signal`/`timeoutMs`. The server checks the caps synchronously on receipt, before dispatching the open, and replies `RATE_LIMITED` to an open over the cap. A conforming client never triggers it; the only way to reach it is an app bug: a subscribe attempt (`serviceMiddleware` or `onSubscribe`) that ignores its aborted `signal` after `SUBSCRIBE_TIMEOUT`, or after a revocation or unsubscribe of the pending subscription, each of which answers the client at once while the hung attempt still holds its server slot (§6).

---

## 6. Operation Lifecycles

### The single-terminal-frame rule
Every operation ends with **exactly one terminal frame from the callee**: `reply` for `call` and `c2s`, `stream_end` for `s2c` (or `reply(ok=false)` if the open fails), and for a subscription its one `sub_ack` (`ok=false` is terminal) or, once active, a `sub_close { e }`. This holds **even after the caller sends `cancel`** or, for a pending subscription, `sub_close`. The callee aborts its handler's `signal`, lets the handler settle, then sends the terminal frame (normally `CANCELLED`). The caller:
- rejects its promise or iterator locally with `CANCELLED` immediately (good UI latency);
- ignores any further frames for that ID;
- **keeps the operation's concurrency permit until the terminal frame arrives** or the connection closes.

Unsubscribing an **active** subscription (after its `sub_ack(ok)`) needs no answer: the client releases its permit when it sends `sub_close`, and FIFO delivers that `sub_close` before any later `sub_open`.

The server therefore never needs detached-task budgets, grace windows or orphan fuses. An uncooperative handler only holds a permit belonging to the connection that started it. Such stalls are made **visible on the server**, never enforced: when a cancelled operation's handler has not settled 30 s after its `signal` aborted, the router logs one `warn` for that operation naming `service.member` (handlers must honor `ctx.signal`, backend guide §7). The client keeps no per-operation warning timers.

On disconnect, every pending operation on both sides settles locally (`DISCONNECTED`, retryable). Handlers still running on the server have their `signal` aborted, and their results are discarded. **Subscriptions are the exception on the client** when it has a reconnectable transport (§7): pending and active subscriptions stay in the replay table untouched (a pending `ready` stays pending) and replay on the next `welcome`. They settle with `DISCONNECTED` only when the client enters `closed` or `version_mismatch`.

### Call
`call` → middleware → capability → input codec → handler → `reply`. Default `timeoutMs` is **none**: calls wait for the reply, an abort, or a disconnect, and while the client is offline or reconnecting they wait in its queue (Socket.IO's send buffer). Long polls such as `awaitViewClosed` rely on this. On timeout the client sends `cancel` and rejects with `TIMEOUT`.

For streams, `timeoutMs` is a **time-to-first-byte** bound on the open only: from the moment the open starts (the call for `c2s`, the first `next()` for a lazily opened `s2c`) until the first frame for that stream arrives (`s2c`: a chunk, `stream_end` or `reply(ok=false)`; `c2s`: the first `stream_credit` or `reply`). It never cuts off a long transfer; use `signal` for that.

### `s2c` stream (download)
- The client opens **lazily on the first `next()`** and takes 1 of 16 local stream permits, queuing above that.
- If the open fails, the server sends `reply(ok=false, e)` and the first `next()` rejects.
- The server pumps the handler's `AsyncIterable` in slices of at most 64 KiB, skipping empty slices, and enforces `maxBytes` (a generator that yields more ends the stream with `stream_end { e: PAYLOAD_TOO_LARGE }`). While it cannot send (0 credit, or the writer above `DATA_HIGH_WATER`), it keeps pulling yields into **one pending buffer of at most `CHUNK_SIZE`** (a yield that does not fit is split, its remainder is held, and pulling stops until the buffer is sent) and sends that buffer as one chunk when it can. A generator yielding many tiny values (LLM tokens) therefore never waits a round trip per token, nothing changes on the wire, and the receiver still holds at most 16 × 64 KiB.
- It ends with `stream_end` (clean) or `stream_end { e }`. An error thrown by the generator body, including before its first yield, goes through the router's error mapping (runtime §5; anything unrecognized via `onInternalError`) into `stream_end { e }`. `serviceMiddleware` wraps only the open (runtime §5), so a middleware rejection ends the open with `reply(ok=false, e)`.
- If the client breaks out of `for await`, aborts, or times out, it sends `cancel`. The server stops pumping, aborts `ctx.signal`, calls `iterator.return?.()` (errors swallowed), then sends `stream_end { e: CANCELLED }`.
- The client releases its permit on the terminal frame: `stream_end`, or `reply(ok=false)` for a failed open. Up to 16 chunks buffered before a clean `stream_end` are still delivered.

### `c2s` stream (upload)
- The client sends `stream_open` and then **nothing more for that stream until the server's first `stream_credit`**, even for a 0-byte upload. The server runs the open pipeline, sends `stream_credit(16)` and calls the handler with an `IncomingStream` (`AsyncIterable<Uint8Array>`).
- After that grant, the client sends chunks of at most 64 KiB within its credit (skipping empty slices), then `stream_end` on clean producer EOF. `stream_end` needs no credit. The incoming iterator **completes normally only after the client's `stream_end`**.
- `cancel`, disconnect or revocation make the iterator throw `CANCELLED` / `DISCONNECTED` and abort `ctx.signal`.
- Exceeding `maxBytes` makes the iterator throw `PAYLOAD_TOO_LARGE`. That code is sticky: the terminal `reply` carries it whatever the handler then returns or throws. The router applies it **outside** `serviceMiddleware` (after the middleware chain settles), so a middleware `try/catch` that swallows or rewraps the error cannot mask it.
- A handler that returns before EOF gets `INTERNAL` (via `onInternalError`). The server discards chunks and `stream_end` that arrive after it has failed the stream.
- Protocol errors: the **server** closes the connection on a client chunk without credit, or a chunk or second `stream_end` after the client's `stream_end`; the **client** closes it on a `reply(ok=true)` received before it sent `stream_end`.
- The client stops its producer (`iterator.return?.()`, errors swallowed) on any `reply(ok=false)`, abort or producer error. A producer error sends `cancel`, and the local rejection carries the producer's error.
- A cancel after EOF is best-effort: if storage already committed, the upload stays committed. This matches the guide's "already-committed mutations still finish".

### Subscription
- The client sends `sub_open`. **On receipt**, in one synchronous turn, the server checks `activeEntries + inFlightSubscribes < MAX_SUBS` and increments `inFlightSubscribes`; over the cap it replies `sub_ack(ok=false, RATE_LIMITED)` instead. A `finally` decrements `inFlightSubscribes` once the attempt settles. The attempt's `SUBSCRIBE_TIMEOUT` deadline also starts here.
- The server then runs middleware, the capability check and the topic codec. Then, **in one synchronous turn**, it checks that the connection is open, that the attempt has not already timed out (if it has, its `sub_ack` was sent; stop), and that the client has not sent `sub_close` for the ID (if it has, it sends `sub_ack(ok=false, CANCELLED)` and stops), inserts a pending entry into `TopicRegistry`, and awaits `onSubscribe(topic, ctx)`.
- When `onSubscribe` settles, the server commits only if the pending entry still exists: `true` → `sub_ack(ok)` and the entry becomes active; `false` → `sub_ack(ok=false, FORBIDDEN)`; a throw → `sub_ack(ok=false, e)`.
- **One fixed server deadline:** a subscribe attempt is an authorization check and must settle within `SUBSCRIBE_TIMEOUT` (10 s) **of the server receiving `sub_open`**, covering `serviceMiddleware`, the capability check, the topic codec and `onSubscribe`. If it does not, the server aborts the attempt's `signal`, removes the pending entry if one was inserted and sends `sub_ack(ok=false, TIMEOUT)` (retryable), so one hung query or middleware never stalls a reconnect's `reconnected` (§7). A transcript covers middleware that hangs past 10 s → `sub_ack(ok=false, TIMEOUT)`. The client keeps no subscribe timer (tRPC subscriptions have none); `useSyncedResource` treats the `TIMEOUT` like any other non-access closure (it keeps `data`, sets `error`, and retries on the next `reconnected` or `refresh()`).
- `unsubscribe()` sends `sub_close`:
  - **Active** entry: the server removes it; nothing is owed back.
  - **Pending** attempt (no `sub_ack` sent yet): the server removes its entry if one was inserted, aborts the attempt's `signal` (middleware's or `onSubscribe`'s) and, **when the attempt settles** (or at its `SUBSCRIBE_TIMEOUT` deadline, whichever comes first), still sends its one `sub_ack(ok=false, CANCELLED)` (nothing more if a `sub_ack` already crossed the `sub_close`). The client keeps that subscription's permit until its `sub_ack` arrives, exactly as for a cancelled call, so React StrictMode mount/unmount churn waits in the client's queue and never sees `RATE_LIMITED`.
- An attempt keeps counting in `inFlightSubscribes` until it settles, so the server never runs more than `MAX_SUBS` subscribe handlers per connection. A timed-out attempt has already sent its `sub_ack(ok=false, TIMEOUT)`, so middleware or an `onSubscribe` that ignores its aborted `signal` past `SUBSCRIBE_TIMEOUT` holds a server slot the client has released. The same holds for a pending attempt that was revoked (its `sub_ack(ok=false, FORBIDDEN)` is sent at once, below) or unsubscribed, whose handler ignores the abort. That app bug is the only way a conforming client can see `RATE_LIMITED`.
- Revocation (`revokeSubscriptions` / `revokeSessions`) **synchronously** removes matching pending and active entries and enqueues `sub_ack(ok=false, FORBIDDEN)` or `sub_close { e: FORBIDDEN }` *before* the returned promise resolves. No event is enqueued to a revoked subscription afterward.

### Reverse call (server → client)
- Same frames as a call, using the server's ID space. In v0.1 only the router starts them (`router.callClient` / `callClients`, runtime §5), never a handler's `ctx`.
- Reverse calls respect `MAX_CALLS` per connection in their own direction (independent of the client's own 128 calls to the server): the router keeps at most 128 in flight to one connection and queues the rest locally (bounded by their `timeoutMs`/`signal`), holding each permit until the client's terminal `reply`. A client that receives a reverse call above the cap answers `RATE_LIMITED`, as a server would.
- The client handler receives `(input, ctx: { signal })`. An inbound `cancel` aborts `ctx.signal`, and the client still sends one terminal `reply`, which the server discards.
- The router decodes each client reply with the strict contract codec; a reply that fails it settles that `callClient` (or that `callClients` entry) with `INTERNAL`, logged, exactly as a client treats an undecodable server reply.
- If no handler is registered for `(s, m)`, including a service the client never bound with `ipc.use`, the client replies `NO_HANDLER`. A bound service whose version differs from `v` gets `VERSION_MISMATCH`. `NO_HANDLER` thrown by user code is sanitized to `INTERNAL`.

---

## 7. Session, Reconnect & Revocation

### Server handshake & revocation fence
1. On transport open, start `HANDSHAKE_TIMEOUT`. Receive `hello`, build `AuthContext`, and add the handshake to the router's `authenticating` set with its own empty `revokedUserIds: Set<string>`. It leaves `authenticating` in step 3 or when it closes, and its set goes with it.
2. `await authenticate(authCtx)`. If it throws or rejects (for example a session-store outage), log the error and close the transport **without** `welcome`. The client treats this as a failed attempt and retries with backoff.
3. **In one synchronous turn**:
   - If the connection is closed or timed out, stop.
   - If `principal.userId !== null && revokedUserIds.has(principal.userId)`, close **without** `welcome` (close reason `'Session revoked'`). The client simply reconnects, and the app has already invalidated the credential.
   - Otherwise enqueue `welcome(ok=true)` **and** register the connection for targeting, revocation and emit.

   Nothing can therefore be enqueued ahead of `welcome`, and a handshake racing a logout cannot slip through. The match is on `userId` only, even when the revocation names one `sessionId`. This is conservative: a concurrent handshake of the same user (another session or tenant) is refused and simply retries.
4. `router.revokeSessions({ userId, sessionId?, tenantId? }, reason)` first adds `userId` to the `revokedUserIds` of **every handshake currently in `authenticating`** (a handshake that starts later runs `authenticate()` against the already-invalidated credential, so it needs no entry). The fence therefore has no sequence numbers, no pruning and no wall clock, and holds nothing once no handshake is in flight, which is exact on `MemoryPair` too. Then, **in the same synchronous turn**, for each matching open connection it:
   - moves the connection to `Closing` (every later inbound frame is ignored) and **detaches** it (§1, invariant 4): unregisters it from targeting (`callClient`, `callClients`, `emitTo`, `router.emit`) and from the `TopicRegistry`, which removes all of its subscriptions, aborts every handler `signal` (an un-EOF'd upload sees `DISCONNECTED`) and fires `onConnectionClosed`;
   - enqueues `ctrl sessionRevoked` on its writer.

   So nothing is ever delivered to, or accepted from, a revoked connection after `revokeSessions` is called, not even during the flush. Only the transport close waits: each writer flushes for up to 250 ms, then `transport.close()` runs, without waiting for the peer.

   A connection matches when its principal has that `userId`, and also that `sessionId` and `tenantId` when they are given (`tenantId: null` matches tenantless connections). So `/logout` can drop one browser session's connections (Socket.IO's `session:<id>` room) while the user's other devices stay signed in, and omitting `sessionId` drops every session of the user. The returned promise resolves once every matching connection's flush has ended and its transport has been closed, so at most about 250 ms later even when a peer has stopped reading. Apps invalidate the credential *before* calling `revokeSessions`.
5. **Credential expiry:** if the principal carries `expiresAt` (epoch ms), the router closes the connection when that time passes (router clock; long delays are re-armed in steps below the 2³¹ − 1 ms timer limit). This is a **plain close, not a revocation**: no `sessionRevoked` is sent and the close itself fires no `on.revoked`. The client reconnects with backoff, re-runs `authProvider()` and `authenticate()`, and the continuity rules below apply: a refreshed credential for the same `(tenantId, userId)` keeps every subscription, and only a reconnect that lands anonymous fires `on.revoked`. A principal that is **already expired** when `authenticate()` resolves is welcomed as `Principal.anonymous()` (nothing of the expired principal is registered), and the router logs one `warn` (adding that `expiresAt` looks like seconds, not ms, when it is below `1e12`). An `expiresAt` that is present but not a finite number (`NaN`, `Infinity`, a string) counts as already expired, with the same `warn`, so a bad value can never silently disable expiry. After a signed-in baseline the continuity rules then fire `session.on.revoked` once, the app drops its stale credential, and the client stays connected anonymous, so an expired credential never causes a reconnect loop.

### Client connection state
States: `idle → connecting → open → reconnecting → (open | closed | version_mismatch)`.
- **Lazy connect:** the first call, stream, subscription, `lifecycle.ready()`, bridge listener (any `.on.*` of `lifecycle`, `capabilities`, `session` or `endpoint`), or mounted `/react` hook triggers the connection. `createIpc()` itself only resolves which transport to use (runtime §3).
- **Every connect attempt** runs `await authProvider()`, opens the transport, sends `hello` and awaits `welcome`, all within `HANDSHAKE_TIMEOUT`. An `authProvider()` that throws or rejects fails that attempt like a refused socket: the client logs it and retries with backoff.
- **Backoff:** a failed attempt or a drop after `open` retries with jittered backoff (250 ms → 5 s cap) **indefinitely**, the Socket.IO/tRPC default. While the client is `connecting` or `reconnecting` with a reconnectable transport (a factory, `url`, `fallbackUrl` or the native factory), the browser `online` event cuts the current backoff wait short. It never revives a terminal state. `bun --watch` restarts therefore never strand `AuthGate`. State stays `connecting` until the first `welcome`, then `reconnecting`.
- **Origin diagnostics:** browsers hide a pre-upgrade `403`. After 3 consecutive attempts whose WebSocket closed before opening, a non-production client (runtime §1, development warnings) logs one `console.warn` naming the URL and pointing at the server's `allowedOrigins`. The server logs one `warn` per distinct rejected `Origin`, for at most 256 distinct origins per handler (later ones are not logged, so a scanner cannot grow the set without bound).
- **Terminal states:**
  - `closed`: no usable transport (none resolvable, or a single-shot `options.transport` has closed), `welcome(ok=false)` other than version mismatch, or `ipc.close()`.
  - `version_mismatch`: `welcome(ok=false, VERSION_MISMATCH)`.

  In both states, queued operations and subscriptions settle with the cause, new operations reject immediately, and a pending `lifecycle.ready()` rejects (runtime §3). From `closed`, only `session.reauthenticate()` or `session.signOut()` starts a fresh attempt, and not after `ipc.close()`; `version_mismatch` is final.
- **`ipc.close()`** (logout, HMR dispose, unmount of a scoped client): closes the transport, rejects in-flight and queued operations with `DISCONNECTED`, settles every subscription, and enters `closed` for good. In an iframe child it posts `closing` first.
- **Queued work:** calls and streams issued while connecting or reconnecting queue, bounded by their own `signal`/`timeoutMs`.
- **Continuity baseline:** the `(tenantId, userId)` of the last `welcome(ok=true)`. There is none before the first `welcome`, and `sessionRevoked` and `session.signOut()` clear it. On **every** `welcome(ok=true)`, whichever branch below applies (including an identity change from `reauthenticate()` and the reconnect after `sessionRevoked` or `session.signOut()`), the client re-sends `ctrl ready` if `lifecycle.ready()` has been called, so the host always knows the document is mounted. Then:
  - **No baseline** (first `welcome`, or the first after `sessionRevoked` or `session.signOut()`): set `session.ready = true`, publish the principal, fire `session.on.change` and flush the queue.
  - **Same `(tenantId, userId)`:** flush queued calls immediately. In parallel, replay every subscription's `sub_open` (pending ones included). A replay failure settles that subscription at once, exactly like a server `sub_close { e }`: it is marked closed synchronously and its `closed` resolves with `e`. Once every replayed `sub_ack` has settled (ok or failed; `SUBSCRIBE_TIMEOUT` bounds the wait), the client **queues a microtask** that fires `lifecycle.on.reconnected`. That microtask is queued after every failed replay's `closed` resolution, so reactions attached directly to those `closed` promises (`useSyncedResource`, the iframe proxy, app code) always run before any `reconnected` listener, with no ordering workaround in the listeners. `useSyncedResource` therefore sees a subscription that failed in this replay as already closed and retries it once from that `reconnected` (runtime §3); the retry is one more `sub_open` bounded by `SUBSCRIBE_TIMEOUT`, and if it fails too it waits for the next `reconnected` or `refresh()`, so it cannot loop. If only `roles` differ, publish the new principal and fire `session.on.change`.
  - **Different `(tenantId, userId)`** (including anonymous ↔ user and alice → bob), in one turn:
    - reject every queued call and stream with `UNAUTHENTICATED` (they were issued under the old principal);
    - close every subscription (`closed` resolves `UNAUTHENTICATED`, and pending `ready` rejects);
    - publish the new principal;
    - fire `session.on.change`.

    Subscriptions are not replayed; `useSyncedResource` restarts itself on identity change.
- **`session.on.revoked(reason)`** fires on `ctrl sessionRevoked` (with its `reason`), or, with `reason = 'Session ended'`, when an *automatic* reconnect lands anonymous after a signed-in baseline (for example after `expiresAt` closed the connection and `authProvider()` had no fresh credential, the credential was already expired at the handshake, or the server ended its session). It never fires for a reconnect started by `reauthenticate()`: that suppression lasts across the reconnect's backoff retries until the `reauthenticate()` promise settles. It never fires for `session.signOut()` (the app asked for it) or twice for one revocation, because both clear the baseline.

### `session.reauthenticate()` (Socket.IO "disconnect + connect")
- With a single-shot `options.transport`, it rejects `DISCONNECTED` **without** touching the live connection.
- Otherwise it closes the current transport, or abandons the connect attempt in progress (whether it is waiting in backoff, awaiting `authProvider()`, or already handshaking), failing in-flight operations with `DISCONNECTED` (retryable), and enters `reconnecting` (`connecting` if `!session.ready`). It then starts a fresh attempt **at once** through the normal attempt loop, which re-runs `authProvider()` and sends current cookies.
- **Every call supersedes the attempt in progress.** A `reauthenticate()` made while an earlier `reauthenticate()` (or `session.signOut()`) attempt is under way abandons that attempt and starts a fresh one, so the attempt that completes always read the credential current at the **latest** call: a token stored just before the call is never lost to an attempt that had already read the old one. Concurrent callers share one promise. It resolves on the first `welcome(ok=true)` after the latest call (after the continuity rules above) and rejects if the client reaches `closed` or `version_mismatch`.
- In an iframe child it rejects `CAPABILITY_UNAVAILABLE`.

### `session.signOut()` (local sign-out, works offline)
`session.signOut(): void` runs the client half of `sessionRevoked` (below) on demand, without `on.revoked`:
- **In one synchronous turn:** in-flight and queued calls and streams fail with `UNAUTHENTICATED`, every subscription closes with `UNAUTHENTICATED`, `session.current` becomes `null`, the continuity baseline is cleared, `session.on.change` fires, and the current transport (or the connect attempt in progress) is closed. Hooks and `AuthGate` therefore render the signed-out state at once, even with no network.
- **Reconnectable transport:** `session.ready` stays `true`, the state becomes `reconnecting`, and a fresh attempt starts at once (re-running `authProvider()`, so the app drops its token **before** calling). Work issued after the call, such as a fresh `auth.signIn`, queues and is flushed on the next `welcome`, which takes the no-baseline path, so a sign-in typed right after signing out is never rejected. A pending `reauthenticate()` is superseded as above and resolves on that `welcome(ok=true)`. Offline, the attempt loop simply retries with backoff.
- **Single-shot `options.transport`:** the state becomes `closed`. From `closed` (not after `ipc.close()`) it resets locally and starts a fresh attempt, as `reauthenticate()` does. After `ipc.close()` or in `version_mismatch` it does nothing.
- In an iframe child it does nothing (the parent owns the session; the child's own `session.current` is already redacted).

Ending the server-side session is the app's call: the token flow sends it on the new anonymous connection (frontend guide §6), and the cookie flow's `POST /logout` revokes the session server-side, which arrives as `sessionRevoked`.

### `sessionRevoked` on the client
- The client **detaches and closes the current transport at once** (the server is closing it anyway), so nothing else is sent or delivered on the revoked connection.
- In-flight and queued calls and streams fail with `UNAUTHENTICATED`. All subscriptions close with `UNAUTHENTICATED`.
- In the same turn, `session.current` becomes `null`, the continuity baseline is cleared and `session.on.change` fires (so hooks see the signed-out state at once). `session.on.revoked(reason)` listeners run next, synchronously (a returned promise is not awaited). **The reconnect starts only after every `on.revoked` listener has returned** (from a task queued after them), so its `authProvider()` call always sees a credential that a listener dropped.
- **Reconnectable transport** (a factory, `url`, `fallbackUrl` or the native factory): `session.ready` stays `true` and the state becomes `reconnecting`, so `AuthGate` never flashes `<Splash />`. The client reconnects immediately, and the next `welcome` takes the no-baseline path: work queued after the revocation (for example a fresh `auth.signIn`) is flushed, not failed.
- **Single-shot `options.transport`:** the state becomes `closed`, as for any close of a single-shot transport.

### Deep links (Electron `open-url` / Tauri `getCurrent()` + `onOpenUrl` pattern)
Neither Electron nor Tauri acknowledges deep links, and neither does this protocol: no acks, sequence numbers, replay or timers.
- **Host (`DeepLinkQueue`, runtime §6):** a **primary view** is a top-level view whose `viewKind !== 'dialog'`.
  - **Warm link** (some open primary view has already sent `ready`): sent at once as `ctrl deepLink` to the **focused primary view** (`tracker.activePrimaryView()`), or, when no view is focused or the focused one has no ready connection, to the readied primary views **newest first** (by their latest `ready`), stopping at the first one that still has a ready connection. Closing the newest window therefore falls back to the next most recently readied one. The router delivers it on that view's most recently readied live connection.
  - **Held link** (no open primary view accepts it: a cold start, or a macOS app running with no window, whose shell opens the main window first): held (max 64, oldest dropped and logged) and sent in order to the next primary view that sends `ready`.
  - **Dialog views never receive deep links** (`viewKind === 'dialog'`): a modal is not where the app navigates.
  - A link whose connection drops before the frame is delivered is lost, as with Electron `open-url`.
- **Client:**
  - A link received while zero `on.deepLink` listeners exist is held locally (max 64) until the first listener attaches. Held links are handed over from a microtask after that attach, to the listeners present **at that moment**; if none remains (React StrictMode attached, detached and re-attached the listener), they stay held for the next one, so each link is delivered exactly once.
  - Listeners run **sequentially** (`await`ed). A listener that throws or rejects is reported via `reportError` (or `console.error` where it does not exist, runtime §3); later links still run.
  - A listener that never settles blocks later links in that document, as with any awaited handler.

---

## 8. Desktop Shell Channel & Media

### Shell channel requirements (implemented by a `ShellHost` adapter; see runtime §8)
1. **Injection:** a preload registers `globalThis.__mrowrIpcConnect: () => Transport` before page scripts run, **only in the top-level frame of `appOrigin`**. The key is a plain string because Electron's `contextBridge.exposeInMainWorld` can only expose string-keyed globals. The host also validates the sender of every connect itself (Electron: `event.senderFrame` must be the top frame, and `senderFrame.origin`, Chromium's own computed origin, must equal `appOrigin`; runtime §8) instead of trusting the preload alone.
2. **Independent connections:** every `connect()` call opens a fresh, independent channel with its own `connId` (Electron: one `MessageChannelMain` per call). Each `createIpc()` client owns its connection; closing or reauthenticating one never touches another, so there is no supersede rule and no shared singleton. `reauthenticate()` closes its own transport and calls `connect()` again. Frames from a closed channel are never delivered to another (a fresh port per connection, or the `connId` on every envelope).
3. **Text and binary FIFO, and close in both directions:** the runtime's channel carries strings and `Uint8Array`s (structured clone, as Electron `MessagePortMain` does) in one ordered stream. Nothing above the `Transport` depends on how the runtime does it, and no other binary path is built (how a non-Electron candidate would meet this is an M3a spike note, conformance §4). A `close(reason)` on either end must fire the other end's `onClose(reason)` (§1, invariant 4), so a server-side close (revocation, expiry, slow consumer) makes the page reconnect. **Electron:** Chromium's renderer-side `MessagePort` fires no `close` event when its peer closes, so both ends of the Electron transport post an internal plain-object **close sentinel** `{ __close: true, reason }` as their last message and then call `port.close()`; on receipt the other end fires `onClose(reason)` and closes its own port. The sentinel is unambiguous because wire frames are only strings and `Uint8Array`s, and FIFO delivers it after every frame already sent. The main side also treats `MessagePortMain`'s own `close` event (the renderer went away) as a close.
4. **Teardown:** navigation, unload or renderer crash closes all of the document's transports. The host assigns each connection's view (`viewId` and the authoritative `docId`, §2).
5. **Boot-fatal:** the `error` and `unhandledrejection` listeners run in the **page's main world**, installed before page scripts, and forward `{ message, stack }` as plain strings to a shell callback for that document. A context-isolated preload's own `window.addEventListener` sees only the preload's errors, so on Electron the preload installs them with `webFrame.executeJavaScript` (which runs in the main world and is available to sandboxed preloads on every supported Electron version) and they call a string-keyed function the preload exposes (runtime §8). **Ordering guarantee:** the listeners are in place before any **module** script runs (`type="module"` scripts are deferred until the document is parsed, and a Vite build emits only module scripts), so every error a Vite app throws is captured. Whether a classic, parser-blocking `<script>` in `<head>` is also covered is recorded by M3a probe 2 and is not relied on. Crashes are surfaced **until the host receives the document's first `ready`**: the host ignores these after it has called `revealView(viewId, docId)`, which it does when the router reports that `ready`. The preload never parses wire frames. **Boot timeout:** if a document sends no `ready` within 15 s of its **navigation commit** (Electron: the main frame's `did-navigate`), for example because its client ended `closed` before `ready`, the shell reveals the view with its boot-fatal screen, so a window never stays hidden forever. A `ready` that arrives later (a slow first load that recovered) still calls `revealView`, which **dismisses the boot-fatal screen** and shows the page; `revealView` stays idempotent per `docId`. **`ui: { devUrl }` windows are shown at once** and have no boot timeout (a Vite cold start or a paused debugger easily exceeds it), so a dev window never stays hidden. In both modes, a **main-frame load failure** (Electron `did-fail-load`: the dev server is not running, a packaged file is missing) reveals the view at once with its boot-fatal screen naming the URL.
6. **Origin:** `appOrigin` must serialize as a concrete, non-`'null'` origin (needed for iframe `parentOrigins`, `postMessage` target origins and the hybrid WS `Origin` header), preferably a secure context. Both origins are **derived deterministically** from the app's `appId` (runtime §8): `appOrigin = 'app://' + appId` for a packaged UI (`new URL(devUrl).origin` for `ui: { devUrl }`) and `mediaOrigin = 'media://' + appId`, so a cloud server's `allowedOrigins` and a plugin's `parentOrigins` can list the desktop origin ahead of time. **Electron:** `registerSchemesAsPrivileged` with `{ standard: true, secure: true, supportFetchAPI: true, stream: true }` for **both** the `app` scheme and the `media` scheme (`stream: true` lets range responses stream into `<video>`), plus `corsEnabled: true` on the media scheme so its CORS headers (`allowOrigins`, below) are honored. M3a verifies the origin behavior of each candidate on both Windows and macOS (probe 5); a runtime that cannot produce a concrete origin on either OS fails, and the app then ships on Electron on both (conformance §4).

### `MediaRouter` HTTP semantics (`/host`; one Fetch handler for dev servers and shells)
- **Entry point:** `MediaRouter.handle(req: Request): Promise<Response>`. The dev server calls it from `Bun.serve`/`node:http`, and shells call it from their protocol handler (Electron `protocol.handle`, the WebView2 resource filter via the runtime, and so on). The `Response` body is a `ReadableStream` that reads the file slice in ≤ 256 KiB chunks and closes the file handle when the stream finishes or is cancelled.
- **Signed URLs:** `signUrl(target, opts)` computes HMAC-SHA256 over one canonical JSON array with explicit discriminants, `JSON.stringify(['mrowr-media/1', targetKind, ...targetFields, mode, typeOrFilename, expiresAt])`: `targetKind` is `'root'` (followed by `rootId, path`) or `'grant'` (followed by the handle), `mode` is `'inline'` (followed by the content type) or `'download'` (followed by the filename), and `expiresAt` is epoch ms or `null`. Two different URLs therefore never share a signing input. The key is a per-process random key, or under `signingSecret` when one is passed (dev servers pass a stable secret so `bun --watch` restarts don't invalidate live URLs). Signatures are compared in constant time. An ID never changes what it points to: re-registering a root ID with the same realpath is a no-op and with a different realpath throws (use a fresh ID), and a grant handle is random and bound to one path when it is minted. A signed URL can therefore never be retargeted, and no generation counter exists.
- **URL lifetime:**
  - **`expiresInMs`**, when passed, must be a finite number above `0`; anything else (`0`, negative, `NaN`, `Infinity`) makes `signUrl` throw `RangeError`, so a bad value never silently produces a URL that never expires.
  - **Grant URLs** (`{ grant }`) live **as long as the grant** unless `expiresInMs` is passed. There is one grant registry: the `MediaRouter` resolves a grant URL through `lookup` on the same `FileGrants` that minted the handle (as Tauri's asset protocol reads its single asset scope). A grant lives for the process lifetime, bound to its owner (runtime §6), so a long playback session never loses its URL and a handle passed to another window keeps working.
  - **Root URLs** (`{ root, path }`) default to `expiresInMs = 3_600_000`. Expiry is checked on every request, so a `<video>` that seeks after its URL expired gets `403`. Storage drivers pick `expiresInMs` to cover the expected viewing session, and the UI re-requests `getResourceUrl` on the media element's `error` event and resumes in place (the frontend guide's `VideoPlayer`). The same applies to any app-signed URL, such as an S3 presigned URL.
- **Downloads:** `signUrl(target, { download: { filename } })` serves any regular file (no MIME allowlist) as `Content-Type: application/octet-stream` with `Content-Disposition: attachment; filename*=UTF-8''<percent-encoded filename>` (RFC 5987 `attr-char`: `encodeURIComponent`, then also percent-encode `'`, `(`, `)` and `*`, which it leaves bare), for large non-media files (`.zip`, `.docx`) saved through `<a href download>` without buffering them in page memory. `filename` must be non-empty, contain no `\0` and be a well-formed string (no lone surrogates, which `encodeURIComponent` cannot encode); otherwise `signUrl` throws `RangeError`.
- **Methods:**
  - `GET` → `200` or `206`.
  - `HEAD` → `200` with `Content-Length` and `Accept-Ranges: bytes`, no body.
  - Anything else → `405` with `Allow: GET, HEAD`.
- **`Range` handling:**
  - `If-Range`, a malformed `Range`, or a multi-range → ignore the range and send `200` with the full body.
  - A single valid range (`a-b`, `a-`, `-n`) that is unsatisfiable (`start ≥ size`, `n = 0`, empty file) → `416` with `Content-Range: bytes */size`.
  - Otherwise → `206` with `Content-Range: bytes a-b/size` (`b` clipped to `size-1`).
  - A file that shrinks mid-stream errors the body stream; the bytes are never padded.
- **Headers:**
  - Always: `Accept-Ranges: bytes` and `X-Content-Type-Options: nosniff`.
  - `Content-Security-Policy: sandbox` on every response except an inline `application/pdf`, which gets **no CSP header**: browsers' built-in PDF viewers do not reliably render under a restrictive document CSP, and the isolated media origin and `nosniff` are the protection, as with Tauri's asset protocol and S3 presigned URLs. M2 (headed Chromium) and M3a probe 4 (each engine) verify that the built-in viewer renders such a PDF inline (conformance §3–§4).
  - `Cache-Control: private, max-age=<remaining ttl>` for root URLs and `no-store` for file grants.
  - **CORS** (off by default): when the request's `Origin` is in `createMediaRouter`'s `allowOrigins`, the response adds `Access-Control-Allow-Origin: <that origin>`, `Access-Control-Expose-Headers: Content-Range, Accept-Ranges` and `Vary: Origin`; any other origin gets no CORS headers. This is what a canvas or WebGL `drawImage` of a `crossOrigin="anonymous"` `<img>`/`<video>`, pdf.js, or a `fetch` with `Range` needs. A simple `Range: bytes=a-` or `bytes=a-b` header is CORS-safelisted, so no preflight is involved (`OPTIONS` stays `405`). Signed URLs carry no credentials, so `Access-Control-Allow-Credentials` is never sent.
- **MIME allowlist (exact, no parameters) for inline URLs:** `video/mp4`, `video/webm`, `video/quicktime`, `audio/mpeg`, `audio/ogg`, `audio/wav`, `audio/mp4`, `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`. Download URLs are always `application/octet-stream` (sandboxed, `nosniff`, `attachment`).
- **Failures:** a bad signature, an expired URL, an expired or evicted grant, a malformed percent-encoding (`URIError`), a missing or non-regular file, or a containment escape → `403`/`404`.
