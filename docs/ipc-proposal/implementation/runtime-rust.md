# Rust Runtime Implementation

Implementation design for `desktop-common-ipc`, `desktop-common-ipc-ws`, and `desktop-common-ipc-webview`.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `TestClient`) live in `desktop-common-ipc` with **zero Axum, WebSocket, or GUI-shell dependencies**.

---

## 1. Crate Dependency Graph

```text
desktop-common-ipc-ir        (no async, serde only — SchemaNode, ServiceDescriptor)
        ▲
        ├── desktop-common-ipc-macros   (proc-macro2, syn, quote)
        │
        └── desktop-common-ipc          (tokio, bytes, ciborium, futures, tracing, tokio-util)
                ▲
                ├── desktop-common-ipc-ws       (axum 0.8, hmac, sha2, dev media server)
                └── desktop-common-ipc-webview  (shell mount SPI, zero TCP, zero Axum)
```

---

## 2. Non-Generic `Router` & `BoxedService`

### Type-Erased Service Registration (Orphan-Rule Sound)
Every `#[ipc::service]` macro generates `<Service>Contract::serve(impl_: T) -> BoxedService`:

```rust
pub struct BoxedService {
    pub(crate) name: &'static str,
    pub(crate) version: u32,
    pub(crate) optional_service: bool,
    pub(crate) ops: &'static [OpDescriptor],
    pub(crate) handler: Arc<dyn ErasedService>,
}

pub(crate) trait ErasedService: Send + Sync + 'static {
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool;
    fn call<'a>(&'a self, method: &'a str, input: Bytes, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<Bytes>>;
    fn open_s2c_stream<'a>(&'a self, method: &'a str, input: Bytes, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<RpcStream<Bytes>>>;
    fn handle_c2s_stream<'a>(&'a self, method: &'a str, input: Bytes, chunks: IncomingStream<Bytes>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<Bytes>>;
    fn authorize_subscribe<'a>(&'a self, signal: &'a str, topic: Bytes, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<bool>>;
}
```

- `Router::builder().register(service: BoxedService)` checks duplicate service names immediately and panics/fails fast at `build()` on collision.
- `Router` itself is a cheap `Clone` wrapper around `Arc<RouterInner>` (non-generic, zero `AppContract` parameter!).
- `RouterInner` holds:
  - `services: HashMap<String, BoxedService>`
  - `authenticator: Authenticator`
  - `middleware: Vec<Arc<dyn ServiceMiddleware>>`
  - `on_internal_error: Arc<dyn Fn(&RpcError, &OperationMeta, &Ctx) -> RpcError + Send + Sync>`
  - `connections: RwLock<HashMap<ConnId, ConnHandle>>`
  - `topics: TopicRegistry`
  - `view_tracker: RwLock<Option<Arc<dyn ShellViewTracker>>>` (installed by `shell.mount_ipc`)
  - `broker: Option<BoxedBroker>` (optional multi-replica hook)

### Dispatch Pipeline & `ServiceMiddleware`
```rust
#[async_trait] // or #[ipc::middleware] desugaring
pub trait ServiceMiddleware: Send + Sync + 'static {
    async fn handle(&self, meta: &OperationMeta, ctx: &Ctx, next: Next<'_>) -> RpcResult<Response>;
}
```
- `Response` is an opaque library type (never exposes raw `WireValue` internals to app middleware!).
- Dispatch order matches Bun 1:1:
  1. Attached iframe `child_allowlist` check (`FORBIDDEN`)
  2. Service lookup & `version` match (`NOT_FOUND` / `VERSION_MISMATCH`)
  3. `ServiceMiddleware` chain (runs for calls, streams, and subscriptions → `UNAUTHENTICATED`)
  4. Capability check (`is_capability_enabled` → `CAPABILITY_UNAVAILABLE`)
  5. CBOR strict decode + `IpcValidate::validate_and_normalize` (`INVALID_INPUT`)
  6. Handler execution with `CancellationToken` wired to `CANCEL` + disconnect

### `Ctx`, `AuthContext` & Auth Ergonomics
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
```
- `ctx.emit::<S>(&topic, &payload)` scopes automatically to `ctx.auth().tenant_id`.
- `ctx.emit_to::<S>(target, &topic, &payload)` intersects `target` with `ctx.auth().tenant_id`.
- `ctx.revoke_subscriptions::<S>(&topic, user_id)` delegates to `TopicRegistry::revoke` using `ctx.auth().tenant_id`.

---

## 3. Zero-Copy Streaming (`RpcStream` & `IncomingStream`)

### Server → Client (`RpcStream::from_reader`)
```rust
impl RpcStream<Bytes> {
    pub fn from_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        mut reader: R,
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
                    res = tokio::io::AsyncReadExt::read_buf(&mut reader, &mut buf) => match res {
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
- Zero proc-macro `yield`-inside-`select!` issues; uses `futures::stream::unfold` with `BytesMut::split().freeze()` (zero-copy `Bytes` refcounted chunks).
- Connection writer task pulls chunks from `RpcStream` strictly within `remaining_credit`, slices any oversized chunk to `<= 64 KiB`, and sends `STREAM_END (flags=0)` only when the stream yields `None`.

### Client → Server (`IncomingStream<Bytes>`)
- Backed by a bounded `tokio::sync::mpsc::Receiver<RpcResult<Bytes>>` paired with an atomic byte-credit replenisher (`128 KiB` watermark → sends `STREAM_CREDIT`).
- Connection reader task feeds `Ok(frame.slice(8..))` on `STREAM_CHUNK` (zero copy!), enforcing optional contract `maxBytes` BEFORE pushing to the channel.
- **EOF-only termination:** Channel closes cleanly (`None`) **only** when `STREAM_END (flags=0)` arrives. On `CANCEL`, `STREAM_END (flags=1)`, `maxBytes` overflow, or connection drop, the reader pushes `Err(RpcError::cancelled() | disconnected() | payload_too_large())` and closes — guaranteeing `write_stream` aborts staged storage and never commits truncated uploads.

---

## 4. Topic Registry & Race-Free Subscription Revocation

Identical algorithm to the TS router using `std::sync::Mutex<TopicState>` (never held across `.await` points; O(in-flight) memory, zero unbounded maps):

1. Canonical CBOR bytes of `(service, signal, canonical_topic)` form `TopicKey(Vec<u8>)`, partitioned in `active` by `(tenant_id, TopicKey)`.
2. On `SUB_OPEN`:
   - Lock briefly → insert `PendingSub { id, tenant_id, user_id, topic_key, revoked: false }` into `state.pending` → unlock.
   - Await `authorize_subscribe(topic, ctx)`.
   - Lock briefly → remove `PendingSub` from `state.pending`; if `pending.revoked` or connection closed → unlock & reply `SUB_ACK(FORBIDDEN)`. Otherwise insert `SubEntry` into `state.active` → unlock & reply `SUB_ACK(ok)`.
3. On `revoke_subscriptions(filter)`:
   - Lock briefly → mark `p.revoked = true` on matching `state.pending` entries + drain all matching `SubEntry` items from `state.active` into a local `Vec` → unlock.
   - Send `SUB_CLOSE(FORBIDDEN)` to each drained subscriber's `mpsc::Sender<Bytes>` (non-blocking / bounded timeout).
   - Broadcast revocation to `broker` if configured.
4. **Dialog terminal-result retention:** `pending_dialogs` retains each dialog's `close_view` result strictly for its authorized `opener_view_id` until `await_view_closed` reads it or the opener disconnects (preventing lost-wakeup races and unbounded retention).

---

## 5. WebSocket Adapter & Dev Media (`desktop-common-ipc-ws`)

### Axum 0.8 Integration (`desktop_common_ipc_ws::axum`)
```rust
pub struct WsRouteBuilder {
    router: Router,
}

pub fn ws_route(router: Router) -> WsRouteBuilder {
    WsRouteBuilder { router }
}

impl WsRouteBuilder {
    /// Enforces default-deny origins at compile time and finalizes into an Axum `MethodRouter`.
    pub fn allowed_origins<I, S>(self, origins: I) -> axum::routing::MethodRouter
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let allowlist: Arc<HashSet<String>> = Arc::new(origins.into_iter().map(Into::into).collect());
        assert!(!allowlist.is_empty() && !allowlist.contains("*"), "allowed_origins must be explicit and non-empty");
        axum::routing::get(move |headers: HeaderMap, ws: WebSocketUpgrade| {
            handle_ws_upgrade(self.router.clone(), allowlist.clone(), headers, ws)
        })
    }
}
```
- Because `allowed_origins(...)` returns a concrete `axum::routing::MethodRouter`, `.route("/_ipc", ws_route(ipc_router).allowed_origins([...]))` compiles directly on Axum 0.8 AND makes omitting `allowed_origins` a compile error!
- Rejects non-allowlisted `Origin` with `StatusCode::FORBIDDEN` before upgrade.
- Bridges `axum::extract::ws::Message::Binary(bytes)` directly into `router.attach_connection(auth_ctx, conn)` (closes with `1003` on text frames).

### Dev Media Server (`desktop_common_ipc_ws::dev`)
- `spawn_dev_media_server(root_dir, bind_addr)` binds loopback (`127.0.0.1:3001`), generates a random 32-byte HMAC-SHA256 key, spawns an Axum task serving verified `Range` (`206 Partial Content`) responses with `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox`, and returns a `DevMediaServer` handle (`impl MediaUrlSigner`, exposing `.origin()` and `.sign_url(...)`).

---

## 6. Native Shell Binding (`desktop-common-ipc-webview`)

Zero TCP ports, zero Axum dependency, strict GUI-thread hygiene:

```rust
pub trait NativeWebviewBridge: Send + Sync + 'static {
    fn view_id(&self) -> &str;
    fn endpoint_id(&self) -> EndpointId;
    fn send_frame(&self, frame: Bytes) -> Result<(), TransportError>;
    fn set_frame_handler(&self, cb: Box<dyn Fn(Bytes) + Send + Sync>);
    fn set_close_handler(&self, cb: Box<dyn Fn() + Send + Sync>);
}
```

- **`mount_ipc(shell, router)`:**
  - Registers the shell's `ShellViewTracker` on `router` so `Target::window` knows every tracked top-level view (loading, disconnected, crashed, or live).
  - Whenever the shell creates a top-level webview for `shell.app_origin()`, `mount_ipc` creates a bounded `(tx, rx)` channel pair, wires `NativeWebviewBridge` into `router.attach_connection(...)` (running on the Tokio runtime, **never blocking the OS GUI thread!**), and automatically forwards:
    - `CONTROL{ op: 'ready' }` → `shell.mark_view_ready(ep.view_id, ep.doc_id)`
    - `CONTROL{ op: 'bootFatal' }` → `shell.show_boot_fatal(ep.view_id, err)`
    - `shell.on_deep_link(raw)` → `router.enqueue_deep_link(Target::view("local", primary_view), shell.normalize_deep_link(raw))`
- **GUI-thread non-blocking rule:** Native dialogs (`shell.dialogs().pick_file(...)`) dispatch onto the OS GUI thread via `shell.run_on_main_thread(...)` and return a `tokio::sync::oneshot::Receiver` so Tokio worker threads never block!

---

## 7. Rust Testing Utilities (`desktop_common_ipc::testing`)

- **`MemoryPair::new(principal)`:** Creates two cross-wired bounded `mpsc::channel::<Bytes>(64)` pairs so `TestClient` ↔ `Router` executes the full binary frame + CBOR + validation + cancellation + credit-backpressure pipeline in memory (<1 ms per test, zero sockets).
- **`TestClient::new(transport)`:** Non-generic; `client.service::<TodosClient>()` returns an `Arc`-backed `TodosClient` (`Clone + Send + Sync + 'static`), and every call/stream returns a `CallFuture` supporting `.with_cancel(&token)` and `.with_timeout(dur)` uniformly.
- **`router.flush_signals().await`:** Yields until all currently enqueued signal frames have been pushed into connected `MemoryPair` receivers.
