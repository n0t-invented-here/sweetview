# Rust Runtime Implementation (`desktop-common-ipc`)

First-class Rust backend & shell implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`), delivered immediately after the Bun/TS v0.1 stack using the exact same wire format and golden test vectors.

All core types (`Router`, `BoxedService`, `Ctx`, `RpcStream`, `IncomingStream`, `host` contract/SPI, `TestClient`) live in a minimal-dependency `desktop-common-ipc` crate (`default = []`, **zero `tokio/full`, zero Axum, zero WebSocket, zero GUI-shell, and zero `cap-std`/`hmac`/`sha2`/`tokio/fs` in contract crates!**). Enabling the optional `host` feature (`features = ["host"]`, enabled automatically by `desktop-common-ipc-ws` and `desktop-common-ipc-webview`) activates `MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, and `create_boxed_host_service`.

---

## 1. Crate Dependency Graph (4 Crates)

```text
desktop-common-ipc-macros       (proc-macro2, syn, quote — emits tokens only, no IR dep)
        │
        ▼
desktop-common-ipc              (default: serde, serde_json, bytes, tokio [rt, macros, sync, io-util, time], tokio-util [io], futures-core, futures-util, async-trait, tracing;
                                 optional feature `host`: cap-std, hmac, sha2, tokio/fs — enables host::MediaRouter, DialogResultStore, DeepLinkQueue, create_boxed_host_service)
        ▲
        ├── desktop-common-ipc-ws       (default = ["axum"]; feature `axum` enables axum = { version = "0.8", features = ["ws"] }; enables `desktop-common-ipc/host` for `dev::spawn_dev_media_server`)
        └── desktop-common-ipc-webview  (links standalone `native/webview-bridge` crate for WebView2 / WKWebView / Android JNI [paired with `native/android-shim` AAR on Android] + `mount_ipc`, embedding preload.js via `include_str!`, enabling `desktop-common-ipc/host`; zero TCP, zero Axum)
```

- `desktop-common-ipc` re-exports `async_trait::async_trait` as `ipc::middleware` (and for dyn-compatible app repo traits), exposes both crate-root and `desktop_common_ipc::prelude::*` exports (`Router`, `RouterBuilder`, `PeerMeta`, `AuthContext`, `Authenticator`, `BoxedService`, `Ctx`, `SessionInfo`, `EndpointId`, `ViewKind`, `Principal`, `Target`, `CallOpts`, `ClientCallResult`, `SessionFilter`, `SubscriptionFilter`, `ShellViewTracker`, `TrackedView`, `ServiceMiddleware`, `OperationMeta`, `Next`, `Response`, `RpcStream`, `IncomingStream`, `ResourceHandle`, `Int53`, `Int64`, `Nullable`, `EmptyTopic`, `RpcError`, `ErrorCode`, `IpcErrorEnum`, `RpcResult`, `CancellationToken`, `ipc`), and provides `#[doc(hidden)] pub mod __private` re-exporting `serde`, `serde_json`, `bytes`, `futures_core`, `futures_util`, `ErasedService`, `IpcDeserialize`, `IpcSerialize`, `IpcValidate`, `IpcType`, `StackHandled`, and M5's `ClientHandle` (wrapping `Arc<dyn ClientDispatcher>`) so standalone contract crates compile and link cleanly with zero placeholder stubs.

---

## 2. Non-Generic `Router`, `Ctx`, `Filters`, `attach_connection` & Cross-Crate `BoxedService` Erasure

To keep `TodosContract::serve(TodosImpl::new(...))` compiling across crate boundaries without orphan-rule violations, `desktop-common-ipc` exposes `#[doc(hidden)] pub mod __private` (shipped in M5 alongside public API types so contract crates compile standalone with zero M6 dependency!):

```rust
// Inside desktop-common-ipc::__private (public for macro expansion, hidden from user docs)
pub trait ErasedService: Send + Sync + 'static {
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool;
    /// `input`: `None` strictly for unit-input calls (omitted `i`), `Some(v)` strictly for object-input calls (else `INVALID_INPUT`).
    /// Output: `Ok(None)` strictly for unit-output calls (omits `o`), `Ok(Some(v))` emits `o` (including `Value::Null`).
    fn call<'a>(&'a self, method: &'a str, input: Option<serde_json::Value>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<Option<serde_json::Value>>>;
    fn open_s2c_stream<'a>(&'a self, method: &'a str, input: Option<serde_json::Value>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<RpcStream<Bytes>>>;
    fn handle_c2s_stream<'a>(&'a self, method: &'a str, input: Option<serde_json::Value>, chunks: IncomingStream<Bytes>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<Option<serde_json::Value>>>;
    /// Decodes via `IpcDeserialize`, runs `IpcValidate::normalize` + `validate`, and computes canonical `topic_key`
    /// using the exact same typed codec as `emit` and `SubscriptionFilter::topic`, returning `(topic_key, boxed_typed_topic)`.
    fn prepare_subscribe(&self, signal: &str, raw_topic: serde_json::Value) -> RpcResult<(String, Box<dyn std::any::Any + Send>)>;
    fn authorize_subscribe<'a>(&'a self, signal: &'a str, topic: Box<dyn std::any::Any + Send>, ctx: &'a Ctx) -> BoxFuture<'a, RpcResult<bool>>;
}

impl BoxedService {
    #[doc(hidden)]
    pub fn __new(name: &'static str, version: u32, ops: &'static [OpDescriptor], handler: Arc<dyn ErasedService>) -> Self { /* ... */ }
}
```

### Core Public Rust Surface (Aligned 1:1 with `backend-authoring-rust.md`)
```rust
#[derive(Debug, Clone, Copy, Default)]
pub struct EmptyTopic; // custom Serialize/Deserialize + IpcDeserialize/IpcValidate/IpcType: strict `{}` (rejects unknown keys; exports `z.object({})`)

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErrorCode {
    InvalidInput, Unauthenticated, Forbidden, NotFound, NoHandler, Conflict,
    CapabilityUnavailable, VersionMismatch, PayloadTooLarge, RateLimited,
    Cancelled, Timeout, Disconnected, Internal,
    Domain(std::borrow::Cow<'static, str>), // implements Display (SCREAMING_SNAKE_CASE)
}

impl RpcError {
    pub fn code(&self) -> ErrorCode { /* owned ErrorCode: matches `err.code() == ErrorCode::NoHandler` & `Display` */ }
    pub fn domain(code: &'static str, message: impl Into<String>, details: Option<serde_json::Value>) -> Self { /* unit domain errors pass None */ }
}
pub trait IpcErrorEnum: Sized { fn into_rpc_error(self) -> RpcError; }

impl TryFrom<u64> for Int53 { type Error = RpcError; /* checks <= 9_007_199_254_740_991 */ }
impl TryFrom<usize> for Int53 { type Error = RpcError; /* checks <= 9_007_199_254_740_991 */ }

pub trait IpcClientCallDef {
    const NAME: &'static str;
    const OPTIONAL: bool;
    const UNIT_INPUT: bool; // true when descriptor `input: ()` -> omits `i` on the wire!
    type Input: serde::Serialize + IpcValidate + Send + Sync; // `()` implements no-op IpcValidate
    type Output: IpcDeserializeOwned + IpcValidate + Send;    // validates client-supplied reverse-call replies!
    /// Generated by `#[ipc::client_call]`: `Self::Output` for `single`/`stack`, `Vec<Self::Output>` for `all`!
    type Reply: Send;
    /// Generated by `#[ipc::client_call]`: decodes `reply.o` via `IpcDeserialize`, enforces `len >= 1` for `all`, and runs `IpcValidate::validate`!
    fn decode_reply(raw: serde_json::Value) -> RpcResult<Self::Reply>;
}
pub trait IpcClientCall: IpcClientCallDef { const SERVICE: &'static str; }

pub struct ClientCallResult<T> { pub endpoint: EndpointId, pub result: RpcResult<T> }

pub struct Target { /* ... */ }
impl Target {
    pub fn caller() -> Self { /* ... */ }
    pub fn view(user_id: impl Into<String>, view_id: impl Into<String>) -> Self { /* ... */ }
    pub fn user(user_id: impl Into<String>) -> Self { /* ... */ }
    pub fn active_primary(user_id: impl Into<String>) -> Self { /* ... */ }
    pub fn window(user_id: impl Into<String>, window_id: impl Into<String>) -> Self { /* ... */ }
    pub fn in_tenant(self, tenant_id: impl Into<String>) -> Self { /* optional explicit tenant scope */ }
}

pub struct TrackedView {
    pub view_id: String, pub window_id: String, pub doc_id: String,
    pub view_kind: ViewKind, pub state: ViewState, pub focused: bool,
}
pub trait ShellViewTracker: Send + Sync + 'static {
    fn views_in_window(&self, window_id: &str) -> Vec<TrackedView>;
    fn active_primary_view(&self) -> Option<TrackedView>;
}

pub struct PeerMeta {
    pub origin: String,
    pub cookies: CookieMap,
    pub endpoint_override: Option<EndpointId>, // Some(...) for native shells & MemoryPair; None for WS (fresh UUID viewId)
    pub bypass_auth: Option<Principal>,        // Some(...) strictly for MemoryPair::new test bypass
}

pub struct AuthContext { origin: String, cookies: CookieMap, hello_auth: Option<AuthMap> }
impl AuthContext {
    pub fn origin(&self) -> &str { &self.origin }
    pub fn cookies(&self) -> &CookieMap { &self.cookies }
    pub fn hello_auth(&self) -> Option<&AuthMap> { self.hello_auth.as_ref() }
}

pub struct SessionInfo { pub auth: Principal, pub endpoint: EndpointId }

pub struct SessionFilter { pub tenant_id: Option<String>, pub user_id: String }
impl SessionFilter {
    pub fn user(user_id: impl Into<String>) -> Self { Self { tenant_id: None, user_id: user_id.into() } }
    pub fn tenant_user(tenant_id: impl Into<String>, user_id: impl Into<String>) -> Self {
        Self { tenant_id: Some(tenant_id.into()), user_id: user_id.into() }
    }
}

pub struct SubscriptionFilter {
    pub tenant_id: Option<String>, pub user_id: Option<String>,
    pub service: Option<&'static str>, pub signal: Option<&'static str>, pub topic_key: Option<String>,
}
impl SubscriptionFilter {
    pub fn topic<S: IpcSignal>(tenant_id: &str, user_id: &str, topic: &S::Topic) -> Self { /* canonicalizes topic_key */ }
}

impl Principal {
    pub fn require(&self) -> RpcResult<(&str, &str)> {
        match (self.tenant_id.as_deref(), self.user_id.as_deref()) {
            (Some(t), Some(u)) => Ok((t, u)),
            _ => Err(RpcError::unauthenticated("Sign in required.")),
        }
    }
}

impl RouterBuilder {
    pub fn on_internal_error<F>(self, f: F) -> Self
    where F: Fn(&RpcError, &OperationMeta, &Ctx) -> RpcError + Send + Sync + 'static { /* ... */ }
}

impl Ctx {
    pub fn auth(&self) -> &Principal { /* ... */ }
    pub fn endpoint(&self) -> &EndpointId { /* ... */ }
    pub fn cancel_token(&self) -> &CancellationToken { /* ... */ }
    pub async fn emit<S: IpcSignal>(&self, topic: &S::Topic, payload: &S::Payload) -> RpcResult<()> { /* intersects ctx.auth.tenant_id; validates via payload.validate() before serialization; zero clone */ }
    pub async fn emit_to<S: IpcSignal>(&self, target: Target, topic: &S::Topic, payload: &S::Payload) -> RpcResult<()> { /* intersects ctx.auth.tenant_id */ }
    pub async fn revoke_subscriptions<S: IpcSignal>(&self, topic: &S::Topic, user_id: &str) -> RpcResult<()> { /* scopes to ctx.auth.tenant_id */ }
}

impl Router {
    /// Public transport-adapter attachment seam used identically by `desktop-common-ipc-ws`, `desktop-common-ipc-webview`,
    /// and `MemoryPair`/`MemoryTransportFactory`. Spawns connection tasks on the provided `tokio::runtime::Handle` (or `Handle::current()`
    /// via `attach_connection`). Router owns `AuthContext` construction, optional `handshake_timeout`, reader/writer tasks, and cancelling `raw.close`.
    pub fn attach_connection(&self, raw: RawConnection, peer: PeerMeta, handshake_timeout: Option<std::time::Duration>) -> ConnectionHandle { /* ... */ }
    pub fn attach_connection_on(&self, rt: &tokio::runtime::Handle, raw: RawConnection, peer: PeerMeta, handshake_timeout: Option<std::time::Duration>) -> ConnectionHandle { /* ... */ }
    pub fn set_view_tracker(&self, tracker: Arc<dyn ShellViewTracker>) { /* ... */ }
    pub async fn emit_to<S: IpcSignal>(&self, target: Target, topic: &S::Topic, payload: &S::Payload) -> RpcResult<()> { /* out-of-handler emit, target-first */ }
    pub async fn revoke_subscriptions(&self, filter: SubscriptionFilter) -> RpcResult<()> { /* Ok(()) after lock mutation */ }
    pub async fn revoke_sessions(&self, filter: SessionFilter, reason: &str) -> RpcResult<()> { /* Ok(()) after flush/close */ }
    pub async fn call_client<C: IpcClientCall>(&self, target: Target, input: &C::Input, opts: CallOpts) -> RpcResult<C::Reply> { /* omits `i` if C::UNIT_INPUT; excludes child iframes; validates reply + non-empty Vec for `all` */ }
    pub async fn call_clients<C: IpcClientCall>(&self, target: Target, input: &C::Input, opts: CallOpts) -> Vec<ClientCallResult<C::Reply>> { /* ... */ }
}

#[async_trait]
pub trait ServiceMiddleware: Send + Sync + 'static {
    async fn handle(&self, meta: &OperationMeta, ctx: &Ctx, next: Next<'_>) -> RpcResult<Response>;
}
```
- Generated `<Service>Contract::serve<T: TodosService>(svc: T) -> BoxedService` implements `__private::ErasedService` on a local wrapper struct `struct Adapter<T>(Arc<T>)` (boxing RPITIT futures cleanly inside the adapter) and calls `desktop_common_ipc::BoxedService::__new(...)`.
- `Router` is a cheap `Clone` over `Arc<RouterInner>` (non-generic, zero `AppContract`). Duplicate service names and cyclic / `json`-topic schemas fail immediately at `RouterBuilder::build()`.
- Supports full server-side **iframe child attenuation** (`attachChild` / `childAttached` / `detachChild`, separate per-child quotas, bounded per-child server Tier-2 share **`1.25 MiB` / `1.5 MiB` aggregate** inside `CTRL_HARD_LIMIT = 5 MiB`, capability-intersected child services excluding `clientCalls`, child-endpoint capability evaluation, `cid`-scoped teardown, and child-isolated protocol errors) identically to TS `Router`.
- Handler panics inside spawned tasks are caught (`AssertUnwindSafe` / `JoinError::is_panic`) and converted via `on_internal_error` into sanitized `RpcError::internal(...)`.
- Dispatch order matches TS 1:1 (checking `!conn.is_closing()` at every admission point!): iframe allowlist & separate child quota → service/version → `ServiceMiddleware` (calls, streams, subscriptions; checked against per-connection `MAX_DETACHED_PER_CONN = 32` [`8` child] & `MAX_ORPHANED_TASKS = 1024`; middleware-window cancels/revocations retire `id` immediately in `active_ops`, cancel `ctx` after unlock, fence late completion, and hold a detached-execution permit until exit!) → `is_capability_enabled(op, &session_info)` (using child endpoint when `cid` is set) → O(n) pre-scanned JSON (`depth <= 64`) collapsed to `serde_json::Value` (last-key-wins) + strict `IpcDeserialize` + `IpcValidate::normalize` + `validate` → *(for `sub_open`: `ErasedService::prepare_subscribe` returns `(topic_key, boxed_typed_topic)`, then `Router` verifies `!conn.is_closing()`, `active_ops`, child attachment, & `in_flight_authorizers` cap and admits `PendingSub` into `TopicRegistry` right before `authorize_subscribe(signal, boxed_typed_topic, ctx)`!)* → handler → output `IpcValidate::validate(&self)` (catching non-finite `f64::NAN`/`INFINITY` via `on_internal_error` BEFORE `serde_json::to_value`, with zero payload clone on `emit`!) + outbound `MAX_FRAME_BYTES` & depth `64` check (`None` omits `o` on wire!).

---

## 3. Bounded-Memory Streaming (`RpcStream`, `IncomingStream` & `IntoByteStream`)

### Server → Client (`RpcStream::from_reader`)
Lean wrapper around `tokio_util::io::ReaderStream::with_capacity(reader, 64 * 1024)` that wakes and yields `Err(RpcError::cancelled())` immediately if `ctx.cancel_token()` cancels (handling `!Unpin` readers cleanly via `Box::pin`; the `s2c` pump also selects on `ctx.cancel_token()`, drops `RpcStream` immediately on cancel/disconnect/detach/revocation/`maxBytes` abort, slices `<= 64 KiB` chunks, drops `0`-byte slices, enforces optional `max_bytes`, and sanitizes `RpcError::internal_source(e)` via `router.on_internal_error` so raw `std::io::Error` OS paths never leak across the wire):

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
- Each active `s2c` stream spawns its own writer pump holding a lock-free `Arc<AtomicBool>` (`cancelled`), selecting on `ctx.cancel_token().cancelled()`, awaiting chunk credits (`STREAM_WINDOW = 4`), rechecking `cancelled.load(Ordering::Acquire)` lock-free inside `Connection.outbound`'s critical section after every wait (zero lock-order inversion!), and pushing `0x01` binary frames (`queuedBytes + nextFrameBytes <= DATA_HIGH_WATER [2 MiB]`; writer drains into `raw_conn.tx` cap `2`).

### Client → Server (`IncomingStream<Bytes>` & `IntoByteStream`)
Implements the exact `Opening -> Streaming -> Committing` state machine from [`wire-and-transport.md`](./wire-and-transport.md#3-complete-c2s--s2c-stream-state-machines-ts--rust-11):

```rust
struct IncomingState {
    queue: VecDeque<Bytes>,                 // bounded by STREAM_WINDOW (<= 4 chunks)
    remaining_rx_chunks: u32,               // 4 (or 0 if eof_pending in Opening)
    bytes_received: u64,                    // checked against optional max_bytes
    eof_pending: bool,                      // set if clean stream_end arrived in Opening
    cancelled: bool,                        // set if cancel/disconnect/revoke arrived in Opening
    router_error: Option<RpcError>,         // sticky first terminal error before Committing
    terminal: Option<Result<(), RpcError>>, // Some(Ok(())) on explicit stream_end; Some(Err(e)) on abort/max_bytes/cancel
    eof_observed: bool,                     // true only once consumer has polled None (`Committing`)
    waker: Option<std::task::Waker>,        // taken under lock and woken strictly AFTER unlocking!
}
```
- **Lock-safe notification rule (zero wake/cancel under lock!):** Every state transition mutates `IncomingState` under brief `std::sync::Mutex`, `take()`s `waker` / clones `CancellationToken` into local variables, drops ALL locks, and **only then** calls `waker.wake()` and `token.cancel()`.
- **`Opening` transitions:**
  - Client `cancel`, disconnect, or `revoke_sessions` (`conn.is_closing()`) during `Opening`: immediately sets `cancelled = true`, retires `id` from `active_ops` (enqueuing `reply(ok=false, CANCELLED)` on `cancel` if connected), drops locks, cancels `ctx.cancel_token()`, fences late middleware/validation completion from ever spawning the handler, and holds a detached-execution permit until middleware exits!
  - Clean `stream_end` during `Opening`: duplicate `stream_end` while `eof_pending == true` = protocol error; single `stream_end` sets `eof_pending = true` → initializes `terminal = Some(Ok(()))` immediately upon entering `Streaming`.
  - Transition `Opening -> Streaming`: atomically verifies `!cancelled && !conn.is_closing() && active_ops.has(id)` under lock before initializing `IncomingStream` and spawning the handler.
- **Connection reader (`Streaming`):**
  - If `conn.is_closing()` or `matches!(state.terminal, Some(Err(_)))`: **silently discard** trailing in-flight `0x01`/`stream_end` frames!
  - If `matches!(state.terminal, Some(Ok(())))`, or `len == 0`, `len > 65536`, `remaining_rx_chunks == 0`: **protocol error**!
  - If `bytes_received + len > max_bytes`: stream-scoped `PAYLOAD_TOO_LARGE` (`state.router_error.get_or_insert(PAYLOAD_TOO_LARGE)`, `terminal = Some(Err(PAYLOAD_TOO_LARGE))`, clears `queue`, takes `waker`, drops lock, then cancels `ctx` and wakes `waker`).
  - Otherwise pushes `frame.slice(8..)` into `queue`, decrements `remaining_rx_chunks`, increments `bytes_received`, takes `waker`, drops lock, and wakes `waker`.
- On explicit `stream_end`: silently discards if `conn.is_closing()` or `Some(Err(_))`; protocol error if `Some(Ok(()))`; else sets `terminal = Some(Ok(()))`, takes `waker`, drops lock, and wakes `waker`. `IncomingStream::poll_next` drains `queue` first, then atomically verifies `!conn.is_closing()` before setting `eof_observed = true` (`Committing`) and returning `Poll::Ready(None)` (if closing, yields `Err(DISCONNECTED)` instead so revoked connections never begin `writer.commit()`!). If a handler returns `Ok(...)` while `!eof_observed`, Router aborts the stream and returns `INTERNAL`.
- On `cancel`, connection drop, or `revoke_sessions` **while `!eof_observed`**: atomically records **sticky first error** (`state.router_error.get_or_insert(CANCELLED | DISCONNECTED)` — never overwriting an earlier `max_bytes` `PAYLOAD_TOO_LARGE`!), overwrites `terminal = Some(Err(err))` (even if `Some(Ok(()))` was already set!), clears `queue`, takes `waker`, drops lock, then cancels `ctx.cancel_token()` and wakes `waker`, waits up to `5 s` abort grace for `writer.abort()` (holding a detached-execution permit if hung past `5 s`), and replies `reply(ok=false, router_error)` if connected.
- On `cancel`, disconnect, or `revoke_sessions` **while `Committing` (`eof_observed == true`)**: drops lock, cancels `ctx.cancel_token()` **without** setting `router_error`, waits up to `5 s` commit grace, then retires `id` (converting to a detached-execution / orphaned-task permit until exit!) and logs via `on_internal_error` if hung past `5 s` *(outcome uncertain unless storage fences commit)*.
- Every `2` drained chunks while `terminal.is_none()`, consumer atomically increments `remaining_rx_chunks += 2` and enqueues `stream_credit { id, chunks: 2 }` non-blockingly at the tail of `Connection.outbound` (respecting lock order `IncomingState -> Connection.outbound`!).
- **`IntoByteStream` client semantics:** Preserves the `tokio::sync::mpsc::Receiver<Bytes>` overload (wrapping `poll_recv` with documented close-means-EOF semantics — use `RpcStream<Bytes>` or `.with_cancel(&token)` on `CallFuture` for abort-on-error/panic!). Dropping a polled `CallFuture` sends `cancel` cleanly; cancellation preempts pending source polls.

---

## 4. Global Lock Hierarchy, `TopicRegistry` & `host` Feature

All internal mutexes are `std::sync::Mutex` (never held across `.await`). **Complete global lock hierarchy (strictly enforced everywhere — zero ABBA deadlocks!):**
**`RouterState (connections, recent_revocations) -> TopicState -> Connection.active_ops -> IncomingState -> Connection.outbound`**
*(Stream pumps check cancellation via lock-free `AtomicBool` inside `Connection.outbound`; detached-execution / orphaned-task permits use lock-free `AtomicUsize` counters so admission NEVER needs `RouterState` while holding `TopicState`! Waiters register their drain notification before inspecting backpressure/`queuedBytes`, recheck under lock on wakeup, and allocate open IDs atomically inside `active_ops -> outbound` strictly after any Tier-1 wait!)*

All `sub_ack`, `sub_event`, and `sub_close` enqueues execute non-blockingly at the tail of `Connection.outbound` (`queuedBytes + nextFrameBytes <= CTRL_HARD_LIMIT [5 MiB]`, with per-child **`1.25 MiB`** / aggregate **`1.5 MiB`** child share on server Tier-2 leaving **`1.5 MiB` strictly reserved parent Tier-2 headroom**!); any top-level connection exceeding `5 MiB` is marked `closing = true` under lock, collected into a local `Vec`, and closed (`raw_conn.close.cancel()`) *after* dropping all locks:

1. **Atomic Principal-Matched `recent_revocations` Fence, `welcome` Enqueue & Publication (`RouterState -> outbound`):**
   - Capture `seq_before` before `await authenticate(auth_ctx)`. On return, acquire `RouterState -> Connection.outbound` in **ONE atomic critical section**:
     - Verify `!conn.is_closing() && !conn.handshake_expired()` AND no entry in `recent_revocations` (last `256` `(seq, SessionFilter)` records) with `entry.seq > seq_before` matches `principal` (or `seq_before < oldest_retained_seq`).
     - If clear: **enqueue `welcome(ok=true)` onto `conn.outbound` AND insert `ConnectionRecord` into `state.connections` together** before releasing locks — guaranteeing NO concurrent `sessionRevoked` or reverse `call` can EVER precede `welcome(ok=true)` and unrelated users' handshakes are never disturbed!
     - If matched or closing/expired: mark `conn.closing = true`, unlock, and **close the transport cleanly WITHOUT sending `welcome`** (no retry loop!).
2. **Subscription Admission (right after `ErasedService::prepare_subscribe`, BEFORE `authorize_subscribe`):**
   - Acquire lock-free `AtomicUsize` detached/orphaned permit check, then lock `TopicState -> Connection.active_ops` → verify `!conn.is_closing()`, `(conn_id, sub_id)` is STILL in `active_ops`, `cid` (if any) is still attached & not `detaching`, and `(active + pending)` + `in_flight_authorizers` are within top-level (`256`) or child (`64`) caps → increment `in_flight_authorizers` (decremented via RAII guard when `authorize_subscribe` completes/drops!) and insert `PendingSub { conn_id, sub_id, service, signal, topic_key, cid, tenant_id, user_id, cancel: CancellationToken }` into `state.pending` → unlock → await `authorize_subscribe(signal, boxed_typed_topic, ctx)`.
3. **Commit (ultra-clean 3-branch order, identical to TS):**
   - Lock `TopicState -> Connection.active_ops -> Connection.outbound` → remove `PendingSub` from `state.pending` (if already absent because `revoke_subscriptions` or `retire` already removed & settled it, return immediately as a clean no-op!):
     1. `Err(rpc_err)` → retire `sub_id`, enqueue `sub_ack(ok=false, rpc_err)`.
     2. `Ok(false)` → retire `sub_id`, enqueue `sub_ack(ok=false, FORBIDDEN)`.
     3. `Ok(true)` → enqueue `sub_ack(ok=true)` onto `conn` **BEFORE** inserting `ActiveSub` into `state.active` (overflow → mark `conn.closing = true` or mark `cid.detaching = true` + enqueue `detachChild` on parent Tier-2 budget, retire `sub_id`, do NOT insert, close/retire after unlock).
4. **Emit (`ctx.emit` / `ctx.emit_to` / `router.emit_to`) & Lock-Safe Child Overflow:** Validate via `payload.validate()?` BEFORE `serde_json::to_value` (zero clone!) → normalize `-0.0 -> +0.0` on wire serialization → lock `TopicState -> Connection.outbound` → inside handlers always intersect target with `ctx.auth.tenant_id` → look up matching `ActiveSub`s → `try_enqueue` `sub_event` on each non-closing connection (enforcing server child Tier-2 share `1.25 MiB`/`1.5 MiB`!): if a child overflows, mark **`cid.detaching = true`** under `outbound` (blocking any further child frames immediately), enqueue `detachChild { cid }` onto the strictly reserved parent Tier-2 budget, and collect `(conn_id, cid)` into a local `Vec` → **drop ALL locks** → for each collected `(conn_id, cid)`, acquire `TopicState -> active_ops` to cancel/retire all `cid` ops & streams (zero lock-order inversion!) and close any overflowed top-level connections → return `Ok(())`.
5. **Revocation (`revoke_subscriptions` vs `revoke_sessions`):**
   - `revoke_subscriptions(filter)`: lock `TopicState -> Connection.active_ops -> Connection.outbound` → immediately remove matching `PendingSub`s from `state.pending`, retire their `sub_id`s, enqueue `sub_ack(ok=false, FORBIDDEN)`, and collect their `CancellationToken`s; drain matching `ActiveSub`s, retire their `sub_id`s, and `try_enqueue` `sub_close(FORBIDDEN)` → unlock → cancel collected tokens & close/detach any newly overflowed connections/children → return `Ok(())`.
   - `revoke_sessions(filter, reason)` *(matches all tenants for `user_id` when `tenant_id` is `None`)*: lock `RouterState -> TopicState -> active_ops -> outbound` → record `(++revoke_seq, filter)` in `recent_revocations`, mark matching connections `closing = true`, drain ALL their `PendingSub`s, `ActiveSub`s, **active/opening calls & streams (`active_ops`), AND all attached child iframes** (collecting EVERY `CancellationToken`!), enqueue `ctrl { op: 'sessionRevoked', reason }` best-effort → unlock all → cancel EVERY collected token, flush briefly (`<= 250 ms`), close, and return `Ok(())`.
6. **Retirement (`sub_close`, `detachChild`, or disconnect):** Lock `TopicState -> active_ops` → remove matching `PendingSub`s and `ActiveSub`s (by `(conn_id, sub_id)` or `cid`) and retire `sub_id`s → unlock → cancel collected tokens.

- **`desktop_common_ipc::host` module:** Always exports lightweight `HostService` contract types (`BeforeCloseCall`, `SaveRequestedCall`, `BackRequestedCall`, `FilesDroppedSignal`, `ShellViewTracker`, `MediaOrigin` trait). Under `feature = "host"`, also exports `MediaRouter` (`cap_std::fs::Dir` confined roots + `is_file()` regular-file checks + `MAX_FILE_GRANTS = 64` LRU retained picked-file handles [`Cache-Control: no-store`] + **`MAX_ACTIVE_MEDIA_LEASES = 64`** [`503` when full] + reference-counted handle leasing released immediately on `stopURLSchemeTask`/WebView2 `IStream` drop/Android `InputStream.close()` + positioned reads `read_at`/`seek_read` + generation-bound HMAC + RFC 9110 `GET`/`HEAD`/`405` [`Allow: GET, HEAD`]/`416` precedence + bounded chunked `200 OK` & `<= 4 MiB`-clamped `206` streaming!), `DialogResultStore` (`(tenant_id, user_id, opener_view_id)` scoping, reserve-before-launch rollback, 32-slot cap, `CONFLICT` on concurrent wait, single `5 min` post-close retention TTL), `DeepLinkQueue` (keyed by `view_id`, max 64, single in-flight, retries `deepLinkAck { ok: false }` after `1 s` backoff up to `3` total deliveries before dropping poison links), `HostServiceDeps` (`reserve_view_id`, `launch_view`, post-reply `close_view`, `view_tracker`, `dialog_store`, `supported_client_calls`), and `create_boxed_host_service(deps)`.

---

## 5. Axum 0.8 WebSocket Adapter & Dev Media (`desktop-common-ipc-ws`)

```rust
// Inside crate `desktop_common_ipc_ws` (`default = ["axum"]`; `axum = ["dep:axum"]` with `axum = { version = "0.8", features = ["ws"] }`)
#[cfg(feature = "axum")]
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
- `handle_ws_upgrade` creates a `RawConnection` (`tx` cap `2`, `rx` cap `16`) + `PeerMeta { origin, cookies, endpoint_override: None, bypass_auth: None }`, calls **`router.attach_connection(raw_conn, peer_meta, Some(Duration::from_secs(10)))`**, pumps Axum HTTP/1.1 WS frames (`Utf8Bytes` ↔ `WireMessage::Text`, `Message::Binary` ↔ `WireMessage::Binary`, `max_message_size(MAX_FRAME_BYTES)`), sends RFC 6455 `Ping` every `30 s` (`15 s` pong timeout, cancelling `raw_conn.close` on unresponsive sockets) + idle `ctrl { op: 'heartbeat' }` every `30 s`, and selects on `raw_conn.close.cancelled()` in the WS writer task so overflow/revocation closes stalled sockets immediately.
- `desktop_common_ipc_ws::dev::spawn_dev_media_server(root_dir, bind_addr: impl AsRef<str>)` parses `bind_addr` to `SocketAddr` (matching `backend-authoring-rust.md:428`'s `"127.0.0.1:3001"`!), **asserts `addr.ip().is_loopback()`** (failing closed on `0.0.0.0`!), serves `desktop_common_ipc::host::MediaRouter`, and returns a `MediaOrigin` handle.

---

## 6. Composable Per-OS Native Bridges (`desktop-common-ipc-webview`) & Testing

- **Tokio runtime ownership for synchronous desktop `main()`:** Native desktop shells run the OS GUI event loop on `main()`'s main thread; `mount_ipc(rt_handle, router, shell_host)` (and `shell.run()` in `backend-authoring-rust.md`'s Stage 3) owns a background multi-threaded `tokio::runtime::Runtime` and passes its `Handle` into `router.attach_connection_on(&rt_handle, ...)`, so OS callbacks never block the GUI thread and Tokio workers never touch GUI APIs directly (dialogs dispatch to the GUI thread and resolve via `tokio::sync::oneshot`).
- **Explicit shell vs library ownership (single OS delegate compatibility!):** The app shell (or `tests/shell-harness-*`) creates OS windows/webviews and owns the single platform delegate (`WKURLSchemeHandler` for `shell.app_origin()` & `shell.media_origin()`, Android `WebViewClient`, Windows `ICoreWebView2` window/controller, bundled static asset serving, file pickers, menus, close-button hooks). `desktop-common-ipc-webview` embeds `preload.js` via `include_str!` and wraps the standalone **`native/webview-bridge`** crate (plus minimal Kotlin/Java **`native/android-shim`** AAR forwarding `WebViewCompat.WebMessageListener` & `WebViewClient` into `native/webview-bridge` via JNI!) into composable per-OS Rust attach bridges:
  - **Windows (`WebView2IpcBridge`):** `WebView2IpcBridge::attach(webview: &ICoreWebView2, app_origin, on_connection)` registers `ContentLoading` (rotating `docGen` + `docSecret` + allocating the two slabs once), `WebMessageReceived` (rate-limited non-allocating `$init` until `openAuthenticated`, `$open` verifying `docSecret` BEFORE ring reset + `connNonce` on every subsequent envelope + strict slot ownership), `ProcessFailed`, and injects `preload.js`; `handle_media_request(args, &media_router)` plugs into `WebResourceRequested` (`https://media.localhost/*`, bounded streaming `IStream` for `200 OK` & `<= 4 MiB`-clamped `206`, releasing handle lease on `IStream` drop).
  - **macOS / iOS (`WkWebViewIpcBridge`):** `WkWebViewIpcBridge::configure(config: &WKWebViewConfiguration, app_origin, on_connection)` installs `WKUserScript` (`preload.js`) and `WKScriptMessageHandlerWithReply` (`__mrowr_ipc_init`); the shell's single `WKURLSchemeHandler` for `shell.app_origin()` pairs **`bridge.try_handle_scheme_task_start(task) -> bool`** AND **`bridge.try_handle_scheme_task_stop(task)`** (handling `/_ipc_bin/down`, `/_ipc_bin/up`, independent `/_ipc_bin/ack`, and `/_ipc_bin/close`, aborting blocked `/up` immediately and suppressing all callbacks after `stop`!), forwards `didCommitNavigation` / `webViewWebContentProcessDidTerminate` to `bridge`, and routes `app-media://` tasks to `handle_media_scheme_task(task, &media_router)` (bounded chunked `didReceiveData` for `200 OK` & `<= 4 MiB`-clamped `206`, cancelling & releasing handle lease immediately in `stopURLSchemeTask`).
  - **Android (`AndroidIpcBridge` + `native/android-shim` AAR):** `AndroidIpcBridge::attach(env, webview, app_origin, on_connection)` verifies required `WebViewFeature`s, installs `DOCUMENT_START_SCRIPT` and `native/android-shim`'s `WebViewCompat.addWebMessageListener` (holding active `JavaScriptReplyProxy` via owned JNI `GlobalRef` released on teardown, comparing proxy identity via JNI `IsSameObject`); the shell's single `WebViewClient` delegates `onPageStarted` (bumping `currentNavEpoch` & marking active proxy `departing`!), `onPageCommitVisible`, `onPageFinished`, and `onRenderProcessGone` to `bridge`, and routes `https://media.localhost/*` in `shouldInterceptRequest` to `handle_media_request(req, &media_router)` (bounded streaming `InputStream` releasing lease on `close()`, `Access-Control-Allow-Origin: <shell.appOrigin>` on signed `application/pdf` for Android in-app JS PDF viewers).
- Native GUI callbacks never block on `raw_conn.rx` (handing inbound messages into a `4 MiB` async ingress buffer drained into `raw_conn.rx`, emitting pure-backpressure threshold `$ack` / `204` strictly as `raw_conn.rx` accepts them — zero zero-ack stall timers!). `mount_ipc(rt_handle, router, shell_host)` calls `router.attach_connection_on(&rt_handle, ...)` for each verified `(docGen, connGen)` connection, calls `router.set_view_tracker(...)`, and wires `DeepLinkQueue`, `appState`, `readyAck`, and `bootFatal`.
- **`MemoryPair`, `MemoryTransportFactory` & `TestClient` (`desktop_common_ipc::testing`):**
  - `MemoryPair::new(principal)` (single-use auth bypass, no `10 s` handshake timeout, default test `EndpointId` `{ view_id: "test-view-N", doc_id: "test-doc-N", window_id: "test-window-1", frame_id: "main", view_kind: ViewKind::Window, origin: "http://memory.test" }`) and `MemoryPair::with_auth(origin, cookies)` (single-use real-auth) store `Mutex<Option<RawConnection>>` so `p.mount(&router)` (takes server endpoint once via `router.attach_connection`, panics on double mount) and `p.client_transport()` (takes client endpoint once) both take `&self`.
  - **`MemoryTransportFactory::new(&router, origin, cookies_fn)`** (multi-connection real-auth harness): exposes **`pub fn connect(&self) -> TestClient`**, creating a fresh `RawConnection` pair on each call, attaching the server half via `router.attach_connection` with current `cookies_fn()`, and returning a fresh `TestClient` — cleanly exercising multi-connection `authenticate()`, `recent_revocations`, credential replacement, and `revoke_sessions` without contradicting `MemoryPair`'s take-once semantics!
  - **Shared `Arc` client driver lifetime & manual `Debug`:** `TestClient` and every `<Service>Client` / `Subscription<T>` handle (with **manual `impl<T> std::fmt::Debug for Subscription<T>`** printing `Subscription { service, signal, id }` so `T` does not need `Debug` and `.unwrap_err()` in `backend-authoring-rust.md:600` compiles cleanly!) returned by `TestClient::service::<C>()` share the same `Arc` driver handle so dropping a temporary `TestClient` (`TestClient::new(pair.client_transport()).service::<TodosClient>()`) keeps the transport alive while any service client or subscription remains alive!
  - **`router.flush_signals().await` returns `()`** (matching `backend-authoring-rust.md:594`): captures each mounted pair's current outbound FIFO tail sequence at enqueue time and awaits delivery **all the way through the mounted `TestClient`'s subscription dispatch channels** (not merely `raw_conn.tx` handoff!), retaining any overflow/close failure through the next flush call and **panicking loudly** if any mounted pair closed, overflowed, or saturated its test subscription channel before delivering — guaranteeing `sub.try_recv().unwrap()` is 100% deterministic!
