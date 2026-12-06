# Rust Runtime Implementation (`desktop-common-ipc`)

First-class Rust backend & shell implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`), delivered immediately after the Bun/TS v0.1 stack using the exact same wire format and golden test vectors.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `TestClient`) live in a single cohesive `desktop-common-ipc` crate with **zero `tokio/full`, zero Axum, zero WebSocket, and zero GUI-shell dependencies**.

---

## 1. Crate Dependency Graph (4 Crates)

```text
desktop-common-ipc-macros       (proc-macro2, syn, quote — emits tokens only, no IR dep)
        │
        ▼
desktop-common-ipc              (serde, serde_json, bytes, tokio [sync, io-util, time], tokio-util [io, sync], futures-core, futures-util, async-trait, tracing; includes `ir` + `cli::Exporter` + `host` + `testing`)
        ▲
        ├── desktop-common-ipc-ws       (axum 0.8, hmac, sha2, dev::spawn_dev_media_server)
        └── desktop-common-ipc-webview  (direct OS WebView2 / WKWebView / Android bindings + MediaRouter + mount_ipc — desktop & mobile; zero TCP, zero Axum)
```

- `desktop-common-ipc` re-exports `async_trait::async_trait` as `ipc::middleware` (and for dyn-compatible app repo traits), exposes `desktop_common_ipc::prelude::*` (`Router`, `RouterBuilder`, `BoxedService`, `Ctx`, `SessionInfo`, `EndpointId`, `ViewKind`, `Principal`, `Target`, `CallOpts`, `ServiceMiddleware`, `RpcStream`, `IncomingStream`, `Int53`, `Int64`, `Nullable`, `EmptyTopic`, `RpcError`, `ErrorCode`, `RpcResult`, `CancellationToken`, `ipc`), and provides `#[doc(hidden)] pub mod __private` re-exporting `serde`, `serde_json`, `bytes`, and `futures` for macro expansions.

---

## 2. Non-Generic `Router` & Cross-Crate `BoxedService` Erasure

To keep `TodosContract::serve(TodosImpl::new(...))` compiling across crate boundaries without orphan-rule violations, `desktop-common-ipc` exposes `#[doc(hidden)] pub mod __private`:

```rust
// Inside desktop-common-ipc::__private (public for macro expansion, hidden from user docs)
pub trait ErasedService: Send + Sync + 'static {
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool;
    fn call<'a>(&'a self, method: &'a str, input: serde_json::Value, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<serde_json::Value>>;
    fn open_s2c_stream<'a>(&'a self, method: &'a str, input: serde_json::Value, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<RpcStream<Bytes>>>;
    fn handle_c2s_stream<'a>(&'a self, method: &'a str, input: serde_json::Value, chunks: IncomingStream<Bytes>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<serde_json::Value>>;
    fn authorize_subscribe<'a>(&'a self, signal: &'a str, topic: serde_json::Value, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<bool>>;
}

impl BoxedService {
    #[doc(hidden)]
    pub fn __new(
        name: &'static str,
        version: u32,
        ops: &'static [OpDescriptor],
        handler: Arc<dyn ErasedService>,
    ) -> Self { /* ... */ }
}
```

- Generated `<Service>Contract::serve<T: TodosService>(svc: T) -> BoxedService` implements `__private::ErasedService` on a local wrapper struct `struct Adapter<T>(Arc<T>)` (boxing RPITIT futures cleanly inside the adapter) and calls `desktop_common_ipc::BoxedService::__new(...)`.
- `Router` is a cheap `Clone` over `Arc<RouterInner>` (non-generic, zero `AppContract`). Duplicate service names fail immediately at `RouterBuilder::build()`.
- Supports full server-side **iframe child attenuation** (`attachChild` / `childAttached` / `detachChild`, per-child quotas, child-endpoint capability evaluation, `cid`-scoped teardown, and child-isolated protocol errors) identically to TS `Router`.
- Handler panics inside spawned tasks are caught (`AssertUnwindSafe` / `JoinError::is_panic`) and converted via `on_internal_error` into sanitized `RpcError::internal(...)`.

### `AuthContext`, `Principal`, `SessionInfo`, `Ctx` & `ServiceMiddleware`
```rust
pub struct AuthContext {
    origin: String,
    cookies: CookieMap,
    hello_auth: Option<AuthMap>,
}
impl AuthContext {
    pub fn origin(&self) -> &str { &self.origin }
    pub fn cookies(&self) -> &CookieMap { &self.cookies }
    pub fn hello_auth(&self) -> Option<&AuthMap> { self.hello_auth.as_ref() }
}

pub struct SessionInfo {
    pub auth: Principal,
    pub endpoint: EndpointId,
}

impl Principal {
    pub fn require(&self) -> RpcResult<(&str, &str)> {
        match (self.tenant_id.as_deref(), self.user_id.as_deref()) {
            (Some(t), Some(u)) => Ok((t, u)),
            _ => Err(RpcError::unauthenticated("Sign in required.")),
        }
    }
}

#[async_trait]
pub trait ServiceMiddleware: Send + Sync + 'static {
    async fn handle(&self, meta: &OperationMeta, ctx: &Ctx, next: Next<'_>) -> RpcResult<Response>;
}
```
- Dispatch order matches TS 1:1: iframe allowlist & per-child quota → service/version → `ServiceMiddleware` (calls, streams, subscriptions; `PendingSub` admitted synchronously on reader admission before middleware!) → `is_capability_enabled(op, &session_info)` (using child endpoint when `cid` is set) → strict `serde_json` decode + `IpcValidate::validate_and_normalize` → handler.

---

## 3. Bounded-Memory Streaming (`RpcStream`, `IncomingStream` & `IntoByteStream`)

### Server → Client (`RpcStream::from_reader`)
Uses `tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024)` raced against `ctx.cancel_token()`; the `s2c` sender pump enforces `<= 64 KiB` chunk slicing, drops any `0`-byte slices, enforces optional `max_bytes`, and routes `RpcError`s from `std::io::Error` through `router.on_internal_error` before serializing `stream_end { e }` (never leaking raw OS paths):

```rust
impl RpcStream<Bytes> {
    pub fn from_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        reader: R,
        ctx: &Ctx,
    ) -> Self {
        let cancel = ctx.cancel_token().clone();
        let reader_stream = tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024);
        let stream = futures_util::stream::unfold(
            (reader_stream, cancel, false),
            |(mut rs, cancel, done)| async move {
                if done { return None; }
                let item = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => Err(RpcError::cancelled()),
                    next = futures_util::stream::StreamExt::next(&mut rs) => match next {
                        None => return None,
                        Some(Ok(bytes)) => Ok(bytes),
                        Some(Err(e)) => Err(RpcError::from_internal(e)),
                    },
                };
                let is_err = item.is_err();
                Some((item, (rs, cancel, is_err)))
            },
        );
        Self::new(stream)
    }
}
```
- Each active `s2c` stream spawns its own writer pump awaiting chunk credits (`STREAM_WINDOW = 4`) and pushing `0x01` binary frames into the connection's single-FIFO outbound writer (pausing above `DATA_HIGH_WATER = 2 MiB` with a progress-based `10 s` stall timeout; writer drains into `raw_conn.tx` of capacity `2` and cancels `raw_conn.close` on stall).

### Client → Server (`IncomingStream<Bytes>` & `IntoByteStream`)
Implements the exact `Opening -> Streaming -> Committing` state machine from [`wire-and-transport.md`](./wire-and-transport.md#3-unified-stream-termination--credit-state-machine-ts--rust-11):

```rust
struct IncomingState {
    queue: VecDeque<Bytes>,                 // bounded by STREAM_WINDOW (<= 4 chunks)
    remaining_rx_chunks: u32,               // initialized to 4; decremented on arrival, incremented on credit grant
    terminal: Option<Result<(), RpcError>>, // Some(Ok(())) ONLY on explicit `stream_end`!
    eof_observed: bool,                     // true only once consumer has polled None
}
```
- Connection reader pushes `frame.slice(8..)` into `queue` under brief `std::sync::Mutex` (never `.await`ing!), checking `remaining_rx_chunks > 0`, `1..=65536` byte length, and optional contract `max_bytes`.
- On explicit `stream_end`: sets `terminal = Some(Ok(()))` and notifies consumer; `IncomingStream::next()` drains `queue` first, then sets `eof_observed = true` and yields `None` (clean EOF → `writer.commit()`). If a handler returns `Ok(...)` while `eof_observed == false`, Router aborts the stream and returns `INTERNAL`.
- On `cancel`, `max_bytes` overflow (stream-scoped `PAYLOAD_TOO_LARGE` — reader sets terminal error, stops credits, discards trailing chunks, and single `reply(ok=false)` fires only after handler finishes `writer.abort()`), credit violation (connection-fatal), or connection drop: while `!eof_observed`, overwrites `terminal = Some(Err(rpc_err))` (even if `Some(Ok(()))` was already set!), clears `queue`, and notifies immediately so `next()` returns `Some(Err(rpc_err))` and `write_stream` runs `writer.abort().await`.
- Every `2` drained chunks (while non-terminal), consumer atomically increments `remaining_rx_chunks += 2` and enqueues `stream_credit { id, chunks: 2 }` non-blockingly at the tail of the connection's FIFO outbound queue (within `CTRL_HARD_LIMIT`).
- **`IntoByteStream` client semantics:** Preserves the `tokio::sync::mpsc::Receiver<Bytes>` overload (wrapping `poll_recv` with close-means-EOF semantics). For abort-on-abandonment / mid-stream cancellation, callers pass `RpcStream<Bytes>` (propagating producer `Err` as `cancel`) or attach `.with_cancel(&token)` on the `CallFuture` (dropping a polled `CallFuture` also sends `cancel` cleanly; cancellation preempts pending source polls).

---

## 4. Unified Subscription Lifecycle & Retirement (`TopicRegistry`)

Uses `std::sync::Mutex<TopicState>` (never held across `.await`). All `sub_ack`, `sub_event`, and `sub_close` enqueues execute non-blockingly at the tail of the connection's single FIFO outbound queue (using the `2 MiB` control/signal headroom up to `CTRL_HARD_LIMIT = 4 MiB`) **while holding the `TopicState` lock**; any connection exceeding `CTRL_HARD_LIMIT` is marked `closing = true` under the lock (preventing further admissions), collected into a local `Vec`, and closed (`raw_conn.close.cancel()`) *after* dropping the lock:

1. **Admission (`sub_open` on reader, BEFORE awaiting `ServiceMiddleware` or `authorize_subscribe`):**
   - Lock → check `(active + pending)` against per-connection (`256`) and per-child (`64`) caps → insert `PendingSub { conn_id, sub_id, cid: Option<String>, tenant_id: Option<String>, user_id: Option<String>, topic_key: None, revoked: false, cancelled: false }` into `state.pending` → unlock.
   - Run `ServiceMiddleware`, capability check, and strict topic validation; on early failure pass `Err(rpc_err)` straight to Commit below; otherwise attach validated wire `topic_key` under lock, then await `authorize_subscribe(topic, ctx)`.
2. **Commit (exact 5-branch order, identical to TS):**
   - Lock → remove `PendingSub` from `state.pending` (if already absent, return):
     1. If `pending.cancelled || conn.is_closing()` → retire `sub_id`, drop silently.
     2. Else if `pending.revoked` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     3. Else if `Err(rpc_err)` → retire `sub_id`, enqueue `sub_ack(ok=false, rpc_err)`.
     4. Else if `Ok(false)` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     5. Else (`Ok(true)`): enqueue `sub_ack(ok=true)` onto `conn` **BEFORE** inserting `ActiveSub` into `state.active` (if `try_enqueue` exceeds `CTRL_HARD_LIMIT`, mark `conn.closing = true`, retire `sub_id`, do NOT insert into `active`, and close after unlock!).
3. **Emit (`ctx.emit` / `ctx.emit_to`):** Lock → look up matching `ActiveSub`s (intersected with `tenant_id`; `Target` leaves `tenant_id: Option<String>` unset by default so handlers use `ctx.auth.tenant_id`, while out-of-handler `router.call_client`/`call_clients` default unset to `"local"`) → `try_enqueue` `sub_event` on each non-closing connection → unlock → close any newly overflowed connections.
4. **Revocation (`revoke_subscriptions` vs `revoke_sessions`):**
   - `revoke_subscriptions(filter)`: lock → mark matching `pending.revoked = true` (including matching `(tenant_id, user_id)` pending entries whose `topic_key` is still `None` during middleware — fail-closed!), drain matching `ActiveSub`s, retire their `sub_id`s, and `try_enqueue` `sub_close(FORBIDDEN)` **while holding the lock** → unlock → close any newly overflowed connections. **Guarantee:** zero `sub_event` can ever be enqueued after `revoke_subscriptions` returns!
   - `revoke_sessions(filter, reason)`: lock → mark matching connections `closing = true`, mark & drain all their `PendingSub` and `ActiveSub` entries silently (no per-sub `sub_close` flood needed), enqueue the single `ctrl { op: 'sessionRevoked', reason }`, unlock → flush briefly (`<= 250 ms`) and close.
5. **Retirement (`sub_close`, `detachChild`, or connection disconnect):** Lock → mark/remove matching `PendingSub`s and `ActiveSub`s (by `(conn_id, sub_id)` or `cid`) and retire `sub_id`s → unlock.

*(Host state — `desktop_common_ipc::host::{DialogResultStore, DeepLinkQueue}` — lives decoupled from core `Router`, matching TS semantics 1:1: `(tenant_id, user_id, opener_view_id)` scoping, rollback on open failure, 32-slot cap + 5 min TTL, atomic terminal transition for `closeView`/OS close/crash, `CONFLICT` on duplicate concurrent wait, and `{ closed_by, result }` return shape.)*

---

## 5. Axum 0.8 WebSocket Adapter & Dev Media (`desktop-common-ipc-ws`)

```rust
// Inside crate `desktop_common_ipc_ws` (use `::axum::` to avoid shadowing `pub mod axum`)
pub fn ws_route(router: Router) -> WsRouteBuilder { WsRouteBuilder { router } }

impl WsRouteBuilder {
    /// Validates non-empty explicit allowlist at startup via `assert!`; generic over Axum router state `S`.
    pub fn allowed_origins<S, I, O>(self, origins: I) -> ::axum::routing::MethodRouter<S>
    where
        S: Clone + Send + Sync + 'static,
        I: IntoIterator<Item = O>,
        O: Into<String>,
    {
        let allowlist: Arc<HashSet<String>> = Arc::new(origins.into_iter().map(Into::into).collect());
        assert!(!allowlist.is_empty() && !allowlist.contains("*"), "allowed_origins must be explicit and non-empty");
        ::axum::routing::get(move |headers: ::axum::http::HeaderMap, ws: ::axum::extract::ws::WebSocketUpgrade| {
            handle_ws_upgrade(self.router.clone(), allowlist.clone(), headers, ws.max_message_size(MAX_FRAME_BYTES))
        })
    }
}
```
- Supports HTTP/1.1 WebSocket upgrades (Axum 0.8 default), converts `Utf8Bytes` cleanly between `Message::Text` and `WireMessage::Text` (`Message::Binary` ↔ `WireMessage::Binary`), enforces `max_message_size(MAX_FRAME_BYTES)` and `write_buffer_size` / flush bounds, sends RFC 6455 `Ping` every `30 s` (`15 s` pong timeout), and selects on `raw_conn.close.cancelled()` in the WS writer task so overflow/revocation closes stalled sockets immediately.
- `desktop_common_ipc_ws::dev::spawn_dev_media_server(root_dir, bind_addr)` mounts `MediaRouter` on `127.0.0.1:3001` and returns a `MediaOrigin` handle (shared with `shell.media_origin()`, exposing `.origin()`, `.sign_url(...)`, and `.register_file(...)` so `LocalFsStorage::new` accepts both seamlessly).

---

## 6. Shell Mount (`desktop-common-ipc-webview`) & Testing (`desktop-common-ipc::testing`)

- **Shell mount (desktop & mobile, zero TCP):** Implements direct OS webview adapters — **Windows WebView2 (`webview2-com`)**, **macOS/iOS WKWebView (`objc2-web-kit`)**, and **Android WebView (JNI / `WebViewCompat`)** — directly matching the per-platform FIFO binary protocols in [`wire-and-transport.md`](./wire-and-transport.md#5-native-webview-transports--isolated-media-zero-tcp-zero-base64) (explicitly avoiding single-shot custom-protocol wrappers that cannot stream `ipc-bin://down`). Hands `mount_ipc` a `RawConnection` `(tx, rx, close)` per verified `(docGen, connGen)` main-frame webview at `shell.app_origin()`, a `ShellViewTracker`, and mounts `MediaRouter` on `shell.media_origin()`. All IPC dispatch runs on Tokio; OS dialogs dispatch onto the GUI thread and resolve via `tokio::sync::oneshot` so Tokio workers never block.
- **`MemoryPair` & `TestClient` (`desktop_common_ipc::testing`):**
  - `MemoryPair::new(principal)` stores `Mutex<Option<RawConnection>>` so `p.mount(&router)` and `p.client_transport()` both take `&self`.
  - When `p.mount(&router)` attaches a pair, it registers a per-connection **accepted-frame sequence watermark hook** on `Router` (counting frames at router acceptance, including frames buffered in the outbound writer). `router.flush_signals().await` snapshots each mounted pair's watermark (`seq`) and awaits until that pair's `TestClient` reader has dispatched through `seq` into its subscription channels — returning an error / panicking in test helper if a pair closes or overflows before delivering `seq` (guaranteeing `sub.try_recv().unwrap()` succeeds deterministically even under concurrent unrelated traffic).
