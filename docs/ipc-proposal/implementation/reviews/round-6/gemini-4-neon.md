# Implementation Review Round 6 (`c5d0633`) — Gemini 4 Neon (`gemini-4-neon`, `thought_level: high`)

Thread: `[Implementation Review r6 c5d0633 (Gemini 4 Neon)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A45247c41-d250-4b44-a2b1-76e057ecd3c7)`

---

**`Do not sign off`**

The overall blueprint is remarkably coherent, well-scoped, and YAGNI-disciplined: the plain-JSON + single `0x01` binary wire format, single-FIFO 3-tier outbound writer with atomic open-ID allocation, lock-ordered `TopicRegistry` (`Connections -> TopicState -> active_ops -> outbound`), `c2s`/`s2c` stream state machines, Rust RPITIT + `BoxedService::__new` erasure + Axum 0.8 `Result<WebSocketUpgrade, ...>` design, and M0–M7 milestone ordering are all genuinely sound and ready to build.

However, four concrete blockers (an authoring-guide compile mismatch, a TS/Rust codec parity contradiction, a `MessagePort` backpressure deadlock/unbounded-downlink bug, and a non-secure-context Web Crypto trap) plus six major implementation gaps need minimal targeted fixes before signing off.

---

### Blockers

1. **Rust `SubscriptionFilter` API mismatch breaks authoring-guide compilation**
   - **Citations:** [backend-authoring-rust.md:486](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L486) vs [runtime-rust.md:69-72](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L69-L72).
   - **Problem:** The Rust authoring guide calls `SubscriptionFilter::topic::<ListChangedSignal>(&tenant_id, &user_id, &ListTopic { list_id })`, whereas `runtime-rust.md` specifies `SubscriptionFilter::for_signal::<S>(&topic).tenant(t).user(u)`. Implementing `runtime-rust.md` literally will fail to compile the authoring guide.
   - **Minimal fix:** Specify `SubscriptionFilter::topic::<S>(tenant_id, user_id, &topic)` in [runtime-rust.md:72](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L72) (either replacing or alongside `for_signal`).

2. **`t.json()` / `serde_json::Value` safe-integer rule is contradictory between TS and Rust**
   - **Citations:** [wire-and-transport.md:123](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L123), [contracts-and-codegen.md:89](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L89), [contracts-and-codegen.md:132](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L132), [conformance-and-milestones.md:12](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md#L12).
   - **Problem:** Rust `IpcValidate` on `serde_json::Value` is specified to reject *"raw JSON integers outside `±(2^53 - 1)`"*, while TS `t.json()` is specified to reject *"integers outside `±(2^53 - 1)`"* after `JSON.parse`. In JavaScript, **every** finite IEEE-754 float with `|v| >= 2^53` (including `1e20` and `9007199254740992.0`) has `Number.isInteger(v) === true` and `Number.isSafeInteger(v) === false` — JS cannot distinguish raw JSON integer `9007199254740992` from float `9007199254740992.0` or `1e20` post-`JSON.parse`. Meanwhile, `serde_json` parses `1e20` and `9007199254740992.0` as `Float` (`is_f64()`), not raw integers. As written, `{"x": 1e20}` and `{"x": 9007199254740992.0}` are accepted by Rust and rejected by TS.
   - **Minimal fix:** Pick one identical predicate across TS and Rust:
     - **Option A (recommended YAGNI):** `t.json()` / `serde_json::Value` accepts all finite JSON numbers (rejecting only `NaN`/`Infinity` and `__proto__`; exact 64-bit ints use `t.int64()`), or
     - **Option B:** Both TS and Rust reject *any* number in `t.json()` / `serde_json::Value` with `|v| > 2^53 - 1` (regardless of integer vs float token syntax).

3. **Sandboxed iframe `MessagePort` `inFlightBytes` leak (permanent child deadlock) & unspecified parent S→C `port1` backpressure**
   - **Citations:** [wire-and-transport.md:43](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L43), [runtime-ts-bun.md:65-66](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L65-L66), [runtime-ts-bun.md:69](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L69).
   - **Problem (1 — C→S deadlock):** `wire-and-transport.md:43` and `runtime-ts-bun.md:65` state that parent's `port1` credits `consumedBytes` *"strictly when the child's frame is dequeued and handed off to the parent's `transport.send()`"*. However, child frames dropped on `parentDisconnected`/suspension (`runtime-ts-bun.md:69`) and late continuation frames silently dropped as retired-IDs (`runtime-ts-bun.md:66`) are never handed off to `parent.transport.send()`. Without crediting dropped frames toward `consumedBytes`, the child's `port2` `inFlightBytes` leaks permanently until hitting `ADAPTER_WINDOW = 1 MiB` and wedging `onDrain`.
   - **Problem (2 — S→C unbounded/blocking gap):** `runtime-ts-bun.md:65` specifies bidirectional `port_ctrl { op: 'ack' }` (`ADAPTER_WINDOW = 1 MiB`), and Tier 2 caps C→S child egress (`CHILD_OUTBOUND_LIMIT`), but nothing specifies what parent's `port1` does when `port1` hits `ADAPTER_WINDOW` on **S→C** traffic (e.g., a stalled or rogue child subscribed to a signal burst that stops sending `port_ctrl` `ack`). Parent cannot block its own `transport.onMessage` reader or buffer unboundedly.
   - **Minimal fix:**
     1. Specify that `port1` credits `consumedBytes` whenever a child frame leaves the parent bridge — whether handed off to `parent.transport.send()`, dropped on `parentDisconnected`/suspension, or dropped as a retired-ID frame.
     2. Specify a non-blocking per-child S→C downlink buffer cap on `port1` (e.g., `CHILD_DOWNLINK_LIMIT = 1 MiB + 64 KiB`); exceeding it detaches **only `cid`** (sending `detachChild` to the server) without stalling the parent connection.

4. **Non-secure-context Web Crypto trap in opaque sandboxed iframes and WKWebView custom schemes**
   - **Citations:** [wire-and-transport.md:173](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L173), [wire-and-transport.md:213](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L213), [wire-and-transport.md:223](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L223), [runtime-ts-bun.md:12](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L12), [conformance-and-milestones.md:58](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md#L58), [conformance-and-milestones.md:79](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md#L79).
   - **Problem:** Both opaque sandboxed iframes (`sandbox="allow-scripts"` without `allow-same-origin`, mandatory in v0.1) and WKWebView custom schemes (`app://localhost`) have `window.isSecureContext === false`. In WebIDL, `crypto.randomUUID()` and `crypto.subtle` are `[SecureContext]`-only (`undefined` in both environments), whereas `crypto.getRandomValues()` works everywhere. Using `crypto.randomUUID()` for `docId`/`cid`/`docNonce` will throw at runtime in iframes and WKWebView, and M3a/M7a currently treat `crypto.subtle` on `app://localhost` as an expected capability without acknowledging that WKWebView custom schemes are non-secure contexts unless using private WebKit SPI (disallowed on iOS App Store).
   - **Minimal fix:** Explicitly require `crypto.getRandomValues()` (never `crypto.randomUUID()`) for all browser/iframe/preload ID/nonce generation, and update M3a/M7a + `wire-and-transport.md:223` to document the WKWebView custom-scheme `isSecureContext` / `crypto.subtle` constraint explicitly.

---

### Major Gaps

1. **`useSyncedResource` microtask race between `sub.closed` and `lifecycle.on.reconnected()`**
   - **Citations:** [wire-and-transport.md:183](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L183), [runtime-ts-bun.md:31](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L31), [runtime-ts-bun.md:50](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L50).
   - **Problem:** Because `sub.closed` is a `Promise`, resolving `sub.closed` schedules `.then(...)` on the microtask queue. If the reconnect path resolves `sub.closed` and invokes `lifecycle.on.reconnected()` callbacks in the same turn, `useSyncedResource`'s `reconnected` callback runs *before* its `sub.closed.then(...)` handler and may trigger a `load()` on a revoked subscription.
   - **Minimal fix:** Record a synchronous `closed` boolean on the module-private `WeakMap` subscription metadata (checked synchronously in `useSyncedResource`'s `reconnected` listener) and settle each failed re-sub's `closed` promise inside its individual promise before `Promise.all` settles.

2. **Iframe `childMaxId` / `nextId` monotonicity across `parentReconnected`**
   - **Citations:** [runtime-ts-bun.md:66](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L66), [runtime-ts-bun.md:70](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L70).
   - **Problem:** On `parentReconnected`, the child reuses the same `MessagePort` and replays active `sub_open`s. If `createIpc({ mode: 'iframe' })` resets its `nextId` to `1` on reconnect (as normal WS clients do) while `port1` keeps `childMaxId`, `port1` will reject the replayed `sub_open` (`id <= childMaxId`) and detach the child.
   - **Minimal fix:** Specify that `mode: 'iframe'` clients keep `nextId` strictly monotonic across `parentReconnected` (and `port1` never resets `childMaxId`, which also prevents stale pre-disconnect frames from being misclassified as new opens).

3. **`ipc.attachIframe` must queue `ctrl { op: 'attachChild' }` until parent reaches `'open'`**
   - **Citations:** [runtime-ts-bun.md:57](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L57) vs [wire-and-transport.md:62](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L62).
   - **Problem:** `wire-and-transport.md:62` treats any `ctrl` sent before `welcome(ok=true)` as a connection-fatal protocol error, but `runtime-ts-bun.md:57` says `attachIframe` triggers lazy connect if `'idle'` and sends `ctrl { op: 'attachChild' }` without specifying that `attachChild` must wait until `welcome(ok=true)` and bind `cid` to that `welcome`'s `connGen` and `(tenantId, userId)`.
   - **Minimal fix:** Explicitly note in `runtime-ts-bun.md:57` that `attachChild` queues until parent reaches `'open'` (after `welcome(ok=true)`).

4. **WebView2 `{"$init":1}` must be one-shot per `docGen`**
   - **Citations:** [wire-and-transport.md:211](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L211).
   - **Problem:** A duplicate `{"$init":1}` on the same `docGen` is not explicitly rejected/ignored; re-running buffer allocation or `PostSharedBufferToScript` would corrupt live ring buffers or re-expose `docToken` to post-boot script.
   - **Minimal fix:** Specify that host honors `{"$init":1}` at most once per `docGen`.

5. **WKWebView `/_ipc_bin/up` must process `X-IPC-Ack` immediately before awaiting `raw_conn.rx`**
   - **Citations:** [wire-and-transport.md:212](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L212).
   - **Problem:** If host waits until after `raw_conn.rx` drains the uplink batch to apply `X-IPC-Ack`, downlink `ADAPTER_WINDOW` credits are unnecessarily coupled to uplink backpressure during simultaneous `c2s` + `s2c` streams.
   - **Minimal fix:** State explicitly that host applies `X-IPC-Ack` immediately on the Main Thread upon receiving `/_ipc_bin/up`, before dispatching the batch to `raw_conn.rx`.

6. **`MediaRouter.registerFile` retains OS file descriptors without a bounded cap**
   - **Citations:** [wire-and-transport.md:217](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L217), [runtime-ts-bun.md:149](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L149), [runtime-rust.md:186](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L186).
   - **Problem:** Retaining open file descriptors for `ttlMs = 3_600_000` (1 hour) with no cap on active grants risks `EMFILE` on macOS (default soft `ulimit -n` is `256`).
   - **Minimal fix:** Add a fixed bounded grant cap (e.g., `MAX_FILE_GRANTS = 64` with LRU eviction closing evicted descriptors cleanly).

---

### Nits

1. **Duplicate `stream_end` in `c2s` `Opening` state:** [wire-and-transport.md:138](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L138) should explicitly state that receiving a second `stream_end` while `eofPending == true` is a protocol error (matching `Streaming`).
2. **`emitTo` / `emit_to` `target` parameter order:** `ctx.emitTo(target, ...)` ([backend-authoring-bun.md:166](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md#L166)) and `ctx.emit_to(target, ...)` ([backend-authoring-rust.md:224](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L224)) put `target` first, while `router.emitTo(..., target)` ([runtime-ts-bun.md:94](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L94)) and `router.emit_to(..., target)` ([runtime-rust.md:53](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L53)) put `target` last. Putting `target` first everywhere matches `router.callClient(target, ...)` too.
3. **Rust `ErrorCode` domain variant & `ctx.revoke_subscriptions` / `SessionFilter::user` docs:** [backend-authoring-rust.md:194](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L194), [backend-authoring-rust.md:350-351](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L350-L351), and [backend-authoring-rust.md:477](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L477) rely on `ErrorCode` supporting `PartialEq` + `Display` alongside domain errors (`ErrorCode::Domain(Cow<'static, str>)`), `ctx.revoke_subscriptions::<S>(&topic, user_id)`, and `SessionFilter::user(...)`. Documenting these briefly in [runtime-rust.md:68-72](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L68-L72) keeps the Rust spec self-contained.
4. **`MAX_JSON_DEPTH = 64` root-depth definition:** Explicitly define root wire envelope container = depth `1` (64 nested containers valid, 65 fatal) in [wire-and-transport.md:49](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L49) so TS and Rust cannot drift by ±1.
5. **Forbid `()` / unit fields in `#[ipc::dto]`:** In [contracts-and-codegen.md:134](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L134) & [contracts-and-codegen.md:144](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L144), `Option<()>` under `strict_option` would accept explicit JSON `null` because `()::deserialize` accepts `null`; rejecting `()` as a struct/variant field at macro time prevents this (and matches TS, which has no `t.unit()`).
6. **Loopback guard on dev media servers:** Assert loopback bind address in `startDevMediaServer` ([runtime-ts-bun.md:161](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L161)) and `spawn_dev_media_server` ([runtime-rust.md:234](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L234)) so dev helpers fail closed if misconfigured to `0.0.0.0`.

---

### Alignment, Milestone Order & YAGNI Summary

- **1:1 Authoring-Guide Alignment:** Aside from Blocker 1 (`SubscriptionFilter::topic`) and Nit 2/3, every import, React hook, service contract helper, `Target.*`, `hostService` member, `MemoryPair` / `TestClient` call, and Rust proc macro expansion matches cleanly across all four authoring guides and all five implementation specs.
- **Milestone Order (M0–M7):** Clean — every milestone exit gate depends strictly on deliverables from itself and earlier milestones, and M3a/M7a properly gate native webview OS assumptions behind proof spikes with explicit fallback dispositions.
- **YAGNI & Simplicity:** Strong overall discipline (zero CBOR, zero `0x02` binary-in-JSON, zero `sessionNonce`/in-place `reauth`, zero frame/window negotiation, zero Linux GTK / multi-replica broker bloat in v0.1). No unnecessary subsystems to cut.
