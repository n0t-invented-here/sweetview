# Wire Protocol, Flow Control & Transports

Every transport — WebSockets, native in-process webview bindings (WebView2, WKWebView, Android WebView, Electron), sandboxed iframe `MessagePort`, and `MemoryPair` — carries the exact same two message kinds: **UTF-8 JSON text** for control/RPC/signals and **raw binary (`0x01` `STREAM_CHUNK`)** for stream chunks.

---

## 1. Transport SPI & Guarantees

```ts
// TypeScript (@mrowr/desktop-common-ipc)
export interface Transport {
  /** Accepts and queues a frame (like Node Writable.write / Bun ws.send); returns false when adapter egress crosses high-water (do NOT re-send this frame — queue subsequent frames until onDrain). */
  send(msg: string | Uint8Array): boolean;
  /** Optional drain signal fired when adapter egress drops below high-water (implemented by Bun WS, Node WS, browser WS, WKWebView, WebView2 ring, MemoryPair). */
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
    pub tx: tokio::sync::mpsc::Sender<WireMessage>,   // tiny capacity (2); Router owns the byte-budgeted queue & writer task
    pub rx: tokio::sync::mpsc::Receiver<WireMessage>, // bounded ingress (64)
    /// Cancelled by Router to abort stalled adapter writers and close the underlying socket/channel immediately.
    pub close: tokio_util::sync::CancellationToken,
}
```

### Mandatory `Transport` SPI Invariants (Every Adapter Must Satisfy)
1. **Strict FIFO across text and binary:** Messages passed to `send()` in a given direction MUST arrive at the peer's `onMessage` in the exact order sent — a text `stream_end` MUST NEVER overtake an earlier binary `0x01` chunk.
2. **Buffer ownership:** `send(bytes)` does not require the caller to keep `bytes` alive after returning (adapters that queue asynchronously copy or take ownership). `onMessage(bytes)` delivers an owned slice safe for the callback to retain asynchronously (never aliasing a mutable ring slot).
3. **Pre-listener buffering & close-before-attach:** Adapters buffer inbound messages AND record any early closure until `onMessage` and `onClose` are installed. If the transport closed before `onClose(cb)` is attached, `onClose(cb)` invokes `cb(reason)` on the next microtask. `onClose(reason)` fires **at most once**; `close()` is idempotent, wakes all blocked writers/waiters, and closes both directions cleanly.
4. **Adapter backpressure:** WebSocket adapters (Bun `ws.send()` + `drain(ws)` / `getBufferedAmount()`, Node `ws`, Axum), the built-in browser WS adapter (checking `ws.bufferedAmount < DATA_HIGH_WATER` and polling on a `16 ms` timer when paused to fire `onDrain` once `< DATA_HIGH_WATER / 2`), WKWebView's batched uplink queue, WebView2's slot ring, and `MemoryPair` return `false` from `send()` above high-water and invoke `onDrain` when flushed (closing immediately if Bun `ws.send()` returns `0` dropped).

### Fixed v0.1 Constants, Single-FIFO Split-Threshold Queue & ID Ownership
- **Fixed v0.1 constants (zero per-peer negotiation mismatch):**
  - `MAX_FRAME_BYTES = 1 MiB` (`1,048,576` bytes). WS servers set `maxPayloadLength` / `maxPayload` / `max_message_size = MAX_FRAME_BYTES`. Both client and server pre-check serialized outbound frame length before enqueuing: oversized client `call` rejects locally with `RpcError('PAYLOAD_TOO_LARGE')`; oversized server `reply` returns per-call `RpcError('PAYLOAD_TOO_LARGE')` instead of closing the connection.
  - `CHUNK_SIZE = 64 KiB` (`65,536` bytes), `STREAM_WINDOW = 4` chunks (`256 KiB`, replenish `2` chunks after `2` chunks drain).
  - **Per-connection admission caps:** max `128` concurrent calls, `16` concurrent streams, `256` active + pending subscriptions, `16` attached child iframes. **Per-child iframe caps** (enforced locally on parent bridge AND server-side): `32` calls, `4` streams, `64` subscriptions. Exceeding returns `RATE_LIMITED`.
  - **Handshake & WS heartbeat:** Server closes unauthenticated connections if `hello` does not arrive within `10 s`. WS server adapters (Bun, Node, Axum) send protocol-level RFC 6455 `Ping` every `30 s` and close half-open sockets if no `Pong` arrives within `15 s`.
- **Single-FIFO split-threshold byte-budgeted outbound queue (strict FIFO, zero deadlocks):**
  - Each connection owns **one single FIFO Outbound Writer queue** tracking `queuedBytes` (every queued frame charges `byteLength + 256` bytes — bounding tiny-frame bursts without an arbitrary low message-count cliff). When `transport.send(frame)` accepts a frame and returns `false`, the writer sets `adapterBackpressured = true` and buffers **subsequent** frames in strict FIFO order until `onDrain` (TS) / `tx` capacity (Rust) flushes them — guaranteeing control frames (`stream_end`, `reply`) NEVER jump ahead of queued `0x01` chunks and never double-sending a frame.
  - **Data / Pump Soft Threshold (`DATA_HIGH_WATER = 2 MiB`):** Stream pumps (`0x01` chunks) and async handler replies `.await` drain whenever `queuedBytes >= DATA_HIGH_WATER` OR the adapter is backpressured. If **zero bytes drain** for `10 s` (**progress-based stall timeout**, reset on every flushed frame), the writer closes the connection (`raw_conn.close.cancel()`).
  - **Reserved Control / Signal Headroom (`CTRL_HARD_LIMIT = 4 MiB` total `queuedBytes`):** Reader-path error replies, `stream_credit`, `stream_end`, `sub_ack`, `sub_event`, `sub_close`, `sessionRevoked`, and `detachChild` ALWAYS enqueue **non-blockingly at the tail of the same FIFO queue** (reader loop and `IncomingStream` poll NEVER await!). Because pumps pause at `2 MiB`, `2 MiB` of headroom is always reserved for control, credit, and revocation frames. Only if total `queuedBytes` exceeds `4 MiB` is the connection marked non-admitting and closed asynchronously (never silently dropping revocations or stalling healthy peers).
- **Monotonic `u32` IDs & strict open vs continuation rules:**
  - `id = 0` (or omitted): connection-level messages (`hello`, `welcome`, `ctrl`).
  - **Odd `id`s** (`1, 3, 5, ...`): client-initiated (`call`, `stream_open`, `sub_open`).
  - **Even `id`s** (`2, 4, 6, ...`): server-initiated (reverse `call`).
  - Each side tracks per-direction high-water marks (`maxClientId`, `maxServerId`) plus `activeOps: Map<id, { kind, dir, cid? }>`:
    - **Open frames (`call`, `stream_open`, `sub_open`):** MUST have matching parity and **`id > maxId`** (strictly monotonic; never duplicate active or retired IDs). `maxId` advances immediately on open admission (even if later rejected). Any open frame with `id <= maxId` or wrong parity is a **protocol error**.
    - **Continuation / terminal frames (`cancel`, `stream_credit`, `stream_end`, `sub_close`, `reply`, `0x01`):** If `id` is in `activeOps`, validate kind/direction/ownership. If `id <= maxId && !activeOps.has(id)` (with valid parity), silently ignore as a **late frame for a retired operation**. If `id > maxId` or wrong parity, treat as a **protocol error**.
  - **Protocol-error rule:** Unknown `t`, malformed JSON, invalid UTF-8 / lone surrogate escape, invalid binary kind byte, second `hello` on an open connection, `ctrl` before `welcome`, or invalid ID/credit/chunk closes the connection immediately (or detaches **only `cid`** when the violating frame belongs to an attached child iframe).

---

## 2. Wire Messages (Plain JSON Text + Single Binary Kind `0x01`)

### JSON Text Messages (`string`)

| `t` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `hello` | C → S | `{ t: 'hello', proto: 1, docId: string, auth?: Record<string, string> }` | Initial handshake ONLY (second `hello` is a protocol error). `docId` is `1..=64` printable ASCII chars; `auth` omits `null`/`undefined` entries |
| `welcome` | S → C | `{ t: 'welcome', proto: 1, ok: true, endpoint, session, services }` or `{ t: 'welcome', proto: 1, ok: false, error }` | Negotiates protocol version (`VERSION_MISMATCH` sets `lifecycle.state = 'version_mismatch'`, no reconnect loop) and advertises mounted services |
| `ctrl` | Per-op | `{ t: 'ctrl', op, ... }` | See 9-op `ctrl` table below (rejected before `welcome(ok=true)`) |
| `call` | Both | `{ t: 'call', id, s, v, m, i?, cid? }` | Request/response RPC (`i` omitted when zero-input) |
| `reply` | Both | `{ t: 'reply', id, ok: true, o? }` or `{ t: 'reply', id, ok: false, e }` | Terminal response for `call`, `c2s` upload commit, or rejected `stream_open` (`o` strictly omitted for unit output) |
| `cancel` | Both | `{ t: 'cancel', id }` | Best-effort cancellation for active `call`, `stream`, or reverse `call` |
| `stream_open` | C → S | `{ t: 'stream_open', id, dir: 's2c' \| 'c2s', s, v, m, i?, credit, cid? }` | Opens binary stream (`credit` = `4` for `s2c`, `0` for `c2s`) |
| `stream_credit` | Both | `{ t: 'stream_credit', id, chunks: number }` | Grants `chunks` (`1..=4`) additional chunk credits |
| `stream_end` | Both | `{ t: 'stream_end', id, e? }` | Clean EOF (`e` omitted, costs 0 credits) or server `s2c` stream error (`e: RpcError`). Clients only send clean EOF; client abort always uses `cancel` |
| `sub_open` | C → S | `{ t: 'sub_open', id, s, v, n, topic, cid? }` | Parameterized signal subscription |
| `sub_ack` | S → C | `{ t: 'sub_ack', id, ok: true }` or `{ t: 'sub_ack', id, ok: false, e }` | Settles `sub.ready` |
| `sub_event` | S → C | `{ t: 'sub_event', id, p }` | Signal payload (always arrives strictly after `sub_ack(ok)`) |
| `sub_close` | Both | `{ t: 'sub_close', id, e? }` | Client clean unsubscribe (`e` omitted) or server revocation (`e: RpcError` → resolves `sub.closed` with `e`) |

### Per-Op `ctrl` Wire Specification (Valid Only After `welcome(ok=true)`)

| `op` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `ready` | C → S | `{ t: 'ctrl', op: 'ready' }` | Client mount handshake (idempotent per `docId`; flushes buffered deep links) |
| `readyAck` | S → C | `{ t: 'ctrl', op: 'readyAck' }` | Confirms `lifecycle.ready()` and unregisters shell `bootFatal` hook |
| `deepLink` | S → C | `{ t: 'ctrl', op: 'deepLink', seq: number, route: { path, query, hash } }` | Queued deep-link delivery (one in-flight per view at a time) |
| `deepLinkAck` | C → S | `{ t: 'ctrl', op: 'deepLinkAck', seq: number }` | Acknowledges `seq` after `on.deepLink` returns cleanly |
| `appState` | S → C | `{ t: 'ctrl', op: 'appState', state: 'active' \| 'background' \| 'suspended' }` | Mobile/desktop app lifecycle state change |
| `sessionRevoked` | S → C | `{ t: 'ctrl', op: 'sessionRevoked', reason: string }` | Notifies client of server-side session revocation prior to connection close |
| `attachChild` | C → S | `{ t: 'ctrl', op: 'attachChild', cid: string, allow: Record<string, { calls?: string[], streams?: string[], signals?: string[] }> }` | Requests server-enforced attenuated grant for child iframe `cid` |
| `childAttached` | S → C | `{ t: 'ctrl', op: 'childAttached', cid: string, ok: true, endpoint, services }` or `{ ..., ok: false, error }` | Returns server-computed child `EndpointId` and attenuated `services` |
| `detachChild` | Both | `{ t: 'ctrl', op: 'detachChild', cid: string, reason?: string }` | Tears down `cid` (C→S on unmount/navigation; S→C on child protocol violation) |

### Core Wire Object Schemas
- **`EndpointId`:** `{ viewId: string, docId: string, windowId: string, frameId: string, viewKind: 'window' | 'tab' | 'dialog' | 'iframe', origin: string }` (`frameId = 'main'` for top-level views, `cid` for child iframes; `origin = 'null'` for default opaque sandbox iframes).
- **`PrincipalSnapshot` (wire `welcome.session` & frontend `session.current`):** `{ userId: string | null, tenantId: string | null, roles: string[] }`. *(Server-side capability callbacks `canAccess(member, session)` / `is_capability_enabled(op, &session)` receive `SessionInfo { auth: Principal, endpoint: EndpointId }`.)*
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
- **`int53`:** Integer JSON number without fractional `.0` emitted by senders; validated with `Number.isSafeInteger(v)` (`±9007199254740991`) in TS and `i64`/`Int53` integer deserialization in Rust.
- **`int64`:** Canonical base-10 decimal string (`"-9223372036854775808"`..`"9223372036854775807"`, matching `/^-?(0|[1-9][0-9]*)$/`, rejecting leading zeros, `"-0"`, leading `+`, and whitespace), transcoded to `bigint` in TS and `Int64(i64)` in Rust.
- **`f64`:** Finite JSON number (`1` and `1.5` both decode to `f64` in `serde_json` and `number` in JS; `NaN`/`Infinity` rejected).
- **`json` (`t.json()` / `serde_json::Value`):** Any finite JSON value; rejects `NaN`/`Infinity` and `__proto__` keys on decode.
- **Strings:** Valid UTF-8 everywhere. On incoming JSON frames, both runtimes treat lone UTF-16 surrogates / invalid UTF-8 escapes (in any key, envelope field, or payload string — TS validates decoded wire strings right after `JSON.parse`) as a **connection-fatal protocol error** (matching `serde_json` 1:1); outbound TS encoders reject lone surrogates locally as `INVALID_INPUT` before sending.
- **`Option<T>` vs `Nullable<T>`:** `Option<T>` = key absent (`undefined` omitted by `JSON.stringify`; explicit `null` rejected unless inner type is `Nullable<U>` or `json`, where missing = `None` and `null` = `Some(Nullable::Null)` / `Some(Value::Null)`). `Nullable<T>` = explicit JSON `null` or `T`.
- **Unit & empty topic:** Zero-input calls omit `i`; unit call outputs omit `o`; `EmptyTopic` is `{}`.
- **Senders MUST NOT emit duplicate JSON object keys.** `TopicKey` is an in-process map key computed from the **validated wire-encoded** topic object (so `int64` is already a decimal string, never raw `bigint`) with sorted object keys and `-0` → `0`.

---

## 3. Unified Stream Termination & Credit State Machine (TS & Rust 1:1)

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: Client-to-Server Upload (EOF-Only Commit)
    C->>S: JSON stream_open (dir=c2s, credit=0, i={handle})
    alt Open rejected (auth / capability / validation)
        S->>C: JSON reply (ok=false, e)
    else Open accepted (post-middleware & validation)
        S->>C: JSON stream_credit (chunks=4)
        loop While chunks remain and remainingTxChunks > 0
            C->>S: BIN 0x01 (streamId, 1..=65536 bytes)
            Note over S: Enforces credit > 0, len in 1..=64KiB, maxBytes BEFORE enqueue
            S->>C: JSON stream_credit (chunks=2 once 2 chunks drained)
        end
        alt Clean EOF (even if remainingTxChunks == 0)
            C->>S: JSON stream_end (id)
            Note over S: IncomingStream drains queue -> yields None (eofObserved=true) -> writer.commit()
            S->>C: JSON reply (ok=true, { bytesWritten, sha256 })
        else Cancel / Drop / maxBytes / Handler Error
            C->>S: JSON cancel (or transport closes / server replies err)
            Note over S: Separate terminal error flag -> IncomingStream yields Err -> writer.abort()
        end
    end
```

### Single Rule for `c2s` Upload Termination
1. **Server states for `id`:**
   - **`Opening` (middleware → capability → strict input validation):** Failure sends `reply(ok=false, e)` and retires `id`. Client `cancel` cancels `ctx` and replies `reply(ok=false, CANCELLED)`. Any `0x01` arriving before initial `stream_credit(4)` has `remainingRxChunks == 0` → protocol error (close connection).
   - **`Streaming` (post-validation: `IncomingStream` created with `remainingRxChunks = 4`, `stream_credit(4)` enqueued, handler spawned):**
     - Valid `0x01` (`1..=65536` bytes, `remainingRxChunks > 0`, `bytes + len <= maxBytes`): decrement `remainingRxChunks`, push to `queue`, notify consumer. Every `2` drained chunks while non-terminal, consumer increments `remainingRxChunks += 2` and enqueues `stream_credit(2)` non-blockingly.
     - Protocol error (`0` bytes, `> 65536` bytes, or `remainingRxChunks == 0`): set `terminal = Err(INVALID_INPUT)`, wake consumer, close connection.
     - **`maxBytes` exceeded (stream-scoped):** mark `terminal = Err(PAYLOAD_TOO_LARGE)`, stop credit grants, discard trailing `0x01`/`stream_end`/`cancel` frames for `id`, wake `IncomingStream` so handler runs `writer.abort()` and returns `Err` → Router sends **one** `reply(ok=false, PAYLOAD_TOO_LARGE)` and retires `id`.
     - Client `stream_end` (clean EOF, no `e`): set `terminal = Ok(())`, stop credits, wake consumer. When consumer drains `queue` and polls `None`, set `eofObserved = true` and enter **`Committing`**.
     - Client `cancel` or transport close while **`!eofObserved`** (even if `terminal == Ok(())` while `queue` is still draining!): overwrite `terminal = Err(CANCELLED | DISCONNECTED)`, clear `queue`, stop credits, cancel `ctx`, wake consumer immediately so handler receives `Err` and runs `writer.abort()`.
     - Client `cancel` while **`Committing`** (`eofObserved == true`): cancel `ctx` (cooperative `writer.commit({ signal })` aborts if not yet published); wait for handler result, send single `reply` if open, retire `id`.
     - **Handler return invariant:** If handler returns `Err(e)` at any point → mark `IncomingStream` errored, discard trailing frames, sanitize non-`RpcError` via `onInternalError`, send single `reply(ok=false, e)`, retire `id`. If handler returns `Ok(_)` while **`!eofObserved`** → abort stream, route invariant failure through `onInternalError`, send `reply(ok=false, INTERNAL)`, retire `id`. Only `Ok(output)` with `eofObserved == true` sends `reply(ok=true, output)` (pre-checked against `MAX_FRAME_BYTES` → `PAYLOAD_TOO_LARGE`) and retires `id`.
2. **Client `c2s` loop:** Races incoming `reply`, `AbortSignal` (or dropped Rust `CallFuture`), producer `next()`, and `remainingTxChunks > 0` + outbound drain:
   - Incoming `reply` at **any** time stops sending, fires producer cleanup (`void iterator.return?.()` / drop source), retires `id`, and settles with the reply.
   - `AbortSignal` / drop sends `cancel { id }`, fires producer cleanup without awaiting a hung `next()`, retires `id` locally, and rejects `CANCELLED`.
   - Producer error sends `cancel { id }`, retires `id`, and rejects with the error (never sending `stream_end`).
   - Clean producer finish skips any `0`-byte slices, slices chunks `> 64 KiB` (retaining at most one producer chunk in flight), sends `stream_end { id }` immediately **even if `remainingTxChunks == 0`**, and awaits `reply`.
   - Peer credit grants are validated as integer `>= 1` with `remainingTxChunks + chunks <= STREAM_WINDOW (4)` (invalid/overflowing grant = protocol error).

### Single Rule for `s2c` Download Termination
- **`Opening` failure:** Server replies `reply(ok=false, e)` and retires `id`.
- **`Streaming`:** Server never sends `reply(ok)`; each active `s2c` stream runs its own async pump slicing `<= 64 KiB` chunks (skipping `0`-byte slices), enforcing optional `maxBytes` before sending, pausing at `remainingTxChunks == 0` or `DATA_HIGH_WATER`, ending with `stream_end { id }` (clean EOF, 0 credits) or `stream_end { id, e }` (passed through `onInternalError`), and retiring `id`.
- **Client `cancel` / break / abort:** Client sends `cancel { id }` and retires `id` locally (silently ignoring trailing `0x01`/`stream_end`); server cancels `ctx`, stops pump, sends no further frames, and retires `id`.

---

## 4. `docId` Scoping, Session Revocation & `session.reauthenticate()`

1. **Trustworthy `viewId` & `docId` scoping:**
   - **Native shells:** `viewId` and `docId` are strictly **host-assigned** per native webview/document (client `hello.docId` ignored).
   - **WebSockets:** Each browser document generates a random UUID `docId` once per document load (`1..=64` printable ASCII chars). Server scopes resume identity to **`(origin, tenantId, userId, docId) -> viewId`** (never sharing `viewId`, `DialogResultStore`, or `DeepLinkQueue` across different users on the same browser tab!). A second live WS connection with the same key atomically supersedes and closes the prior connection; idle bindings expire after `5 min`.
2. **Lazy connect & ordinary reconnect:**
   - Starts `'idle'`. First call, signal sub, `lifecycle.ready()`, or `session.on.change` transitions to `'connecting'` → `hello` → `welcome` → `'open'` (calls queue while `'connecting'`).
   - On initial connect (never reached `'open'`), browser WS retries 3 times (`250ms`, `500ms`, `1s`) then transitions to `'closed'` (surfacing pre-upgrade HTTP `403` to `AuthGate`'s `<ConnectionErrorScreen />`); `reauthenticate()` or browser `online` re-arms.
   - After an established `'open'` session drops (unless closed with terminal reason `'superseded'`), transition to `'reconnecting'` with capped exponential backoff (`250ms`..`5s`, immediate retry on browser `online`), preserving `session.current` until the new `welcome` arrives.
   - **Identity-change rule on `welcome(ok=true)` (handles silent revocation during disconnect!):** Compare previous `(prev.tenantId, prev.userId)` vs new `(next.tenantId, next.userId)`:
     - **Identity changed** (e.g., authenticated → anonymous, or User A → User B): clear the auto-resubscribe table (settling every active `sub.closed` with `UNAUTHENTICATED`), fire `session.on.revoked('Session expired')` if downgrading from authenticated to anonymous, atomically swap `session.current` + `capabilities` + `endpoint`, and do NOT replay old subscriptions.
     - **Identity unchanged:** atomically swap `session.current` + `capabilities` + `endpoint`, re-issue active `sub_open`s, await their `sub_ack`s (capped at `10 s` per sub), and fire `lifecycle.on.reconnected()`.
3. **Server-authoritative `sessionRevoked` (single teardown rule):**
   - App code invalidates underlying session credentials (DB/cookie store) and calls `router.revokeSessions(filter, reason)`. Server immediately marks matching connections `revoked = true` and `closing = true` (fencing ALL new admissions), cancels active ops, drains all `PendingSub` + `ActiveSub` entries under `TopicState` lock, enqueues `ctrl { op: 'sessionRevoked', reason }`, flushes briefly (up to `250 ms`), and closes the transport.
   - On receiving `sessionRevoked` (guarded by `connGen`), client sets `pendingRevocation = true`, fails in-flight calls/streams with `UNAUTHENTICATED`, clears the auto-resubscribe table (`sub.closed` → `UNAUTHENTICATED`), runs `session.on.revoked(reason)` listeners (each wrapped in `try/catch`), sets `session.current = null` (keeping `session.ready = true`, `lifecycle.state = 'reconnecting'` so `AuthGate` never flashes `<Splash />`), closes the old transport (suppressing backoff), and immediately reconnects cleanly as anonymous (`AuthGate` renders `<LoginScreen />`; transitions to `'closed'` only if the new `welcome` rejects).
4. **`session.reauthenticate()` (serialized clean reconnect, `AuthGate`-safe):**
   - Serialized through a single promise chain (a concurrent call schedules at most one follow-up pass after the current pass finishes).
   - Preserves `session.ready` (`true` stays `true`; `false` stays `false`); transitions `lifecycle.state` to `'reconnecting'` if `session.ready` else `'connecting'`.
   - Runs `authProvider()` first (failing cleanly if it throws, without killing an open session); strips `null`/`undefined` entries (`{ token: null }` → `{}`).
   - Fails old in-flight calls/streams with `DISCONNECTED`, closes the old transport (suppressing backoff, ignoring stale callbacks via `connGen`), and opens a fresh transport (tests exercising `reauthenticate()` pass a `() => Transport` factory; a single-shot `Transport` rejects with `DISCONNECTED` rather than re-sending `hello`).
   - New calls invoked during deliberate `reauthenticate()` queue until the new `welcome` settles (bounded by `timeoutMs`/`signal`), then apply the exact identity-change rule above.
5. **Deep-link replay:** Unacked links stay in host `DeepLinkQueue` (`max 64` per view, single in-flight link per view). Multiple `on.deepLink` listeners run sequentially; if any throws/rejects, the link stays unacked and replays on the next listener registration or reconnect/`ready` (capped at `3` consecutive failures before logging and dropping).

---

## 5. Native Webview Transports & Isolated Media (Zero TCP, Zero Base64)

Built via a small C++ webview layer (customized `webview` C/C++ API for Bun FFI shells) or direct Rust OS bindings (`webview2-com` / `objc2-web-kit` / Android JNI) — **zero TCP listeners** on every platform.

### Unified Native Connection Replacement Rule (`docGen`, `connGen`, `'superseded'`)
1. **`docGen` (host-owned, commit-time only):** Incremented strictly on main-frame navigation commit (`ContentLoading` on WebView2, `didCommitNavigation` on WKWebView, `onPageCommitVisible` on Android) or renderer crash (`ProcessFailed` / `webViewWebContentProcessDidTerminate` / `onRenderProcessGone`). Incrementing `docGen` closes any active connection for the prior `docGen` and invalidates prior slabs/tokens/proxies.
2. **`connGen` (strictly monotonic per document) & `'superseded'`:** Preload registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` strictly on the top-level main frame of `shell.appOrigin`. Every `connect()` call (initial boot, `reauthenticate()`, `sessionRevoked` reconnect, or Vite HMR reload) synchronously closes any prior active native `Transport` with terminal reason **`'superseded'`** (treated by the client as terminal `'closed'` with **zero** auto-reconnect loop), allocates the next `connGen`, and returns a new `Transport` synchronously in `opening` state (buffering outbound frames until the platform's open barrier completes, timing out cleanly after `5 s`).
3. **Stale frame disposal:** Any inbound frame (host or JS) whose `(docGen, connGen)` does not match the active connection is silently dropped — never treated as a protocol error on the active connection.
4. **Shell-private pre-ready `bootFatal`:** Preload registers a one-shot `window.onerror` / `unhandledrejection` hook calling a shell-private native callback bound to the current `docGen` until the first `readyAck` for that `docGen` arrives, then unregisters permanently.

### Concrete Per-Platform Channels (Strict Text + Binary FIFO)

| Platform | Text (`string` JSON) & Binary (`0x01`, max `65,544` bytes) — Strict FIFO | Isolated `shell.mediaOrigin` (Zero TCP) |
| :--- | :--- | :--- |
| **Windows (WebView2, Runtime `>= 110`)** | Fail closed at boot if WebView2 Runtime `< 110`. Bump `docGen`, close old connections, and call `ICoreWebView2SharedBuffer::Close()` on **`ContentLoading`** / `ProcessFailed`. Preload (`window === window.top`) attaches `sharedbufferreceived` and sends one-shot `{"$init":1}`; host accepts at most one `$init` per `docGen`, verifies `origin(get_Source()) == shell.appOrigin`, and posts **two fixed `524,416`-byte (`8 × 65,552`-byte aligned slots) `CoreWebView2SharedBuffer` slabs** via main-frame-only `ICoreWebView2::PostSharedBufferToScript` (`READ_WRITE` / `READ_ONLY`, `additionalDataAsJson: { g: docGen, token }`; script calls `chrome.webview.releaseBuffer` on `pagehide`). **Open barrier:** On `connect()`, once slabs arrive, JS sends `{"$open":1,"g":docGen,"c":connGen,"t":token}` and flushes buffered frames only after host replies `{"$openAck":1,"g":docGen,"c":connGen}` (sent after tearing down `connGen - 1` and resetting all 8 ring slots — zero slot aliasing!). Text wraps `{"$t":str,"g":docGen,"c":connGen}`; binary slots notify `{"$bin":slot,"n":len,"g":docGen,"c":connGen}` and copy into owned `Uint8Array`/`Bytes` before posting `{"$rel":slot,"g":docGen,"c":connGen}`. **FIFO + Zero-Deadlock:** When all 8 outbound slots await `$rel`, user messages (text + binary) queue in strict FIFO; transport-internal **`$rel` bypasses the user FIFO queue** and posts immediately. *(M3a verifies negative same-origin subframe rejection.)* | `AddWebResourceRequestedFilter` on `https://media.app.localhost/*` routed to host `MediaRouter` |
| **macOS `>= 13.3` / iOS `>= 16.4` (WKWebView)** | Bump `docGen` and cancel old connections/downlinks strictly on **`didCommitNavigation`** / `webViewWebContentProcessDidTerminate`. **Single unified framing in BOTH directions (`[u8 kind: 0=UTF-8 text \| 1=binary][u32 len LE][payload]`, zero dual-channel `seq` reorder buffer!):** On `connect()`, preload calls `WKScriptMessageHandlerWithReply` (`__mrowr_ipc_init`; host verifies `frameInfo.isMainFrame && origin == shell.appOrigin`), which increments `connGen`, tears down any prior `connGen` & downlink on the Main Thread, and returns `{ g: docGen, c: connGen, t: token }`. Preload opens **downlink** `fetch('ipc-bin://down?g=...&c=...', { headers: { 'X-IPC-Token': token } })`; host emits **`NSHTTPURLResponse`** (`200 OK`, `Content-Type: application/octet-stream`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Access-Control-Allow-Origin: <shell.appOrigin>`) immediately and streams `[kind][len][payload]` chunks (all `WKURLSchemeTask` calls, `stopped`, and `(docGen, connGen)` checks serialized on the **Main Thread**). Once downlink `200 OK` arrives, preload flushes **uplink** via a **single in-flight batched `POST`** (`fetch('ipc-bin://up?g=...&c=...', { method: 'POST', headers: { 'X-IPC-Token': token }, body: batchBytes })`) concatenating complete queued `[kind][len][payload]` frames up to `2 MiB` per batch in strict FIFO order (returning `false` from `send()` above `DATA_HIGH_WATER` and firing `onDrain` on `204 No Content`; closing transport immediately on any `fetch` error; host validates each unpacked frame against `MAX_FRAME_BYTES` and reads `request.httpBody` / `httpBodyStream`, verified in M3a/M7a with zero TCP/base64). `ipc-bin` answers CORS `OPTIONS` (`Access-Control-Allow-Origin: <shell.appOrigin>`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: X-IPC-Token`, `Access-Control-Max-Age: 600`) and echoes `Access-Control-Allow-Origin` on `GET`/`POST`. | Separate `WKURLSchemeHandler` (`app-media://local/*`) routed to host `MediaRouter` |
| **Android (WebView `>= 116`, `androidx.webkit >= 1.8.0`)** | Fail closed at shell boot unless `WebViewFeature.isFeatureSupported(WEB_MESSAGE_LISTENER)` AND `WEB_MESSAGE_ARRAY_BUFFER`. `WebViewCompat.addWebMessageListener` restricted to `Set.of(shell.appOrigin)` + host `isMainFrame` check. Host bumps `docGen` and invalidates prior `JavaScriptReplyProxy` on `onPageCommitVisible` / `onRenderProcessGone`. **Open barrier:** On `connect()`, preload sends `{"$open":1,"c":connGen}`; host verifies `isMainFrame && sourceOrigin == shell.appOrigin` and `c > activeConnGen`, tears down prior connection, binds new `JavaScriptReplyProxy` to `(docGen, connGen)`, replies `{"$openAck":1,"c":connGen}` on the UI thread, and checks `(docGen, connGen)` on the UI thread before every `replyProxy.postMessage(String \| byte[])`. Single ordered channel carries `TYPE_STRING` and `TYPE_ARRAY_BUFFER`. | `shouldInterceptRequest` on distinct origin (`https://media.app.localhost/*`) routed to host `MediaRouter` |

### Host-Side `MediaRouter` & Packaged `shell.appOrigin`
- **`MediaRouter` HTTP & authorization contract (shared across dev, WebView2, WKWebView, Android):**
  - Supports registering both **storage root directories** (`registerRoot(rootId, dir)`) and **individual native-picked file grants** (`registerFile(grantId, absPath)`).
  - `MediaOrigin.signUrl(target, { contentType, expiresInMs = 900_000 })` mints a canonical URL carrying `target`, validated safe `contentType`, expiry timestamp, and constant-time HMAC-SHA256 tag.
  - **`Content-Type` allowlist (compatible with `nosniff`):** Permits safe media/document MIME types (`video/*`, `audio/*`, `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`) and **explicitly blocks active content** (`text/html`, `image/svg+xml`, `application/javascript`).
  - **HTTP semantics (RFC 9110):** Re-resolves canonical symlink-free path inside the registered root/grant on open; serves full `GET` (`200 OK`, `Content-Length`, `Accept-Ranges: bytes`), `HEAD`, single `Range: bytes=start-end` / open-ended `bytes=start-` / suffix `bytes=-N` (`206 Partial Content`, `Content-Range: bytes <start>-<end>/<total>`, `Content-Length`), unsatisfiable ranges (`416 Range Not Satisfiable`, `Content-Range: bytes */<total>`), and `200 OK` for unsupported multi-range requests — always setting `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and `Cache-Control: private, max-age=<remainingTtl>`. Invalid HMAC, expired URL, missing file, or path escape returns terminal `403`/`404` immediately (zero TCP/network fallback).
- **Packaged `shell.appOrigin`:** Serves bundled app assets from a platform-native origin (`https://app.localhost` on WebView2/Android; custom origin scheme e.g. `app://localhost` on WKWebView) with SPA path-routing fallback. M3a & M7a explicitly verify HTML5 `history.pushState` (`BrowserRouter` path/query/hash), real hybrid outbound WS `Origin` serialization, `crypto.subtle`, and iframe `parentOrigins` matching on the declared Windows/Apple/Android floors.
