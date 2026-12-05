# Rust Runtime Implementation (`desktop-common-ipc`)

First-class Rust backend & shell implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`), delivered immediately after the Bun/TS v0.1 stack using the exact same wire format and golden test vectors.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `TestClient`) live in `desktop-common-ipc` with **zero Axum, WebSocket, or GUI-shell dependencies**.

---

## 1. Crate Dependency Graph (4 Crates — Lightweight Contract Feature Split)

```text
desktop-common-ipc-macros       (proc-macro2, syn, quote — emits tokens only, no IR dep)
        │
        ▼
desktop-common-ipc              default-features = false -> lightweight contract core (serde, serde_json, bytes, ir, cli::Exporter, macros)
                                feature `runtime` (default on) -> Tokio Router, RpcStream, IncomingStream, TopicRegistry, testing (tokio, tokio-util, futures, async-trait, tracing)
        ▲
        ├── desktop-common-ipc-ws       (axum 0.8, hmac, sha2, dev::spawn_dev_media_server)
        └── desktop-common-ipc-webview  (wry / OS native webview binary adapters + MediaRouter + mount_ipc — desktop & mobile; zero TCP, zero Axum)
```

- Contract crates can depend on `desktop-common-ipc = { version = "0.1", default-features = false }` for zero Tokio build overhead, or `desktop-common-ipc = "0.1"` (the frozen guide default) without changes.
- `desktop-common-ipc` re-exports `async_trait::async_trait` as `ipc::middleware` (and for dyn-compatible app repo traits) plus `#[doc(hidden)] pub mod __private` re-exporting `serde`, `serde_json`, `bytes`, and `futures` for macro expansions.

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

- Because `0x02` is deferred past v0.1, every DTO on `ErasedService` is plain `serde_json::Value` — zero out-of-band `JsonOrBin` wrapper or custom `serde::Deserializer` around `strict_option`.
- Generated `<Service>Contract::serve<T: TodosService>(svc: T) -> BoxedService` implements `__private::ErasedService` on a local wrapper struct `struct Adapter<T>(Arc<T>)` (boxing RPITIT futures cleanly inside the adapter) and calls `desktop_common_ipc::BoxedService::__new(...)`.
- `Router` is a cheap `Clone` over `Arc<RouterInner>` (non-generic, zero `AppContract`). Duplicate service names fail immediately at `RouterBuilder::build()`.
- Handler panics inside spawned tasks are caught (`AssertUnwindSafe` / `JoinError::is_panic`) and converted via `on_internal_error` into sanitized `RpcError::internal(...)`.

### `AuthContext`, `Principal`, `Ctx` & `ServiceMiddleware`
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
- Dispatch order matches TS 1:1: iframe allowlist & per-child quota → service/version → `ServiceMiddleware` (calls, streams, subscriptions) → `is_capability_enabled` → strict `serde_json` decode + `IpcValidate::validate_and_normalize` → handler.

---

## 3. Zero-Copy Streaming (`RpcStream`, `IncomingStream` & `IntoByteStream`)

### Server → Client (`RpcStream::from_reader`)
Uses `tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024)` (which owns `reader` and guarantees `<= 64 KiB` `Bytes` chunks with zero temporary-borrow issues) raced against `ctx.cancel_token()`:

```rust
impl RpcStream<Bytes> {
    pub fn from_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        reader: R,
        ctx: &Ctx,
    ) -> Self {
        let cancel = ctx.cancel_token().clone();
        let reader_stream = tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024);
        let stream = futures::stream::unfold(
            (reader_stream, cancel, false),
            |(mut rs, cancel, done)| async move {
                if done { return None; }
                let item = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => Err(RpcError::cancelled()),
                    next = futures::stream::StreamExt::next(&mut rs) => match next {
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
- Each active `s2c` stream spawns its own writer pump awaiting chunk credits (clamped/validated against `1..=MAX_WINDOW`) and sending `0x01` binary frames through the connection's byte-budgeted outbound queue (awaiting queue space up to the stall timeout, cancelling `raw_conn.close` on stall).

### Client → Server (`IncomingStream<Bytes>` & `IntoByteStream`)
Never relies on `mpsc::Receiver` drop-as-EOF and never blocks the connection reader:

```rust
struct IncomingState {
    queue: VecDeque<Bytes>,                 // bounded by chunk-count credit (<= MAX_WINDOW)
    terminal: Option<Result<(), RpcError>>, // Some(Ok(())) ONLY on explicit `stream_end`!
}
```
- Connection reader pushes `frame.slice(8..)` into `queue` under brief `std::sync::Mutex` (never `.await`ing!), checking `remaining_rx_chunks > 0`, `1..=65536` byte length, and optional contract `max_bytes`.
- On explicit `stream_end`: sets `terminal = Some(Ok(()))` and notifies consumer; `IncomingStream::next()` drains `queue` first, then yields `None` (clean EOF → `writer.commit()`).
- On `cancel`, `max_bytes` overflow (stream-scoped `PAYLOAD_TOO_LARGE`), credit violation (connection-fatal / child-detach), or connection drop: sets `terminal = Some(Err(rpc_err))` and notifies immediately (before `next()` yields `None`, `Err` preempts queued data so `write_stream` runs `writer.abort().await`).
- Every `ceil(W / 2)` drained chunks (while non-terminal), consumer enqueues `stream_credit` via the connection's outbound queue.
- **`IntoByteStream` client semantics:** Preserves the frozen `tokio::sync::mpsc::Receiver<Bytes>` overload (`backend-authoring-rust.md:616`) with explicit close-means-EOF semantics (dropping all senders yields `None` → wire `stream_end`). For abort-on-abandonment / mid-stream cancellation semantics, callers pass `RpcStream<Bytes>` (which propagates `Err`) or attach `.with_cancel(&token)` on the `CallFuture` (sending `cancel` immediately).

---

## 4. Race-Free `TopicRegistry` (Lock-Serialized Emit, ACK & Revoke)

Uses `std::sync::Mutex<TopicState>` (never held across `.await`). Because non-blocking byte-budgeted `try_enqueue` never awaits, **all `sub_ack`, `sub_event`, and `sub_close` enqueues execute under the `TopicState` lock**, collecting any overflowed `ConnId`s into a local `Vec` and cancelling their `raw_conn.close` token *after* dropping the lock:

1. On `sub_open`:
   - Lock → check `(active + pending)` against per-connection (`256`) and per-child (`64`) caps → insert `PendingSub { conn_id, sub_id, cid, tenant_id, user_id, topic_key, revoked: false, cancelled: false }` into `state.pending` → unlock.
   - Await `authorize_subscribe(topic, ctx)` (must return `Ok(true)`!).
   - Lock → remove `PendingSub` from `state.pending`:
     - If `Err(rpc_err)` → preserve the typed `rpc_err` and enqueue `sub_ack(ok=false, rpc_err)`.
     - Else if `Ok(false)` or `pending.revoked` → enqueue `sub_ack(ok=false, FORBIDDEN)`.
     - Else if `pending.cancelled` or connection closed → drop silently.
     - Else (`Ok(true)`): **enqueue `sub_ack(ok=true)` onto `conn` BEFORE inserting `ActiveSub` into `state.active`** → unlock (disconnecting if overflowed).
2. On `ctx.emit` / `ctx.emit_to`: lock → look up matching `ActiveSub`s (intersected with `tenant_id`) → `try_enqueue` `sub_event` on each connection → unlock → close any overflowed connections.
3. On `revoke_subscriptions(filter)`: lock → mark matching `pending.revoked = true`, drain matching `ActiveSub`s, and `try_enqueue` `sub_close(FORBIDDEN)` to every drained connection **while holding the lock** → unlock → close any overflowed connections. **Guarantee:** zero `sub_event` can ever be enqueued after `revoke_subscriptions` returns!
4. On `sub_close` from client, `detachChild`, or connection disconnect: lock → mark/remove all matching `PendingSub`s and `ActiveSub`s (by `(conn_id, sub_id)` or `cid`) → unlock.

*(Dialog result retention lives in `desktop_common_ipc::host::DialogResultStore`, separate from core `Router`, matching TS semantics 1:1: atomic pre-open reservation bound to opener `viewId`, rollback on open failure, per-opener cap of 32, single atomic terminal transition for `closeView`/OS close/crash, `CONFLICT` on duplicate concurrent wait, and `{ closedBy, result? }` return shape.)*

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
- Maps `Message::Text` → `WireMessage::Text` and `Message::Binary` → `WireMessage::Binary` directly into `router.attach_connection(auth_ctx, raw_conn)`, selecting on `raw_conn.close.cancelled()` in the WS writer task so overflow/revocation closes stalled sockets immediately.
- `desktop_common_ipc_ws::dev::spawn_dev_media_server(root_dir, bind_addr)` binds `127.0.0.1:3001`, generates an ephemeral 32-byte HMAC-SHA256 key, serves verified `206 Partial Content` + `Content-Range` + `nosniff` + `sandbox` CSP responses, and returns a `MediaOrigin` handle (shared with `shell.media_origin()`, exposing `.origin()` and `.sign_url(...)` so `LocalFsStorage::new` accepts both seamlessly).

---

## 6. Shell Mount (`desktop-common-ipc-webview`) & Testing (`desktop-common-ipc::testing`)

- **Shell mount (desktop & mobile, zero TCP):** Native Rust shells (`wry` or direct OS WebView2/WKWebView/Android bindings implementing the per-platform zero-TCP FIFO channels in [`wire-and-transport.md`](./wire-and-transport.md#5-native-webview-transports--isolated-media-zero-tcp-zero-base64)) hand `mount_ipc` a `RawConnection` `(tx, rx, close)` per verified top-level main-frame webview at `shell.app_origin()`, a `ShellViewTracker`, and mount `MediaRouter` on `shell.media_origin()`. All IPC dispatch runs on Tokio; OS dialogs dispatch onto the GUI thread and resolve via `tokio::sync::oneshot` so Tokio workers never block.
- **`MemoryPair` & `TestClient` (`desktop_common_ipc::testing`):**
  - `MemoryPair::new(principal)` stores `Mutex<Option<RawConnection>>` so `p.mount(&router)` and `p.client_transport()` both take `&self` (matching the frozen Rust test!).
  - When `p.mount(&router)` attaches a pair, it registers a per-connection **accepted-frame sequence watermark hook** on `Router`. `router.flush_signals().await` snapshots each mounted pair's current accepted-frame sequence number (`seq`) and awaits until that pair's `TestClient` reader has dispatched through `seq` into its subscription channels (settling immediately on close, ignored frames, or saturated channels without awaiting user code) — guaranteeing `sub.try_recv().unwrap()` succeeds deterministically even under concurrent unrelated traffic!
