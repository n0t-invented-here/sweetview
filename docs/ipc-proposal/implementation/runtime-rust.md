# Rust Runtime Implementation (`desktop-common-ipc`)

First-class Rust backend & shell implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`), delivered immediately after the Bun/TS v0.1 stack using the exact same wire format and golden test vectors.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `host::*`, `TestClient`) live in a single cohesive `desktop-common-ipc` crate with **zero `tokio/full`, zero Axum, zero WebSocket, and zero GUI-shell dependencies**.

---

## 1. Crate Dependency Graph (4 Crates)

```text
desktop-common-ipc-macros       (proc-macro2, syn, quote — emits tokens only, no IR dep)
        │
        ▼
desktop-common-ipc              (serde, serde_json, bytes, cap-std, hmac, sha2, tokio [rt, macros, sync, io-util, time, fs], tokio-util [io], futures-core, futures-util, async-trait, tracing; includes `ir`, `cli::Exporter`, `host`, `testing`)
        ▲
        ├── desktop-common-ipc-ws       (axum = { version = "0.8", features = ["ws"] }; uses core `host::MediaRouter` for `dev::spawn_dev_media_server`)
        └── desktop-common-ipc-webview  (direct OS WebView2 / WKWebView / Android bindings + `ShellAdapter` / `mount_ipc`, embedding preload.js via `include_str!` and using core `host::MediaRouter` — desktop & mobile; zero TCP, zero Axum)
```

- `desktop-common-ipc` re-exports `async_trait::async_trait` as `ipc::middleware` (and for dyn-compatible app repo traits), exposes `desktop_common_ipc::prelude::*` (`Router`, `RouterBuilder`, `AuthContext`, `Authenticator`, `BoxedService`, `Ctx`, `SessionInfo`, `EndpointId`, `ViewKind`, `Principal`, `Target`, `CallOpts`, `SessionFilter`, `SubscriptionFilter`, `ServiceMiddleware`, `OperationMeta`, `Next`, `Response`, `RpcStream`, `IncomingStream`, `ResourceHandle`, `Int53`, `Int64`, `Nullable`, `EmptyTopic`, `RpcError`, `ErrorCode`, `RpcResult`, `CancellationToken`, `ipc`), and provides `#[doc(hidden)] pub mod __private` re-exporting `serde`, `serde_json`, `bytes`, `futures_core`, and `futures_util` for macro expansions.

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
    fn try_canonicalize_topic(&self, signal: &str, raw_topic: &serde_json::Value) -> Option<String>;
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
- Exposes out-of-handler `router.emit_to::<S>(&topic, &payload, target)` for host/shell signal producers (such as `host::FilesDroppedSignal`), plus `router.revoke_subscriptions(SubscriptionFilter)` and `router.revoke_sessions(SessionFilter, reason)` using global monotonic `revoke_seq` + `30 s` `recent_revocations` ring to fence concurrent `authenticate()` calls.
- Supports full server-side **iframe child attenuation** (`attachChild` / `childAttached` / `detachChild`, separate per-child quotas, child-endpoint capability evaluation, `cid`-scoped teardown, and child-isolated protocol errors) identically to TS `Router`.
- Handler panics inside spawned tasks are caught (`AssertUnwindSafe` / `JoinError::is_panic`) and converted via `on_internal_error` into sanitized `RpcError::internal(...)`.

### `AuthContext`, `Principal`, `SessionInfo`, `Filters` & `ServiceMiddleware`
```rust
pub struct AuthContext { origin: String, cookies: CookieMap, hello_auth: Option<AuthMap> }
impl AuthContext {
    pub fn origin(&self) -> &str { &self.origin }
    pub fn cookies(&self) -> &CookieMap { &self.cookies }
    pub fn hello_auth(&self) -> Option<&AuthMap> { self.hello_auth.as_ref() }
}

pub struct SessionInfo { pub auth: Principal, pub endpoint: EndpointId }

pub struct SessionFilter { pub tenant_id: Option<String>, pub user_id: String }
pub struct SubscriptionFilter {
    pub tenant_id: Option<String>, pub user_id: Option<String>,
    pub service: Option<&'static str>, pub signal: Option<&'static str>, pub topic_key: Option<String>,
} // constructors: SubscriptionFilter::for_signal::<S>(&topic).tenant(t).user(u)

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
- Dispatch order matches TS 1:1: iframe allowlist & separate child quota → service/version → `ServiceMiddleware` (calls, streams, subscriptions; `PendingSub` with opportunistic `try_canonicalize_topic` admitted synchronously on reader admission before middleware) → `is_capability_enabled(op, &session_info)` (using child endpoint when `cid` is set) → strict `serde_json` decode (`depth <= 64`, safe integral float normalization) + `IpcValidate::validate_and_normalize` → handler → output `IpcValidate` (catching non-finite `f64::NAN`/`INFINITY` via `on_internal_error` before `serde_json::to_value`).

---

## 3. Bounded-Memory Streaming (`RpcStream`, `IncomingStream` & `IntoByteStream`)

### Server → Client (`RpcStream::from_reader`)
Lean wrapper around `tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024)` that stops immediately if `ctx.cancel_token()` cancels (so standalone stream unit tests respect `ctx` too; the `s2c` pump also selects on `ctx.cancel_token()`, slices `<= 64 KiB` chunks, drops `0`-byte slices, enforces optional `max_bytes`, and sanitizes `RpcError::internal_source(e)` via `router.on_internal_error` so raw `std::io::Error` OS paths never leak across the wire):

```rust
pub struct RpcStream<T>(Pin<Box<dyn futures_core::Stream<Item = RpcResult<T>> + Send + 'static>>);

impl RpcStream<Bytes> {
    pub fn new<S>(stream: S) -> Self
    where
        S: futures_core::Stream<Item = RpcResult<Bytes>> + Send + 'static,
    {
        Self(Box::pin(stream))
    }

    pub fn from_reader<R: tokio::io::AsyncRead + Send + 'static>(
        reader: R,
        ctx: &Ctx,
    ) -> Self {
        use std::future::Future;
        use std::task::Poll;
        use futures_core::Stream;
        let mut cancelled = Box::pin(ctx.cancel_token().clone().cancelled_owned());
        let mut rs = Box::pin(tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024));
        let mut done = false;
        Self::new(futures_util::stream::poll_fn(move |cx| {
            if done {
                return Poll::Ready(None);
            }
            if cancelled.as_mut().poll(cx).is_ready() {
                done = true;
                return Poll::Ready(Some(Err(RpcError::cancelled())));
            }
            match rs.as_mut().poll_next(cx) {
                Poll::Ready(Some(Ok(bytes))) => Poll::Ready(Some(Ok(bytes))),
                Poll::Ready(Some(Err(e))) => {
                    done = true;
                    Poll::Ready(Some(Err(RpcError::internal_source(e))))
                }
                Poll::Ready(None) => {
                    done = true;
                    Poll::Ready(None)
                }
                Poll::Pending => Poll::Pending,
            }
        }))
    }
}
```
- Each active `s2c` stream spawns its own writer pump selecting on `ctx.cancel_token().cancelled()`, awaiting chunk credits (`STREAM_WINDOW = 4`), rechecking operation/connection state atomically inside the Outbound Writer critical section after every wait, and pushing `0x01` binary frames (`queuedBytes + nextFrameBytes <= DATA_HIGH_WATER [2 MiB]`; writer drains into `raw_conn.tx` cap `2` with `30 s` byte-progress stall deadline cancelling `raw_conn.close`).

### Client → Server (`IncomingStream<Bytes>` & `IntoByteStream`)
Implements the exact `Opening -> Streaming -> Committing` state machine from [`wire-and-transport.md`](./wire-and-transport.md#3-complete-c2s--s2c-stream-state-machines-ts--rust-11):

```rust
struct IncomingState {
    queue: VecDeque<Bytes>,                 // bounded by STREAM_WINDOW (<= 4 chunks)
    remaining_rx_chunks: u32,               // 4 (or 0 if eof_pending in Opening)
    terminal: Option<Result<(), RpcError>>, // Some(Ok(())) ONLY on explicit `stream_end`!
    eof_observed: bool,                     // true only once consumer has polled None (`Committing`)
    waker: Option<std::task::Waker>,        // wakes Stream::poll_next; IncomingStream<Bytes> is Stream + Unpin!
}
```
- Handles `stream_end` during `Opening` (`eof_pending = true` → initializes `terminal = Some(Ok(()))` immediately upon entering `Streaming`).
- Connection reader pushes `frame.slice(8..)` into `queue` under brief `std::sync::Mutex` (never `.await`ing!), **atomically checking `state.terminal.is_none()`** alongside `remaining_rx_chunks > 0`, `1..=65536` byte length, and optional `max_bytes` (any chunk arriving after `stream_end` is a protocol error!).
- On explicit `stream_end`: if `terminal.is_some()` → protocol error; else sets `terminal = Some(Ok(()))` and wakes `state.waker`; `IncomingStream::poll_next` drains `queue` first, then atomically sets `eof_observed = true` (`Committing`) and returns `Poll::Ready(None)` (clean EOF → `writer.commit()`). If a handler returns `Ok(...)` while `!eof_observed`, Router aborts the stream and returns `INTERNAL`.
- On `cancel`, `max_bytes` overflow (`PAYLOAD_TOO_LARGE`), credit violation, or connection drop **while `!eof_observed`**: atomically records `router_error`, overwrites `terminal = Some(Err(router_error))` (even if `Some(Ok(()))` was already set!), clears `queue`, cancels `ctx.cancel_token()`, wakes `waker`, waits up to `5 s` abort grace for `writer.abort()`, and replies `reply(ok=false, router_error)`.
- On `cancel` or disconnect **while `Committing` (`eof_observed == true`)**: cancels `ctx.cancel_token()` **without** setting `router_error`, waits up to `5 s` commit grace, and forwards the handler's `Ok(output)` or `Err(e)` if still connected (retiring and replying `CANCELLED` if the handler exceeds `5 s` grace).
- Every `2` drained chunks while `terminal.is_none()`, consumer atomically increments `remaining_rx_chunks += 2` and enqueues `stream_credit { id, chunks: 2 }` non-blockingly at the tail of the connection's FIFO outbound queue (within `CTRL_HARD_LIMIT`).
- **`IntoByteStream` client semantics:** Preserves the `tokio::sync::mpsc::Receiver<Bytes>` overload (wrapping `poll_recv` with documented close-means-EOF semantics — use `RpcStream<Bytes>` or `.with_cancel(&token)` on `CallFuture` for abort-on-error/panic!). Dropping a polled `CallFuture` sends `cancel` cleanly; cancellation preempts pending source polls.

---

## 4. Lock-Ordered `TopicRegistry` & Core `host/`

Uses `std::sync::Mutex<TopicState>` (never held across `.await`). **Strict global lock hierarchy:** **`TopicState -> Connection.active_ops -> Connection.outbound`** (never inverted on reader `sub_open`/`sub_close`/`retire` — zero ABBA deadlocks!). All `sub_ack`, `sub_event`, and `sub_close` enqueues execute non-blockingly at the tail of `Connection.outbound` (`queuedBytes + nextFrameBytes <= CTRL_HARD_LIMIT [4 MiB]`) **while holding `TopicState`**; any connection exceeding `CTRL_HARD_LIMIT` is marked `closing = true` under the lock, collected into a local `Vec`, and closed (`raw_conn.close.cancel()`) *after* dropping all locks:

1. **Admission (`sub_open` on reader, BEFORE awaiting `ServiceMiddleware` or `authorize_subscribe`):**
   - Lock → check `(active + pending)` against top-level (`256`) or separate child (`64`) cap → call synchronous `svc.try_canonicalize_topic(signal, &raw_topic)` opportunistically (ignoring errors so middleware still returns `UNAUTHENTICATED` first) → insert `PendingSub { conn_id, sub_id, service, signal, topic_key, cid, tenant_id, user_id, cancel: CancellationToken, revoked: false, cancelled: false }` into `state.pending` → unlock.
   - Run `ServiceMiddleware`, capability check, and strict topic validation (racing `pending.cancel`); on early failure pass `Err(rpc_err)` straight to Commit; otherwise await `authorize_subscribe(topic, ctx)`.
2. **Commit (exact 5-branch order, identical to TS):**
   - Lock → remove `PendingSub` from `state.pending` (if already absent, return):
     1. If `pending.cancelled || conn.is_closing()` → retire `sub_id`, drop silently.
     2. Else if `pending.revoked` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     3. Else if `Err(rpc_err)` → retire `sub_id`, enqueue `sub_ack(ok=false, rpc_err)`.
     4. Else if `Ok(false)` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     5. Else (`Ok(true)`): enqueue `sub_ack(ok=true)` onto `conn` **BEFORE** inserting `ActiveSub` into `state.active` (overflow → mark `conn.closing = true`, retire `sub_id`, do NOT insert, close after unlock).
3. **Emit (`ctx.emit` / `ctx.emit_to` / `router.emit_to`):** Lock → inside handlers always intersect target with `ctx.auth.tenant_id` (if explicit `target.tenant_id` differs, deliver to nobody!) → look up matching `ActiveSub`s → `try_enqueue` `sub_event` on each non-closing connection → unlock → close any newly overflowed connections.
4. **Revocation (`revoke_subscriptions` vs `revoke_sessions`):**
   - `revoke_subscriptions(filter)`: lock → mark matching `pending.revoked = true` and collect their `CancellationToken`s (matching exact `topic_key` when `filter.topic_key` is set so unrelated topics are never rejected!), drain matching `ActiveSub`s, retire their `sub_id`s, and `try_enqueue` `sub_close(FORBIDDEN)` **while holding the lock** → unlock → cancel collected tokens & close any newly overflowed connections. **Guarantee:** zero newly enqueued `sub_event`s after `revoke_subscriptions` returns!
   - `revoke_sessions(filter, reason)` *(matches all tenants for `user_id` when `tenant_id` is `None`)*: lock → bump global `revoke_seq` and push `{ seq, filter, expires_at }` to `recent_revocations` (`30 s` ring), mark matching connections `closing = true`, drain all their `PendingSub` and `ActiveSub` entries silently, enqueue `ctrl { op: 'sessionRevoked', reason }` best-effort, unlock → cancel tokens, flush briefly (`<= 250 ms`), and close.
5. **Retirement (`sub_close`, `detachChild`, or disconnect):** Lock → remove matching `PendingSub`s and `ActiveSub`s (by `(conn_id, sub_id)` or `cid`) and retire `sub_id`s → unlock → cancel collected tokens.

- **Core `desktop_common_ipc::host` module:** Houses `MediaRouter` + `MediaOrigin` (using `cap_std::fs::Dir` for true capability-confined opens on POSIX & Windows + retained picked-file `std::fs::File` handles + `Cache-Control` clamped by `min(url_ttl, grant_ttl)`), `DialogResultStore` (`(tenant_id, user_id, opener_view_id)` scoping, rollback on open failure, 32-slot cap, `CONFLICT` on concurrent wait, single `5 min` post-close retention TTL), `DeepLinkQueue` (keyed by `view_id`, max 64, single in-flight), `ShellViewTracker` trait + `FakeShellViewTracker`, `HostServiceDeps`, and `create_boxed_host_service(deps)`.

---

## 5. Axum 0.8 WebSocket Adapter & Dev Media (`desktop-common-ipc-ws`)

```rust
// Inside crate `desktop_common_ipc_ws` (`axum = { version = "0.8", features = ["ws"] }`)
pub mod axum {
    use super::*;

    pub fn ws_route(router: Router) -> WsRouteBuilder { WsRouteBuilder { router } }

    impl WsRouteBuilder {
        /// Validates non-empty explicit allowlist at startup via `assert!`; generic over Axum router state `S`.
        /// Extracts `Result<WebSocketUpgrade, WebSocketUpgradeRejection>` (Axum 0.8 compatible, never short-circuits)
        /// so missing/disallowed `Origin` ALWAYS returns HTTP 403 before handling upgrade rejection!
        pub fn allowed_origins<S, I, O>(self, origins: I) -> ::axum::routing::MethodRouter<S>
        where
            S: Clone + Send + Sync + 'static,
            I: IntoIterator<Item = O>,
            O: Into<String>,
        {
            let router = self.router;
            let allowlist: Arc<HashSet<String>> = Arc::new(origins.into_iter().map(Into::into).collect());
            assert!(!allowlist.is_empty() && !allowlist.contains("*"), "allowed_origins must be explicit and non-empty");
            ::axum::routing::get(
                move |headers: ::axum::http::HeaderMap,
                      ws: Result<::axum::extract::ws::WebSocketUpgrade, ::axum::extract::ws::rejection::WebSocketUpgradeRejection>| {
                    let router = router.clone();
                    let allowlist = allowlist.clone();
                    async move {
                        if !is_allowed_origin(&headers, &allowlist) {
                            return ::axum::response::IntoResponse::into_response(::axum::http::StatusCode::FORBIDDEN);
                        }
                        let ws = match ws {
                            Ok(ws) => ws,
                            Err(rej) => return ::axum::response::IntoResponse::into_response(rej),
                        };
                        handle_ws_upgrade(router, headers, ws.max_message_size(MAX_FRAME_BYTES)).await
                    }
                },
            )
        }
    }
}
```
- Supports HTTP/1.1 WebSocket upgrades (Axum 0.8 default), converts `Utf8Bytes` cleanly between `Message::Text` and `WireMessage::Text` (`Message::Binary` ↔ `WireMessage::Binary`), enforces `max_message_size(MAX_FRAME_BYTES)`, sends RFC 6455 `Ping` every `30 s` (`15 s` pong timeout; `30 s` byte-progress stall deadline resets on completed socket write), and selects on `raw_conn.close.cancelled()` in the WS writer task so overflow/revocation closes stalled sockets immediately.
- `desktop_common_ipc_ws::dev::spawn_dev_media_server(root_dir, bind_addr)` serves core `desktop_common_ipc::host::MediaRouter` on `127.0.0.1:3001` and returns a `MediaOrigin` handle (shared with `shell.media_origin()`, exposing `.origin()`, `.sign_url(...)`, and `.register_file(...)`).

---

## 6. Shell Mount (`desktop-common-ipc-webview`) & Testing (`desktop-common-ipc::testing`)

- **Shell ownership & `ShellAdapter` SPI (desktop & mobile, zero TCP):** The app shell (or `tests/shell-harness-*`) owns native windows, bundled asset serving on `shell.app_origin()`, OS URL-scheme registration, file pickers, menus, and close-button hooks. `desktop-common-ipc-webview` provides direct OS webview adapters — **Windows WebView2 (`webview2-com`)**, **macOS/iOS WKWebView (`objc2-web-kit`, same-origin `/_ipc_bin/`)**, and **Android WebView (JNI / `WebViewCompat`)** — implementing the exact per-platform FIFO binary + byte-ack `$ack` + `$close` protocols in [`wire-and-transport.md`](./wire-and-transport.md#5-native-webview-transports--mediarouter-zero-tcp-zero-base64) and embedding the built preload script via `include_str!`. Native GUI callbacks never block on `raw_conn.rx` (handing inbound messages into a `4 MiB` async ingress buffer drained into `Router`, emitting `$ack` / `204` strictly as `raw_conn.rx` accepts them). `mount_ipc(router, shell_adapter)` attaches each verified `(docGen, connGen)` `RawConnection`, installs `ShellViewTracker`, and wires `DeepLinkQueue`, `appState`, `readyAck`, and `bootFatal`. OS dialogs dispatch onto the GUI thread and resolve via `tokio::sync::oneshot` so Tokio workers never block.
- **`MemoryPair` & `TestClient` (`desktop_common_ipc::testing`):**
  - `MemoryPair::new(principal)` stores `Mutex<Option<RawConnection>>` (no `10 s` handshake timeout) so `p.mount(&router)` and `p.client_transport()` both take `&self`.
  - **`router.flush_signals().await` returns `()`** (matching `backend-authoring-rust.md:594`): captures each mounted pair's current outbound FIFO tail sequence at enqueue time, awaits delivery through that strict FIFO barrier (retaining any overflow/close failure through the next flush call), and **panics loudly** if any mounted pair closed, overflowed, or saturated its test subscription channel before delivering through the barrier — guaranteeing `sub.try_recv().unwrap()` is 100% deterministic!
