# Implementation Review Round 5 (`322c3b1`) — Gemini 4 Neon (`gemini-4-neon`, `thought_level: high`)

Thread: `[Implementation Review r5 322c3b1 (Gemini 4 Neon)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3Ae82734c1-3e00-4e35-97ed-f5caa498e027)`

---

**Do not sign off**

The proposal is very close to build-ready: the plain-JSON + single `0x01` binary wire format, fixed v0.1 constants, single-FIFO 3-tier outbound queue with atomic open-ID allocation, `c2s`/`s2c` stream state machines, lock-ordered `TopicRegistry` (with `PendingSub` + 5-branch commit), `strict_option` / RPITIT Rust macro design, authoring-guide alignment, and M0–M7 milestone gating are remarkably cohesive and well-scoped.

However, there are **2 concrete blockers** (one guaranteed Axum 0.8 compile failure in the reference implementation and one WebView2 cross-origin security flaw) plus **2 major specification gaps** and **1 clear YAGNI simplification** that should be resolved before sign-off.

---

### Blockers

1. **Two Rust / Axum 0.8 compile errors in `ws_route` ([runtime-rust.md:184-192](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L184-L192))**
   - **Error 1 (`Option<WebSocketUpgrade>`):** Axum 0.8 removed the blanket `impl<T: FromRequestParts> FromRequestParts for Option<T>` in favor of `OptionalFromRequestParts`, which `axum::extract::ws::WebSocketUpgrade` does **not** implement. Line 184 (`ws: Option<::axum::extract::ws::WebSocketUpgrade>`) will fail to compile against `axum = "0.8"`.
   - **Error 2 (`FnOnce` closure capture):** `move |...| async move { ... self.router.clone() ... }` (lines 184–191) moves `self` and `allowlist` directly into the `async move` block, making the handler `FnOnce` instead of `Fn + Clone` as required by `::axum::routing::get(...)`.
   - **Minimal fix:** Extract `Result<::axum::extract::ws::WebSocketUpgrade, ::axum::extract::ws::rejection::WebSocketUpgradeRejection>`, move `let router = self.router;` before `routing::get(...)`, and clone `router` and `allowlist` inside the closure before `async move` (returning `StatusCode::FORBIDDEN` if `!is_allowed_origin(...)`, otherwise `rej.into_response()` on `Err(rej)`).

2. **WebView2 `$init` / `PostSharedBufferToScript` main-frame origin bypass ([wire-and-transport.md:204](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L204))**
   - On WebView2, `WebMessageReceived` fires for **all** frames and `args.get_Source()` returns the *sending frame's* URL, whereas `PostSharedBufferToScript` (on `ICoreWebView2_17`, not `ICoreWebView2`) delivers the buffer and `{ g: docGen, t: docToken }` to the **main frame**.
   - As specified, checking only `origin(get_Source()) == shell.appOrigin` on `{"$init":1}` allows an untrusted top-level page (if navigation to another origin ever occurs) that embeds `<iframe src="https://app.localhost/">` to have the iframe send `{"$init":1}` (`origin(args.get_Source()) == shell.appOrigin`) and trick the host into handing `docToken` and the `READ_WRITE` shared buffer to the untrusted **main frame**.
   - **Minimal fix:** Verify the **main frame's** origin (`origin(webview.get_Source()) == shell.appOrigin`) on `ContentLoading` and before honoring `{"$init":1}` / calling `PostSharedBufferToScript`. Also note feature-detecting `ICoreWebView2_17::PostSharedBufferToScript` alongside `ICoreWebView2Environment12::CreateSharedBuffer`, and tagging the two `PostSharedBufferToScript` calls with their slab direction (e.g., `dir: 'up' | 'down'`).

---

### Major Gaps

1. **`sessionNonce` scoping is underspecified ([wire-and-transport.md:76](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L76), [wire-and-transport.md:170-176](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L170-L176), [runtime-ts-bun.md:80-87](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L80-L87))**
   - `wire-and-transport.md` says `sessionNonce` is "server-issued per authenticated session (rotated on `revokeSessions`)" and compared across reconnects (`prevSessionNonce === nextSessionNonce`), but `RouterState` does not store a per-user/per-tenant nonce table or define how `sessionNonce` is constructed.
   - If an implementer mints a fresh nonce per connection, every normal reconnect fails continuity and `lifecycle.on.reconnected()` / auto-resubscribe never fire. Conversely, if a random `routerBootId` is mixed in, a single-replica server restart will fail every mounted `useSyncedResource` with `UNAUTHENTICATED` instead of transparently resyncing.
   - **Minimal fix:** Explicitly specify `sessionNonce` generation in `RouterState` (e.g., `sessionNonces: Map<string, string>` keyed by `(tenantId, userId)` or `userId`, minted lazily on first auth and rotated strictly on `revokeSessions`, with an explicit choice on whether server restart should preserve or break continuity).

2. **Reconnect re-subscribe rejection / timeout semantics missing ([wire-and-transport.md:177](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L177), [runtime-ts-bun.md:28-31](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L28-L31), [runtime-ts-bun.md:49](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L49))**
   - On session-continuous reconnect, the client re-issues active `sub_open`s and awaits their `sub_ack`s (capped at `10 s` per sub) before firing `lifecycle.on.reconnected()`. Because `sub.ready` already settled on initial subscribe, the spec does not define what happens if a re-issued `sub_open` receives `sub_ack(ok=false, e)` (e.g. ACL revoked while disconnected) or times out after `10 s`.
   - **Minimal fix:** Explicitly specify that a failed or timed-out reconnect re-subscribe removes the subscription from the auto-resubscribe table and settles `sub.closed` with `e` (or `RpcError('TIMEOUT')`) **before** `lifecycle.on.reconnected()` fires, ensuring `useSyncedResource` surfaces the revocation error instead of reloading against a dead subscription.

---

### YAGNI & Simplification

- **WKWebView: drop cross-scheme `ipc-bin://` + CORS `OPTIONS` and use same-origin `/_ipc_bin/` directly ([wire-and-transport.md:205](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L205))**
  - The spec designs a second `WKURLSchemeHandler` (`ipc-bin://down`, `ipc-bin://up`) complete with CORS `OPTIONS` preflight handling (`Access-Control-Allow-*`, `Max-Age`), and then immediately adds a fallback to serve the exact same endpoints at `/_ipc_bin/down` and `/_ipc_bin/up` on `shell.appOrigin` if WebKit hits `Origin: null` CORS rejection on custom schemes.
  - Serving `/_ipc_bin/down` and `/_ipc_bin/up` directly on `shell.appOrigin` as the **only** path eliminates a second scheme handler, eliminates all CORS preflight logic/latency, avoids WebKit's custom-scheme `Origin: null` quirk completely, and retains identical security (`X-IPC-Token` issued strictly by main-frame `WKScriptMessageHandlerWithReply`).

---

### Minor Gaps & Nits

- **WKWebView uplink `httpBodyStream` & drain timing ([wire-and-transport.md:205](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L205)):** Note falling back to `request.httpBodyStream` (capped at `2 MiB`) if `request.httpBody` is `nil`, and state explicitly that `204 No Content` is dispatched **after** the async task finishes draining the batch into `raw_conn.rx` (so backpressure propagates end-to-end without overflowing the `4 MiB` ingress buffer).
- **Out-of-handler `router.emitTo` / `router.emit_to` for `hostService.filesDropped` ([frontend-authoring.md:353](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L353), [runtime-ts-bun.md:94](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L94), [runtime-rust.md:160](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L160)):** OS drag-and-drop occurs outside an RPC handler (`ctx`), so `Router` needs a `router.emitTo` / `router.emit_to` (or internal host emit API) to route `filesDropped` to `Target.view(userId, dropTargetViewId)`.
- **Optional capability syntax on Rust `#[ipc::signal]` / `#[ipc::client_call]` ([contracts-and-codegen.md:67-75](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L67-L75), [contracts-and-codegen.md:150-151](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L150-L151)):** `hostService` marks `filesDropped`, `saveRequested`, `beforeClose`, and `backRequested` as `optionalCapability: true`, but `optional = true` is only documented for trait methods (`#[ipc::optional]`). Document `optional = true` on `#[ipc::signal]` and `#[ipc::client_call]` so `HostService`'s `ServiceSpec` / `export-ts` stays declarative.
- **Re-sending `ctrl { op: 'ready' }` on reconnect ([wire-and-transport.md:93](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L93), [wire-and-transport.md:177](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L177)):** Explicitly note that if `lifecycle.ready()` was already invoked for the document, the client automatically re-sends `ctrl { op: 'ready' }` after reconnect/`reauthenticate()` `welcome` so unacked deep links flush on the new `connGen`.
- **Windows confined open in `MediaRouter` ([wire-and-transport.md:211](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L211)):** `O_NOFOLLOW` is POSIX-only; note Windows handle verification (`FILE_FLAG_OPEN_REPARSE_POINT` / `GetFinalPathNameByHandleW` or `cap-std` in Rust) for zero-TOCTOU symlink confinement on Windows.
- **Child queue ceiling 256-byte edge ([wire-and-transport.md:57-58](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L57-L58)):** `DATA_HIGH_WATER` (`2 MiB`) + `CHILD_OUTBOUND_LIMIT` (`1 MiB + 256`) = `3 MiB + 256`, which exceeds `CHILD_QUEUE_CEILING` (`3 MiB`) by 256 bytes if a parent sits right at `DATA_HIGH_WATER` when a child sends a legal `1 MiB` call. Setting `CHILD_QUEUE_CEILING = 3 MiB + 256` (still leaving `1 MiB - 256` control headroom) avoids that edge.
- **Rust `IncomingStream` `Waker` + `Unpin` ([runtime-rust.md:124-129](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L124-L129)) & `RpcStream::from_reader` bound ([runtime-rust.md:107](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L107)):** Include `waker: Option<Waker>` in `IncomingState` so `IncomingStream<Bytes>` implements `Stream + Unpin` cleanly for `chunks.next().await` ([backend-authoring-rust.md:305](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L305)); `RpcStream::from_reader` can drop its unnecessary `+ Unpin` bound since `tokio_util::io::ReaderStream` handles `!Unpin` readers.

---

### What Passed Cleanly (No Issues Found)

- **1:1 Authoring-Guide Alignment:** Every import, symbol, hook, error code, `Target.*`, `hostService` member, `MemoryPair` / `TestClient` / `createMockRouter` signature, and Rust macro expansion across all 4 authoring guides aligns cleanly with the implementation specs.
- **Milestone Order (M0–M7):** Every milestone's exit gate is strictly self-contained using only deliverables from itself and earlier milestones (including `FakeShellViewTracker` in M1/M6a, split `spec/vectors/codec/` vs `spec/vectors/runtime/`, M5 standalone contract crate compilation via `BoxedService::__new`, and M3a/M7a platform spikes).
- **Concurrency & State Machines:** Single-FIFO 3-tier outbound queueing with atomic ID allocation, `c2s`/`s2c` termination (including 0-byte `eofPending` in `Opening` and full-window EOF discovery), `TopicRegistry` global lock order (`connections -> TopicState -> active_ops -> outbound`), `strict_option` zero-specialization deserialization, and iframe `port1` retired-ID drop + `ping`/`pong` revocation are all technically sound.
