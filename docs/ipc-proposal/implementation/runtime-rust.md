# Rust Runtime Implementation (`desktop-common-ipc`)

First-class Rust backend & shell implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`), delivered immediately after the Bun/TS v0.1 stack using the exact same wire format and golden test vectors.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `TestClient`) live in `desktop-common-ipc` with **zero Axum, WebSocket, or GUI-shell dependencies**.

---

## 1. Crate Dependency Graph (4 Crates — Zero Separate `-ir` Crate)

```text
desktop-common-ipc-macros       (proc-macro2, syn, quote — emits tokens only, no IR dep)
        │
        ▼
desktop-common-ipc              (serde, serde_json, bytes, tokio, futures, async-trait, tokio-util, tracing; includes `ir` + `cli::Exporter` + `testing`)
        ▲
        ├── desktop-common-ipc-ws       (::axum 0.8, hmac, sha2, dev::spawn_dev_media_server)
        └── desktop-common-ipc-webview  (wry / OS native webview binary adapters + mount_ipc — zero TCP, zero Axum)
```

- `desktop-common-ipc` re-exports `async_trait::async_trait` for `#[ipc::middleware]` and dyn-compatible app repo traits (zero custom middleware proc macro needed).

---

## 2. Non-Generic `Router` & Cross-Crate `BoxedService` Erasure

To keep `TodosContract::serve(TodosImpl::new(...))` compiling across crate boundaries without orphan-rule violations, `desktop-common-ipc` exposes one hidden macro support module `#[doc(hidden)] pub mod __private`:

```rust
// Inside desktop-common-ipc::__private (public for macro expansion, hidden from user docs)
pub trait ErasedService: Send + Sync + 'static {
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool;
    fn call<'a>(&'a self, method: &'a str, input: JsonOrBin, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<JsonOrBin>>;
    fn open_s2c_stream<'a>(&'a self, method: &'a str, input: JsonOrBin, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<RpcStream<Bytes>>>;
    fn handle_c2s_stream<'a>(&'a self, method: &'a str, input: JsonOrBin, chunks: IncomingStream<Bytes>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<JsonOrBin>>;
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

- Generated `<Service>Contract::serve<T: TodosService>(svc: T) -> BoxedService` implements `__private::ErasedService` on a local wrapper struct `struct Adapter<T>(Arc<T>)` (boxing RPITIT futures cleanly inside the adapter) and calls `BoxedService::__new(...)`.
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
- Dispatch order matches TS 1:1: iframe allowlist → service/version → `ServiceMiddleware` (calls, streams, subscriptions) → `is_capability_enabled` → strict `serde_json` decode + `IpcValidate::validate_and_normalize` → handler.

---

## 3. Zero-Copy Streaming (`RpcStream` & Separate-Terminal `IncomingStream`)

### Server → Client (`RpcStream::from_reader`)
Uses `.take(64 * 1024)` explicitly so `read_buf` never exceeds the `64 KiB` chunk cap even if `BytesMut` over-allocates capacity:

```rust
impl RpcStream<Bytes> {
    pub fn from_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        reader: R,
        ctx: &Ctx,
    ) -> Self {
        let cancel = ctx.cancel_token().clone();
        let stream = futures::stream::unfold(
            (reader, BytesMut::with_capacity(64 * 1024), cancel, false),
            |(mut reader, mut buf, cancel, done)| async move {
                if done { return None; }
                if buf.capacity() < 64 * 1024 { buf.reserve(64 * 1024); }
                let item = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => Err(RpcError::cancelled()),
                    res = tokio::io::AsyncReadExt::read_buf(&mut (&mut reader).take(64 * 1024), &mut buf) => match res {
                        Ok(0) => return None,
                        Ok(_) => Ok(buf.split().freeze()),
                        Err(e) => Err(RpcError::from_internal(e)),
                    },
                };
                let is_err = item.is_err();
                Some((item, (reader, buf, cancel, is_err)))
            },
        );
        Self::new(stream)
    }
}
```
- Each active `s2c` stream spawns its own writer pump awaiting chunk credits and sending `0x01` binary frames (`try_send` overflow closes the slow connection).

### Client → Server (`IncomingStream<Bytes>`)
Never relies on `mpsc::Receiver` drop-as-EOF and never blocks the connection reader:

```rust
struct IncomingState {
    queue: VecDeque<Bytes>,                 // bounded by chunk-count credit (<= 16 chunks)
    terminal: Option<Result<(), RpcError>>, // Some(Ok(())) ONLY on explicit `stream_end`!
}
```
- Connection reader pushes `frame.slice(8..)` into `queue` under brief `std::sync::Mutex` (never `.await`ing!), checking `remaining_rx_chunks > 0`, `1..=65536` byte length, and optional contract `max_bytes`.
- On explicit `stream_end`: sets `terminal = Some(Ok(()))` and notifies consumer; `IncomingStream::next()` drains `queue` first, then yields `None` (clean EOF → `writer.commit()`).
- On `cancel`, `max_bytes` overflow, credit violation, or connection drop: sets `terminal = Some(Err(rpc_err))` and notifies immediately (even if `queue` is non-empty, `next()` returns `Some(Err(rpc_err))` so `write_stream` runs `writer.abort().await`!).
- Every 2 drained chunks, consumer enqueues `stream_credit { id, chunks: 2 }` via non-blocking `try_send`.

---

## 4. Race-Free `TopicRegistry` & Atomic `SUB_ACK` Ordering

Uses `std::sync::Mutex<TopicState>` (never held across `.await`):

1. On `sub_open`:
   - Lock → insert `PendingSub { conn_id, sub_id, tenant_id, user_id, topic_key, revoked: false, cancelled: false }` into `state.pending` → unlock.
   - Await `authorize_subscribe(topic, ctx)` (must return `Ok(true)`!).
   - Lock → remove `PendingSub` from `state.pending`:
     - If `auth_res != Ok(true)` or `pending.revoked` or `pending.cancelled` or connection closed → unlock & send `sub_ack(ok=false, FORBIDDEN)` (unless `cancelled`).
     - Otherwise: **enqueue `sub_ack(ok=true)` onto `conn.tx` (`try_send`; overflow closes conn) BEFORE inserting `ActiveSub` into `state.active`** → unlock! That guarantees no concurrent `ctx.emit` or `revoke_subscriptions` can ever enqueue ahead of `sub_ack`.
2. On `sub_close` from client: lock → mark any matching `pending.cancelled = true` and remove from `active` → unlock.
3. On `revoke_subscriptions(filter)`: lock → mark matching `pending.revoked = true`, drain matching `ActiveSub`s → unlock → enqueue `sub_close(FORBIDDEN)` to each drained connection (`try_send` overflow closes that slow connection so revocations are never dropped!).

*(Dialog result retention lives in `desktop_common_ipc::host::DialogResultStore`, separate from core `Router`, with pre-open slot allocation, per-opener cap of 32, and synthetic terminal results on OS close/crash.)*

---

## 5. Axum 0.8 WebSocket Adapter & Dev Media (`desktop-common-ipc-ws`)

```rust
// Inside crate `desktop_common_ipc_ws` (use `::axum::` to avoid shadowing `pub mod axum`)
pub fn ws_route(router: Router) -> WsRouteBuilder { WsRouteBuilder { router } }

impl WsRouteBuilder {
    /// Enforces non-empty explicit allowlist at compile time; generic over Axum router state `S`.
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
- Maps `Message::Text` → `WireMessage::Text` and `Message::Binary` → `WireMessage::Binary` directly into `router.attach_connection(auth_ctx, raw_conn)`.
- `desktop_common_ipc_ws::dev::spawn_dev_media_server(root_dir, bind_addr)` binds `127.0.0.1:3001`, generates an ephemeral 32-byte HMAC-SHA256 key, serves verified `Range` (`206`) responses with `nosniff`, and returns a `DevMediaServer` handle (`origin()` + `sign_url(...)`).

---

## 6. Shell Mount (`desktop-common-ipc-webview`) & Testing (`desktop-common-ipc::testing`)

- **Shell mount (zero duplicate SPI):** Native Rust shells (`wry` or direct OS WebView2/WKWebView/Android bindings implementing the per-platform zero-TCP channels in [`wire-and-transport.md`](./wire-and-transport.md#5-native-webview-transports--isolated-media-zero-tcp-zero-base64)) hand `mount_ipc` a `RawConnection` `(tx, rx)` pair per verified top-level main-frame webview at `shell.app_origin()` plus a `ShellViewTracker`. All IPC dispatch runs on Tokio; OS dialogs dispatch onto the GUI thread and resolve via `tokio::sync::oneshot` so Tokio workers never block.
- **`MemoryPair` & `TestClient` (`desktop_common_ipc::testing`):**
  - `MemoryPair::new(principal)` stores `Mutex<Option<RawConnection>>` so `p.mount(&router)` and `p.client_transport()` both take `&self` (matching the frozen Rust test!).
  - `MemoryPair` tracks an atomic `in_flight_frames` counter incremented on server enqueue and decremented only after `TestClient`'s reader dispatches the frame into the subscription channel — so `router.flush_signals().await` guarantees `sub.try_recv().unwrap()` succeeds deterministically!
