# Wire Protocol, Flow Control & Transports

Every transport — WebSockets, native in-process webview bindings, sandboxed iframe `MessagePort`, and `MemoryPair` — carries the exact same two message kinds: **UTF-8 JSON text** for control/RPC/signals and **raw binary** for stream chunks (and rare binary-field DTOs).

---

## 1. Transport SPI

```ts
// TypeScript (@mrowr/desktop-common-ipc)
export interface Transport {
  send(msg: string | Uint8Array): void; // adapters enforce bounded egress (overflow closes connection)
  onMessage(cb: (msg: string | Uint8Array) => void): () => void;
  onClose(cb: (reason?: string) => void): () => void;
  close(reason?: string): void;
}
```

```rust
// Rust (desktop-common-ipc) — zero dyn async overhead per frame
pub enum WireMessage {
    Text(String),
    Binary(bytes::Bytes),
}

pub struct RawConnection {
    pub tx: tokio::sync::mpsc::Sender<WireMessage>,   // bounded (default 128); try_send overflow closes conn
    pub rx: tokio::sync::mpsc::Receiver<WireMessage>,
}
```

### Limits & ID Ownership
- **`MAX_FRAME_BYTES = 1 MiB`** (configurable per router/adapter). WS servers configure `maxPayloadLength` / `max_message_size = MAX_FRAME_BYTES`. An oversized **outbound** `reply` (e.g., `readText` > 1 MiB) catches before send and returns a per-call `RpcError('PAYLOAD_TOO_LARGE')` instead of closing the connection.
- **Per-connection admission caps** (configurable defaults): max `128` concurrent calls, `16` concurrent streams, `256` active subscriptions, `16` attached child iframes. Exceeding returns `RATE_LIMITED`.
- **Monotonic `u32` IDs (no collision, no unsafe wrap):**
  - `id = 0` (or omitted): connection-level messages (`hello`, `welcome`, `ctrl`).
  - **Odd `id`s** (`1, 3, 5, ...`): client-initiated (`call`, `stream_open`, `sub_open`).
  - **Even `id`s** (`2, 4, 6, ...`): server-initiated (reverse `call`).
  - Never wrap into recently-cancelled IDs — initiate a clean reconnect well before `u32` exhaustion (~2 billion operations).
- **Unknown / late frames:** Late frames for already-closed IDs are silently ignored (never error-loop). Unknown message types (`t`), invalid binary kind bytes, or malformed JSON close the connection as a protocol error.

---

## 2. Wire Messages (Plain JSON Text + 2 Binary Kinds)

### JSON Text Messages (`string`)

| `t` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `hello` | C → S | `{ t: 'hello', proto: 1, auth?: Record<string, string> }` | Opens session (`auth` omits `null`/`undefined` entries) |
| `welcome` | S → C | `{ t: 'welcome', proto: 1, ok: true, endpoint, session, services }` or `{ t: 'welcome', proto: 1, ok: false, error }` | Negotiates protocol version (`VERSION_MISMATCH` sets `lifecycle.state = 'version_mismatch'`, no reconnect loop) and advertises mounted `{ [service]: { version, members } }` |
| `ctrl` | Both | `{ t: 'ctrl', op, ... }` | `ready`, `readyAck`, `deepLink { seq, route }`, `deepLinkAck { seq }`, `appState { state }`, `sessionState { session, services, endpoint? }`, `sessionRevoked { reason }`, `attachChild { cid, allow }`, `childAttached { cid, ok, error? }`, `detachChild { cid }` |
| `call` | Both | `{ t: 'call', id, s, v, m, i?, cid? }` | Request/response RPC (`i` omitted when zero-input) |
| `reply` | Both | `{ t: 'reply', id, ok: true, o? }` or `{ t: 'reply', id, ok: false, e }` | Terminal response for `call`, `c2s` upload commit, or rejected `stream_open` (`o` omitted/`null` for unit output) |
| `cancel` | Both | `{ t: 'cancel', id }` | Best-effort cancellation for active `call`, `stream`, or reverse `call` |
| `stream_open` | C → S | `{ t: 'stream_open', id, dir: 's2c' \| 'c2s', s, v, m, i?, credit, cid? }` | Opens binary stream (`credit` = initial chunk count for `s2c`, `0` for `c2s`) |
| `stream_credit` | Both | `{ t: 'stream_credit', id, chunks: number }` | Grants `chunks` additional chunk credits (each chunk ≤ 64 KiB) |
| `stream_end` | Both | `{ t: 'stream_end', id, e? }` | Clean EOF (`e` omitted) or server `s2c` stream error (`e: RpcError`). Clients only send clean EOF (`e` omitted); client abort always uses `cancel` |
| `sub_open` | C → S | `{ t: 'sub_open', id, s, v, n, topic, cid? }` | Parameterized signal subscription |
| `sub_ack` | S → C | `{ t: 'sub_ack', id, ok: true }` or `{ t: 'sub_ack', id, ok: false, e }` | Settles `sub.ready` |
| `sub_event` | S → C | `{ t: 'sub_event', id, p }` | Signal payload (always arrives strictly after `sub_ack(ok)`) |
| `sub_close` | Both | `{ t: 'sub_close', id, e? }` | Client clean unsubscribe (`e` omitted) or server revocation (`e: RpcError` → resolves `sub.closed` with `e`) |

### Binary Frames (`Uint8Array` / `bytes::Bytes`) — 8-Byte Aligned Header

Only **2 binary frame kinds** exist:

```text
Kind 0x01 — STREAM_CHUNK (hot path: zero JSON, zero base64, zero copy on receive):
  Bytes 0..4:  [0x01, 0x00, 0x00, 0x00]
  Bytes 4..8:  stream_id (u32 LE)
  Bytes 8..:   raw chunk bytes (1..=65536 bytes; 0-byte chunks rejected as protocol error)

Kind 0x02 — JSON_WITH_BIN (only when a call/reply/event DTO contains `t.bytes()` fields):
  Bytes 0..4:  [0x02, 0x00, 0x00, 0x00]
  Bytes 4..8:  json_len (u32 LE)
  Bytes 8..8+json_len: UTF-8 JSON where each `t.bytes()` value is `{ "$b": offset, "n": byteLen }`
  Bytes 8+json_len..:  concatenated raw byte slices (zero base64!)
```

### JSON Value Rules (Exact TS ↔ Rust Parity)
- **`int53`:** JSON number validated with `Number.isSafeInteger(v)` (`±9007199254740991`).
- **`int64`:** Validated base-10 decimal string (`"-9223372036854775808"`..`"9223372036854775807"`), parsed to `bigint` in TS and `i64` in Rust.
- **`f64`:** Finite JSON number (both `1` and `1.5` deserialize cleanly to `f64` in `serde_json` and `number` in JS; `NaN`/`Infinity` rejected).
- **`Option<T>` vs `Nullable<T>`:** `Option<T>` = key absent (`undefined` omitted natively by `JSON.stringify`; explicit `null` rejected). `Nullable<T>` = explicit JSON `null` or `T`.
- **Unit & empty topic:** Zero-input calls omit `i`; unit call outputs omit `o`; `EmptyTopic` is `{}`.
- **Canonical `TopicKey`:** Deterministic JSON serialization of the **validated** topic object with object keys sorted lexicographically by UTF-8 code points (identical 15-line function in TS and Rust).

---

## 3. Stream Terminal Rules, Chunk Credit & Overflow Policy

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: Client-to-Server Upload (EOF-Only Commit)
    C->>S: JSON stream_open (dir=c2s, credit=0, i={handle})
    S->>C: JSON stream_credit (chunks=4)
    loop While chunks remain and credit > 0
        C->>S: BIN 0x01 (streamId, raw <= 64 KiB)
        Note over S: Enforces credit > 0, len in 1..=64KiB, maxBytes BEFORE enqueue
        S->>C: JSON stream_credit (chunks=2 once 2 chunks drained)
    end
    alt Clean EOF
        C->>S: JSON stream_end (id)
        Note over S: IncomingStream drains buffered data -> yields clean EOF -> writer.commit()
        S->>C: JSON reply (ok=true, { bytesWritten, sha256 })
    else Cancel / Drop / Credit Violation / maxBytes
        C->>S: JSON cancel (or transport closes)
        Note over S: Separate terminal error flag -> IncomingStream throws/Err -> writer.abort()
    end
```

### Non-Negotiable Concurrency & Safety Invariants
1. **Unambiguous open/terminal rules:**
   - `s2c` open **never** sends `reply(ok)` — server streams `0x01` chunks immediately and ends with `stream_end` (clean EOF or `e: RpcError`).
   - Rejected `stream_open` (both `s2c` and `c2s` — auth, capability, validation, or handler error before streaming starts) **always** replies with `reply(ok=false, e)`.
   - `c2s` clean EOF (`stream_end` with no `e`) ends `IncomingStream` cleanly, handler runs `writer.commit()`, and server finishes with `reply(ok=true, output)` or `reply(ok=false, e)`.
2. **Reader loop NEVER blocks (zero deadlocks):**
   - Connection reader never `.await`s on a per-stream data queue or on the connection's outbound send queue.
   - **Chunk-count credit (`WINDOW = 4` chunks × `64 KiB` = `256 KiB` max per stream):** Receiver tracks `remainingRxChunks` (initialized to `4`, checked with saturating arithmetic against a `MAX_WINDOW = 16` ceiling). Receiving a `0`-byte chunk, a `> 64 KiB` chunk, or a chunk when `remainingRxChunks === 0` is a protocol error → fails the stream and closes the connection. Because each chunk consumes 1 credit and `MAX_WINDOW` is small, the per-stream queue can **never** fill unexpectedly, so enqueue is strictly non-blocking (`try_send` / bounded ring)!
   - **Sender auto-slicing:** Passing a 5 MiB `Uint8Array` to `writeStream` or yielding one from `readStream` slices it into `<= 64 KiB` chunks automatically before sending.
   - **One pump per active outbound stream:** Each `s2c` stream runs its own async pump so one slow/blocked reader never stalls other streams or calls.
3. **Separate terminal state from data queue (EOF-only upload safety):**
   - `IncomingStream` stores `{ queue: VecDeque<Bytes>, terminal: Option<CleanEof | RpcError> }` behind a lightweight notify/waker (TS async queue or Rust `Mutex + Notify`) — **NOT** raw `mpsc::Receiver` drop-equals-EOF!
   - Dropping the connection/sender without an explicit `stream_end` sets `terminal = Some(DISCONNECTED)`. Clean EOF (`None` / loop exit) is yielded **strictly** after `queue` drains AND `terminal == CleanEof`. `cancel` sets `terminal = Some(CANCELLED)` immediately (waking any blocked pull even if `queue` was full!).
4. **Slow-consumer outbound overflow policy:**
   - If a connection's bounded outbound queue (`128` messages) cannot accept a frame without blocking (`try_send` full / WS `bufferedAmount > HIGH_WATER_MARK`), **close that slow connection** immediately. Control/revocation frames (`sub_close`, `sessionRevoked`) are never silently dropped, and one stalled subscriber can never head-of-line block other tenants or views.

---

## 4. Reconnect, `session.reauthenticate()` & `sessionRevoked`

1. **Lazy connect & `reconnecting`:** Starts `'idle'`. First call, signal sub, `lifecycle.ready()`, or `session.on.change` initiates `connecting` → `hello` → `welcome` → `open`. Calls invoked during `connecting` queue until `welcome` (bounded by `timeoutMs`/`signal`); calls invoked during `reconnecting` fail fast with `DISCONNECTED` (`retryable: true`) unless queued on initial boot.
2. **Browser WebSocket pre-upgrade 403 (`1006`):** Browsers hide HTTP 403 status codes on rejected WS upgrades and emit opaque close `1006`. Policy: on initial connect (never reached `open`), retry up to 3 times with short jittered backoff (`250ms`, `500ms`, `1s`), then transition to `lifecycle.state = 'closed'` so `AuthGate` renders `<ConnectionErrorScreen />`. After an established `open` session drops, stay in `reconnecting` with capped exponential backoff (`250ms`..`5s`, immediate retry on browser `online`).
3. **`session.reauthenticate()` (serialized clean reconnect):**
   - Concurrent `reauthenticate()` calls coalesce/serialize cleanly.
   - Re-runs `authProvider()`, strips `null`/`undefined` entries (so `{ token: null }` becomes `{}`), and performs a clean transport reconnect (sending fresh `HttpOnly` cookies on the WS upgrade and fresh `auth` in `hello`).
   - Atomically replaces `session` + `capabilities` on `welcome`, re-issues `sub_open` for active subscriptions (resolving any denied sub's `closed` with `FORBIDDEN`), and fires `lifecycle.on.reconnected()`.
4. **`sessionRevoked` (no `AuthGate` trap):**
   - Server cancels in-flight calls, drops active subs, sends `ctrl{ op: 'sessionRevoked', reason }`, and closes the old session.
   - Client runs `session.on.revoked(reason)` listeners **first** (so the app clears its in-memory token), clears `session.current`, and immediately reconnects cleanly (connecting as `Principal.anonymous()` in SaaS so `AuthGate` shows `<LoginScreen />`, transitioning to `'closed'` only if the subsequent `welcome` rejects).
5. **Deep-link replay:** Unacked links stay in server `deepLinkQueues` + client buffer. If the user's `lifecycle.on.deepLink` callback throws/rejects, the link is **not** acked and replays on the next `lifecycle.on.deepLink` registration or reconnect/`ready` — never in an immediate spin loop.

---

## 5. Native Webview Transports & Isolated Media (Zero TCP, Zero Base64)

Built via a small C++ webview layer (customized `webview` C/C++ API for Bun FFI shells) or Rust `wry`/OS bindings — **zero TCP listeners** on every platform:

### Common Preload & Host Security Contract
1. **Connection factory (no singleton double-bind):** Preload registers a frozen factory `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` strictly on the top-level main frame of `shell.appOrigin` before page JS executes. Calling `connect()` creates a fresh `Transport` instance so Vite HMR reloads or hybrid dual clients never share or collide IDs.
2. **Host-side main-frame & origin verification:** Preload alone is never a security boundary. The native host verifies on every incoming message / channel open that the sender is the top-level main frame at `shell.appOrigin`.
3. **Shell-private pre-ready `bootFatal`:** Pre-mount JS crashes occur *before* lazy `hello`, so the preload registers a one-shot `window.onerror` / `unhandledrejection` hook that calls a shell-private native callback until `lifecycle.ready()` succeeds, then unregisters itself.

### Concrete Per-Platform Channels (Text JSON + Raw Binary)

| Platform | Text (`string` JSON) | Binary (`Uint8Array` / `Bytes`, Zero Base64) | Isolated `shell.mediaOrigin` (Zero TCP) |
| :--- | :--- | :--- | :--- |
| **Windows (WebView2)** | JS→Host: `chrome.webview.postMessage(str)` (main `ICoreWebView2::add_WebMessageReceived`, verifies `get_Source() == shell.appOrigin`) · Host→JS: `PostWebMessageAsString(str)` | Host allocates **two fixed 512 KiB `CoreWebView2SharedBuffer` slabs** (8 × 64 KiB slots each: JS→Host `READ_WRITE`, Host→JS `READ_ONLY`), posted once via `PostSharedBufferToScript`. Slot ownership transfers explicitly via tiny JSON control notifies (`{"$bin":slot,"n":len}` / `{"$rel":slot}`) — **zero `Atomics` needed**, zero dynamic leaks, released via `chrome.webview.releaseBuffer` on unload | `AddWebResourceRequestedFilter` on `https://media.app.localhost/*` returning `IStream` with `206 Partial Content`, `Accept-Ranges: bytes`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox` |
| **macOS / iOS (WKWebView)** | JS→Host: `webkit.messageHandlers.__mrowr_ipc.postMessage(str)` (host enforces `frameInfo.isMainFrame && origin == shell.appOrigin`) · Host→JS: private main-frame `WKUserScript` closure dispatch | Per-document random `X-IPC-Token` injected only into main-frame `WKUserScript`. JS→Host: in-process `WKURLSchemeHandler` `POST` (`ipc-bin://up`, raw `NSData`, verified in early M0b spike). Host→JS: single long-lived streaming `fetch('ipc-bin://down')` returning `[u32 len LE][raw binary frame]` chunks via `didReceiveData:` (guarded by mutex on `stopURLSchemeTask:` so WebKit never receives data after task stop) | Separate `WKURLSchemeHandler` (`app-media://local/*`) serving `Range` (`206`) slices with `nosniff` + `sandbox` CSP |
| **Android (WebView)** | `WebViewCompat.addWebMessageListener` restricted to `Set.of(shell.appOrigin)` + host `isMainFrame` check (`TYPE_STRING`) | Same `WebViewCompat.addWebMessageListener` using `WebMessageCompat(byteArray)` (`TYPE_ARRAY_BUFFER`, gated at startup by `WebViewFeature.isFeatureSupported(WEB_MESSAGE_ARRAY_BUFFER)`) | `shouldInterceptRequest` on strictly distinct origin (`https://media.app.localhost/*`) serving verified `206 Partial Content` + `Accept-Ranges: bytes` + `nosniff` + `sandbox` CSP |
