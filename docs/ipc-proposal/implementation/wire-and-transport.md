# Wire Protocol, Flow Control & Transports

Every transport — WebSockets, native in-process webview bindings, sandboxed iframe `MessagePort`, and `MemoryPair` — carries the exact same two message kinds: **UTF-8 JSON text** for control/RPC/signals and **raw binary (`0x01` `STREAM_CHUNK`)** for stream chunks.

---

## 1. Transport SPI & Guarantees

```ts
// TypeScript (@mrowr/desktop-common-ipc)
export interface Transport {
  send(msg: string | Uint8Array): void;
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
    pub tx: tokio::sync::mpsc::Sender<WireMessage>,
    pub rx: tokio::sync::mpsc::Receiver<WireMessage>,
    /// Cancelled by Router to abort stalled adapter writers and close the underlying socket/channel immediately.
    pub close: tokio_util::sync::CancellationToken,
}
```

### Mandatory `Transport` SPI Invariants (Every Adapter Must Satisfy)
1. **Strict FIFO across text and binary:** Messages passed to `send()` in a given direction MUST arrive at the peer's `onMessage` in the exact order sent — a text `stream_end` MUST NEVER overtake an earlier binary `0x01` chunk.
2. **Buffer ownership:** `send(bytes)` does not require the caller to keep `bytes` alive after returning (adapters that queue asynchronously copy or take ownership). `onMessage(bytes)` delivers an owned slice safe for the callback to retain asynchronously (never aliasing a mutable ring slot).
3. **Listener installation & idempotent close:** Callers attach `onMessage` and `onClose` immediately upon receiving a `Transport` before sending any message; adapters defer inbound delivery until a listener is attached (or pump on the next microtask/task). `onClose(reason)` fires **at most once**; `close()` is idempotent and tears down both directions cleanly.
4. **Bounded egress:** Library connection queues enforce a byte budget (`MAX_OUTBOUND_BYTES`, below). WebSocket adapters also check `ws.bufferedAmount > MAX_OUTBOUND_BYTES` and close slow peers; native adapters without a host `bufferedAmount` signal enforce bounded egress inside their own adapter queue (and slot ring).

### Limits, Outbound Queue & ID Ownership
- **`MAX_FRAME_BYTES = 1 MiB`** (configurable per router/adapter). WS servers configure `maxPayloadLength` / `max_message_size = MAX_FRAME_BYTES`. Both client and server pre-check serialized outbound frame size before sending: an oversized client `call` rejects locally with `RpcError('PAYLOAD_TOO_LARGE')`, and an oversized server `reply` returns per-call `RpcError('PAYLOAD_TOO_LARGE')` instead of closing the connection.
- **Byte-budgeted outbound queue (`MAX_OUTBOUND_BYTES = 2 MiB`, hard cap `2,048` messages):** Every queued outbound message charges `byteLength + 128` bytes against the connection's budget.
  - **Connection reader loop NEVER awaits:** Any response triggered synchronously on the reader path (protocol close, immediate error reply) uses non-blocking `try_enqueue`; overflow marks the connection stalled and closes it asynchronously.
  - **Stream pumps, async handler replies, and credit grants** MAY `.await` queue space up to a bounded **stall timeout** (default `10 s`), closing the connection if the peer stops draining.
  - **Signal broadcasts (`sub_event`) & revocations (`sub_close`, `sessionRevoked`)** use non-blocking `try_enqueue` under `TopicState` lock; any connection whose byte budget overflows is collected and closed immediately after releasing the lock (never dropping revocations or stalling healthy peers).
- **Per-connection admission caps** (configurable defaults): max `128` concurrent calls, `16` concurrent streams, `256` active + pending subscriptions, `16` attached child iframes. Per-child iframe caps (within parent caps): `32` calls, `4` streams, `64` subscriptions. Exceeding returns `RATE_LIMITED`.
- **Monotonic `u32` IDs & retired-ID tracking:**
  - `id = 0` (or omitted): connection-level messages (`hello`, `welcome`, `ctrl`).
  - **Odd `id`s** (`1, 3, 5, ...`): client-initiated (`call`, `stream_open`, `sub_open`).
  - **Even `id`s** (`2, 4, 6, ...`): server-initiated (reverse `call`).
  - Never wrap into recently-cancelled IDs — initiate a clean reconnect well before `u32` exhaustion (~2 billion operations).
  - Each side tracks per-direction high-water marks (`maxClientId`, `maxServerId`) plus `activeIds`. Frames for `id <= maxId && !activeIds.has(id)` (with matching parity) are **late frames for retired IDs** and are silently ignored. Frames for never-opened IDs (`id > maxId`), wrong parity, unknown `t`, invalid binary kind byte, or malformed JSON are **protocol errors**: close the connection (or detach only `cid` when the violating frame belongs to an attached child iframe).

---

## 2. Wire Messages (Plain JSON Text + Single Binary Kind `0x01`)

### JSON Text Messages (`string`)

| `t` | Dir | Fields | Semantics |
| :--- | :--- | :--- | :--- |
| `hello` | C → S | `{ t: 'hello', proto: 1, docId: string, auth?: Record<string, string> }` | Opens session (`docId` is a per-document UUID preserving `viewId` across WS reconnect/reauth; `auth` omits `null`/`undefined` entries) |
| `welcome` | S → C | `{ t: 'welcome', proto: 1, ok: true, endpoint, session, services }` or `{ t: 'welcome', proto: 1, ok: false, error }` | Negotiates protocol version (`VERSION_MISMATCH` sets `lifecycle.state = 'version_mismatch'`, no reconnect loop) and advertises mounted `{ [service]: { version, members } }` |
| `ctrl` | Both | `{ t: 'ctrl', op, ... }` | `ready`, `readyAck`, `deepLink { seq, route }`, `deepLinkAck { seq }`, `appState { state }`, `sessionState { session, services, endpoint?, childServices? }`, `sessionRevoked { reason }`, `attachChild { cid, allow }`, `childAttached { cid, ok, endpoint?, services?, error? }`, `detachChild { cid }` |
| `call` | Both | `{ t: 'call', id, s, v, m, i?, cid? }` | Request/response RPC (`i` omitted when zero-input) |
| `reply` | Both | `{ t: 'reply', id, ok: true, o? }` or `{ t: 'reply', id, ok: false, e }` | Terminal response for `call`, `c2s` upload commit, or rejected `stream_open` (`o` omitted/`null` for unit output) |
| `cancel` | Both | `{ t: 'cancel', id }` | Best-effort cancellation for active `call`, `stream`, or reverse `call` |
| `stream_open` | C → S | `{ t: 'stream_open', id, dir: 's2c' \| 'c2s', s, v, m, i?, credit, cid? }` | Opens binary stream (`credit` = initial chunk count `1..=MAX_WINDOW` for `s2c`, `0` for `c2s`) |
| `stream_credit` | Both | `{ t: 'stream_credit', id, chunks: number }` | Grants `chunks` (`>= 1`) additional chunk credits (each chunk ≤ 64 KiB) |
| `stream_end` | Both | `{ t: 'stream_end', id, e? }` | Clean EOF (`e` omitted, costs 0 credits) or server `s2c` stream error (`e: RpcError`). Clients only send clean EOF (`e` omitted); client abort always uses `cancel` |
| `sub_open` | C → S | `{ t: 'sub_open', id, s, v, n, topic, cid? }` | Parameterized signal subscription |
| `sub_ack` | S → C | `{ t: 'sub_ack', id, ok: true }` or `{ t: 'sub_ack', id, ok: false, e }` | Settles `sub.ready` |
| `sub_event` | S → C | `{ t: 'sub_event', id, p }` | Signal payload (always arrives strictly after `sub_ack(ok)`) |
| `sub_close` | Both | `{ t: 'sub_close', id, e? }` | Client clean unsubscribe (`e` omitted) or server revocation (`e: RpcError` → resolves `sub.closed` with `e`) |

### Binary Frame (`Uint8Array` / `bytes::Bytes`) — Single 8-Byte Aligned Kind

In v0.1, **only `0x01` `STREAM_CHUNK` exists** (`0x02` is reserved for future binary-field DTOs):

```text
Kind 0x01 — STREAM_CHUNK (hot path: zero JSON, zero base64, max 65,544 bytes total):
  Bytes 0..4:  [0x01, 0x00, 0x00, 0x00]
  Bytes 4..8:  stream_id (u32 LE)
  Bytes 8..:   raw chunk bytes (1..=65536 bytes; 0-byte or > 65536-byte chunks are protocol errors)
```

### JSON Value Rules (Exact TS ↔ Rust Parity)
- **`int53`:** JSON number validated with `Number.isSafeInteger(v)` (`±9007199254740991`).
- **`int64`:** Validated base-10 decimal string (`"-9223372036854775808"`..`"9223372036854775807"`, no leading `+` or whitespace), transcoded to `bigint` in TS and `Int64(i64)` in Rust.
- **`f64`:** Finite JSON number (`1` and `1.5` both decode to `f64` in `serde_json` and `number` in JS; `NaN`/`Infinity` rejected).
- **`json` (`t.json()` / `serde_json::Value`):** Any finite JSON value; rejects `NaN`/`Infinity` and prototype-pollution keys (`__proto__`, `constructor`, `prototype`) on decode.
- **Strings:** Valid UTF-8 everywhere (TS rejects lone UTF-16 surrogates on every string via `!s.isWellFormed()`).
- **`Option<T>` vs `Nullable<T>`:** `Option<T>` = key absent (`undefined` omitted by `JSON.stringify`; explicit `null` rejected unless inner type is `Nullable<U>`, in which case missing = `None` and `null` = `Some(Nullable::Null)`). `Nullable<T>` = explicit JSON `null` or `T`.
- **Unit & empty topic:** Zero-input calls omit `i`; unit call outputs omit `o`; `EmptyTopic` is `{}`.
- **Senders MUST NOT emit duplicate JSON object keys.** `TopicKey` is an in-process map key computed from the **validated** topic object by canonicalizing sorted keys and normalizing `-0` → `0` (never sent over the wire).

---

## 3. Unified Stream State Machine & Chunk-Credit Flow Control

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: Client-to-Server Upload (EOF-Only Commit)
    C->>S: JSON stream_open (dir=c2s, credit=0, i={handle})
    alt Open rejected (auth / capability / validation / handler Err)
        S->>C: JSON reply (ok=false, e)
    else Open accepted
        S->>C: JSON stream_credit (chunks=W)
        loop While chunks remain and remainingTxChunks > 0
            C->>S: BIN 0x01 (streamId, 1..=65536 bytes)
            Note over S: Enforces credit > 0, len in 1..=64KiB, maxBytes BEFORE enqueue
            S->>C: JSON stream_credit (chunks=ceil(W/2) once half drained)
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
   - **`s2c`:** Client opens with `stream_open (dir='s2c', credit=W)`. If rejected before streaming begins, server responds with `reply(ok=false, e)`. Once accepted, server never sends `reply(ok)` — it sends 0 or more `0x01` chunks and finishes with `stream_end` (`e` omitted for clean EOF — unambiguously distinguishing an empty accepted stream from a `reply(ok=false)` open failure — or `e: RpcError` for mid-stream failure).
   - **`c2s`:** Client opens with `stream_open (dir='c2s', credit=0)`. Open failure returns `reply(ok=false, e)`. Acceptance grants initial credit via `stream_credit (chunks=W)`. `stream_end` (clean EOF, no `e`) costs **0 credits** so a sender finishing right as `remainingTxChunks` hits `0` sends `stream_end` immediately without stalling. If the server handler fails *after* granting credit, it transitions the stream to terminal error, discards any trailing in-flight chunks, and sends `reply(ok=false, e)` — waking the client immediately from any credit wait.
2. **Bidirectional credit enforcement & configurable window:**
   - Default initial window `W = 4` chunks (`256 KiB`), configurable per stream/router up to **`MAX_WINDOW = 16`** (`1 MiB`) for high-RTT links; replenish by `Math.ceil(W / 2)` once half the window drains (stopping replenishment immediately upon entering any terminal state).
   - **Sender validation:** Peer `stream_open.credit` (`s2c`) and `stream_credit.chunks` must be safe integers `>= 1` such that `remainingTxChunks + chunks <= MAX_WINDOW`; invalid or overflowing grants are protocol errors.
   - **Receiver validation:** `remainingRxChunks` starts at `W`; receiving a `0`-byte chunk, `> 65,536`-byte chunk, or chunk while `remainingRxChunks === 0` is a **protocol error** (closes connection, or detaches `cid` if child-owned). Because `remainingRxChunks <= MAX_WINDOW`, the per-stream queue never overflows, keeping reader enqueue strictly non-blocking.
   - **Sender auto-slicing & coalescing:** Passing a large `Uint8Array`/`Bytes` slices into `<= 64 KiB` chunks automatically; optional coalescing in the sender pump merges tiny consecutive buffered chunks (up to `64 KiB`) while awaiting credit so token streams do not emit 1 credit frame per 2 tiny chunks.
   - **One pump per active outbound stream:** Each `s2c` stream runs its own async pump so one slow reader never stalls unrelated streams or calls.
3. **Stream-scoped failures vs connection-fatal errors:**
   - **Stream-scoped (never closes the connection):** `cancel`, `maxBytes` overflow on `c2s` (`IncomingStream` fails with `PAYLOAD_TOO_LARGE`, server stops granting credit, replies `reply(ok=false, PAYLOAD_TOO_LARGE)`, and ignores trailing in-flight chunks for that retired `stream_id`), and handler errors.
   - **Connection-fatal (or child-detach for child ops):** `0`-byte chunk, `> 65,536`-byte chunk, credit overrun, invalid credit grant, unknown opcodes, or never-opened IDs.
4. **Separate terminal state & commit boundary (`IncomingStream`):**
   - `IncomingStream` stores `{ queue: VecDeque<Bytes>, terminal: Option<CleanEof | RpcError> }` behind a lightweight notify/waker — **never** raw `mpsc::Receiver` drop-equals-EOF!
   - Dropping the transport without an explicit `stream_end` sets `terminal = Some(DISCONNECTED)`. Clean EOF (`None` / loop exit) is yielded **strictly** after `queue` drains AND `terminal == CleanEof`.
   - **Terminal precedence:** Before the consumer observes EOF (`next()` returns `None`), `cancel` or disconnect overrides queued data and causes `next()` to return `Err(CANCELLED | DISCONNECTED)` immediately so staged writers execute cooperative `writer.abort()`. Once the consumer has observed EOF and entered `commit()`, a late `cancel` cannot undo an already-committed write (handlers may still check `ctx.isCancelled()` before committing).

---

## 4. Reconnect, `session.reauthenticate()` & `sessionRevoked`

1. **Lazy connect & boot retry:**
   - Starts `'idle'`. First call, signal sub, `lifecycle.ready()`, or `session.on.change` transitions to `'connecting'` → `hello { docId, auth }` → `welcome` → `'open'`. Calls invoked during `'connecting'` queue until `welcome` (bounded by `timeoutMs`/`signal`).
   - **Browser WS pre-upgrade 403 (`1006`) vs transient down server:** Browsers hide HTTP 403 on rejected WS upgrades and emit close `1006`. On initial connect (never reached `'open'`), retry up to 3 times with short jittered backoff (`250ms`, `500ms`, `1s`), then transition to `'closed'` so `AuthGate` renders `<ConnectionErrorScreen />` on forbidden origin. Re-arm automatically on the next explicit `reauthenticate()`, user-triggered call, or browser `online` event so a briefly unavailable dev server recovers without a page reload.
   - After an established `'open'` session drops, transition to `'reconnecting'` with capped exponential backoff (`250ms`..`5s`, immediate retry on browser `online`), preserving the last authenticated `session.current` snapshot until the new `welcome` arrives, re-issuing active subscriptions, and firing `lifecycle.on.reconnected()` **only after** replacement `sub_ack`s settle. Calls invoked during an involuntary `'reconnecting'` fail fast with `DISCONNECTED` (`retryable: true`).
2. **`session.reauthenticate()` (serialized clean reconnect, `AuthGate`-safe):**
   - Overlapping calls serialize cleanly (if a second call arrives after credentials changed while the first is in flight, run one follow-up pass).
   - Keeps **`session.ready = true`** and transitions `lifecycle.state` to **`'reconnecting'`** (NEVER `'connecting'`, which would unmount `<LoginScreen />` or `{children}` under `AuthGate`).
   - Re-runs `authProvider()`, strips `null`/`undefined` entries (so `{ token: null }` becomes `{}`), suppresses the close-triggered backoff timer on the intentionally closed old transport (ignoring stale callbacks via a monotonic `connGen` guard), and reconnects cleanly with fresh cookies/auth (sending the same `docId`).
   - New calls invoked during a deliberate `reauthenticate()` queue until the fresh `welcome` arrives (bounded by `timeoutMs`/`signal`). For one-shot test `options.transport`, accepts `Transport | (() => Transport)` and re-runs `hello` on a single transport when no factory is given.
   - Atomically replaces `session` + `capabilities` on `welcome`, re-subscribes active signals (settling any denied sub's `closed` with `FORBIDDEN`), and fires `lifecycle.on.reconnected()` after replacement `sub_ack`s settle.
3. **`sessionRevoked` (server-authoritative, zero `AuthGate` trap):**
   - Server invalidates credentials/sessions immediately (security does **not** rely on delivery of the control frame), cancels in-flight calls, drops active subs, enqueues `ctrl{ op: 'sessionRevoked', reason }`, and closes the old session cleanly after flushing/draining.
   - Client runs `session.on.revoked(reason)` listeners first (wrapping each in `try/catch` so a throwing listener never aborts teardown), **clears its auto-resubscribe table** (settling every active `sub.closed` with `UNAUTHENTICATED` so revoked subscriptions are never replayed onto the anonymous session!), sets `session.current = null`, and reconnects cleanly as anonymous (`AuthGate` renders `<LoginScreen />`, transitioning to `'closed'` only if the new `welcome` rejects).
4. **Deep-link replay:** Unacked links stay in server `deepLinkQueues` + client buffer. If `lifecycle.on.deepLink` throws/rejects, the link is **not** acked and replays on the next `lifecycle.on.deepLink` registration or reconnect/`ready` — never in an immediate spin loop.

---

## 5. Native Webview Transports & Isolated Media (Zero TCP, Zero Base64)

Built via a small C++ webview layer (customized `webview` C/C++ API for Bun FFI shells) or Rust `wry`/OS bindings — **zero TCP listeners** on every platform:

### Common Preload & Host Security Contract
1. **Connection factory (superseding single-channel semantics):** Preload registers a frozen factory `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` strictly on the top-level main frame of `shell.appOrigin` before page JS executes. Because each webview document has one native host channel, calling `connect()` cleanly **supersedes and closes** any prior active native `Transport` on that document (handling Vite HMR reloads cleanly without a connection-id wire envelope; hybrid cloud clients pass explicit `options.url` over WebSocket and never touch the native factory).
2. **Host-side main-frame, origin & document-generation verification:** Preload alone is never a security boundary. The native host tracks a monotonic `docGeneration` per main-frame navigation and verifies on every incoming message / channel open that the sender is the top-level main frame at `shell.appOrigin` for the current `docGeneration`.
3. **Shell-private pre-ready `bootFatal`:** Pre-mount JS crashes occur before lazy `hello`, so the preload registers a one-shot `window.onerror` / `unhandledrejection` hook calling a shell-private native callback bound to the current `docGeneration` until `lifecycle.ready()` succeeds, then unregisters itself.

### Concrete Per-Platform Channels (Strict Text + Binary FIFO)

| Platform | Text (`string` JSON) & Binary (`0x01`, max `65,544` bytes) — Strict FIFO | Isolated `shell.mediaOrigin` (Zero TCP) |
| :--- | :--- | :--- |
| **Windows (WebView2)** | **Text:** JS→Host `chrome.webview.postMessage(str)` via main-frame-only `ICoreWebView2::add_WebMessageReceived` (subframes never registered; host parses `get_Source()` URI and checks `origin(uri) == shell.appOrigin`). Host→JS `PostWebMessageAsString(str)`. **Binary:** Host allocates **two fixed `524,416`-byte (`8 × 65,552`-byte 8-byte-aligned slots) `CoreWebView2SharedBuffer` slabs** (JS→Host `READ_WRITE`, Host→JS `READ_ONLY`), posted once **per main-frame document** (`NavigationStarting` increments `docGeneration`, closing/reclaiming prior slabs on nav or `ProcessFailed`). Every `0x01` frame (`<= 65,544` bytes) fits in **1 slot**. Slot ownership transfers via `{"$bin":slot,"n":len,"g":docGen}` / `{"$rel":slot,"g":docGen}` (zero `Atomics`); receiver copies the slice into an owned `Uint8Array`/`Bytes` **before** sending `$rel`. **FIFO guarantee:** When all 8 slots await `$rel`, the adapter queues *all* subsequent outbound messages (both text and binary) behind the waiting binary frame in its bounded egress queue so text never overtakes binary. | `AddWebResourceRequestedFilter` on `https://media.app.localhost/*` routed to host `MediaRouter` returning `IStream` with `206 Partial Content`, `Content-Range: bytes <start>-<end>/<total>`, `Accept-Ranges: bytes`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox` |
| **macOS / iOS (WKWebView)** | **Downlink (Host→JS, single ordered lane):** Single long-lived `WKURLSchemeHandler` stream (`fetch('ipc-bin://down')` with per-document `X-IPC-Token`; handler immediately flushes `200 OK` headers with `Content-Type: application/octet-stream`, `Cache-Control: no-store`, `Access-Control-Allow-Origin: <shell.appOrigin>`) carrying **both** text and binary frames as `[u8 kind: 0=UTF-8 text \| 1=binary][u32 len LE][payload]`. All `WKURLSchemeTask` calls (`didReceiveResponse:`, `didReceiveData:`, `didFinish`, `didFailWithError:`) **and** the `stopped` check run strictly on the **Main Thread**. **Uplink (JS→Host, `seq`-ordered FIFO):** Every JS→Host frame gets a monotonic `u32 seq`: text uses `webkit.messageHandlers.__mrowr_ipc.postMessage({ g: docGen, seq, json })` (host checks `frameInfo.isMainFrame && origin == shell.appOrigin`); binary uses `fetch('ipc-bin://up', { method: 'POST', headers: { 'X-IPC-Token': token, 'X-IPC-Seq': String(seq) }, body: frame })` (host reads `request.httpBody` / `request.httpBodyStream`). Host buffers out-of-order `seq` arrivals up to the connection byte budget and dispatches in exact `seq` order. `ipc-bin` scheme handler answers `OPTIONS` CORS preflight (`Access-Control-Allow-Origin: <shell.appOrigin>`, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: X-IPC-Token, X-IPC-Seq`, `Access-Control-Max-Age: 86400`). Targets macOS 13+ / iOS 16+ (spike-verified `httpBody`/`httpBodyStream` in M3a/M7a; unsupported OS builds fail the spike or bump minimum OS rather than falling back to TCP or base64). Token + `bootFatal` rotate and invalidate on `didStartProvisionalNavigation` / `webViewWebContentProcessDidTerminate`. | Separate `WKURLSchemeHandler` (`app-media://local/*`) routed to host `MediaRouter` serving `206 Partial Content` + `Content-Range` + `Accept-Ranges: bytes` + `nosniff` + `sandbox` CSP |
| **Android (WebView)** | **Single ordered channel (Text + Binary):** `WebViewCompat.addWebMessageListener` restricted to `Set.of(shell.appOrigin)` + host `isMainFrame` check; retains main-frame `JavaScriptReplyProxy` per `docGeneration`. Text uses `TYPE_STRING` / `replyProxy.postMessage(String)`; binary uses `TYPE_ARRAY_BUFFER` (`WebMessageCompat(byteArray)`) / `replyProxy.postMessage(byteArray)`. Requires Android System WebView `>= 116` (`WEB_MESSAGE_LISTENER` + `WEB_MESSAGE_ARRAY_BUFFER`); if unsupported at boot, shell **fails closed** with a native incompatible-WebView error screen (never falling back to TCP). | `shouldInterceptRequest` on distinct origin (`https://media.app.localhost/*`) routed to host `MediaRouter` serving `206 Partial Content` + `Content-Range` + `Accept-Ranges: bytes` + `nosniff` + `sandbox` CSP |

### Host-Side `MediaRouter` & Packaged `shell.appOrigin`
- **Media authorization & resolution:** Both desktop/mobile shells and dev media servers expose a `MediaOrigin` handle (`.origin` + `.signUrl(relPath, { expiresInMs? })`). Storage drivers mint short-lived HMAC-SHA256-signed URLs on `shell.mediaOrigin`; the shell's `MediaRouter` intercepts `shell.mediaOrigin/*`, verifies HMAC + expiry + canonical path jail inside registered storage roots, serves `206` byte ranges with `Content-Range`, and returns terminal `403`/`404`/`416` responses for unauthorized, expired, missing, or out-of-range requests (never touching TCP or the network).
- **Packaged `shell.appOrigin`:** Serves bundled app assets from a platform-native origin (`https://app.localhost` on WebView2/Android, custom HTTPS-equivalent scheme on WKWebView) with HTML5 SPA path-routing fallback (supporting `BrowserRouter` and hybrid outbound WS `Origin` verification).
