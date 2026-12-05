# Round 1 Adversarial Review — Claude Fable 5.2 (Claude, effort: high)

# Round 1 Design Review: `@mrowr/desktop-common-ipc` Authoring Guides

Scope: only the four files in `docs/ipc-proposal/authoring-guides/` were read; nothing was edited or run. I did not use web search, so platform facts come from memory and the less certain ones are marked "verify". Abbreviations: **README**, **FE** (`frontend-authoring.md`), **BUN** (`backend-authoring-bun.md`), **RS** (`backend-authoring-rust.md`).

---

## 1. Overall Verdict

**Major design flaws.** The authoring surface (proxies, four primitives, `Ctx`, memory-pair testing) is good and worth keeping. The flaws are in what the guides leave unspecified or get wrong underneath it: the wire format, the trust model for injected transports and iframes, multi-tenant targeting, capability timing, reverse-call failure policy, and deep-link delivery. Several canonical snippets contain the bugs the checklists forbid, and the "zero rewrites" claim fails in at least five places: routing mode, close guards, save shortcuts, file picking and view opening.

---

## 2. Critical Design Flaws & Hidden Failure Modes

1. **There is no wire spec, and the one number given is wrong.** (README "Wire & Data Guarantees"; RS §8 "6-frame binary protocol")
   - The guides already name six frames (`Hello`, `Welcome`, `Cancel`, `Credit`, `Subscribe`, `Unsubscribe`) before counting call, result, error, stream item, stream end, signal, client call, client result, ping or go-away.
   - Payload encoding is never stated (JSON, CBOR, MessagePack). A `bytes()` field inside a DTO cannot be "raw bytes, never base64" in a JSON envelope without an attachment mechanism.
   - `u64` (`bytes_written`) maps to `z.number().int()` and silently corrupts above 2^53.
   - serde `Option` serializes `None` as `null`; Zod `.optional()` rejects `null`. Absent-vs-null is undefined.
   - Max frame size, credit unit (chunks or bytes), initial window, ordering of a call's response versus signals emitted during it, and heartbeat are all undefined.

2. **The native injected transport has no origin or frame gating, and auth ignores the endpoint.** (FE §1; BUN §6 Stage 3; RS §6 Stage 3)
   - `authenticate: () => ({ roles: ['owner'] })` takes no argument in Bun; Rust takes `_endpoint` and ignores it.
   - Nothing says which origins or frames receive the injected transport. If the webview navigates to an external link, that page gets owner-level IPC.
   - On stock webviews, document-start injection reaches every frame (Android `addJavascriptInterface` always; WebView2 and WKWebView unless restricted). `createIpc` prefers the host transport over the parent `MessagePort`, so a "sandboxed" plugin iframe binds the full host transport and bypasses `allow`.

3. **The dev server is open to cross-site WebSocket hijacking with owner role over a path-based file API.** (BUN §6 Stage 1; RS §6 Stage 1; `files` contract)
   - Stage 1 has no `allowedOrigins` and a constant owner principal.
   - Any website the developer visits can open `ws://localhost:3000/_ipc` (or go through the Vite proxy) and call `files.readStream({ path })`.
   - `allowedOrigins` appears only in the SaaS example. It must be default-deny everywhere.

4. **The iframe model is unsound as written.** (FE §8; BUN §7; README "Iframes")
   - The canonical example uses `sandbox="allow-scripts allow-same-origin"`. For same-origin content, the frame can reach `window.parent`, strip its sandbox, grab the parent's transport, or in SaaS open its own cookie-authenticated `/_ipc` socket. The allowlist is then decorative.
   - Enforcement is client-side in the parent relay. `frameId` and `origin` are parent-asserted, and `frameId` is a free label, so two `PluginFrame`s both named `'plugin-preview'` collide. README calls it "unique ID per subframe".
   - There is no port handshake. The iframe's `createIpc` cannot know a port is coming, so it either falls back to WebSocket or hangs; a port posted before the frame's listener exists is lost.
   - The effect depends on `[origin]`, not `src`. A navigated iframe keeps a dead port or leaks it to a new document. Opaque-origin sandboxes force `targetOrigin: '*'`.
   - Reserved bridges are not scoped. A plugin iframe can call `lifecycle.ready()` (premature reveal), `reportFatal()` (which triggers `shell.showFatalError`), and `getLaunchContext()` (deep links carrying OAuth codes, raw `launchArgs`).
   - Nothing says whether a frame can register `.handle.beforeClose` or `.handle.saveRequested` and veto or hijack them. The allowlist syntax (`'on.itemAdded'`, `'*'`) has no form for `handle.*` or streams.
   - Nested delegation, sub-session multiplexing over the parent pipe, per-frame rate limits and liveness are unspecified. `MessagePort` close events are not universal (verify).

5. **`Target.active()`, `Target.window`, `Target.tab` and `Target.frame` are unscoped singletons in a multi-tenant design.** (README "Routing"; BUN §4, §9; RS §4)
   - `router.callClient(Target.active(), …)` has no principal. On a SaaS replica with 10k users, "the focused window" means nothing.
   - The BUN checklist recommends `ctx.emitTo(Target.active(), …)` in general.
   - A browser tab's `windowId` is either client-asserted (spoofable; duplicated by "Duplicate tab" if kept in `sessionStorage`) or server-assigned (changes on reconnect). Either way `Target.window(id)` across a Redis broker is a cross-tenant routing risk unless IDs are principal-scoped.
   - Focus comes from the OS on desktop but must be client-reported on WebSocket. That is a protocol feature the spec does not have.
   - Zero-active is undefined: app in background, tray-only, macOS with no windows, focus in devtools.

6. **WebSocket auth is transport-level and breaks in browsers.** (BUN §5, §6 Stage 2; FE §9)
   - `authenticate` returning `null` "rejects upgrade with HTTP 401". Browser `WebSocket` cannot read the status; it sees close code 1006.
   - The client cannot tell "logged out" from "network down", so it shows a reconnecting banner forever while pre-`Welcome` calls queue and never reject. `UNAUTHENTICATED` is never delivered.
   - The `if (!ctx.auth.userId)` middleware is dead code.
   - There is no anonymous session, no login over IPC (README lists "auth" as a Call use), no re-auth, no revocation on logout or role change, no `ipc.reconnect()`, and no way for the frontend to ask who it is.
   - FE §9 maps `FORBIDDEN` to `redirectToLogin()`. That is a redirect loop for an authenticated user, and it fires in any allowlisted iframe.

7. **`capabilities.has()` is synchronous but `Welcome` is asynchronous.** (FE §2, §7; README "capabilities")
   - Proxies are usable before `Welcome`, and FE §7 calls `capabilities.has('files', 'pickFile')` in the render body.
   - Over WebSocket that returns false on first render and never re-renders; there is no change event. On desktop it may be pre-seeded. The same code behaves differently per transport.
   - Capabilities also change on reconnect (new replica or deploy) and on re-auth, with nothing to observe.
   - README says "permitted for this `EndpointId`", but derivation is purely "was the method mounted". There is no per-principal or per-role hook.

8. **Signals are unparameterized, unauthorized, lossy, and have no backpressure.** (FE §4; BUN §3, §6; README)
   - `todos.on.itemAdded` has no topic. With `scope: org:${orgId}`, every item on every list reaches every member's tab and is filtered client-side. That is an intra-tenant leak and an O(tenant) fanout.
   - No subscription authorization hook is described, and whether middleware runs on `Subscribe` is unstated.
   - The canonical React example fetches a snapshot and then subscribes. An item added in between is lost, or duplicated because the handler appends blindly. There is no subscribe-ack, sequence number or gap detection.
   - The reconnect recipe (`reconnected` → refetch) races auto-resubscribe and overwrites newer signal-applied state with a stale snapshot.
   - A backgrounded or suspended client causes unbounded server-side buffering; there is no drop, coalesce or disconnect policy.
   - `ctx.emit` returns `void`: broker failures are swallowed and there is no emit-after-commit guidance.
   - Echo-to-caller and ordering are undefined. FE §10 asserts the signal arrives before the call resolves, which a Redis broker will not guarantee.

9. **Reverse calls fail open and are underspecified.** (FE §5; BUN §4; RS §4)
   - `beforeClose … .catch(() => ({ allow: true }))` and `.unwrap_or(true)` mean any `NOT_FOUND`, `TIMEOUT`, `DISCONNECTED` or handler exception closes the window on unsaved work.
   - `NOT_FOUND` occurs routinely: the FE example re-registers the handler whenever `[isDirty, saveNow]` change, and StrictMode double-mounts.
   - Undefined: two handlers for one call (split editors), a multi-endpoint target such as `Target.window` with tabs, dialogs and frames (any-veto, first reply, all?), timeouts (hung renderer versus a user reading a prompt), app quit across N windows, OS session-end deadlines, and cross-replica routing (`SignalBroker` is signal-only).
   - `beforeClose` returns `{ allow: false, reason }` with no save/discard/cancel and no owner for the prompt UI.
   - In SaaS nobody ever calls `beforeClose`; `beforeunload` is synchronous. The UI needs a second code path there. The same holds for Ctrl+S (keydown in browsers, and on desktop potentially both keydown and menu accelerator, giving a double save).
   - "replies with `NOT_FOUND` (or falls through cleanly on the host)" is not a spec.

10. **Deep-link delivery is broken in the documented wiring.** (FE §6; BUN §6 Stage 3; RS §6 Stage 3)
    - `getLaunchContext: () => ({ deepLink: shell.initialDeepLink })` returns the cold link to every view forever. A second window, a dialog, an iframe, and every reload or HMR re-navigates with `replace: true`. FE claims "buffered until queried"; Bun implements "always".
    - Warm links go as a fire-and-forget signal to `Target.active()`. The app is in the background when a link is clicked, the target may still be booting (it subscribes in a post-mount `useEffect`), or there may be no window. The link is silently dropped.
    - Routing policy (new window, or the window already showing that doc) is hard-coded in the entrypoint.
    - `toAppRoute` treats the URL host as a path segment. Hosts are lowercased and parsed inconsistently for non-special schemes across JS engines and Rust's `url`. `my-app:///x`, `my-app:x` and `my-app://x` all differ.
    - Deep links are attacker-controlled and are passed unvalidated to `navigate`.
    - Universal links, app links, file associations and OAuth callbacks (which should return to the initiating view, not `active()`) are absent.
    - The "use hash routing" advice breaks SaaS URL parity, collides with `#section-3`, and is itself a per-target rewrite.

11. **The design assumes a single peer, so `capabilities.has` becomes a desktop check by another name.** (FE §7, §8; BUN §2, §5)
    - There is no framework-owned host contract. `shell` and `files` are app-defined, yet `createDesktopShellService(shell)` supposedly implements them.
    - There are no client-side providers. FE §7 therefore has two flows: native `handles` versus browser `File`.
    - A server-side "web shell adapter" cannot implement `openView({ target: 'window' })`, because `window.open` after an awaited round trip loses user activation and is blocked.
    - Clipboard, theme, drag-and-drop and title in SaaS can only be served in-page.
    - A desktop shell with local host services plus a remote SaaS backend (the commonest real desktop app) has no story: one router, one principal.

12. **Delivery and reconnect semantics are undefined.** (FE §2, §4, §9; README)
    - The pre-`Welcome` queue is unbounded, has no default timeout, and flushes stale intent after a long outage.
    - A mutation in flight at disconnect has an unknown outcome. FE §9's `if (err.retryable) scheduleRetry()` then duplicates it; there are no idempotency keys.
    - `ctx.signal` aborts on disconnect, so a flaky network cancels mutations mid-transaction with no `reason` to distinguish it from a user cancel.
    - There is no protocol heartbeat (load-balancer idle timeouts, half-open mobile sockets, bfcache).
    - There is no backoff or jitter spec. A deploy means every tab reconnects, resubscribes and runs every `reconnected` refetch at once.
    - `version: 1` has no compatibility rule; stale SaaS tabs against a new server are the normal case.
    - `clientId` is a "transport session ID" yet is used as a durable handle in `Target.frame`, `parentClientId` and `shell.markViewReady`. `openView` returns a `viewId` that appears nowhere in `EndpointId` or `Target`.

13. **There is no contract IR, so Journey C is an assertion.** (BUN §2; RS §2, §8; README parenthetical)
    - Standard Schema is a validation interface, not an introspection one. A language-neutral descriptor cannot be derived from "any Standard Schema" (transforms, refinements, defaults, `bytes()`).
    - The Rust exporter emits "static runtime descriptors" claimed to be "the exact format consumed by `createIpc`", while the TS-first contract is Zod objects. Whether the client validates, and whether `createMockRouter` works on a Rust-generated contract, is unstated.
    - Validation diverges: Bun rejects `limit: 500` and `name: ''` by schema. Rust clamps with `.min(200)`, trims, measures `len()` in bytes, and does not validate `rename_list` at all.
    - For Python or C++, "in-process native webview binding" is undefined. There is no C ABI and no non-TCP sidecar transport (stdio, named pipe, UDS).

14. **"Raw binary, never base64, never fetch" is not achievable on stock system webviews.** (README; FE §6 note)
    - WKWebView script messages carry property-list types only. `addJavascriptInterface` is strings. WebView2 `postMessage` is JSON or string (verify ArrayBuffer support in the web-to-host direction).
    - Real frameworks get binary via a custom-scheme fetch side channel, which FE explicitly disclaims ("never depends on `fetch()`").
    - iOS mandates WKWebView. Either the framework ships Chromium everywhere, or the guarantee must become "8-bit clean at the protocol level; the transport may use a scheme-handler body channel".
    - The injected-transport ABI is also unversioned against the app-bundled client library.

15. **There is no URL-addressable resource story.** (FE §3, §6, §11)
    - `loadPreview` buffers the whole file into a `Blob`.
    - `<img>`, `<video>` with range requests, downloads, wasm streaming compilation and caching all need URLs.
    - The guide bans `fetch` to custom schemes and offers no `urlFor(handle)` abstraction (HTTPS signed URL in SaaS, scheme handler in the shell, same authorization).
    - Custom-scheme consequences are waved off: secure-context status, service workers, storage origin stability across versions and platforms, CSP, and `ctx.endpoint.origin` differing by OS.

16. **Stream edge cases.** (BUN §3; RS §3; FE §3; README)
    - Bun: an async generator suspended at `await` inside `for await (… of reader)` cannot be interrupted by `return()`. Checking `ctx.signal.aborted` at the loop top does nothing for a log tail waiting on its next line, so `finally` never runs and handles leak. Rust does this correctly with `select!`.
    - FE and README advertise "bidirectional streams", but the contract has only two unidirectional directions. There is no duplex stream for a PTY or interruptible AI session.
    - Upload early-reject (server errors mid-stream, client source cancellation) is undefined.
    - `file.stream()` relies on `ReadableStream` async iteration, which was historically missing in WebKit, the stated mobile target (verify).
    - `timeoutMs` on a stream is ambiguous (total or idle). There is no resume, and no interleaving or priority rule to stop a bulk stream starving calls.
    - RS advertises "zero-copy `Bytes`" and then calls `Bytes::copy_from_slice`.

17. **Threading and re-entrancy is a framework guarantee in Rust and an author rule in Bun.** (RS §6 note; BUN §7)
    - Rust: handlers run on Tokio, off the GUI thread.
    - Bun: "never block an RPC handler…" is left to the author, with no statement of where the JS loop sits relative to the native GUI thread.
    - Native modal pickers run nested message loops, so the result is re-entrant dispatch or a deadlock. A synchronous CPU-bound handler in in-process Bun stalls IPC for every window.

18. **Fatal reporting equates "uncaught" with "fatal".** (FE §6)
    - `unhandledrejection → reportFatal` combined with desktop `onViewFatal → shell.showFatalError` means any stray rejection can kill the view. The un-awaited `lifecycle.ready()` in the same guide is one candidate.
    - The listeners are registered after all static imports evaluate, so module-evaluation errors (the "broken bundle" case this exists for) are missed.
    - `ready()` idempotency under StrictMode, after reconnect, and from dialogs or iframes is undefined.

19. **The canonical `files` service is ambient authority.** (BUN §2, §3; RS §2, §3)
    - `readStream({ path })` and `writeStream({ path })` accept client paths with no traversal rule.
    - Desktop storage is rooted at the documents folder, so any XSS becomes file-system read and write.
    - `handles: string[]` has no stated scope (endpoint or principal), lifetime, or survival across reload. Agents will copy this.

---

## 3. Cross-Document Contradictions & Parity Gaps

| Topic | Frontend / README | Bun | Rust |
| :--- | :--- | :--- | :--- |
| Contract macro | README: `#[ipc::contract]` | `defineContract` | `define_contract!`; `#[ipc::contract]` never appears |
| Optional capability | "what the server mounted" | Set the method to `undefined`; `pickFile` is not marked optional in the contract | `#[ipc::optional]` in the contract, a default `Err` body, and `supports_pick_file()`, which is not declared in the trait |
| "Automatically excluded" | — | Automatic | Manual: `supports_*` and the method body can disagree |
| Unavailable-call error | No reverse handler → `NOT_FOUND`; iframe → `FORBIDDEN` | `CAPABILITY_UNAVAILABLE` ("omit or throw") | `capability_unavailable` |
| Input validation | — | Schema-enforced before middleware | Hand-written, with different rules (trim, clamp, none on rename) |
| `search.limit` | — | `.default(50)`, reject above 200 | `Option<u32>`, clamp to 200, allows 0 |
| Integer widths | — | `z.number().int()` | `u32` / `u64` |
| Reverse call API | `shell.handle.x` | `router.callClient(target, 'shell', 'saveRequested')` (stringly); `ctx.callClient: ClientCaller` (shape undefined) | `router.call_client(target, ShellClientCalls::X, ())`; none on `Ctx` |
| Constant naming | — | — | `TodosServiceSignals` versus `ShellClientCalls` (not `ShellServiceClientCalls`) |
| Signal emit | `ctx.emit('listAdded', …)` in the mock | Bare string; `Ctx` is not service-typed | Typed constant; the trait signal methods are declared but never implemented or called |
| Subscribe | Sync `on.x(cb)`, no ack | Same | `subscribe_list_added().await` |
| Readiness barrier | `server.waitForReady()` | `router.waitForReady()` | Not mentioned |
| Authenticate signature | — | WS: `(req)`; desktop: `()` | WS: `(headers)`; desktop: `(endpoint)` |
| Principal | — | Explicit `{ userId, tenantId, scope, roles }` | `Principal::local("dev")` / `::tenant(a, b)`; scope derivation hidden |
| Lifecycle hooks | — | `onReady`, `onFatal`, `getLaunchContext` | Opaque `deps.lifecycle_hooks` |
| Memory pair | `createMemoryPair()` with no auth | `createMemoryPair({ auth })` | `MemoryPair::new(principal)` returning `(tx, handle)` |
| Client constructor | `createIpc` plus `ipc.useTransport` | `createClient(contract, { transport })`, never defined | `TestClient` |
| Broker location | README: router-level | `createRedisSignalBroker` exported from `-ws/bun`, a transport package | `desktop_common_ipc_ws::broker` |
| Threading rule | README: guaranteed | Author's responsibility | Framework guarantee |
| Stream directions | "bidirectional streams" | Two unidirectional | Two unidirectional |
| `isActive` | Endpoint is not exposed to the frontend at all | Property | Method |

Further defects in the snippets themselves:

- **Rust derives:** request structs derive only `Deserialize` and responses only `Serialize`, yet `TestClient` must serialize requests and deserialize responses. The test as written cannot compile, or it does not exercise the wire.
- **Rust undefined types and deps:** `OpenViewReq`, `OpenViewRes`, `ReadTextReq`, `ReadTextRes`, `SaveRequestedRes` and `BeforeCloseRes` are never defined. `tokio`, `sha2`, `hex`, `anyhow` and the serde imports are missing where used.
- **Rust error leakage:** `RpcError::internal(e.to_string())` and blanket `?` conversions leak internal strings, contradicting the guide's own "DO NOT return raw error strings".
- **FE imports:** `type TodoItem` and `type DeepLink` are imported from `@/ipc`, which does not export them. `isRpcError` is used without import and in two arities.
- **FE unknown service:** `allow: { theme: '*' }` references a service that is not in the contract.
- **BUN import:** `Target` is used in Stage 3 without import.
- **Both isolation tests are vacuous.** Bun asserts `bobSeen` is empty immediately, with no subscribe-ack and no positive control. Rust uses a 50 ms negative timeout. Both pass if delivery is merely asynchronous.
- **The docs break their own rule.** BUN §4 uses a blind `.catch(() => …)`, which FE §11 forbids.

---

## 4. DX Friction (Humans & AI Agents)

- **`shell` means two things:** a contract service and the desktop runtime object, in the same file. Agents will conflate them.
- **Reserved names are unspecified:** `lifecycle`, `capabilities`, `attachIframe`, `useTransport`, `on` and `handle` can collide with services or methods.
- **Void-input options are ambiguous:** `todos.listLists({ signal })` reads as input. Agents will write it.
- **`writeStream(input, source, opts)` is positional** under a "never positional" rule.
- **Every Bun method is implicitly optional.** Forgetting to implement one becomes a silent capability instead of a compile error.
- **The service name is declared twice** (`defineService('todos')` and `services: { todos }`) with no stated winner.
- **Rust needs `#[serde(rename_all = "camelCase")]` on every struct.** One omission produces a silent wire mismatch, and serde features such as `flatten`, `tag` and `with` cannot be reflected by an exporter.
- **Rust trait magic:** signal and client-call methods are declared but stripped, and `supports_*` is injected. This is opaque to rust-analyzer and to agents.
- **The `Ctx` shape is hard-coded** to `{ userId, tenantId, scope, roles }`. There is no app-defined context (DB handle, tracer), and middleware `(ctx, next)` sees no service, method or input.
- **The test singleton leaks.** Importing `@/ipc` runs `createIpc`, which calls `fallback()` against a relative URL under `bun:test` unless connection is lazy. `useTransport` in `beforeEach` leaks subscriptions and queued calls with no `reset()`.
- **Error codes are not namespaced or method-typed.** `NOT_FOUND` carries three meanings, and there is no `UNIMPLEMENTED`, `VERSION_MISMATCH`, `PAYLOAD_TOO_LARGE` or `FAILED_PRECONDITION`.
- **Stage 1 cannot exercise desktop features.** Pickers, menus and multi-window need a shell-with-HMR dev mode, which is not described.
- **The Playwright claim is overstated.** "Same suite against the packaged shell via CDP / WebDriver" does not hold for WKWebView on macOS or iOS, nor for native menus and dialogs.
- **The package name says "desktop"** for a library that is also the SaaS and mobile client.

---

## 5. Missing or Weak User Journeys

- **Windows and native tabs:**
  - Tab tear-off changes `windowId`, but `EndpointId` is a handshake snapshot.
  - Discarded or lazy tabs have no endpoint.
  - A view cannot learn its own identity or presentation (dialog, tab or window; opener; chrome or no chrome).
  - Each native tab is a separate JS heap, which contradicts "zero special handling".
- **Dialogs:** no result channel back to the opener, no `closeView`, no modal semantics, no typed view parameters, and no client-to-client primitive. `parentClientId` is unused by any API. The fallback `navigate('/settings')` is not equivalent to a dialog.
- **In-UI tabs versus native tabs:** there is no handler-stack or focus-scope rule for `saveRequested`, and no guidance on migrating between the two models.
- **Menus, tray and accelerators:** no menu definition, no enabled or checked state synced from the active view, no context menus. A tray click with zero windows has no documented home. `router.emit` outside a handler is undocumented, although README lists host-originated signals.
- **Drag-and-drop:** the principal-scoped default would broadcast dropped paths to every window and iframe. Native path capture conflicts with HTML5 drag-and-drop on common webviews, and there is no handle-grant model.
- **Clipboard and theme:** the web platform already handles these in-page. Routing them through the server is wrong in SaaS and redundant on desktop.
- **Mobile:** only the word appears. Android back button, pause, resume and kill, state restoration, permissions, share intents, push taps and safe areas are all missing.
- **SaaS:** login, logout and expiry; sticky sessions; rolling-deploy version skew; frame-level limits before middleware (frame size, concurrent streams, subscription count); and browser focus reporting.
- **Desktop with a cloud account**, and the OAuth system-browser-to-deep-link callback with PKCE.
- **Custom resource schemes:** SPA fallback, standard-scheme registration, per-plugin origins for iframe isolation, CSP, and the dev-server origin under the shell.

---

## 6. What Works Well (Keep Intact)

- The layer table with a dumb frame pipe as the only transport-aware layer.
- Single request DTOs, structured `{ code, message, retryable, details }` errors, and typed domain codes.
- Synchronous proxies with one bootstrap module, `fallback` as a thunk, and no shell sniffing.
- The `.on` and `.handle` namespacing, with unsubscribe functions returned.
- Credit-based pull backpressure with `AsyncIterable` and `async function*` authoring, and cancellation wired to `AbortSignal` and `CancellationToken`.
- Reverse RPC as a first-class primitive distinct from signals.
- `lifecycle.ready` and `reportFatal` as real RPCs on every transport.
- Capability discovery derived from what is mounted. The idea is right; the timing and derivation need fixing.
- A principal-scoped default for `emit`, and tenant scoping "from day one" even on desktop.
- An injectable `SignalBroker`, and the in-memory pair running the real router with the real client.
- Rust as the source of truth with `export-ts --check` in CI.
- The contract / core / server / desktop package split.

---

## 7. Prioritized Design Recommendations

1. **Write the normative protocol spec before any more guides.** Cover the frame catalogue, one payload encoding (CBOR or MessagePack with native bytes, or JSON plus attachment segments), int64 and absent-vs-null rules, max frame size, credit units, ordering guarantees, ping/pong, go-away, and `Hello`/`Welcome` contents (protocol and contract versions, endpoint, principal, capabilities, limits, resume token).
2. **Define a contract IR (a JSON descriptor) as the single interchange format.** `defineContract` and the Rust macro both compile to it, the TS client consumes only it, and Python and C++ generate from it. Restrict TS schemas to an introspectable subset. Give Rust declarative validation attributes so both backends reject identically. Make camelCase the derive default.
3. **Specify the trust model.**
   - The shell injects the transport into the main frame only, for allowlisted origins.
   - Frame and origin identity is asserted natively, never by JS.
   - `authenticate(endpoint)` is mandatory and receives the origin.
   - WebSocket origin checks default to same-origin deny, including in dev.
   - All view-level `Target`s are principal-scoped.
4. **Redesign iframes.** Use an explicit child-initiated handshake, re-run it per navigation, never combine `allow-same-origin` with same-origin content, give each plugin its own origin, issue framework-generated unique frame IDs alongside a label, deny lifecycle and reverse-call access by default, add a typed allowlist covering calls, streams, signals and handlers, and enforce server-side through a relay-declared grant.
5. **Move auth into the protocol.** Always accept the upgrade, authenticate in `Hello`/`Welcome`, support an anonymous state, deliver `UNAUTHENTICATED` as a real error, add server-pushed session invalidation, and expose `ipc.session` plus re-auth without a page reload. Fix the `FORBIDDEN` example.
6. **Make capabilities and endpoint reactive.** Add `capabilities.ready`, `capabilities.on.change` and `ipc.endpoint`. Declare optionality in the contract in both languages, with one derivation rule, a per-principal filter hook, and one error code.
7. **Add client-side providers and a framework-owned `host.*` standard contract** (files, dialogs, clipboard, views, commands, drag-and-drop). The shell implements it natively and the browser implements it in-page, so the UI has one path. Model save and close as **commands and guards** that the client library bridges to keydown and `beforeunload` in browsers.
8. **Fix signals.** Add parameterized topics with a server-side authorize hook, subscribe-acks, per-topic sequence numbers with gap detection, a first-class snapshot-plus-subscribe primitive, a declared slow-consumer policy per signal, and defined echo and ordering semantics.
9. **Fix reverse calls.** One handler per endpoint with a defined stack rule; explicit aggregation for multi-endpoint targets; liveness separated from reply timeout; fail-closed for guards; cross-replica request and reply.
10. **Rebuild deep links and launch context as per-view, exactly-once, acknowledged delivery.** The host queues until the target view is ready, routes via a host policy hook, and hands the UI a pre-normalized app route (not a parsed custom URL) with a validation hook. Require the shell's scheme handler to support history routing and drop the hash-routing advice.
11. **Define identity lifetimes:** a stable `viewId` versus a per-connection `sessionId`, mutable window and tab attributes, idempotency keys with a queue TTL, a disconnect-versus-cancel `reason`, and a contract compatibility rule with a "client too old" path.
12. **Add a resource-URL primitive** (`urlFor`) served over HTTPS in SaaS and by the scheme handler in the shell. Add a duplex stream. Give Bun an abortable-iteration helper. State honestly that the transport must be 8-bit clean and may use a side channel, and define a C ABI or pipe sidecar transport for other languages.
13. **Make every snippet compile and obey its own checklist,** and replace the two vacuous isolation tests with ack-based positive and negative assertions.