# Wire Protocol, Flow Control & Transports

Every transport — WebSockets, native in-process webview bindings, sandboxed iframe `MessagePort`, and `MemoryPair` — carries the exact same two message kinds: **UTF-8 JSON text** for control/RPC/signals and **raw binary (`0x01` `STREAM_CHUNK`)** for stream chunks.

---

## 1. Transport SPI & Guarantees

```ts
// TypeScript (@mrowr/desktop-common-ipc)
export interface Transport {
  /** Accepts and queues a frame (like Node Writable.write / Bun ws.send); returns false when adapter egress crosses high-water (do NOT re-send this frame — queue subsequent frames until onDrain). */
  send(msg: string | Uint8Array): boolean;
  /** Optional drain signal fired when adapter egress drops below high-water (implemented by Bun WS, Node WS, MemoryPair, native rings). */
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
4. **Adapter backpressure honesty:** WebSocket adapters (Bun `ws.send()` + `drain(ws)` / `getBufferedAmount()`, Node `ws`, Axum), the built-in browser WS adapter (checking `ws.bufferedAmount < DATA_HIGH_WATER` and polling on a `16 ms` timer when paused to fire `onDrain` once `< DATA_HIGH_WATER / 2`), and `MemoryPair` return `false` from `send()` above high-water and invoke `onDrain` when flushed (closing immediately if Bun `ws.send()` returns `0` dropped). Native `MessagePort` / `postMessage` APIs that lack OS drain feedback enforce bounded egress inside the adapter's own ring/egress queue where available, and rely on chunk-count stream credits (`256 KiB` max per stream) plus the router's outbound byte budget.

### Fixed v0.1 Constants, Single-FIFO Split-Budget Outbound Queue & ID Ownership
- **Fixed v0.1 limits (constants — zero per-peer negotiation mismatch):**
  - `MAX_FRAME_BYTES = 1 MiB` (`1,048,576` bytes). WS servers set `maxPayloadLength` / `maxPayload` / `max_message_size = MAX_FRAME_BYTES`. Both client and server pre-check serialized outbound frame length before enqueuing: oversized client `call` rejects locally with `RpcError('PAYLOAD_TOO_LARGE')`; oversized server `reply` returns per-call `RpcError('PAYLOAD_TOO_LARGE')` instead of closing the connection.
  - `CHUNK_SIZE = 64 KiB` (`65,536` bytes), `STREAM_WINDOW = 4` chunks (`256 KiB`, replenish `2` chunks after `2` chunks drain).
  - **Per-connection admission caps:** max `128` concurrent calls, `16` concurrent streams, `256` active + pending subscriptions, `16` attached child iframes. **Per-child iframe caps** (enforced BOTH locally on parent bridge and server-side): `32` calls, `4` streams, `64` subscriptions. Exceeding returns `RATE_LIMITED`.
  - **Handshake & WS heartbeat:** Server closes unauthenticated connections if `hello` does not arrive within `10 s`. WS server adapters (Bun, Node, Axum) send protocol-level RFC 6455 `Ping` every `30 s` and close half-open sockets if no `Pong` arrives within `15 s`.
- **Single-FIFO split-threshold byte-budgeted outbound queue (strict FIFO, zero deadlocks, pumps never kill control traffic):**
  - Each connection owns **one single FIFO Outbound Writer queue** tracking `queuedBytes` (every queued frame charges `byteLength + 256` bytes — bounding tiny-frame bursts without an arbitrary low message-count cliff). When `transport.send(frame)` accepts a frame and returns `false`, the writer sets `adapterBackpressured = true` and buffers **subsequent** frames in strict FIFO order until `onDrain` (TS) / `tx` capacity (Rust) flushes them — guaranteeing control frames (`stream_end`, `reply`) NEVER jump ahead of queued `0x01` binary chunks and never double-sending a frame.
  - **Data / Pump Soft Threshold (`DATA_HIGH_WATER = 2 MiB`):** Stream pumps (`0x01` chunks) and async handler replies `.await` drain whenever `queuedBytes >= DATA_HIGH_WATER` OR the adapter is backpressured. If **zero bytes drain** for `10 s` (**progress-based stall timeout**, reset on every flushed frame), the writer closes the connection (`raw_conn.close.cancel()`).
  - **Reserved Control / Signal Headroom (`CTRL_HARD_LIMIT = 4 MiB` total `queuedBytes`):** Reader-path error replies, `stream_credit`, `stream_end`, `sub_ack`, `sub_event`, `sub_close`, `sessionRevoked`, and `detachChild` ALWAYS enqueue **non-blockingly at the tail of the same FIFO queue** (reader loop and `IncomingStream` poll NEVER await!). Because pumps pause at `2 MiB`, `2 MiB` of headroom is always reserved for control, credit, and revocation frames. Only if total `queuedBytes` exceeds `4 MiB` is the connection marked non-admitting and closed asynchronously (never silently dropping revocations or stalling healthy peers).
- **Monotonic `u32` IDs & strict open vs continuation rules:**
  - `id = 0` (or omitted): connection-level messages (`hello`, `welcome`, `ctrl`).
  - **Odd `id`s** (`1, 3, 5, ...`): client-initiated (`call`, `stream_open`, `sub_open`).
  - **Even `id`s** (`2, 4, 6, ...`): server-initiated (reverse `call`).
  - Each side tracks per-direction high-water marks (`maxClientId`, `maxServerId`) plus `activeOps: Map<id, { kind, dir, cid? }>`:
    - **Open frames (`call`, `stream_open`, `sub_open`):** MUST have matching parity and **`id > maxId`** (strictly monotonic; never duplicate active or retired IDs). `maxId` advances immediately on open admission (even if later rejected). Any open frame with `id <= maxId` or wrong parity is a **protocol error**.
    - **Continuation / terminal frames (`cancel`, `stream_credit`, `stream_end`, `sub_close`, `reply`, `0x01`):** If `id` is in `activeOps`, validate kind/direction/ownership. If `id <= maxId && !activeOps.has(id)` (with valid parity), silently ignore as a **late frame for a retired operation**. If `id > maxId` or wrong parity, treat as a **protocol error**.
  - **Protocol error disposition:** Unknown `t`, malformed JSON, invalid binary kind byte, second `hello` on an open connection, invalid ID/credit/chunk, or bad envelope closes the connection (or detaches **only `cid`** when attributed to an attached child iframe).

---

## 2. Wire Messages (Plain JSON Text + Single Binary Kind `0x01`)

### JSON Text Messages (`string`)

| `t` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `hello` | C → S | `{ t: 'hello', proto: 1, docId: string, auth?: Record<string, string> }` | Initial handshake ONLY (second `hello` is a protocol error). `docId` is `1..=64` printable ASCII chars; `auth` omits `null`/`undefined` entries |
| `welcome` | S → C | `{ t: 'welcome', proto: 1, ok: true, endpoint, session, services }` or `{ t: 'welcome', proto: 1, ok: false, error }` | Negotiates protocol version (`VERSION_MISMATCH` sets `lifecycle.state = 'version_mismatch'`, no reconnect loop) and advertises mounted services |
| `ctrl` | Per-op | `{ t: 'ctrl', op, ... }` | See per-op `ctrl` table below (rejected before `welcome` completes) |
| `call` | Both | `{ t: 'call', id, s, v, m, i?, cid? }` | Request/response RPC (`i` omitted when zero-input) |
| `reply` | Both | `{ t: 'reply', id, ok: true, o? }` or `{ t: 'reply', id, ok: false, e }` | Terminal response for `call`, `c2s` upload commit, or rejected `stream_open` (`o` strictly omitted for unit output) |
| `cancel` | Both | `{ t: 'cancel', id }` | Best-effort cancellation for active `call`, `stream`, or reverse `call` |
| `stream_open` | C → S | `{ t: 'stream_open', id, dir: 's2c' \| 'c2s', s, v, m, i?, credit, cid? }` | Opens binary stream (`credit` = `STREAM_WINDOW` (`4`) for `s2c`, `0` for `c2s`) |
| `stream_credit` | Both | `{ t: 'stream_credit', id, chunks: number }` | Grants `chunks` (`1..=STREAM_WINDOW`) additional chunk credits |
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
- **`SessionInfo`:** `{ userId: string | null, tenantId: string | null, roles: string[] }`.
- **`ServicesMap`:** `Record<string, { version: number, members: string[] }>` (`members` lists enabled calls, streams, signals, and host `clientCalls`).
- **`RpcError`:** `{ code: string, message: string, retryable: boolean, details?: Record<string, unknown> }`.

### Binary Frame (`Uint8Array` / `bytes::Bytes`) — Single 8-Byte Aligned Kind

In v0.1, **only `0x01` `STREAM_CHUNK` exists**:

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
- **Strings:** Valid UTF-8 everywhere. On incoming JSON frames, both runtimes treat lone UTF-16 surrogates / invalid UTF-8 escapes (in any key, envelope field, or payload string — TS checks `isWellFormedString` on decoded wire strings right after `JSON.parse`) as a **connection-fatal protocol error** (matching `serde_json` 1:1); outbound TS encoders reject lone surrogates locally as `INVALID_INPUT` before sending.
- **`Option<T>` vs `Nullable<T>`:** `Option<T>` = key absent (`undefined` omitted by `JSON.stringify`; explicit `null` rejected unless inner type is `Nullable<U>`, where missing = `None` and `null` = `Some(Nullable::Null)`). `Nullable<T>` = explicit JSON `null` or `T`.
- **Unit & empty topic:** Zero-input calls omit `i`; unit call outputs omit `o`; `EmptyTopic` is `{}`.
- **Senders MUST NOT emit duplicate JSON object keys.** `TopicKey` is an in-process map key computed from the **validated wire-encoded** topic object (so `int64` is already a decimal string, never raw `bigint`!) with sorted object keys and `-0` → `0`.

---

## 3. Unified Stream State Machine & Chunk-Credit Flow Control

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: Client-to-Server Upload (EOF-Only Commit)
    C->>S: JSON stream_open (dir=c2s, credit=0, i={handle})
    alt Open rejected (auth / capability / validation)
        S->>C: JSON reply (ok=false, e)
    else Open accepted (post-middleware & input validation)
        S->>C: JSON stream_credit (chunks=4)
        loop While chunks remain and remainingTxChunks > 0
            C->>S: BIN 0x01 (streamId, 1..=65536 bytes)
            Note over S: Enforces credit > 0, len in 1..=64KiB, maxBytes BEFORE enqueue
            S->>C: JSON stream_credit (chunks=2 once 2 chunks drained)
        end
        alt Clean EOF (even if remainingTxChunks == 0)
            C->>S: JSON stream_end (id)
            Note over S: IncomingStream drains queue -> yields None -> writer.commit()
            S->>C: JSON reply (ok=true, { bytesWritten, sha256 })
        else Cancel / Drop / maxBytes / Handler Error
            C->>S: JSON cancel (or transport closes / server replies err)
            Note over S: Separate terminal error flag -> IncomingStream yields Err -> writer.abort()
        end
    end
```

### Exact State Transitions & Safety Invariants
1. **Unambiguous open & zero-chunk acceptance:**
   - **`s2c`:** Client sends `stream_open (dir='s2c', credit=4)`. If rejected before streaming begins, server replies `reply(ok=false, e)`. Once accepted, server never sends `reply(ok)` — it sends 0 or more `0x01` chunks (enforcing optional `maxBytes` before sending each chunk) and finishes with `stream_end` (`e` omitted for clean EOF, or `e: RpcError` passed through `onInternalError` for mid-stream failure).
   - **`c2s`:** Client sends `stream_open (dir='c2s', credit=0)`. After middleware, capability check, and input validation succeed, router creates `IncomingStream`, sends initial `stream_credit (chunks=4)`, and invokes the handler. If the handler returns `Err` (or `maxBytes` overflows), server transitions the stream to terminal error, stops granting credit, discards trailing in-flight chunks, and sends a **single** `reply(ok=false, e)` *after* handler cleanup finishes. If a `c2s` handler returns `Ok(...)` *without* having observed clean EOF from `IncomingStream`, the router rejects the reply as `INTERNAL` and aborts the stream (enforcing EOF-only commit!).
2. **Bidirectional credit enforcement (`STREAM_WINDOW = 4`):**
   - **Sender:** Reads next item from producer (skipping any empty `0`-byte buffer so `0`-byte frames are never sent!). If producer ends cleanly, sends `stream_end` immediately **even when `remainingTxChunks == 0`** (`stream_end` costs 0 credits!). Slices chunks `> 64 KiB` cleanly into `<= 64 KiB` slices (retaining at most one pending producer chunk in memory until drained). Validates peer `stream_open.credit` (`s2c`) and `stream_credit.chunks` as safe integers `>= 1` such that `remainingTxChunks + chunks <= STREAM_WINDOW`; invalid or overflowing grants are protocol errors.
   - **Receiver:** Tracks `remainingRxChunks` (initialized to `4`, decremented atomically under `IncomingStream`'s state mutex on chunk arrival, incremented by `2` when the consumer enqueues `stream_credit(2)` after draining `2` chunks while non-terminal). Receiving a `0`-byte chunk, `> 65,536`-byte chunk, or chunk while `remainingRxChunks === 0` is a **protocol error** (closes connection, or detaches `cid` if child-owned). Because `remainingRxChunks <= 4`, the per-stream queue never exceeds `4` chunks (`256 KiB`), keeping reader enqueue strictly non-blocking.
   - **One pump per active outbound stream:** Each `s2c` stream runs its own async pump so one slow reader never stalls unrelated streams or calls.
3. **Stream-scoped failures vs connection-fatal errors:**
   - **Stream-scoped (never closes the connection):** `cancel`, `maxBytes` overflow on `c2s` (reader marks `IncomingStream` errored with `PAYLOAD_TOO_LARGE`, stops credits, discards trailing chunks; handler runs `writer.abort()` and returns `Err`; router sends single `reply(ok=false, PAYLOAD_TOO_LARGE)`), `maxBytes` overflow on `s2c` (`stream_end(PAYLOAD_TOO_LARGE)`), and handler errors.
   - **Connection-fatal (or child-detach for child ops):** `0`-byte chunk, `> 65,536`-byte chunk, credit overrun, invalid credit grant, unknown opcodes, or invalid IDs.
4. **Separate terminal state & commit boundary (`IncomingStream`):**
   - `IncomingStream` stores `{ queue: VecDeque<Bytes>, terminal: Option<CleanEof | RpcError>, eofObserved: bool }` behind a lightweight notify/waker — **never** raw `mpsc::Receiver` drop-equals-EOF!
   - Dropping the transport without an explicit `stream_end` sets `terminal = Some(DISCONNECTED)`. Clean EOF (`None` / loop exit) is yielded **strictly** after `queue` drains AND `terminal == CleanEof` (setting `eofObserved = true`).
   - **Terminal precedence:** Until `eofObserved === true`, `cancel` or disconnect MAY transition `terminal` from `None` **or** `Some(CleanEof)` to `Some(Err(CANCELLED | DISCONNECTED))`, preempting queued chunks so `next()` immediately returns `Err` and staged writers execute `writer.abort()`. Once `eofObserved === true` and storage `commit()` publishes, a late `cancel` cannot undo an already-committed write (handlers check `ctx.isCancelled()` before publication).

---

## 4. `docId` Scoping, Reconnect, `session.reauthenticate()` & `sessionRevoked`

1. **Trustworthy `viewId` & `docId` scoping:**
   - **Native shells:** `viewId` and `docId` are strictly **host-assigned** per native webview/document (client-supplied `hello.docId` is ignored).
   - **WebSockets:** Each browser document generates a random UUID `docId` once per document load and sends it in `hello`. Server validates `1..=64` printable ASCII chars and maps **`(origin, tenantId, userId, docId) -> viewId`** (NEVER sharing `viewId`, `DialogResultStore`, or `deepLinkQueues` across different users on the same browser tab!). A second live WS connection with the same `(origin, tenantId, userId, docId)` atomically supersedes and closes the prior connection; idle resume mappings expire after `5 min`.
2. **Lazy connect & reconnect backoff:**
   - Starts `'idle'`. First call, signal sub, `lifecycle.ready()`, or `session.on.change` transitions to `'connecting'` → `hello { docId, auth }` → `welcome` → `'open'`. Calls invoked during `'connecting'` queue until `welcome` (bounded by `timeoutMs`/`signal`).
   - **Browser WS pre-upgrade 403 (`1006`) vs transient outage:** On initial connect (never reached `'open'`), retry 3 times with jittered backoff (`250ms`, `500ms`, `1s`), then transition to `'closed'` so `AuthGate` renders `<ConnectionErrorScreen />` on forbidden origin; `reauthenticate()` or browser `online` re-arms from `'closed'`. After an established `'open'` session drops (unless closed with terminal reason `'superseded'`), transition to `'reconnecting'` with capped exponential backoff (`250ms`..`5s`, immediate retry on browser `online`).
   - During involuntary `'reconnecting'`, preserve the last authenticated `session.current` snapshot until the new `welcome` arrives; if the new `welcome` has a **different `(tenantId, userId)`** (e.g., session was revoked while disconnected and server returned anonymous), immediately clear the auto-resubscribe table (settling active `sub.closed` with `UNAUTHENTICATED`) and replace `session.current` without replaying stale subscriptions! Otherwise re-issue active subscriptions and fire `lifecycle.on.reconnected()` once replacement `sub_ack`s settle (bounded by `10 s` per-sub ack timeout so one hung `onSubscribe` cannot block resync forever).
3. **`session.reauthenticate()` (serialized clean reconnect, `AuthGate`-safe):**
   - Overlapping calls serialize cleanly (if another `reauthenticate()` is called while one is in flight, run one follow-up pass after the first completes).
   - Preserves `session.ready` as-is (keeps `true` if already ready, does NOT fabricate `true` if called from `'idle'`/`'closed'`); when already ready, transitions `lifecycle.state` to **`'reconnecting'`** (NEVER `'connecting'`, keeping `AuthGate` mounted!).
   - Re-runs `authProvider()` (failing cleanly if `authProvider()` throws), strips `null`/`undefined` entries (so `{ token: null }` becomes `{}`), suppresses close-triggered backoff on the intentionally closed old transport (ignoring stale callbacks via monotonic `connGen`), and opens a fresh transport connection (in tests exercising `reauthenticate()`, pass a `() => Transport` factory — sending a second `hello` on an open connection is always rejected!).
   - New calls invoked during a deliberate `reauthenticate()` queue until the fresh `welcome` arrives (bounded by `timeoutMs`/`signal`).
4. **`sessionRevoked` (server-authoritative, zero `AuthGate` trap):**
   - Application code revokes underlying session credentials/tokens (e.g., DB/cookie session store) and calls `router.revokeSessions(...)`. Server cancels in-flight calls, drops active subs, enqueues `ctrl{ op: 'sessionRevoked', reason }`, and closes the old session cleanly. Security never depends on frame delivery (subsequent WS upgrades fail `authenticate` / downgrade to anonymous even if the control frame is lost).
   - Client runs `session.on.revoked(reason)` listeners first (each wrapped in `try/catch`), **clears its auto-resubscribe table** (settling every active `sub.closed` with `UNAUTHENTICATED`), sets `session.current = null`, and reconnects cleanly as anonymous (`AuthGate` renders `<LoginScreen />`, transitioning to `'closed'` only if the new `welcome` rejects).
5. **Deep-link replay:** Unacked links stay in host `DeepLinkQueue` (`max 64` per view, single in-flight link per view). Multiple `on.deepLink` listeners run sequentially; if any throws/rejects, the link is **not** acked and replays on the next listener registration or reconnect/`ready` (up to `3` consecutive failures, after which it is dropped and logged — never infinite-looping).

---

## 5. Native Webview Transports & Isolated Media (Zero TCP, Zero Base64)

Built via a small C++ webview layer (customized `webview` C/C++ API for Bun FFI shells) or direct Rust OS bindings (`webview2-com` / `objc2-web-kit` / Android JNI) — **zero TCP listeners** on every platform:

### Common Preload & Host Security Contract
1. **Superseding `connect()` factory with `connGen` epoch:** Preload registers a frozen factory `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` strictly on the top-level main frame of `shell.appOrigin` before page JS executes. Every `connect()` call (initial boot, `reauthenticate()`, `sessionRevoked` reconnect, or Vite HMR reload) mints a fresh monotonic **`connGen`** and closes any prior active native `Transport` on that document with terminal reason **`'superseded'`** (suppressing auto-reconnect ping-pong!). Host rejects all frames bearing a stale `(docGen, connGen)`.
2. **Host-side commit-time `docGen`, main-frame & origin verification:** Preload alone is never a security boundary. The native host increments `docGen` strictly on **navigation commit** (never provisional/starting events, which break live documents on cancelled navigations or downloads) and verifies main-frame + `shell.appOrigin` + `(docGen, connGen)` on every incoming frame.
3. **Shell-private pre-ready `bootFatal`:** Preload registers a one-shot `window.onerror` / `unhandledrejection` hook calling a shell-private native callback bound to the current `docGen` until the first `readyAck` for that `docGen` arrives (surviving pre-ready reconnects, unregistered permanently once `readyAck` arrives).

### Concrete Per-Platform Channels (Strict Text + Binary FIFO)

| Platform | Text (`string` JSON) & Binary (`0x01`, max `65,544` bytes) — Strict FIFO | Isolated `shell.mediaOrigin` (Zero TCP) |
| :--- | :--- | :--- |
| **Windows (WebView2, Runtime `>= 110`)** | **Lifecycle:** Fail closed at boot if WebView2 Runtime `< 110`. Increment `docGen`, close old connections, and call `ICoreWebView2SharedBuffer::Close()` on **`ContentLoading`** or `ProcessFailed` (NEVER `NavigationStarting`!). Preload (`window === window.top` only) registers `sharedbufferreceived` listener and sends one-shot `{"$init":1}`; host accepts at most one `$init` per `docGen`, verifies `origin(get_Source()) == shell.appOrigin`, and posts **two fixed `524,416`-byte (`8 × 65,552`-byte aligned slots) `CoreWebView2SharedBuffer` slabs** via main-frame-only `ICoreWebView2::PostSharedBufferToScript` (`READ_WRITE` / `READ_ONLY`, `additionalDataAsJson: { g: docGen, token }`; script calls `chrome.webview.releaseBuffer` on `pagehide`). **Per-connection `$open`/`$openAck` barrier:** `connect()` returns `Transport` synchronously (buffering outbound frames until slabs arrive and `$openAck` completes); once slabs arrive, JS sends `{"$open":1,"g":docGen,"c":connGen,"t":token}`, and waits for host `{"$openAck":1,"g":docGen,"c":connGen}` (which host emits only after tearing down `connGen - 1` and resetting all 8 slots — zero slot-aliasing race!). Text messages wrap `{"$t":str,"g":docGen,"c":connGen}`; binary slots notify `{"$bin":slot,"n":len,"g":docGen,"c":connGen}` and copy into owned `Uint8Array`/`Bytes` before sending `{"$rel":slot,"g":docGen,"c":connGen}`. **FIFO + Zero-Deadlock rule:** While all 8 outbound slots await `$rel`, user messages (text + binary) queue in strict FIFO order; transport-internal **`$rel` bypasses the user FIFO queue** and posts immediately so simultaneous `s2c` + `c2s` streaming can never deadlock! *(M3a proves negative same-origin subframe rejection.)* | `AddWebResourceRequestedFilter` on `https://media.app.localhost/*` routed to host `MediaRouter` |
| **macOS `>= 13.3` / iOS `>= 16.4` (WKWebView)** | **Lifecycle & bootstrap:** Increment `docGen` and cancel old connections/downlinks strictly on **`didCommitNavigation`** or `webViewWebContentProcessDidTerminate` (NEVER `didStartProvisionalNavigation`!). `connect()` returns `Transport` synchronously in a bootstrapping state (buffering outbound frames while awaiting async bootstrap): main-frame preload invokes `WKScriptMessageHandlerWithReply` (`__mrowr_ipc_init`; host verifies `frameInfo.isMainFrame && origin == shell.appOrigin`) which mints `{ docGen, connGen, token }`, supersedes any prior `connGen`, and returns it to preload; preload then opens `fetch('ipc-bin://down?g=...&c=...', { headers: { 'X-IPC-Token': token } })` and flushes buffered frames once `200 OK` headers arrive (closing cleanly if bootstrap fails). **Downlink (Host→JS, single ordered lane):** Single long-lived `WKURLSchemeHandler` stream; host emits **`NSHTTPURLResponse`** (`200 OK`, `Content-Type: application/octet-stream`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Access-Control-Allow-Origin: <shell.appOrigin>`) immediately and streams **both** text and binary as `[u8 kind: 0=UTF-8 text \| 1=binary][u32 len LE][payload]`. All `WKURLSchemeTask` calls (`didReceiveResponse:`, `didReceiveData:`, `didFinish`, `didFailWithError:`), `stopped` checks, and `(docGen, connGen)` checks run serialized on the **Main Thread**. **Uplink (JS→Host, `seq`-ordered FIFO):** Monotonic `u32 seq` per `connGen`: text uses `webkit.messageHandlers.__mrowr_ipc.postMessage({ g, c, seq, json })` (host verifies `frameInfo.isMainFrame && origin == shell.appOrigin`); binary uses `fetch('ipc-bin://up?g=...&c=...&s=...', { method: 'POST', headers: { 'X-IPC-Token': token }, body: frame })` (host reads `request.httpBody` / `httpBodyStream`, verified in M3a/M7a with zero TCP/base64). If any `fetch` fails/rejects in JS, the adapter closes the transport immediately (never stalling the host `seq` reorder map). `ipc-bin` handles CORS `OPTIONS` (`Access-Control-Allow-Origin: <shell.appOrigin>`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: X-IPC-Token`, `Access-Control-Max-Age: 600`) and echoes `Access-Control-Allow-Origin` on `GET`/`POST`. | Separate `WKURLSchemeHandler` (`app-media://local/*`) routed to host `MediaRouter` |
| **Android (WebView `>= 116`, `androidx.webkit >= 1.8.0`)** | **Single ordered channel (Text + Binary):** Runtime fail-closed check at shell boot on `WebViewFeature.isFeatureSupported(WEB_MESSAGE_LISTENER)` AND `WEB_MESSAGE_ARRAY_BUFFER` (renders native incompatible-WebView error screen if `false`, never falling back to TCP). `WebViewCompat.addWebMessageListener` restricted to `Set.of(shell.appOrigin)` + host `isMainFrame` check. Host increments `docGen` and invalidates prior `JavaScriptReplyProxy` on `onPageCommitVisible` / `onRenderProcessGone`. `connect()` returns `Transport` synchronously (buffering until `$openAck`): preload sends `{"$open":1,"c":connGen}`; host verifies `isMainFrame && sourceOrigin == shell.appOrigin`, captures/replaces `JavaScriptReplyProxy` bound to `(docGen, connGen)`, replies `{"$openAck":1,"c":connGen}`, and checks `(docGen, connGen)` on the UI thread before every `replyProxy.postMessage(String \| byte[])`. Text uses `TYPE_STRING`; binary uses `TYPE_ARRAY_BUFFER`. | `shouldInterceptRequest` on distinct origin (`https://media.app.localhost/*`) routed to host `MediaRouter` |

### Host-Side `MediaRouter` & Packaged `shell.appOrigin`
- **`MediaRouter` HTTP & authorization contract (shared across dev, WebView2, WKWebView, Android):**
  - Supports registering both **storage root directories** (`registerRoot(rootId, dir)`) and **individual native-picked file grants** (`registerFile(grantId, absPath)` — enabling `<video>`/`<img>` playback of files picked outside any workspace root!).
  - `MediaOrigin.signUrl(target, { contentType, expiresInMs = 900_000 })` mints a canonical URL carrying `target`, validated safe `contentType`, expiry timestamp, and constant-time HMAC-SHA256 tag.
  - **`Content-Type` allowlist (compatible with `X-Content-Type-Options: nosniff`):** Permits safe media/document MIME types (`video/*`, `audio/*`, `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `application/pdf`, `text/plain`) and **explicitly blocks active content** (`text/html`, `image/svg+xml`, `application/javascript`).
  - **HTTP semantics (RFC 9110):** Re-resolves canonical symlink-free path inside the registered root/grant on open; serves full `GET` (`200 OK`, `Content-Length`, `Accept-Ranges: bytes`), `HEAD`, single `Range: bytes=start-end` / open-ended `bytes=start-` / suffix `bytes=-N` (`206 Partial Content`, `Content-Range: bytes <start>-<end>/<total>`, `Content-Length`), unsatisfiable ranges (`416 Range Not Satisfiable`, `Content-Range: bytes */<total>`), and `200 OK` for unsupported multi-range requests — always setting `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and `Cache-Control: private, max-age=<remainingTtl>`. Invalid HMAC, expired URL, missing file, or path escape returns terminal `403`/`404` immediately (zero TCP/network fallback).
- **Packaged `shell.appOrigin`:** Serves bundled app assets from a platform-native origin (`https://app.localhost` on WebView2/Android; custom origin scheme e.g. `app://localhost` on WKWebView) with SPA path-routing fallback. M3a & M7a explicitly verify HTML5 `history.pushState` (`BrowserRouter` path/query/hash), real hybrid outbound WS `Origin` serialization, `crypto.subtle`, and iframe `parentOrigins` matching on the declared Apple/Windows/Android floors.
