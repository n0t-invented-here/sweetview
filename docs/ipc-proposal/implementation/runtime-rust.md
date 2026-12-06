# Rust Runtime Implementation (`desktop-common-ipc`)

First-class Rust backend & shell implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`), delivered immediately after the Bun/TS v0.1 stack using the exact same wire format and golden test vectors.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `host::*`, `TestClient`) live in a single cohesive `desktop-common-ipc` crate with **zero `tokio/full`, zero Axum, zero WebSocket, and zero GUI-shell dependencies**.

---

## 1. Crate Dependency Graph (4 Crates)

```text
desktop-common-ipc-macros       (proc-macro2, syn, quote — emits tokens only, no IR dep)
        │
        ▼
desktop-common-ipc              (serde, serde_json, bytes, hmac, sha2, tokio [rt, macros, sync, io-util, time], tokio-util [io, rt], futures-core, futures-util, async-trait, tracing; includes `ir`, `cli::Exporter`, `host`, `testing`)
        ▲
        ├── desktop-common-ipc-ws       (axum 0.8; uses core `host::MediaRouter` for `dev::spawn_dev_media_server`)
        └── desktop-common-ipc-webview  (direct OS WebView2 / WKWebView / Android bindings + `mount_ipc`, embedding preload.js via `include_str!` and using core `host::MediaRouter` — desktop & mobile; zero TCP, zero Axum)
```

- `desktop-common-ipc` re-exports `async_trait::async_trait` as `ipc::middleware` (and for dyn-compatible app repo traits), exposes `desktop_common_ipc::prelude::*` (`Router`, `RouterBuilder`, `AuthContext`, `Authenticator`, `BoxedService`, `Ctx`, `SessionInfo`, `EndpointId`, `ViewKind`, `Principal`, `Target`, `CallOpts`, `ServiceMiddleware`, `OperationMeta`, `Next`, `Response`, `RpcStream`, `IncomingStream`, `ResourceHandle`, `Int53`, `Int64`, `Nullable`, `EmptyTopic`, `RpcError`, `ErrorCode`, `RpcResult`, `CancellationToken`, `ipc`), and provides `#[doc(hidden)] pub mod __private` re-exporting `serde`, `serde_json`, `bytes`, and `futures` for macro expansions.

---

## 2. Non-Generic `Router` & Cross-Crate `BoxedService` Erasure

To keep `TodosContract::serve(TodosImpl::new(...))` compiling across crate boundaries without orphan-rule violations, `desktop-common-ipc` exposes `#[doc(hidden)] pub mod __private` (shipped in M5 alongside public API types so contract crates compile standalone with zero M6 dependency!):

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
- Supports full server-side **iframe child attenuation** (`attachChild` / `childAttached` / `detachChild`, separate per-child quotas, child-endpoint capability evaluation, `cid`-scoped teardown, and child-isolated protocol errors) identically to TS `Router`.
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
- Dispatch order matches TS 1:1: iframe allowlist & separate child quota → service/version → `ServiceMiddleware` (calls, streams, subscriptions; `PendingSub` storing `(service, signal, cid?)` admitted synchronously on reader admission before middleware!) → `is_capability_enabled(op, &session_info)` (using child endpoint when `cid` is set) → strict `serde_json` decode (`depth <= 64`) + `IpcValidate::validate_and_normalize` → handler → output `IpcValidate` (catching non-finite `f64::NAN`/`INFINITY` via `on_internal_error` before `serde_json::to_value`!).

---

## 3. Bounded-Memory Streaming (`RpcStream`, `IncomingStream` & `IntoByteStream`)

### Server → Client (`RpcStream::from_reader`)
Lean wrapper around `tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024)` (the `s2c` pump owns polling, `ctx.cancel_token()` cancellation, `<= 64 KiB` chunk slicing, `0`-byte drop, optional `max_bytes`, and `router.on_internal_error` sanitization of `RpcError::internal_source(e)` so raw `std::io::Error` OS paths never leak across the wire):

```rust
pub struct RpcStream<T>(Pin<Box<dyn futures_core::Stream<Item = RpcResult<T>> + Send + 'static>>);

impl RpcStream<Bytes> {
    pub fn new<S>(stream: S) -> Self
    where
        S: futures_core::Stream<Item = RpcResult<Bytes>> + Send + 'static,
    {
        Self(Box::pin(stream))
    }

    pub fn from_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        reader: R,
        _ctx: &Ctx,
    ) -> Self {
        use futures_util::StreamExt;
        let rs = tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024)
            .map(|res| res.map_err(RpcError::internal_source));
        Self::new(rs)
    }
}
```
- Each active `s2c` stream spawns its own writer pump selecting on `ctx.cancel_token().cancelled()`, awaiting chunk credits (`STREAM_WINDOW = 4`), and pushing `0x01` binary frames into the connection's single-FIFO outbound writer (atomically checking `queuedBytes + nextFrameBytes <= DATA_HIGH_WATER [2 MiB]` with a progress-based `10 s` stall timeout; writer drains into `raw_conn.tx` cap `2` and cancels `raw_conn.close` on stall).

### Client → Server (`IncomingStream<Bytes>` & `IntoByteStream`)
Implements the exact `Opening -> Streaming -> Committing` state machine from [`wire-and-transport.md`](./wire-and-transport.md#3-complete-c2s--s2c-stream-state-machines-ts--rust-11):

```rust
struct IncomingState {
    queue: VecDeque<Bytes>,                 // bounded by STREAM_WINDOW (<= 4 chunks)
    remaining_rx_chunks: u32,               // 4 (or 0 if eof_pending in Opening)
    terminal: Option<Result<(), RpcError>>, // Some(Ok(())) ONLY on explicit `stream_end`!
    eof_observed: bool,                     // true only once consumer has polled None
}
```
- Handles `stream_end` during `Opening` (`eof_pending = true` → initializes `terminal = Some(Ok(()))` immediately upon entering `Streaming`).
- Connection reader pushes `frame.slice(8..)` into `queue` under brief `std::sync::Mutex` (never `.await`ing!), checking `remaining_rx_chunks > 0`, `1..=65536` byte length, and optional `max_bytes`.
- On explicit `stream_end`: sets `terminal = Some(Ok(()))` and notifies consumer; `IncomingStream::next()` drains `queue` first, then sets `eof_observed = true` and yields `None` (clean EOF → `writer.commit()`). If a handler returns `Ok(...)` while `eof_observed == false`, Router aborts the stream and returns `INTERNAL`.
- On `cancel`, `max_bytes` overflow (`PAYLOAD_TOO_LARGE`), credit violation, or connection drop: sets `router_error`, cancels `ctx.cancel_token()` immediately (unblocking storage I/O!), and while `!eof_observed`, overwrites `terminal = Some(Err(rpc_err))` (even if `Some(Ok(()))` was already set!), clears `queue`, and notifies immediately so `next()` returns `Some(Err(rpc_err))` and `write_stream` runs `writer.abort().await` (with `5 s` abort grace + `router_error` precedence).
- Every `2` drained chunks (while non-terminal), consumer atomically increments `remaining_rx_chunks += 2` and enqueues `stream_credit { id, chunks: 2 }` non-blockingly at the tail of the connection's FIFO outbound queue (within `CTRL_HARD_LIMIT`).
- **`IntoByteStream` client semantics:** Preserves the `tokio::sync::mpsc::Receiver<Bytes>` overload (wrapping `poll_recv` with documented close-means-EOF semantics — note: if a producer task panics and drops `tx`, `Receiver` yields `None`; use `RpcStream<Bytes>` or `.with_cancel(&token)` on `CallFuture` for abort-on-error/panic!). Dropping a polled `CallFuture` sends `cancel` cleanly; cancellation preempts pending source polls.

---

## 4. Lock-Ordered `TopicRegistry` & Core `host/`

Uses `std::sync::Mutex<TopicState>` (never held across `.await`). **Strict global lock hierarchy:** **`TopicState -> Connection.active_ops -> Connection.outbound`** (never inverted on reader `sub_open`/`sub_close`/`retire` — zero ABBA deadlocks!). All `sub_ack`, `sub_event`, and `sub_close` enqueues execute non-blockingly at the tail of `Connection.outbound` (`queuedBytes + nextFrameBytes <= CTRL_HARD_LIMIT [4 MiB]`) **while holding `TopicState`**; any connection exceeding `CTRL_HARD_LIMIT` is marked `closing = true` under the lock, collected into a local `Vec`, and closed (`raw_conn.close.cancel()`) *after* dropping all locks:

1. **Admission (`sub_open` on reader, BEFORE awaiting `ServiceMiddleware` or `authorize_subscribe`):**
   - Lock → check `(active + pending)` against top-level (`256`) or separate child (`64`) cap → insert `PendingSub { conn_id, sub_id, service, signal, cid: Option<String>, tenant_id: Option<String>, user_id: Option<String>, topic_key: None, cancel: CancellationToken, revoked: false, cancelled: false }` into `state.pending` → unlock.
   - Run `ServiceMiddleware`, capability check, and strict topic validation (racing `pending.cancel`); on early failure pass `Err(rpc_err)` straight to Commit; otherwise compute canonical normalized wire `topic_key`, attach under lock, then await `authorize_subscribe(topic, ctx)`.
2. **Commit (exact 5-branch order, identical to TS):**
   - Lock → remove `PendingSub` from `state.pending` (if already absent, return):
     1. If `pending.cancelled || conn.is_closing()` → retire `sub_id`, drop silently.
     2. Else if `pending.revoked` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     3. Else if `Err(rpc_err)` → retire `sub_id`, enqueue `sub_ack(ok=false, rpc_err)`.
     4. Else if `Ok(false)` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     5. Else (`Ok(true)`): enqueue `sub_ack(ok=true)` onto `conn` **BEFORE** inserting `ActiveSub` into `state.active` (overflow → mark `conn.closing = true`, retire `sub_id`, do NOT insert, close after unlock).
3. **Emit (`ctx.emit` / `ctx.emit_to`):** Lock → intersect target with `ctx.auth.tenant_id` (if explicit `target.tenant_id` differs from `ctx.auth.tenant_id`, deliver to nobody!) → look up matching `ActiveSub`s → `try_enqueue` `sub_event` on each non-closing connection → unlock → close any newly overflowed connections.
4. **Revocation (`revoke_subscriptions` vs `revoke_sessions`):**
   - `revoke_subscriptions(filter)`: lock → mark matching `pending.revoked = true` and cancel `pending.cancel` (for `topic_key == None` during middleware, match `(service, signal, tenant_id, user_id)` so unrelated signals are never rejected!), drain matching `ActiveSub`s, retire their `sub_id`s, and `try_enqueue` `sub_close(FORBIDDEN)` **while holding the lock** → unlock → close any newly overflowed connections. **Guarantee:** zero `sub_event` can ever be enqueued after `revoke_subscriptions` returns!
   - `revoke_sessions(filter, reason)` *(matches all tenants for `user_id` when `tenant_id` is `None`)*: lock → bump `revoke_epoch[user_id]` (fencing in-flight `authenticate()`), mark matching connections `closing = true`, cancel & drain all their `PendingSub` and `ActiveSub` entries silently, enqueue `ctrl { op: 'sessionRevoked', reason }`, unlock → flush briefly (`<= 250 ms`) and close.
5. **Retirement (`sub_close`, `detachChild`, or disconnect):** Lock → cancel `pending.cancel`, mark/remove matching `PendingSub`s and `ActiveSub`s (by `(conn_id, sub_id)` or `cid`) and retire `sub_id`s → unlock.

- **Core `desktop_common_ipc::host` module:** Houses `DialogResultStore` (`(tenant_id, user_id, opener_view_id)` scoping, rollback on open failure, 32-slot cap, 5 min post-close TTL + 30 s post-reply retry grace, `CONFLICT` on concurrent wait), `DeepLinkQueue` (keyed by `view_id`, max 64, single in-flight), `ShellViewTracker` trait + `FakeShellViewTracker`, `MediaRouter` + `MediaOrigin`, and `create_boxed_host_service(...)`!

---

## 5. Axum 0.8 WebSocket Adapter & Dev Media (`desktop-common-ipc-ws`)

```rust
// Inside crate `desktop_common_ipc_ws` (`pub mod axum`; uses `::axum::` to avoid shadowing)
pub mod axum {
    use super::*;

    pub fn ws_route(router: Router) -> WsRouteBuilder { WsRouteBuilder { router } }

    impl WsRouteBuilder {
        /// Validates non-empty explicit allowlist at startup via `assert!`; generic over Axum router state `S`.
        /// Checks `Origin` BEFORE extracting `WebSocketUpgrade` so disallowed origins always return HTTP 403!
        pub fn allowed_origins<S, I, O>(self, origins: I) -> ::axum::routing::MethodRouter<S>
        where
            S: Clone + Send + Sync + 'static,
            I: IntoIterator<Item = O>,
            O: Into<String>,
        {
            let allowlist: Arc<HashSet<String>> = Arc::new(origins.into_iter().map(Into::into).collect());
            assert!(!allowlist.is_empty() && !allowlist.contains("*"), "allowed_origins must be explicit and non-empty");
            ::axum::routing::get(move |headers: ::axum::http::HeaderMap, ws: Option<::axum::extract::ws::WebSocketUpgrade>| async move {
                if !is_allowed_origin(&headers, &allowlist) {
                    return ::axum::response::IntoResponse::into_response(::axum::http::StatusCode::FORBIDDEN);
                }
                let Some(ws) = ws else {
                    return ::axum::response::IntoResponse::into_response(::axum::http::StatusCode::UPGRADE_REQUIRED);
                };
                handle_ws_upgrade(self.router.clone(), headers, ws.max_message_size(MAX_FRAME_BYTES)).await
            })
        }
    }
}
```
- Supports HTTP/1.1 WebSocket upgrades (Axum 0.8 default), converts `Utf8Bytes` cleanly between `Message::Text` and `WireMessage::Text` (`Message::Binary` ↔ `WireMessage::Binary`), enforces `max_message_size(MAX_FRAME_BYTES)`, sends RFC 6455 `Ping` every `30 s` (`15 s` pong timeout; progress-based stall timer resets on completed socket flush), and selects on `raw_conn.close.cancelled()` in the WS writer task so overflow/revocation closes stalled sockets immediately.
- `desktop_common_ipc_ws::dev::spawn_dev_media_server(root_dir, bind_addr)` serves core `desktop_common_ipc::host::MediaRouter` on `127.0.0.1:3001` and returns a `MediaOrigin` handle (shared with `shell.media_origin()`, exposing `.origin()`, `.sign_url(...)`, and `.register_file(...)`).

---

## 6. Shell Mount (`desktop-common-ipc-webview`) & Testing (`desktop-common-ipc::testing`)

- **Shell mount (desktop & mobile, zero TCP):** Implements direct OS webview adapters — **Windows WebView2 (`webview2-com`)**, **macOS/iOS WKWebView (`objc2-web-kit`)**, and **Android WebView (JNI / `WebViewCompat`)** — directly matching the per-platform FIFO binary protocols in [`wire-and-transport.md`](./wire-and-transport.md#5-native-webview-transports--core-mediarouter-zero-tcp-zero-base64) and embedding the built preload script via `include_str!`. Native GUI callbacks never block on `raw_conn.rx` (handing inbound messages into a `4 MiB` async ingress buffer drained into `Router`). Hands `mount_ipc` a `RawConnection` `(tx, rx, close)` per verified `(docGen, connGen)` main-frame webview at `shell.app_origin()`, installs `ShellViewTracker`, and mounts core `MediaRouter` on `shell.media_origin()`. OS dialogs dispatch onto the GUI thread and resolve via `tokio::sync::oneshot` so Tokio workers never block.
- **`MemoryPair` & `TestClient` (`desktop_common_ipc::testing`):**
  - `MemoryPair::new(principal)` stores `Mutex<Option<RawConnection>>` (no `10 s` handshake timeout) so `p.mount(&router)` and `p.client_transport()` both take `&self`.
  - When `p.mount(&router)` attaches a pair, it registers a per-connection **signal-frame watermark hook** (`sub_ack`/`sub_event`/`sub_close` — never stalled by unrelated RPC traffic!) and retains any overflow/close delivery failure through the next flush call. **`router.flush_signals().await` returns `()`** (matching `backend-authoring-rust.md:593`!) and **panics loudly** if any mounted pair closed or overflowed (or saturated its test subscription channel) before delivering up through its signal watermark — guaranteeing `sub.try_recv().unwrap()` is 100% deterministic!
