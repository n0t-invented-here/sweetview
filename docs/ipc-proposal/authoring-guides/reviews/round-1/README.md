# Round 1 Adversarial Reviews — Synthesis & Action Plan

Three independent, clean-slate, read-only adversarial reviews were conducted on Draft 1 (`89f70d8`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Major design flaws | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Major design flaws | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Major design flaws | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

All three reviewers understood the design-driven premise, respected the zero-TCP-in-desktop and transport-invariance constraints, and independently converged on the same core structural defects. None of the reviews were off-target or required discarding.

---

## Summary of Feedback by Consensus

### 1. Unanimous Consensus (3/3 Reviewers)

1. **Non-reactive `capabilities.has(...)` before `Welcome`:** Reading `capabilities.has(...)` synchronously during initial render before the async `Welcome` handshake completes returns `false` and never triggers re-render when capabilities arrive or change on reconnect/re-auth. Capability derivation also diverged between Bun (`undefined` method, not marked optional in contract) and Rust (`#[ipc::optional]` + `&self`-only `supports_*` with no endpoint/principal context).
2. **Iframe attachment bootstrap race, sandbox escape, and trust boundary:**
   - Parent `useEffect` calling `attachIframe` races child `createIpc({ fallback })`, letting fast iframes fall back to unrestricted WS or drop early ports.
   - `sandbox="allow-scripts allow-same-origin"` on same-origin plugins allows trivial sandbox escape to `window.parent`.
   - `attachIframe` only depended on `[origin]`, missing same-origin `src`/navigation reloads and `MessagePort` liveness/revocation.
   - Native webview transport injection lacked a mandatory main-frame + allowlisted-origin restriction, and parent-reported `frameId`/`origin` cannot be trusted by the backend without server-minted attenuated grants and sub-session multiplexing.
   - Reserved bridges (`lifecycle.ready`, `reportFatal`, `getLaunchContext`) were not denied to untrusted iframes by default.
3. **`EndpointId` conflates view, document generation, and session; `Target.active()` is unscoped:**
   - Durable `viewId`, per-load `docId` (generation), and ephemeral `sessionId` were collapsed into `clientId`; `openView` returned `viewId` that existed nowhere in `EndpointId` or `Target`; tab tear-off mutates `windowId`.
   - `Target.active()` had no principal/user scope (broken in multi-tenant SaaS, multi-replica deployments, macOS zero-window state, and focused modal dialogs).
   - Focus updates in browsers require an explicit protocol frame (`ViewState`), not OS-only assumptions.
4. **Under-specified wire protocol & Contract IR ("6-frame" miscount):**
   - Rust §8 referenced a "6-frame binary protocol" while the guides named 12+ frames with no concrete wire codec (CBOR/MessagePack), no `maxFrameBytes` negotiation, no upload (`client-to-server`) `Credit` backpressure, no `int64`/JS `2^53` precision rule, and an unresolved Rust `Option<T>` (`null`) vs. Zod `.optional()` (absent) mismatch.
   - Standard Schema is validation-only (not an introspection IR), leaving Journey C (Python/C++) without a concrete Contract IR.
   - Native webviews (WKWebView/Android/WebView2) restrict raw JS↔native binary push; the guarantee must be stated accurately as 8-bit clean binary framing end-to-end with transport-internal framing/side-channel where required by the OS engine.
5. **Reverse RPC (`clientCalls`) fails open, lacks handler stacking, cardinality, timeouts, and cross-replica routing:**
   - `.catch(() => ({ allow: true }))` / `.unwrap_or(true)` fails open on timeouts/disconnects/missing handlers, losing unsaved work.
   - React `useEffect` re-registering handlers on `[isDirty, saveNow]` creates churn gaps; multiple editors in one view (split panes/in-UI tabs) have no duplicate/stack/veto policy.
   - `callClient(Target.window(...))` is cardinality-unsound when a window contains multiple native tabs/iframes.
   - `SignalBroker` covered signals only, leaving multi-replica SaaS reverse calls broken.
6. **Deep-link delivery races, cold-link replay, and hash-routing collision:**
   - `getLaunchContext: () => ({ deepLink: shell.initialDeepLink })` replays the cold-start deep link on every secondary window, dialog, iframe, and reload.
   - Warm links via fire-and-forget `Target.active()` signals drop if the app is booting, unfocused, or has zero open windows.
   - Advising hash routing (`app://main/#/route`) collides with `#section-3` fragments, breaks SaaS URL parity, and `toAppRoute` mishandles Universal/App Links (`https://...`).
7. **SaaS auth lifecycle gaps:**
   - Rejecting WS upgrades with HTTP 401 yields opaque browser close code `1006` (infinite reconnect banner, dead `UNAUTHENTICATED` middleware, no anonymous pre-login state, no login/re-auth/revocation lifecycle on long-lived sockets).
   - App auth middleware blocked reserved `lifecycle.*` calls; frontend `FORBIDDEN` redirected authenticated users/iframes to `/login`.
8. **Signal authorization, parameterized topics, snapshot-vs-subscribe races, and vacuous tests:**
   - Unparameterized `todos.on.itemAdded` broadcast across an entire org (`scope: org:${orgId}`) and filtered client-side (intra-tenant leak + O(org) fanout).
   - No subscribe-ack, no per-topic sequence/revision recipe for snapshot+subscribe or reconnect resync, no slow-consumer policy, and both Bun/Rust isolation tests were vacuous (no subscribe-ack or positive control).
9. **Stream interruption/commit hazards, Bun generator abort, duplex streams, and Rust zero-copy:**
   - Both upload examples could commit truncated files on ambiguous EOF/cancel/error; Bun's `for await` parked on I/O cannot unwind unless `ctx.signal` is passed to the reader; Rust's "zero-copy" snippet called `Bytes::copy_from_slice` and `break`ed on cancel without emitting a `CANCELLED` terminal outcome.
   - Guides advertised "bidirectional streams" while only defining two unidirectional directions (no `duplex` stream).
10. **Cross-document contradictions, ambient-authority paths, fatal error overkill, and missing media URLs:**
    - Inconsistent APIs across guides (`createIpc` vs `createClient`, `server.waitForReady` vs `router.waitForReady`, `#[ipc::contract]` vs `define_contract!`, invisible Rust trait stripping / `supports_*`, Rust vs Bun validation rules, `Bun.CryptoHasher` in portable core, `shell` naming collision, `isRpcError` arity, missing Rust derives/types).
    - `files.readStream({ path })` exposed ambient filesystem paths instead of unifying on scoped opaque `ResourceHandle`s; buffering large media into JS `Blob` OOMs without a URL-addressable resource primitive (`getResourceUrl`).
    - Wiring all `window` `error`/`unhandledrejection` events to `lifecycle.reportFatal` → `shell.showFatalError` kills healthy windows while missing pre-module-eval crashes.
    - Missing dev-server default-deny `allowedOrigins` (CSWSH vulnerability on localhost), missing rolling-deploy `version` negotiation, missing dialog result channel (`closeView`), missing mobile lifecycle (suspend/resume, renderer termination, Android back), and missing hybrid desktop+SaaS (two-peer) pattern.

### 2. Points Explicitly Rejected (Will Not Change)

- **Renaming `@mrowr/desktop-common-ipc` (Fable §4):** Rejected — package naming is a fixed project requirement.
- **Replacing capability discovery with a full client-side local-service router engine (Fable #7.7):** Rejected — embedding a duplicate RPC router inside the client blurs transport invariance and protocol boundaries. Instead, we will make `capabilities` reactive, clearly document synchronous browser user-activation fallbacks (`<input type="file">`, `window.open`, `navigator.clipboard`), and document the multi-peer hybrid pattern (`hostIpc` + `cloudIpc`) for desktop apps connected to remote SaaS backends.
- **Dropping Zod / Standard Schema authoring in Bun in favor of raw hand-authored JSON IR (Fable #7.2):** Rejected — we keep Standard Schema authoring ergonomics in TypeScript and define the exact portable introspectable subset that compiles to the normative Contract IR.

---

## Revision Plan (Round 1 → Draft 2)

To resolve every consensus flaw cleanly while keeping the authoring guides sharp and readable for humans and AI agents:

1. **Add a concise normative [`protocol-and-ir-spec.md`](../../protocol-and-ir-spec.md) (summarized in `README.md`)** defining:
   - Exact frame catalogue (including `Hello`, `Welcome`, `Call`, `CallOk`, `CallErr`, `StreamOpen`, `StreamData`, `StreamEnd`, `Credit` in both directions, `Cancel`, `Subscribe`, `SubscribeAck`, `Unsubscribe`, `Signal`, `Ping`/`Pong`, `ViewState`, `SubSessionOpen`/`SubSessionClose`, `SessionUpdate`, `GoAway`), deterministic CBOR (RFC 8949) wire codec, `bytes` / `int53` / `int64` / `optional` (absent) vs `nullable` (`null`) rules, `maxFrameBytes`, byte-denominated credits, control-frame priority, and honest webview 8-bit transport notes.
   - Canonical JSON **Contract IR** shared by Bun (`defineContract` portable subset), Rust (`#[ipc::service]`), and other languages (Python/C++ via WS or non-TCP sidecar pipe/C ABI).
   - Protocol & contract version negotiation (`VERSION_MISMATCH`) and bounded pre-`Welcome` queue / idempotency key semantics.
   - Normative trust model (native shell main-frame + allowlisted origins only; mandatory `authenticate(ctx)` receiving origin; default-deny WS `allowedOrigins` even in dev; server-minted attenuated iframe grants).
2. **Fix Identity, Targeting, Reverse Calls & Cluster Routing across all 4 guides:**
   - Split `EndpointId` into stable `viewId`, per-load `docId`, ephemeral `sessionId`, mutable `windowId`/`tabId?`, unique `frameId` + optional `frameLabel`, `parentViewId?`, `viewKind`, `origin`. Expose reactive `ipc.endpoint`.
   - Principal-scope all `Target` constructors (`Target.active(scope)`, `Target.activePrimary(scope)`, `Target.view(scope, viewId)`, `Target.window(scope, windowId)`, `Target.tab(scope, winId, tabId)`, `Target.frame(scope, frameId)`).
   - Separate single-endpoint `callClient` from scatter-gather `callClients`, require deadlines/timeouts, define `.handle.*` modes (`single`, `stack`, `all` veto aggregation), make `beforeClose` fail-closed, fix React ref handler pattern, and upgrade `SignalBroker` → `ClusterBroker` (supporting signals + cross-replica reverse calls).
3. **Fix Capabilities, Auth, Signals, Streams & Files:**
   - Make `capabilities` reactive (`capabilities.ready`, `capabilities.on.change`, `useCapability`), declare `optional: true` explicitly in both Bun & Rust contracts, and derive per-session capabilities via one uniform `(endpoint, auth)` policy hook.
   - Move authentication into `Hello`/`Welcome` with first-class anonymous principals, `ipc.session`, `lifecycle.reauthenticate`, server-pushed `sessionRevoked`, and separated `systemMiddleware` vs `serviceMiddleware` (with operation metadata!).
   - Add parameterized, server-authorized signal topics (`onSubscribe`), `sub.ready` subscribe-ack, sequence-numbered snapshot+subscribe & reconnect resync recipe, and declared slow-consumer policies.
   - Fix stream terminal outcomes (explicit `StreamEnd { ok: true }` vs abort so interrupted uploads never commit), add `duplex` streams, pass `ctx.signal` into Bun readers, use `BytesMut` in Rust, unify `files` on scoped opaque `ResourceHandle`s (eliminating ambient `path`), and add `getResourceUrl({ handle })` for Range-seekable `<video>`/`<img>` media.
4. **Fix Iframes, Deep Links, Custom Schemes, Dialogs, Mobile & Hybrid Mode:**
   - Redesign iframes: child-initiated handshake (`mode: 'iframe'`), remove `allow-scripts allow-same-origin` with same-origin content, reattach on `src`/navigation with heartbeat liveness, server-minted attenuated grants, default-deny `lifecycle`/`handle.*`, typed `allow` schema.
   - Redesign deep links: ordered, acknowledged, consume-once per-view delivery (`deliveryId` + `ackDeepLink`) with pre-normalized validated `AppRoute` (supporting `my-app://` and Universal/App Links); require standard secure custom resource origins (`app://main/`) supporting history path routing (drop hash-routing recommendation).
   - Add modal dialog result lifecycle (`openView` / `closeView` / `on.viewClosed`), mobile lifecycle (`appStateChange`, `backRequested`, renderer termination), split `reportFatal` (boot-only) from runtime error reporting, and document hybrid desktop+SaaS (`hostIpc` + `cloudIpc`).
5. **Eliminate all cross-doc contradictions & snippet defects:**
   - Unify `createIpc` (lazy connect, scoped instances for parallel tests + `ipc.reset()`), `router.waitForReady(predicate?)`, `host` contract service name (avoiding collision with `shell` runtime), Rust proc-macro ergonomics (no invisibly stripped signal methods or hidden `supports_*` — explicit associated/descriptor types + declarative validation attributes matching Bun 100%), `crypto.subtle` in Bun core, accurate mobile runtime guidance, complete compiles-clean snippets, and non-vacuous isolation tests with subscribe-ack + positive controls.
