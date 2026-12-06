# Wire Protocol, Flow Control & Transports

Every supported transport — WebSockets (browser, Bun, Node, Axum), native in-process webview bindings (WebView2, WKWebView, Android WebView), sandboxed iframe `MessagePort`, and `MemoryPair` — carries the exact same two message kinds: **UTF-8 JSON text** for control/RPC/signals and **raw binary (`0x01` `STREAM_CHUNK`)** for stream chunks.

---

## 1. Transport SPI & Guarantees

```ts
// TypeScript (@mrowr/desktop-common-ipc)
export interface Transport {
  /** Accepts and queues a frame (like Node Writable.write / Bun ws.send); returns false ONLY if the adapter implements onDrain and crossed high-water (do NOT re-send this frame — queue subsequent frames until onDrain). Adapters without onDrain MUST always return true. */
  send(msg: string | Uint8Array): boolean;
  /** Optional drain signal fired when adapter egress drops below high-water (implemented by Bun WS, Node WS, browser WS, WKWebView uplink, WebView2 binary ring, MemoryPair). Installed once before first send(). */
  onDrain?(cb: () => void): () => void;
  onMessage(cb: (msg: string | Uint8Array) => void): () => void;
  onClose(cb: (reason?: string) => void): () => void;
  close(reason?: string): void;
}
```

```rust
// Rust (desktop-common-ipc) — single writer owns byte budgeting; tiny channel prevents double-buffering
pub enum WireMessage {
    Text(String),
    Binary(bytes::Bytes),
}

pub struct RawConnection {
    pub tx: tokio::sync::mpsc::Sender<WireMessage>,   // capacity 2; handoff counts as adapter acceptance; Router owns byte-budgeted writer
    pub rx: tokio::sync::mpsc::Receiver<WireMessage>, // bounded ingress (64); native GUI callbacks feed a 4 MiB async ingress buffer (never blocking UI thread)
    /// Cancelled by Router to abort stalled adapter writers and close the underlying socket/channel immediately.
    pub close: tokio_util::sync::CancellationToken,
}
```

### Mandatory `Transport` SPI Invariants
1. **Strict FIFO across text and binary:** Messages passed to `send()` in a given direction MUST arrive at the peer's `onMessage` in the exact order sent — a text `stream_end` MUST NEVER overtake an earlier binary `0x01` chunk.
2. **Buffer ownership:** `send(bytes)` does not require the caller to keep `bytes` alive after returning. `onMessage(bytes)` delivers an owned slice safe for the callback to retain asynchronously (never aliasing a mutable ring slot).
3. **Pre-listener buffering & close-before-attach:** Adapters buffer inbound messages (capped at `4 MiB`; overflow closes immediately) AND record early closure until `onMessage` and `onClose` are installed. If the transport closed before `onClose(cb)` is attached, `onClose(cb)` invokes `cb(reason)` on the next microtask. `onClose(reason)` fires **at most once**; `close()` is idempotent, wakes all blocked writers/waiters, and tears down both directions cleanly.
4. **Honest drain scope:**
   - **Drain-aware adapters** (Bun `ws.send` + `drain(ws)`, Node `ws` checking `bufferedAmount` + `send(cb)`, browser WS checking `bufferedAmount < DATA_HIGH_WATER` + `16 ms` poll until `< DATA_HIGH_WATER / 2`, Axum `tx`, WKWebView batched uplink, WebView2 binary ring, and `MemoryPair`): register `onDrain` once before first `send()`, return `false` above high-water, and fire `onDrain` once drained (closing immediately if Bun `ws.send()` returns `0` dropped).
   - **Non-drain OS APIs** (Android `WebMessageCompat`, iframe `MessagePort`, WebView2 text `postMessage`, WKWebView host-side `didReceiveData`): omit `onDrain` and always return `true` from `send()`. Because those OS IPC pipes expose no renderer-drain signal, bounded memory on those legs is enforced by chunk-count stream credits (`STREAM_WINDOW = 4` × `64 KiB` = `256 KiB`/stream) plus per-connection/per-child admission caps rather than OS socket drain.
   - **Native GUI-thread ingress (Rust):** WebView2, WKWebView, and Android callbacks run on the OS GUI thread and MUST NEVER call `blocking_send` on `raw_conn.rx`. Each adapter hands inbound frames into a bounded per-connection ingress buffer (`4 MiB` cap; overflow closes the connection immediately) drained asynchronously into `raw_conn.rx` by a Tokio task.

### Fixed v0.1 Constants, Single-FIFO 3-Tier Queue & Atomic ID Ordering
- **Fixed v0.1 constants (zero per-peer negotiation mismatch):**
  - `MAX_FRAME_BYTES = 1 MiB` (`1,048,576` **UTF-8 bytes** for text; raw bytes for binary). WS servers set `maxPayloadLength` / `maxPayload` / `max_message_size = MAX_FRAME_BYTES`. Both client and server pre-check serialized outbound frame UTF-8 byte length before enqueuing: oversized client `call` rejects locally with `RpcError('PAYLOAD_TOO_LARGE')`; oversized server `reply` returns per-call `RpcError('PAYLOAD_TOO_LARGE')` instead of closing the connection.
  - `MAX_JSON_DEPTH = 64` (enforced on incoming JSON decode in both TS and Rust — in Rust via a single pass over the parsed `serde_json::Value` tree after `serde_json`'s 128-level parser guard — connection-fatal on violation).
  - `CHUNK_SIZE = 64 KiB` (`65,536` bytes), `STREAM_WINDOW = 4` chunks (`256 KiB`, replenish `2` chunks after `2` chunks drain).
  - **Per-connection admission caps (top-level):** max `128` concurrent calls, `16` concurrent streams, `256` active + pending subscriptions, `16` attached child iframes. **Per-child iframe caps (separate bucket per `cid` so children cannot exhaust parent caps):** `32` calls, `4` streams, `64` subscriptions, per-child `CHILD_OUTBOUND_LIMIT = 1 MiB + 256` queued bytes, and aggregate `CHILD_QUEUE_CEILING = 3 MiB` on the parent writer. Exceeding op caps returns `RATE_LIMITED`; exceeding child outbound byte limits detaches ONLY `cid`.
  - **Handshake & WS heartbeat:** Network (WS) and native adapters close unauthenticated connections if `hello` does not arrive within `10 s` (**disabled on `MemoryPair`** so lazily-connected tests never expire). WS server adapters (Bun, Node, Axum) send protocol-level RFC 6455 `Ping` every `30 s` and close half-open sockets if no `Pong` arrives within `15 s`.
- **Single-FIFO 3-tier byte-budgeted outbound queue (strict FIFO, atomic open-ID order, zero deadlocks):**
  - Each connection owns **one single FIFO Outbound Writer** (`queuedBytes`, charging `utf8OrRawByteLength + 256` per frame, tagging optional `cid` for child-forwarded frames; Rust writer pumps into `raw_conn.tx` cap `2`).
  - **Atomic open-ID allocation inside enqueue:** Open frames (`call`, `stream_open`, `sub_open`, reverse `call`) allocate their monotonic `id` **synchronously inside the Outbound Writer's enqueue critical section** (strictly *after* any `DATA_HIGH_WATER` wait — never on a separate task prior to enqueueing!). Cancelled-before-enqueue calls never allocate or skip an ID, and concurrent tasks/cloned clients can never emit out-of-order open IDs. If `nextId >= 0xFFFF_FF00`, initiate a clean reconnect before `u32` wrap.
  - **Exact 3-tier frame classification & atomic check-and-charge:**
    - **Tier 1 — Awaiting frames (`0x01` `STREAM_CHUNK` pumps, async handler `reply`, client `call`, reverse `call`):** Atomically check **`queuedBytes + nextFrameBytes <= DATA_HIGH_WATER` (`2 MiB`)** AND `!adapterBackpressured` before allocating any open ID and enqueuing (awaiting `onDrain` / Rust writer space otherwise). Because `nextFrameBytes` is included in the check, even a `1 MiB` call or reply never eats into headroom! If **zero bytes flush** for `10 s` (**progress-based stall timeout**, reset on every flushed frame), the writer closes the connection (`raw_conn.close.cancel()`).
    - **Tier 2 — Child-iframe forwarded frames (synchronous `port1` handler):** Enqueue non-blockingly at the tail of the parent FIFO ONLY if **`childQueuedBytes[cid] + nextFrameBytes <= CHILD_OUTBOUND_LIMIT` (`1 MiB + 256`)** AND **`queuedBytes + nextFrameBytes <= CHILD_QUEUE_CEILING` (`3 MiB`)** — allowing a legal `1 MiB` child `call` while guaranteeing even multiple flooding children detach ONLY the offending `cid` and NEVER touch the parent's final `1 MiB` control headroom!
    - **Tier 3 — Non-blocking parent/server tail frames (`hello`, `welcome`, `ctrl`, `stream_open`, `sub_open`, `cancel`, `stream_credit`, `stream_end`, `sub_ack`, `sub_event`, `sub_close`, immediate reader-path error `reply`):** Enqueue non-blockingly at the tail of the same FIFO queue as long as **`queuedBytes + nextFrameBytes <= CTRL_HARD_LIMIT` (`4 MiB`)** (reader loop and `IncomingStream` poll NEVER await!). Exceeding `4 MiB` marks the connection non-admitting and closes it asynchronously.
- **Connection phases & strict open vs continuation rules:**
  - **Pre-`welcome` phase:** Before `welcome(ok=true)`, ONLY `hello` (C→S) and `welcome` (S→C) are legal. **Every** other opcode (`ctrl`, `call`, `stream_*`, `sub_*`, `0x01`) or a second `hello` on an open connection is a protocol error.
  - **ID parity & high-water tracking:** `id = 0` (or omitted) for `hello`/`welcome`/`ctrl`; **odd `id`s** (`1, 3, 5...`) for C→S opens; **even `id`s** (`2, 4, 6...`) for S→C reverse `call`s. Track per-direction `maxClientId` / `maxServerId` and `activeOps: Map<id, { kind, dir, cid? }>`:
    - **Open frames (`call`, `stream_open`, `sub_open`):** MUST have valid parity and **`id > maxId`** (`maxId` advances immediately on open admission, even if later rejected). Any open with `id <= maxId` or wrong parity is a **protocol error**.
    - **Continuation / terminal frames (`reply`, `cancel`, `stream_credit`, `stream_end`, `sub_ack`, `sub_event`, `sub_close`, `0x01`):** If `id` is in `activeOps`, validate kind/direction/ownership (deriving `cid` from `activeOps.get(id).cid`). If `id <= maxId && !activeOps.has(id)` (with valid parity), silently ignore as a **late frame for a retired operation**. If `id > maxId` or wrong parity, treat as a **protocol error**.
  - **Protocol-error disposition:** Unknown `t`, malformed JSON, depth `> 64`, invalid UTF-8 / lone surrogate escape, invalid binary kind byte, invalid ID/credit/chunk, or bad envelope closes the connection immediately (or detaches **only `cid`** when attributed to an attached child iframe via `activeOps.get(id).cid`).

---

## 2. Wire Messages (Plain JSON Text + Single Binary Kind `0x01`)

### JSON Text Messages (`string`)

| `t` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `hello` | C → S | `{ t: 'hello', proto: 1, docId: string, auth?: Record<string, string> }` | Initial handshake ONLY (second `hello` = protocol error). `docId`: `1..=64` printable ASCII chars; `auth` omits `null`/`undefined` entries |
| `welcome` | S → C | `{ t: 'welcome', proto: 1, ok: true, sessionNonce: string, endpoint, session, services }` or `{ t: 'welcome', proto: 1, ok: false, error }` | `sessionNonce` is server-issued per authenticated session (rotated on `revokeSessions`); `VERSION_MISMATCH` sets `lifecycle.state = 'version_mismatch'` (no reconnect loop) |
| `ctrl` | Per-op | `{ t: 'ctrl', op, ... }` | See 9-op `ctrl` table below (valid only after `welcome(ok=true)`) |
| `call` | Both | `{ t: 'call', id, s, v, m, i?, cid? }` | Request/response RPC (`i` omitted when zero-input) |
| `reply` | Both | `{ t: 'reply', id, ok: true, o? }` or `{ t: 'reply', id, ok: false, e }` | Terminal response for `call`, `c2s` upload commit, or rejected `stream_open` (`o` strictly omitted for unit output) |
| `cancel` | Both | `{ t: 'cancel', id }` | Best-effort cancellation for active `call`, `stream`, or reverse `call` |
| `stream_open` | C → S | `{ t: 'stream_open', id, dir: 's2c' \| 'c2s', s, v, m, i?, cid? }` | Opens binary stream (implicit window: `4` chunks for `s2c`, `0` initial for `c2s` until server sends `stream_credit(4)`) |
| `stream_credit` | Both | `{ t: 'stream_credit', id, chunks: number }` | Grants `chunks` (`1..=4`) additional chunk credits |
| `stream_end` | Both | `{ t: 'stream_end', id, e? }` | Clean EOF (`e` omitted, costs 0 credits) or server `s2c` stream error (`e: RpcError`). Clients ONLY send clean EOF (`e` omitted); client `stream_end` with `e` is a protocol error |
| `sub_open` | C → S | `{ t: 'sub_open', id, s, v, n, topic, cid? }` | Parameterized signal subscription |
| `sub_ack` | S → C | `{ t: 'sub_ack', id, ok: true }` or `{ t: 'sub_ack', id, ok: false, e }` | Settles `sub.ready` |
| `sub_event` | S → C | `{ t: 'sub_event', id, p }` | Signal payload (always arrives strictly after `sub_ack(ok)`) |
| `sub_close` | Both | `{ t: 'sub_close', id, e? }` | Client clean unsubscribe (`e` omitted) or server revocation (`e: RpcError` → resolves `sub.closed` with `e`) |

### Per-Op `ctrl` Wire Specification (Valid Only After `welcome(ok=true)`)

| `op` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `ready` | C → S | `{ t: 'ctrl', op: 'ready' }` | Client mount handshake (idempotent per `docId`; always replies `readyAck` on the current connection and flushes buffered deep links without re-firing one-time shell splash reveal) |
| `readyAck` | S → C | `{ t: 'ctrl', op: 'readyAck' }` | Confirms `lifecycle.ready()` and unregisters shell `bootFatal` hook |
| `deepLink` | S → C | `{ t: 'ctrl', op: 'deepLink', seq: number, route: { path, query, hash } }` | Queued deep-link delivery (one in-flight per view; `seq` positive safe int; route strings `<= 4096` UTF-8 bytes) |
| `deepLinkAck` | C → S | `{ t: 'ctrl', op: 'deepLinkAck', seq: number }` | Acknowledges `seq` after `on.deepLink` returns cleanly (or after 3 local throws); stale `connGen` acks ignored |
| `appState` | S → C | `{ t: 'ctrl', op: 'appState', state: 'active' \| 'background' \| 'suspended' }` | Mobile/desktop app lifecycle state change |
| `sessionRevoked` | S → C | `{ t: 'ctrl', op: 'sessionRevoked', reason: string }` | Notifies client of server-side session revocation prior to connection close (`reason <= 256` bytes) |
| `attachChild` | C → S | `{ t: 'ctrl', op: 'attachChild', cid: string, origin: string, allow: Record<string, { calls?: string[], streams?: string[], signals?: string[] }> }` | Requests server-enforced attenuated grant (`cid`: `^[a-zA-Z0-9_-]{1,32}$`, `cid !== 'main'`; `origin`: `'null'` for opaque sandbox or validated non-opaque distinct origin) |
| `childAttached` | S → C | `{ t: 'ctrl', op: 'childAttached', cid: string, ok: true, endpoint, services }` or `{ ..., ok: false, error }` | Returns server-computed child `EndpointId` and attenuated `services` |
| `detachChild` | Both | `{ t: 'ctrl', op: 'detachChild', cid: string, reason?: string }` | Tears down `cid` (C→S on unmount/navigation; S→C on child protocol violation) |

### Core Wire Object Schemas
- **`EndpointId`:** `{ viewId: string, docId: string, windowId: string, frameId: string, viewKind: 'window' | 'tab' | 'dialog' | 'iframe', origin: string }` (`frameId = 'main'` for top-level views, `cid` for child iframes; `origin = 'null'` for default opaque sandbox iframes).
- **`PrincipalSnapshot` (wire `welcome.session` & frontend `session.current`):** `{ userId: string | null, tenantId: string | null, roles: string[] }`. *(Server capability callbacks `canAccess(member, session)` / `is_capability_enabled(op, &session)` receive `SessionInfo { auth: Principal, endpoint: EndpointId }`.)*
- **`ServicesMap`:** `Record<string, { version: number, members: string[] }>` (`members` lists enabled calls, streams, signals, and host `clientCalls`).
- **`RpcError`:** `{ code: string, message: string, retryable: boolean, details?: Record<string, unknown> }`.

### Binary Frame (`Uint8Array` / `bytes::Bytes`) — Single 8-Byte Aligned Kind

```text
Kind 0x01 — STREAM_CHUNK (zero JSON, zero base64, max 65,544 bytes total):
  Bytes 0..4:  [0x01, 0x00, 0x00, 0x00]
  Bytes 4..8:  stream_id (u32 LE)
  Bytes 8..:   raw chunk bytes (1..=65536 bytes; 0-byte or > 65536-byte chunks are protocol errors)
```

### JSON Value Rules (Exact TS ↔ Rust Parity)
- **`int53`:** Senders always emit integer JSON tokens without fractional `.0`. On decode, BOTH TS (`Number.isSafeInteger(v)`) and Rust (whose incoming `MAX_JSON_DEPTH = 64` pass over `serde_json::Value` normalizes finite integral safe floats `1.0` → `1` and `-0.0` → `0` prior to typed `serde` deserialization) accept identical numeric JSON values across `u8..i32`, `Int53`, `Vec<u32>`, `Option<u32>`, and `TopicKey`!
- **`int64`:** Canonical base-10 decimal string (`"-9223372036854775808"`..`"9223372036854775807"`, matching `/^-?(0|[1-9][0-9]*)$/`, rejecting leading zeros, `"-0"`, leading `+`, and whitespace), transcoded to `bigint` in TS and `Int64(i64)` in Rust.
- **`f64`:** Finite JSON number (`NaN`/`Infinity` rejected on both decode AND Rust output encode — never silently serialized as JSON `null`!).
- **`json` (`t.json()` / `serde_json::Value`):** Any finite JSON value (max depth `64`); rejects `NaN`/`Infinity` and `__proto__` keys on decode.
- **Strings:** Valid UTF-8 everywhere. Incoming wire decoders in BOTH TS and Rust reject lone UTF-16 surrogates / invalid UTF-8 escapes (in any key, envelope, or payload string) as a **connection-fatal protocol error**; outbound TS local validation rejects lone surrogates as `INVALID_INPUT` before sending.
- **`Option<T>` vs `Nullable<T>`:** `Option<T>` = key absent (`undefined` omitted by `JSON.stringify`; explicit `null` rejected unless inner type is `Nullable<U>` or `json`). `Nullable<T>` = explicit JSON `null` or `T`.
- **Unit & empty topic:** Zero-input calls omit `i`; unit call outputs omit `o`; `EmptyTopic` is `{}`.
- **Duplicate keys & `TopicKey`:** Senders MUST NOT emit duplicate object keys. Both TS and Rust compute in-process `TopicKey` by **decoding + validating + re-encoding** the canonical wire topic object (sorted keys, `-0 -> 0`, `int64` as decimal string, `int53` as integer token) so `1` and `1.0` always produce the identical key!

---

## 3. Complete `c2s` & `s2c` Stream State Machines (TS & Rust 1:1)

### `c2s` Upload Termination
1. **Server states for `id`:**
   - **`Opening` (middleware → capability → strict input validation):**
     - Validation/auth/capability failure → send `reply(ok=false, e)` and retire `id`.
     - Client `cancel` → mark `cancelled = true`, cancel `ctx`.
     - Client clean `stream_end` (no `e`, e.g., 0-byte upload!) → record **`eofPending = true`** (client `stream_end` with `e` = protocol error!).
     - Any `0x01` chunk in `Opening` → `remainingRxChunks == 0` → protocol error (close connection / detach `cid`).
     - Transition **`Opening -> Streaming`**: first check `cancelled` (if true, send `reply(ok=false, CANCELLED)` and retire without invoking handler). Otherwise create `IncomingStream`: if `eofPending`, initialize `terminal = Ok(())` immediately (skipping `stream_credit(4)`); else initialize `remainingRxChunks = 4` and enqueue `stream_credit(4)`. Spawn handler.
   - **`Streaming`:**
     - Valid `0x01` (`1..=65536` bytes, `remainingRxChunks > 0`, `bytes + len <= maxBytes`): decrement `remainingRxChunks`, push to `queue`, notify consumer. Every `2` drained chunks while non-terminal, consumer increments `remainingRxChunks += 2` and enqueues `stream_credit(2)` non-blockingly.
     - Protocol error (`0` bytes, `> 65536` bytes, `remainingRxChunks == 0`): set `terminal = Err(INVALID_INPUT)`, cancel `ctx`, wake consumer, close connection (or detach `cid`).
     - **`maxBytes` exceeded (stream-scoped):** record `routerError = PAYLOAD_TOO_LARGE`, set `terminal = Err(PAYLOAD_TOO_LARGE)`, **cancel `ctx`** (unblocking storage I/O!), stop credits, discard trailing `0x01`/`stream_end`/`cancel` frames, wake `IncomingStream` so handler runs `writer.abort()`.
     - Client `stream_end` (no `e`): set `terminal = Ok(())`, stop credits, wake consumer. When consumer drains `queue` and polls `None`, set `eofObserved = true` and enter **`Committing`**.
     - Client `cancel` or disconnect while **`!eofObserved`** (even if `terminal == Ok(())` while `queue` drains!): record `routerError = CANCELLED | DISCONNECTED`, overwrite `terminal = Err(routerError)`, clear `queue`, stop credits, **cancel `ctx`**, wake consumer immediately so handler runs `writer.abort()`.
     - Client `cancel` or disconnect while **`Committing`** (`eofObserved == true`): cancel `ctx` (cooperative `writer.commit({ signal })` aborts if not yet published); wait for handler result. *(Storage `commit()` is the atomic publication boundary — a disconnect after publication surfaces `DISCONNECTED` to the caller.)*
     - **Handler return & error precedence:** Wait up to `5 s` abort grace after a router-initiated terminal error (`routerError`) so hung cleanup cannot stall the client. If `routerError` is set (e.g., `maxBytes` `PAYLOAD_TOO_LARGE` or `CANCELLED`), Router replies `reply(ok=false, routerError)` (preventing swallowed abort errors). Otherwise: `Err(e)` → discard trailing frames, sanitize non-`RpcError` via `onInternalError`, send single `reply(ok=false, e)`, retire `id`; `Ok(_)` while `!eofObserved` → abort stream, route through `onInternalError`, send `reply(ok=false, INTERNAL)`, retire `id`; `Ok(output)` with `eofObserved == true` → pre-check `MAX_FRAME_BYTES` (`PAYLOAD_TOO_LARGE`), send single `reply(ok=true, output)`, retire `id`.
2. **Client `c2s` loop:** Sends `stream_open (dir='c2s')` and races incoming `reply`, `AbortSignal` (or dropped Rust `CallFuture`), producer `next()`, and `remainingTxChunks > 0` + outbound drain:
   - Incoming `reply` at **any** time stops sending, fires producer cleanup (`void iterator.return?.()` / drop source), retires `id`, and settles with the reply.
   - `AbortSignal` / drop sends `cancel { id }`, fires producer cleanup without awaiting a hung `next()`, retires `id` locally, and rejects `CANCELLED`.
   - Producer error sends `cancel { id }`, retires `id`, and rejects with the error (never sending `stream_end`).
   - Producer polling stays independent of credit once the last permitted slice is sent so EOF is discovered immediately at `remainingTxChunks == 0` (retaining at most one pending sliced producer item in memory; skipping `0`-byte slices; finishing all slices of a large item before sending `stream_end`). Sends `stream_end { id }` immediately on clean EOF (tolerating a late `stream_credit(4)` while awaiting `reply`).
   - Peer `stream_credit.chunks` must be integer `>= 1` with `remainingTxChunks + chunks <= 4` (else protocol error).

### `s2c` Download Termination
1. **Server states for `id`:**
   - **`Opening`:** Validation/auth/capability/handler error → `reply(ok=false, e)`, retire `id`. Client `cancel` during `Opening` → cancel `ctx`, retire `id` without starting chunk pump.
   - **`Streaming`:** Server never sends `reply(ok)`; each active `s2c` stream spawns one independent async pump (`remainingTxChunks = 4`) slicing `<= 64 KiB` chunks (skipping `0`-byte slices), enforcing optional `maxBytes` before sending, pausing at `remainingTxChunks == 0` or `DATA_HIGH_WATER`, ending with `stream_end { id }` (clean EOF, 0 credits) or `stream_end { id, e }` (sanitized via `onInternalError`), and retiring `id`. Client `cancel` cancels `ctx`, stops pump, sends no further frames, and retires `id`.
2. **Client `s2c` receiver:**
   - **`Opening`:** `reply(ok=false, e)` fails the async iterator with `e` and retires `id`; first `0x01` or `stream_end` enters `Streaming` (`remainingRxChunks = 4`).
   - **`Streaming`:** Valid `0x01` decrements `remainingRxChunks` (`0`-byte / `> 64 KiB` / `remainingRxChunks == 0` = protocol error) and pushes to 4-chunk queue; every `2` consumed chunks sends `stream_credit(2)` while non-terminal; `stream_end` (no `e`) sets `CleanEof` (drains queue, then ends loop cleanly); `stream_end(e)` or transport close sets `terminal = Err(e | DISCONNECTED)` (preempting queued chunks on next pull) and retires `id`; `for await` break or `AbortSignal` sends `cancel { id }` and retires `id` locally (silently ignoring late `0x01`/`stream_end`).

---

## 4. `docId`, `sessionNonce`, Revocation & `session.reauthenticate()`

1. **Trustworthy `viewId`, per-client `docId` & `sessionNonce`:**
   - **Native shells:** `viewId` and `docId` are strictly **host-assigned** per native webview/document (client `hello.docId` ignored); `DialogResultStore` still scopes slots to `(tenantId, userId, openerViewId)` so switching users in one webview never leaks dialog results.
   - **WebSockets:** Each `createIpc()` instance generates its own random UUID `docId` (`1..=64` printable ASCII chars — so two clients on one page, such as hybrid `hostIpc`/`cloudIpc` or test clients `alice1`/`alice2`, never collide!). Server maps **`(origin, tenantId, userId, docId) -> viewId`**. A second live WS connection with the same key atomically supersedes and closes the prior connection (fencing stale disconnect callbacks via `connId`); idle bindings expire after `5 min`.
   - **Server `sessionNonce` & `authenticate`-vs-`revokeSessions` fence:** `Router` tracks a monotonic `revokeEpoch` per `userId` incremented on every `revokeSessions`. Before `hello` publishes a new `ConnectionRecord`, Router checks under lock whether `userId`'s `revokeEpoch` advanced while `authenticate()` was awaiting (if so, rejects `welcome` cleanly). Every accepted `welcome` carries a server-issued `sessionNonce` (rotated whenever `revokeSessions` fires for that user).
2. **Lazy connect, reconnect & session-continuity rule:**
   - Starts `'idle'`. First call, signal sub, `lifecycle.ready()`, or `session.on.change` transitions to `'connecting'` → `hello` → `welcome` → `'open'` (calls queue while `'connecting'`).
   - **Initial connect failures:** On `welcome(ok=false, e)` → set `lifecycle.state = (e.code === 'VERSION_MISMATCH' ? 'version_mismatch' : 'closed')` (no reconnect loop). On browser WS opaque close (`1006` — browsers do not expose HTTP `403` status codes) during initial connect, retry 3 times (`250ms`, `500ms`, `1s`) then enter `'closed'` so `AuthGate` renders `<ConnectionErrorScreen />` (re-arming on `reauthenticate()` or browser `online`).
   - **Involuntary disconnect after `'open'`:** Unless closed with terminal reason `'superseded'` or `pendingRevocation === true`, enter `'reconnecting'` with capped exponential backoff (`250ms`..`5s`, immediate retry on browser `online`), preserving `session.current` until the new `welcome` arrives.
   - **Session-continuity rule on `welcome(ok=true)`:** Compare **`prevSessionNonce === nextSessionNonce && prev.tenantId === next.tenantId && prev.userId === next.userId`**:
     - **Session changed** (silent revocation, expiration, or account switch — even if replacement credentials yield the same `(tenantId, userId)`!): clear auto-resubscribe table (`sub.closed` → `UNAUTHENTICATED`), fire `session.on.revoked('Session expired')` ONLY if `!pendingRevocation && prev.userId != null && next.userId == null`, swap `session.current` + `capabilities` + `endpoint`, clear `pendingRevocation = false`, and do NOT replay old subscriptions or fire `lifecycle.on.reconnected()`.
     - **Session continuous:** swap `session.current` + `capabilities` + `endpoint`, clear `pendingRevocation = false`, re-issue active `sub_open`s, await their `sub_ack`s (capped at `10 s` per sub), and fire `lifecycle.on.reconnected()`.
3. **Server-authoritative `sessionRevoked`:**
   - `router.revokeSessions(filter, reason)` matches **all tenants** for `userId` when `tenantId` is omitted (narrowing to `tenantId` only when specified). Under lock: increments `revokeEpoch[userId]`, marks matching connections `closing = true` (fencing all new admissions), cancels active ops, silently drains `PendingSub` + `ActiveSub` (no per-sub `sub_close` flood), enqueues `ctrl { op: 'sessionRevoked', reason }`, flushes up to `250 ms`, and closes.
   - On receiving `sessionRevoked` (guarded by `connGen`), client sets `pendingRevocation = true`, fails in-flight calls/streams with `UNAUTHENTICATED`, clears auto-resubscribe table (`sub.closed` → `UNAUTHENTICATED`), sets `session.current = null` (keeping `session.ready = true`, `lifecycle.state = 'reconnecting'` so `AuthGate` never flashes `<Splash />`), runs `session.on.revoked(reason)` listeners (`try/catch`), closes old transport (suppressing backoff), and immediately reconnects cleanly as anonymous (`AuthGate` renders `<LoginScreen />`; `pendingRevocation` suppresses duplicate `on.revoked` / `on.reconnected` and clears on the replacement `welcome`).
4. **`session.reauthenticate()` (serialized, `AuthGate`-safe, clean rollback):**
   - Serialized via a single promise chain (a concurrent call schedules at most one follow-up pass).
   - **Runs `authProvider()` FIRST** (before mutating `lifecycle.state` or closing the existing transport!): if `authProvider()` throws, reject `reauthenticate()` cleanly with zero state mutation. Strips `null`/`undefined` entries (`{ token: null }` → `{}`).
   - Preserves `session.ready` (`true` stays `true`; `false` stays `false`); transitions `lifecycle.state` to `'reconnecting'` if `session.ready` else `'connecting'`.
   - Fails old in-flight calls/streams with `DISCONNECTED`, closes old transport (suppressing backoff, ignoring stale callbacks via `connGen`), and opens a fresh transport (tests pass `() => Transport`; single-shot `Transport` rejects with `DISCONNECTED`).
   - New calls invoked during `reauthenticate()` queue until the new `welcome` settles (bounded by `timeoutMs`/`signal`). On `welcome(ok=true)`: applies the session-continuity rule above and resolves; on `welcome(ok=false, e)`: rejects `reauthenticate()` with `e` and sets `'version_mismatch'` or `'closed'`; on transient WS drop: rejects `reauthenticate()` with `DISCONNECTED` and enters normal reconnect backoff.
5. **Deep-link replay:** Unacked links stay in host `DeepLinkQueue` (keyed by `viewId`; cold-start links before auth attach to the primary view on `ready`, `max 64`, single in-flight link per view). Multiple `on.deepLink` listeners run sequentially; the **client** counts consecutive throws locally and auto-acks + logs after `3` consecutive failures (zero server nack opcode; stale `connGen` acks ignored).

---

## 5. Native Webview Transports & Core `MediaRouter` (Zero TCP, Zero Base64)

Built via a small C++ webview layer (customized `webview` C/C++ API for Bun FFI shells) or direct Rust OS bindings (`webview2-com` / `objc2-web-kit` / Android JNI) — **zero TCP listeners** on every platform.

### Unified Native Connection Replacement Rule (`docGen`, `connGen`, `'superseded'`)
1. **`connect()` & `'superseded'`:** Preload registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` strictly on the top-level main frame of `shell.appOrigin`. Every `connect()` call (boot, `reauthenticate()`, `sessionRevoked` reconnect, or Vite HMR) synchronously closes any prior active native `Transport` on that document with terminal reason **`'superseded'`** (treated by the client as terminal `'closed'` with **zero** auto-reconnect loop), opens a fresh connection epoch `connGen` (minted by preload on WebView2/Android; minted by host on WKWebView), and returns `Transport` synchronously in `opening` state (buffering outbound frames until the open barrier completes; `5 s` open timeout).
2. **Stale frame disposal:** Any inbound frame (host or JS) whose `(docGen, connGen)` does not match the active connection is silently dropped — never treated as a protocol error on the active connection.
3. **Shell-private pre-ready `bootFatal`:** Preload registers a one-shot `window.onerror` / `unhandledrejection` hook calling a shell-private native callback bound to the current `docGen` until the first `readyAck` for that `docGen` arrives, then unregisters permanently.

### Concrete Per-Platform Channels (Strict Text + Binary FIFO)

| Platform | Text (`string` JSON) & Binary (`0x01`, max `65,544` bytes) — Strict FIFO | Isolated `shell.mediaOrigin` (Zero TCP) |
| :--- | :--- | :--- |
| **Windows (WebView2, feature-detected `CreateSharedBuffer` / Runtime `>= 111`)** | Feature-detect `ICoreWebView2Environment12::CreateSharedBuffer` at shell boot (fail closed if absent). Bump `docGen`, rotate random 128-bit `docToken`, close old connections, and call `ICoreWebView2SharedBuffer::Close()` on **`ContentLoading`** / `ProcessFailed`. Host allocates **two fixed `524,416`-byte (`8 × 65,552`-byte aligned slots) `CoreWebView2SharedBuffer` slabs** (`READ_WRITE` / `READ_ONLY`) and delivers them on main-frame-only `ICoreWebView2::PostSharedBufferToScript` (`additionalDataAsJson: { g: docGen, t: docToken }`) triggered once per `docGen` by preload's `{"$init":1}` (script calls `chrome.webview.releaseBuffer` on `pagehide`). **Per-envelope authentication & open barrier:** EVERY JS→Host envelope carries `"t": docToken` (`$open`, `$t`, `$bin`, `$rel`); host verifies `origin(get_Source()) == shell.appOrigin && g == currentDocGen && t == currentDocToken` on every message (defeating same-origin subframes!). On `connect()`, once slabs arrive, JS sends `{"$open":1,"g":docGen,"c":connGen,"t":docToken}` and flushes buffered frames only after host replies `{"$openAck":1,"g":docGen,"c":connGen}` (after tearing down `connGen - 1` and resetting all 8 ring slots). Binary slots copy into owned `Uint8Array`/`Bytes` before posting `{"$rel":slot,"g":docGen,"c":connGen,"t":docToken}`. **FIFO + Zero-Deadlock:** User messages (text + binary) queue in strict FIFO behind full binary slots; transport-internal **`$rel` bypasses the user FIFO queue** and posts immediately. | `AddWebResourceRequestedFilter` on `https://media.app.localhost/*` routed to core `MediaRouter` |
| **macOS `>= 13.3` / iOS `>= 16.4` (WKWebView)** | Bump `docGen` and cancel old connections/downlinks strictly on **`didCommitNavigation`** / `webViewWebContentProcessDidTerminate`. **Single unified transport framing in BOTH directions (`[u8 kind: 0=UTF-8 text \| 1=binary \| 2=flush sentinel (0-length)][u32 len LE][payload]`):** On `connect()`, preload calls `WKScriptMessageHandlerWithReply` (`__mrowr_ipc_init`; host verifies `frameInfo.isMainFrame && origin == shell.appOrigin`), which increments `connGen`, tears down any prior `connGen` & downlink on the Main Thread, and returns `{ g: docGen, c: connGen, t: token }`. Preload opens **downlink** `fetch('ipc-bin://down?g=...&c=...', { headers: { 'X-IPC-Token': token } })`; host emits **`NSHTTPURLResponse`** (`200 OK`, `Content-Type: application/octet-stream`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Access-Control-Allow-Origin: <shell.appOrigin>`) **followed immediately by a 5-byte transport flush sentinel `[0x02, 0, 0, 0, 0]`** (ignored by JS reader — guarantees WebKit flushes response headers before `hello`!), then streams `[kind][len][payload]` frames (all `WKURLSchemeTask` calls, `stopped`, and `(docGen, connGen)` checks serialized on the **Main Thread**). Once downlink headers arrive, preload flushes **uplink** via a **single in-flight batched `POST`** (`fetch('ipc-bin://up?g=...&c=...', { method: 'POST', headers: { 'X-IPC-Token': token }, body: batchBytes })`) concatenating complete frames up to `2 MiB`/batch (host validates `Content-Length <= 2 MiB` before buffering, unpacks & validates each frame `<= MAX_FRAME_BYTES`, hands batch to an async task draining into `raw_conn.rx`, and dispatches `204 No Content` + `didFinish()` back to Main Thread guarded by `!stopped && active`; preload returns `false` from `send()` above `DATA_HIGH_WATER`, fires `onDrain` on `204`, and closes immediately on `fetch` error). `ipc-bin` answers CORS `OPTIONS` (`Access-Control-Allow-Origin: <shell.appOrigin>`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: X-IPC-Token`, `Access-Control-Max-Age: 600`). *(M3a/M7a fallback: if cross-scheme `ipc-bin://` hits WebKit `Origin: null` CORS rejection on a custom `shell.appOrigin` scheme, serve the exact same `down`/`up` endpoints under reserved same-origin paths `/_ipc_bin/down` and `/_ipc_bin/up` on `shell.appOrigin`.)* | Separate `WKURLSchemeHandler` (`app-media://local/*`) routed to core `MediaRouter` |
| **Android (WebView `>= 116`, `androidx.webkit >= 1.8.0`)** | Fail closed at shell boot unless `WebViewFeature.isFeatureSupported` is `true` for **`DOCUMENT_START_SCRIPT`, `WEB_MESSAGE_LISTENER`, AND `WEB_MESSAGE_ARRAY_BUFFER`**. `WebViewCompat.addWebMessageListener` restricted to `Set.of(shell.appOrigin)` + host `isMainFrame` check. **No `onPageCommitVisible` teardown!** Preload generates a per-document random 128-bit `docNonce` (`1..=64` chars) and sends `{"$open":1,"d":docNonce,"c":connGen}` on `connect()`. Host verifies `isMainFrame && sourceOrigin == shell.appOrigin`, rejects any retired `docNonce` in a bounded `seenDocNonces` ring (last `64` superseded nonces), and accepts either a **brand-new unseen `docNonce`** (recording the prior `docNonce` as retired, incrementing host `docGen`, and atomically superseding prior document/proxy) OR the active `docNonce` with `c > activeConnGen`; host binds the main-frame `JavaScriptReplyProxy` to `(docGen, connGen)` and replies `{"$openAck":1,"g":docGen,"d":docNonce,"c":connGen}` on the UI thread (cleaning up on `onRenderProcessGone`). Preload verifies `ack.d === myDocNonce && ack.c === myConnGen` before storing `docGen = ack.g` and flushing buffered frames. Every subsequent frame carries `(g, c)` in BOTH directions (text: `{"$t":str,"g":docGen,"c":connGen}`; binary `ArrayBuffer`: 8-byte prefix `[g: u32 LE][c: u32 LE][0x01 frame]`). Host checks `(docGen, connGen)` on the UI thread before every `replyProxy.postMessage(...)`. | `shouldInterceptRequest` on distinct origin (`https://media.app.localhost/*`) routed to core `MediaRouter` |

### Core `MediaRouter` & Packaged `shell.appOrigin`
- **Single shared implementation in core (`@mrowr/desktop-common-ipc` `host/media.ts` & `desktop-common-ipc::host::media`):** Used identically by `startDevMediaServer` / `spawn_dev_media_server` AND native webview shells.
  - **Target & registration API:** `registerRoot(rootId, dir)` for workspace roots; `registerFile(grantId, absPath, { ttlMs = 3_600_000 })` for native-picked files outside roots. `MediaOrigin.signUrl(target, { contentType, expiresInMs = 900_000 })` accepts `target = { rootId, relPath } | { grantId }` and signs target + `contentType` + expiry with constant-time HMAC-SHA256.
  - **Zero-TOCTOU confined open:** Opens the file strictly confined to the authorized root directory handle / picked-file descriptor (`O_NOFOLLOW` / symlink-confined open), derives size/ranges via `fstat` on that **same open file handle**, and streams directly from it.
  - **Strict concrete MIME allowlist (rejects parameters/CRLF/wildcards):** `video/mp4`, `video/webm`, `video/quicktime`, `audio/mpeg`, `audio/ogg`, `audio/wav`, `audio/mp4`, `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain` (blocks active `text/html`, `image/svg+xml`, `application/javascript`).
  - **HTTP semantics (RFC 9110):** Supports `GET` (`200 OK` / `206 Partial Content`), `HEAD` (identical headers, empty body), and returns `405 Method Not Allowed` for other methods. Handles single `Range: bytes=start-end` / open-ended `bytes=start-` / suffix `bytes=-N` (`206` + `Content-Range: bytes <start>-<end>/<total>`, clipping `end` to `total - 1`), unsatisfiable ranges (`416` + `Content-Range: bytes */<total>`, including any `Range` on a `0`-byte file), and `200 OK` for malformed or multi-range headers (plus `0`-byte full `GET` → `200 OK`, `Content-Length: 0`). Sets `Accept-Ranges: bytes`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=<remainingTtl>`, and `Content-Security-Policy: sandbox` (using `Content-Security-Policy: default-src 'none'` on `application/pdf` so Chromium's PDF viewer renders cleanly). Invalid HMAC, expired URL, missing file, or escape returns terminal `403`/`404` immediately (zero TCP/network fallback).
- **Packaged `shell.appOrigin`:** Serves bundled app assets from a platform-native origin (`https://app.localhost` on WebView2/Android; custom origin scheme e.g. `app://localhost` on WKWebView) with SPA path-routing fallback. Both M3a AND M7a verify HTML5 `history.pushState` (`BrowserRouter` path/query/hash), real hybrid outbound WS `Origin` serialization, `crypto.subtle`, and iframe `parentOrigins` matching on all supported floors (explicitly recording any Apple-scheme quirk before M3b/M7b locks).
