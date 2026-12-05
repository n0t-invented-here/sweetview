# Wire Protocol, Flow Control & Transports

Every transport — WebSockets, native in-process webviews, sandboxed iframe `MessagePort`, and in-memory test pairs — carries the **exact same binary frames**. Neither the client multiplexer nor the backend router knows which transport sits underneath.

---

## 1. Binary Frame Envelope (8-Byte Fixed Header)

All transports are message-framed (binary WebSocket messages, native webview buffers, `MessagePort` `Uint8Array` transfers, or in-memory channel items), so no outer length prefix is required inside the frame itself.

```text
 0               1               2               3
 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|   opcode (u8) |   flags (u8)  |          reserved (u16 = 0)   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                         id (u32 LE)                           |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                    payload (0..N bytes, 8-byte aligned)       |
...
```

- **`id` allocation prevents collisions without coordination:**
  - `id = 0`: connection-level frames (`HELLO`, `WELCOME`, `CONTROL`).
  - **Odd `id`s** (`1, 3, 5, ...`): allocated by the **client** (`CALL`, `STREAM_OPEN`, `SUB_OPEN`).
  - **Even `id`s** (`2, 4, 6, ...`): allocated by the **server** (reverse `CALL`s).
  - Wrap-around skips `0` and any currently active `id`.
- **Hard frame size cap:** Default `MAX_FRAME_BYTES = 1 MiB` (configurable per router/transport). Frames larger than the cap close the connection with `PAYLOAD_TOO_LARGE` before allocating CBOR decode structures. `STREAM_CHUNK` uses 64 KiB chunks by default.

---

## 2. Opcode Table (14 Opcodes Total)

| Opcode | Name | Dir | `id` | `flags` | Payload |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0x01` | `HELLO` | C → S | `0` | `0` | CBOR `{ proto: 1, auth?: map }` |
| `0x02` | `WELCOME` | S → C | `0` | `0` = ok, `1` = reject | Ok: CBOR `{ proto: 1, endpoint, session, services }` · Reject: CBOR `RpcError` |
| `0x03` | `CONTROL` | Both | `0` | `0` | CBOR `{ op, ... }` (lifecycle, reauth, deep links, child iframe attach/detach, ping/pong) |
| `0x10` | `CALL` | Both | odd (C→S) / even (S→C) | `0` | CBOR `{ s, v, m, i?, cid? }` |
| `0x11` | `REPLY` | Both | matches `CALL`/`STREAM_OPEN` | `0` = ok, `1` = err | Ok: CBOR output · Err: CBOR `RpcError` |
| `0x12` | `CANCEL` | Both | matches active `id` | `0` | Empty (best-effort cancellation signal) |
| `0x20` | `STREAM_OPEN` | C → S | odd | bit 0 = `c2s` (`0` = `s2c`) | CBOR `{ s, v, m, i?, credit, cid? }` |
| `0x21` | `STREAM_CHUNK` | Sender → Receiver | matches `STREAM_OPEN` | `0` | **Raw binary bytes** (`frame[8..]`, zero CBOR overhead) |
| `0x22` | `STREAM_CREDIT` | Receiver → Sender | matches `STREAM_OPEN` | `0` | **4-byte `u32 LE`** additional byte credit |
| `0x23` | `STREAM_END` | Sender → Receiver | matches `STREAM_OPEN` | `0` = clean EOF, `1` = error | `flags=0`: empty · `flags=1`: CBOR `RpcError` |
| `0x30` | `SUB_OPEN` | C → S | odd | `0` | CBOR `{ s, v, n, t, cid? }` |
| `0x31` | `SUB_ACK` | S → C | matches `SUB_OPEN` | `0` = ok, `1` = err | `flags=0`: empty · `flags=1`: CBOR `RpcError` |
| `0x32` | `SUB_EVENT` | S → C | matches `SUB_OPEN` | `0` | CBOR event payload |
| `0x33` | `SUB_CLOSE` | Both | matches `SUB_OPEN` | `0` = clean, `1` = revoked/err | `flags=0`: empty · `flags=1`: CBOR `RpcError` |

### `CONTROL` (`0x03`) Operations (`id = 0`)
Kept inside one opcode so the frame switch stays tiny:
- **Client → Server:** `ready`, `bootFatal { message, stack? }`, `reauth { auth? }`, `deepLinkAck { seq }`, `attachChild { cid, allow }`, `detachChild { cid }`, `ping { ts }`.
- **Server → Client:** `readyAck`, `sessionState { session, services, endpoint? }`, `sessionRevoked { reason }`, `deepLink { seq, route }`, `appState { state }`, `reauthReply { ok, session?, services?, error? }`, `childAttached { cid, ok, error? }`, `pong { ts }`.

*(Wire protocol version check: if `HELLO.proto !== 1`, server replies `WELCOME (flags=1)` with `RpcError('VERSION_MISMATCH')` and closes; client sets `lifecycle.state = 'version_mismatch'` and does **not** reconnect-loop.)*

---

## 3. Deterministic RFC 8949 CBOR Subset

Both TS and Rust speak the exact same strict subset of CBOR (no indefinite-length items, no NaN/Infinity floats unless explicitly allowed, max nesting depth 32, duplicate map keys rejected):

| Logical Type | CBOR Wire Type | TypeScript Value | Rust Type |
| :--- | :--- | :--- | :--- |
| `bool` | Simple `0xf4`/`0xf5` | `boolean` | `bool` |
| `int53` | Major 0 / 1 within `±(2^53-1)` | `number` (`Number.isSafeInteger`) | `Int53` (newtype over `i64` range-checked) |
| `int64` | Major 0 / 1 within `i64` | `bigint` (schema coerces decoded safe `number` → `BigInt`) | `i64` / `Int64` |
| `u32` | Major 0 within `0..=2^32-1` | `number` | `u32` |
| `f64` | Major 7 IEEE-754 float64 | `number` (finite) | `f64` |
| `string` | Major 3 UTF-8 text | `string` | `String` |
| `bytes` | Major 2 byte string | `Uint8Array` (subarray slice, zero copy) | `bytes::Bytes` (`serde_bytes`) |
| `Option<T>` | Field **absent** from map | `undefined` (explicit `null` rejected!) | `Option<T>` |
| `Nullable<T>` | CBOR `null` (`0xf6`) or `T` | `T \| null` | `Nullable<T>` |
| `struct` / object | Major 5 map (UTF-8 keys) | Plain object (no `__proto__`/`constructor` keys) | `#[ipc::dto] struct` |
| `enum` (tagged) | Major 5 map with `kind` key | Discriminated union | `#[ipc::dto] #[serde(tag = "kind")] enum` |

- **Rust crate:** `ciborium` (pure Rust, `serde` integration, `serde_bytes` for `Bytes`).
- **TS codec (`packages/ipc/src/codec/cbor.ts`):** ~220-line zero-dependency encoder/decoder using `DataView` + `TextEncoder`/`TextDecoder`, returning zero-copy `Uint8Array.subarray(...)` views for byte strings and rejecting prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
- **Canonical Topic Key:** Topic objects for `SUB_OPEN` are encoded with **sorted UTF-8 map keys** (RFC 8949 §4.2.1 canonical ordering) so identical `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` hash to the exact same `TopicKey` bytes on both Bun and Rust.

---

## 4. Stream State Machine & Credit Backpressure

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: Client-to-Server Upload (EOF-Only Commit)
    C->>S: STREAM_OPEN (flags=c2s, credit=0, input={handle})
    S->>C: STREAM_CREDIT (262144 bytes)
    loop While chunks remain and credit > 0
        C->>S: STREAM_CHUNK (raw 64 KiB, zero CBOR)
        Note over S: Checks maxBytes & int53 BEFORE write_chunk
        S->>C: STREAM_CREDIT (131072 bytes once drained)
    end
    alt Clean EOF
        C->>S: STREAM_END (flags=0, clean EOF)
        Note over S: chunks yields None -> writer.commit()
        S->>C: REPLY (flags=0, { bytesWritten, sha256 })
    else Abort / Disconnect / Error
        C->>S: CANCEL (or transport closes)
        Note over S: chunks yields Err(CANCELLED/DISCONNECTED) -> writer.abort()
    end
```

### Flow-Control Invariants
1. **Initial window:** `256 KiB` (`4 × 64 KiB` chunk size). For `s2c`, client passes `credit: 262144` in `STREAM_OPEN`. For `c2s`, server sends `STREAM_CREDIT(262144)` once the handler opens `IncomingStream`.
2. **Sender backpressure:** Sender deducts `chunk.byteLength` from `remainingCredit` on send. If `remainingCredit === 0`, the producer suspends until `STREAM_CREDIT` arrives or cancellation/close triggers. (A single chunk up to `min(remainingCredit, 64 KiB)` is sent; chunks larger than `64 KiB` are sliced by the library automatically so a user passing a 10 MiB `Uint8Array` never exceeds `MAX_FRAME_BYTES`!)
3. **Receiver replenishment:** Receiver enqueues chunks into a bounded queue. Whenever `consumedSinceLastGrant >= 128 KiB`, it emits `STREAM_CREDIT(consumedSinceLastGrant)`.
4. **EOF-only upload guarantee:** For `c2s` uploads, `IncomingStream` terminates cleanly (`return` / `None`) **strictly** upon receiving `STREAM_END (flags=0)`. Any `CANCEL`, `STREAM_END (flags=1)`, malformed frame, or transport disconnect injects `RpcError('CANCELLED' | 'DISCONNECTED')` into `IncomingStream` so `writeStream` jumps straight to `writer.abort()`.
5. **Cancellation preemption:** `CANCEL` is processed on the connection control loop immediately (independent of blocked stream credit!) and trips the handler's `AbortSignal` / `CancellationToken`.

---

## 5. Reconnect, Session Refresh & Resubscribe

Applies automatically on network transports (browser WS) and cleanly handles view reloads:

1. **Lazy initial connect:** `createIpc(...)` starts in `state = 'idle'`. First call, `on.*` signal subscription, `lifecycle.ready()`, or `session.on.change` triggers `connecting` → `HELLO` → `WELCOME` → `open`. Early calls/subscriptions queue until `WELCOME` (bounded by each call's `timeoutMs` / `signal`).
2. **Transient disconnect (`open` → `reconnecting`):**
   - All in-flight `CALL`s and active `STREAM`s immediately reject with `RpcError('DISCONNECTED', ..., { retryable: true })` (never silently retried to prevent duplicate mutations).
   - Active signal `Subscription`s stay alive in client memory (`reconnecting` state) — **not** torn down!
   - Exponential backoff with full jitter (`250ms` → `500ms` → `1s` → `2s` → `5s` cap; immediate retry on browser `online` event).
   - On reconnect: re-runs `authProvider()`, sends `HELLO`, receives `WELCOME` (updates `session` & `capabilities`), re-issues `SUB_OPEN` for every still-subscribed signal, awaits all `SUB_ACK`s (if any returns `FORBIDDEN`, settles that subscription's `closed` promise with `RpcError('FORBIDDEN')` and removes it), then fires `lifecycle.on.reconnected()`.
3. **Permanent close (`closed`):** Triggered by explicit `ipc.close()`, `WELCOME` rejection (`UNAUTHENTICATED` on invalid credentials, `FORBIDDEN` origin), or `sessionRevoked` (when no anonymous mode applies).
4. **Explicit `session.reauthenticate()`:** Re-runs `authProvider()`.
   - **Token auth** (non-empty map returned): sends `CONTROL{ op: 'reauth', auth }` in-place over the open connection, awaits `reauthReply`, updates `session` + `capabilities`, and re-authorizes active subscriptions without dropping the socket.
   - **Cookie auth** (`{}` / `undefined` returned on a browser WebSocket): performs a clean WS reconnect so the HTTP upgrade carries the newly set `HttpOnly` cookie, automatically re-subscribes active signals, and resolves once `WELCOME` completes.

---

## 6. Transport SPI & Concrete Implementations

### Core SPI
```ts
// TypeScript (@mrowr/desktop-common-ipc)
export interface FrameTransport {
  send(frame: Uint8Array): void;
  onFrame(cb: (frame: Uint8Array) => void): () => void;
  onClose(cb: (reason?: string) => void): () => void;
  close(reason?: string): void;
}
```
```rust
// Rust (desktop-common-ipc) — zero trait-object overhead per frame!
pub struct RawConnection {
    pub tx: tokio::sync::mpsc::Sender<bytes::Bytes>,   // bounded (e.g. 64 frames)
    pub rx: tokio::sync::mpsc::Receiver<bytes::Bytes>,
}
```

### Transport Matrix

| Environment | Client Side | Server / Shell Side | Zero TCP? | Zero Base64? |
| :--- | :--- | :--- | :---: | :---: |
| **Localhost / SaaS / Hybrid Cloud** | Built-in `WebSocket` (`binaryType = 'arraybuffer'`) inside `@mrowr/desktop-common-ipc` | `@mrowr/desktop-common-ipc-ws` (Bun/Node) or `desktop-common-ipc-ws` (Axum 0.8), binary WS messages | N/A (network) | Yes |
| **Windows Desktop (WebView2)** | Preload `Symbol.for('mrowr.ipc.nativeTransport')` over WebView2 `SharedBuffer` / `postMessageWithAdditionalObjects` (or native C ring buffer) | `desktop-common-ipc-webview` / `@mrowr/desktop-common-ipc-webview` in-process bridge | **Yes** | **Yes** |
| **macOS / iOS (WKWebView)** | Preload `Symbol.for('mrowr.ipc.nativeTransport')` over private in-process `WKURLSchemeHandler` binary bridge (`ipc-bridge://`) | `desktop-common-ipc-webview` in-process `WKURLSchemeHandler` (`NSData` → `Bytes`, zero socket!) | **Yes** | **Yes** |
| **Android (WebView)** | Preload over `WebViewCompat.addWebMessageListener` (`TYPE_ARRAY_BUFFER`) | `desktop-common-ipc-webview` JNI/Kotlin bridge | **Yes** | **Yes** |
| **Sandboxed Iframe** | `MessagePort` transferred from parent via one-time mount handshake | Routed through parent connection with `cid` + server-side `childAllowlist` | **Yes** (desktop) | **Yes** |
| **Unit / Conformance Tests** | `MemoryPair` direct async queue | `MemoryPair` direct async queue | **Yes** | **Yes** |

### Zero-TCP Embedded Media (`shell.mediaOrigin`)
Desktop/mobile shells expose `shell.mediaOrigin` (strictly distinct from `shell.appOrigin` so user-controlled HTML/SVG can never run in app origin) backed by an **in-process custom protocol handler**:
- **WebView2:** `AddWebResourceRequestedFilter` on `https://media.app.localhost/*` returning an `IStream` with `206 Partial Content`, `Accept-Ranges: bytes`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`.
- **WKWebView:** Separate `WKURLSchemeHandler` (`app-media://local/...`) streaming `Range` slices directly from `StorageDriver` with `nosniff`.
- **Localhost Dev (Stage 1 only):** `startDevMediaServer` / `spawn_dev_media_server` binds `127.0.0.1:3001` with an ephemeral per-process HMAC-SHA256 signing key and returns a `DevMediaServer` signer handle so localhost dev exercises the exact same isolated-origin `<video src={url}>` flow without a shell.
