# Conformance Testing & Phased Build Roadmap

**Bun / TypeScript ships first (M0 → M4).** Each milestone is a runnable vertical slice, gated by tagged golden vectors, the authoring-guide snippet harness, and the automated tests listed below. The desktop shell spike **M3a has no dependency on any IPC package**, so it runs first or in parallel with M0, and its outcome is known before M3b is planned in detail. The Rust track (M5 → M7) is summarized in §5 and specified in [`runtime-rust.md`](./runtime-rust.md). No Bun/TS milestone depends on it.

---

## 1. Golden Vectors (`spec/vectors/`)

Wire and runtime vectors are data files (JSON/NDJSON) that any runtime can replay. Contract-walker vectors are small `.ts` fixture files, because a Zod contract is code, not data; they sit next to the JSON vectors and run under `bun test`.

- **`codec/wire/` (M0; normative for every runtime):**
  - **Frames:** every message type and all 7 `ctrl` ops, including `proto !== 1` → `welcome(ok=false, VERSION_MISMATCH)` and `authenticate() = null` → `welcome(ok=false, UNAUTHENTICATED)`.
  - **Binary:** `0x01` pack/unpack, rejecting non-zero reserved bytes, unknown kinds, and 0-byte or oversize payloads.
  - **Envelope:** layer-1 and layer-2 failures (protocol error, including `chunks`/`win` outside `1..=64`) vs layer-3 payload failures (`INVALID_INPUT`, op-scoped).
  - **IDs:** active-ID reuse on open is a protocol error; continuations for unknown IDs are ignored.
  - **Values:**
    - `int53` bounds;
    - canonical `int64` strings (rejecting leading zeros, `-0`, `+`, whitespace and a trailing `\n`);
    - `f64` (`-0` encodes as `0`; `1e400` parses to a non-finite number and the codec rejects it);
    - `t.json()` depth 64 vs 65, `__proto__`, and lone surrogates in strings and keys;
    - optional vs nullable, absent `i`/`o`, an `{}` topic with unknown keys, and duplicate keys (last wins);
    - domain-error `details` (omitted for unit errors, `int64` inside `details`).
  - **Oversize:** a caller-side frame above `MAX_FRAME_BYTES` → local `PAYLOAD_TOO_LARGE`, never sent; an oversize handler reply → `onInternalError` (`INTERNAL`).
  - **Unicode:** scalar counting (`👨‍👩‍👧‍👦`, `🦀`), `White_Space` trim (`\u0085` trimmed, `﻿` not), and a 1 MiB trim stress test.
  - **`TopicKey`:** equivalence (`1` ≡ `1.0`, `-0` ≡ `0`, trimmed ≡ untrimmed, key order).
- **`codec/ts-contracts/` (M0, `.ts` fixtures):**
  - **Zod 4 walker:** rejects extra checks, `z.coerce.*`, `.passthrough()`/`.catchall()`, `t.json()` in topics, and `t.int53({ default: 1 }).optional()`; accepts `t.*` helpers with `.describe()`/`.meta()`. One fixture pins the `zod/v4/core` `_zod.def` shape the walker reads, across the supported `zod ^4.1` range.
  - **Wire schemas:** strict `decode` rejects unknown request keys; strip `encode` drops undeclared repo-row columns; `t.int64()` round-trips through its `z.codec`.
  - **Contract rules:** frozen defaults, unit domain errors, the `stack` `{ handled }` rule, DAG reuse vs recursion, and `z.input` vs `z.output`.
  - **Errors and IR:** `isRpcError` (3 overloads, runtime and types, including a service with no `errors`), `RpcError` `retryable` defaulting to `false`, and `deriveServiceDesc` IR including the canonical `hostService`.
- **`runtime/` (M1):** op-lifecycle **transcripts**, i.e. frame-by-frame client↔server exchanges with expected local outcomes, for:
  - call (ok, error, cancel → terminal reply, timeout);
  - `s2c` (lazy open with `win`, credit, clean and error end, cancel → `stream_end{CANCELLED}`, failed open → `reply(ok=false)` releases the permit);
  - `c2s` (0-byte upload waits for the first `stream_credit`, the first grant sets the window, full-window EOF, `maxBytes` sticky error whether the handler returns or throws, cancel, early `reply(ok)` protocol error);
  - subscribe (ok, `FORBIDDEN`, throw, `SUB_ACK_TIMEOUT`, revoke-while-pending, revoke-while-active, unsubscribe-while-pending keeps counting until `onSubscribe` settles);
  - reverse call (`single`/`stack`/`all`, `NO_HANDLER`, cancel);
  - reconnect (continuous, roles-only change, identity change failing every queued call);
  - `sessionRevoked` (`session.on.change` to `null`, then `on.revoked` once; the next `welcome` flushes work queued after the revocation);
  - the deep-link replay sequence, including a reconnect resend that is deduplicated by `seq`.

  These transcripts replace prose state machines as the normative detail.

*(`codec/rust-macros/` belongs to the Rust track; Bun never runs it.)*

---

## 2. Guide-Snippet Compile Harness (`tests/guide-snippets/`)

The authoring guides are part of the spec, so their code must compile unchanged.

1. **Extract.** `extract.ts` copies every ` ```ts ` / ` ```tsx ` block from `frontend-authoring.md` and `backend-authoring-bun.md` into `out/<guide>/<section>-<n>.tsx`.
2. **Resolve modules** with `tsconfig` `paths`:
   - `@/ipc` and `@/features/{todos,files,auth}/ipc` → the corresponding frontend §1 snippets.
   - `@my-app/{todos,files,auth}-contract` → the backend §2 snippets.
   - `@my-app/core` → a barrel that re-exports the backend §3–§4 snippets (`makeTodosService`, `makeFilesService`, `onMenuSave`, `canCloseWindow`, `buildAppRouter`).
   - Relative imports in those snippets (`../logger`, `../repos/todo-repo`, `../storage`) → small typed stub modules.
   - `@some-shell/runtime` → a stub exporting `createDesktopShell(opts: { appId: string; urlScheme: string }): DesktopShell` (type from `-webview`).
3. **Ambient stubs.** `ambient.d.ts` (one per guide) gives honest types to identifiers the guides deliberately elide:
   - **Frontend:** `getInMemoryAccessToken`, `setInMemoryAccessToken`, `ac`, `signal`, `handle`, `writer`, `toast`, `navigate`, `drawerOpen`, `setDrawerOpen`, `flushDrafts`, `list`, `showInline`, `showToast`, `showPermissionDenied`, `openInPageModal`, `pickViaHtmlInput`, and the components `AccessDenied`, `ReloadBanner`, `ConnectionErrorScreen`, `Splash`, `LoginScreen`, `Banner`.
   - **Backend:** `AppDeps`, `makeAuthService`, `createDevAuthDriver`, `createSqliteTodoRepo`, `createScopedLocalStorage`, `verifySession`, `createProdAuthDriver`, `createPostgresTodoRepo`, `createS3Storage`, `prodLogger`, `onSessionRevoked`, `onListAccessRevoked`, `serveStaticFrontend`, `createLocalAuthDriver`, `createLocalStorageWithNativePickers`, `fakeAuthDriver`, `createInMemoryTodoRepo`, `fakeStorage`, `silentLogger`. Also `makeTodosService` and `makeFilesService`, declared as `typeof import('@my-app/core')['makeTodosService']` (and likewise), because the §4 `router.ts` snippet uses them without importing.
   - **DOM collisions:** an elided identifier that `lib.dom.d.ts` already declares as a global (`name`, declared there as `void`) cannot be ambient. The extractor instead prepends a module-local `declare const name: string;` to each snippet that uses it, which shadows the DOM global under `--strict`.
4. **Prelude.** A snippet with no `import` statements (e.g. the §4 `todos.on.listAdded(...)` fragment or the §6 `useEffect(() => { void lifecycle.ready(); }, [])` fragment) gets `prelude.ts` prepended: React hooks, every export of `@/ipc`, and the feature bindings `todos`, `files` and `auth` from `@/features/{todos,files,auth}/ipc`. Fragments compile as modules (`module: esnext`, `target: es2022`, top-level `await` allowed).
5. **Check.** `tsc --noEmit --strict --jsx react-jsx` with one `tsconfig` per guide:
   - `out/frontend-authoring`: `lib: ["es2022", "dom", "dom.iterable"]`, `types: ["vite/client", "bun-types"]`, plus an `env.d.ts` declaring `interface ImportMetaEnv { readonly VITE_HOST_ORIGINS?: string }` for the §8 plugin snippet.
   - `out/backend-authoring-bun`: `lib: ["es2022"]`, `types: ["bun-types"]` and **no DOM lib**, which also proves the root package's `.d.ts` is DOM-free (`IframeLike`).

   The two test snippets (frontend §9, backend §6) are also **executed** under `bun test` against the real runtime.
6. **Gating:**

   | Milestone | Snippets compiled |
   | :--- | :--- |
   | M1 | Frontend §1–§7 and §9; backend §1–§4 and §6 |
   | M2 | Backend §5 Stages 1–2 |
   | M3b | Backend §5 Stage 3 (Branch A) |
   | M4 | Frontend §8 |

---

## 3. Test Matrix (Bun/TS)

| Area | Required automated tests | Gate |
| :--- | :--- | :--- |
| **Framing & validation** | All `codec/wire` vectors. `JSON.parse` throw / bad envelope closes the connection; bad payload fails only its op with `INVALID_INPUT`. Caller-side oversize → `PAYLOAD_TOO_LARGE` locally, never sent; oversize handler reply → `INTERNAL` via `onInternalError`. `Authenticating` phase rejects every client frame, including a second `hello` | M0 |
| **Calls & terminal frames** | CRUD over lazy `MemoryPair`. Domain error `details` validated and encoded server-side (`int64` → string → `bigint`); an undeclared code or invalid `details` goes through `onInternalError`. Cancel rejects locally at once and the permit is held until the terminal reply: **40 rapid aborts at `MAX_CALLS` never produce `RATE_LIMITED`**. Unregistered service → `CAPABILITY_UNAVAILABLE` on client and server; version skew → `VERSION_MISMATCH`. `createMockRouter().register` accepts both a registered service and `(contract, partialStubs)` | M0 |
| **Streams** | `runtime/` stream transcripts. Lazy `s2c` open and permit queueing above 16. Windows: `win = 32` on WS and `4` in-process; 50 MiB `s2c` and `c2s` with a slow consumer keep ≤ `win` chunks buffered per direction. A 0-byte `c2s` sends nothing before the first `stream_credit`. `abortable` blocked pull runs the generator's `finally`. `fromReadableStream(file.stream())` is an `AsyncIterableIterator` usable directly as a `c2s` producer and cancels the reader before `releaseLock`. `maxBytes` is sticky | M1 |
| **Subscriptions & `useSyncedResource`** | Subscribe-first with buffering from the `subscribe()` call, so an event emitted between `sub_ack` and the start of `load` is applied. Contiguous-`rev` gap → reload, overflow → reload, reconnect → reload. Revocation (`FORBIDDEN`) clears data and sets `error`. **`alice → bob` identity change restarts and shows Bob's data**; a roles-only change does not restart. `refresh()` on a closed subscription reopens it. `error` is always `RpcError \| null`. `SUB_ACK_TIMEOUT` behaves the same on first and replayed opens. Zero events after `revokeSubscriptions` resolves. 300 subscribe/unsubscribe cycles against a slow `onSubscribe` never run more than `MAX_SUBS` handlers at once. Out-of-handler `router.emit` reaches every authorized subscriber in its tenant and no one else. `flushSignals` ordering. The bundled root and `/react` share one `WeakMap` | M1 |
| **Tenancy & ACLs** | Multi-org `alice` (t1 & t2) never sees cross-tenant emits. `charlie` and cross-tenant `bob` get `FORBIDDEN`. Out-of-handler `Target.caller()` matches nothing; `{ tenantId: null }` matches only anonymous connections. Dev warning on the defaulted `'local'` tenant. Typed object-form `router.revokeSubscriptions`; an empty filter rejects `INVALID_INPUT` | M1 |
| **Auth, reconnect & revocation** | Anonymous connect. Infinite backoff (a server down for 30 s then up recovers without app code); `online` retries only with a reconnectable transport. `authProvider()` re-runs on every attempt. `reauthenticate()`: token and cookie flows, single-shot rejection without closing, no `on.revoked` on explicit reauth. Every call queued across an identity change → `UNAUTHENTICATED`. Continuous reconnect flushes calls in parallel with sub replay, then fires `reconnected`. `sessionRevoked` keeps `AuthGate` mounted, fires `session.on.change` (to `null`) and then `on.revoked` exactly once, and a `signIn` queued after it is flushed on the next `welcome`. `ipc.close()` is final. Revocation fence: `revokeSessions` during a slow `authenticate()` → no `welcome`. All of this uses `createMemoryTransportFactory` with mutable cookies | M1 |
| **Reverse calls** | `stack` LIFO, `all` concurrent non-empty, `NO_HANDLER` only with zero handlers, user-thrown `NO_HANDLER` → `INTERNAL`. `callClient` to a target with no live connection → `NO_HANDLER`. Handler `ctx.signal` aborts on cancel and the terminal reply is still sent. `canCloseWindow` fails closed on veto, timeout, empty set, or tracked views without a live connection (`FakeShellViewTracker`); views connected as another user are skipped. `.handle.*` on an unadvertised service is a silent no-op | M1 |
| **WS, origin & liveness** | Bun and Node `403` before upgrade, with one server `warn` per rejected origin and the client's dev `console.warn` after 3 pre-open failures; empty or `'*'` allowlist throws. `createBunWsHandler().upgrade` returns `undefined` on upgrade. WS endpoints keep `viewId = docId` across reconnects. Bun `backpressureLimit`/`drain` and Node `bufferedAmount` drain. Slow consumer: a non-reading client is closed once queued replies and events exceed 4 MiB, and then resyncs. 10 s handshake timeout (injectable clock). Browser 75 s watchdog with sleep/visibility reset (Playwright + clock) | M2 |
| **Media** | `MediaRouter.handle` with `GET`/`HEAD`/`405`/`206`/`416`/`If-Range`/multi-range, a seekable `<video>` in Playwright, a PDF (asserting `Content-Type: application/pdf`, its CSP header and byte-exact body, since headless Chromium does not render PDFs), a short read on shrink, MIME allowlist, tampered/expired URL → `403`. Re-registering the same realpath keeps a playing URL valid; a different realpath → `403` for the old URL. A stable `signingSecret` keeps URLs valid across a dev-server restart. A directory (and on POSIX a FIFO) → `404`, symlink escapes (leaf, intermediate, root) rejected, a file named `..notes.txt` inside the root served, and Windows `\\?\` and case-insensitive containment (on Windows CI). `startDevMediaServer` registers the root synchronously and throws on a non-loopback host | M2 |
| **Desktop shell** | Zero TCP listeners (socket audit). `globalThis.__mrowrIpcConnect` exposed through the preload (string key). Two `createIpc()` clients in one document hold independent connections: closing or reauthenticating one leaves the other open, and frames never cross connections. `welcome.endpoint.docId` equals the host-assigned `docId`, which drives `revealView`. Navigation, reload and crash close the document's transports. `bootFatal` (`error`/`unhandledrejection` listeners) is shown before the first `ready` and ignored after `revealView`. **Text-only runtimes only:** a `stream_end` sent after a binary `POST` never overtakes it, and unfetched downlink bodies are purged on close. Deep links: cold-start buffer, zero-listener hold, throw → replay on next `ready`, ack accepted from any of the view's connections, a reconnect's resend never runs a listener twice. Dialogs: an instant close is never lost, the 32 cap applies to dialogs only, multiple waiters, 5 min retention, `closeView` result visible to the opener even if teardown wins, `openView` rejects absolute and `//host` routes. File grants: picked and dropped handles resolve through `shell.dialogs`, still resolve after 1 h, stop resolving once their view closes; pickers are modal to the calling window. A drop on a view with no live connection is ignored. Media through the protocol handler | M3b |
| **Iframes** | `attachIframe` accepts a real `<iframe>` through `IframeLike`. `allow-scripts`-only sandbox. `parentOrigins` validation (http/https and a packaged custom scheme); `mode: 'iframe'` without `parentOrigins` is a type error. Handshake backoff (0/50/100/200/500 ms, then every 1 s, 10 s cap): the same nonce is ignored and a different nonce (navigation or reload) detaches with `'navigated'`. A navigated document never inherits the grant. Member-level allowlist and version pin enforced by the proxy. Child caps 32/4/64. Redacted `session`. No `clientCalls`. No child handshake or sub-ack timeouts: a parent reconnecting for 30 s does not fail the child's pending ops. Parent reconnect: forwarded in-flight calls fail `DISCONNECTED`, subscriptions replay in the parent, and the child receives `reconnected` so its `useSyncedResource` reloads. Parent identity change and `sessionRevoked` detach (`onDetached` reports the reason), and the guide's principal-keyed `PluginFrame` remounts a working plugin after `alice → bob`. `pagehide` and child `close()` → `closing`. A forged object on the port detaches. Streams obey child credit. A plugin module script served with `Access-Control-Allow-Origin: *` loads in the opaque iframe | M4 |

---

## 4. Roadmap

### M0 — Wire Codec, Contracts & Calls over `MemoryPair`
- **Deliverables:**
  - `spec/vectors/codec/{wire,ts-contracts}/`.
  - `src/wire` (envelope validation, `0x01`, `TopicKey`).
  - `src/contract`: `defineService`, the walker, wire-schema derivation over Zod 4 `decode`/`encode`, `t.*`, `ResourceHandle`, `hostService`.
  - Outbound writer (single FIFO, server slow-consumer limit, same-turn ID allocation).
  - `createIpc` (lazy; `transport` option only), `ipc.use` with calls, cancel and timeout, `ipc.close()`.
  - `createRouter`, `createService`, `serviceMiddleware`, `AuthInfo.require()`, `Principal`.
  - Server-side error mapping (domain `details` codec), `RpcError` and `isRpcError`.
  - `/testing` `createMemoryPair` and `createMockRouter`.
- **Exit gate:** every M0 vector and every "Framing & validation" and "Calls & terminal frames" test is green in `bun test`.

### M1 — Streams, Signals, Reverse Calls, Bridges, Reconnect & React
- **Deliverables:**
  - **Vectors and protocol:** `spec/vectors/runtime/`, `s2c`/`c2s` streams with per-transport windows, `TopicRegistry`, `ctx.emit*`, `router.emit`, typed `revokeSubscriptions`, `revokeSessions` + fence, and `router.flushSignals()`.
  - **Server-side features:** reverse calls with `signal`, `Target.*`, `setViewTracker`, `principalOf`, and the shell control seams (`setControlHooks`, `sendDeepLink`, `sendAppState`). The router always answers `readyAck`.
  - **Client:** the bridges, the reconnect/backoff loop, identity continuity, `reauthenticate()`, the client side of deep links, and the test clock.
  - **Testing and React:** `createMemoryTransportFactory`, `FakeShellViewTracker`, `/react` hooks including `useSyncedResource`.
  - **Harness:** the guide-snippet harness (§2).
  - **No iframe code paths exist in M1.**
- **Exit gate:** all `runtime/` transcripts and every M1 matrix row green. Snippet harness green for frontend §1–§7 and §9 and backend §1–§4 and §6, with both test snippets executed.

### M2 — Browser WS, Bun/Node WS Server, `/host` Media & Reference App
- **Deliverables:**
  - **Browser client:** WS client in the root (`fallbackUrl`/`url`, `bufferedAmount` drain, heartbeat watchdog, origin diagnostics).
  - **`/host`:** `createMediaRouter` and `createFileGrants`.
  - **`-ws`:** `bun.ts` (`idleTimeout`/`sendPings`, `backpressureLimit`, single-handler note), `node.ts`, `origin.ts`, and `dev.ts` (synchronous `startDevMediaServer`).
  - **Reference app:** `tests/reference-app` (Vite + Bun; `todos` + `files` + `auth` + `hostService` capability gates) with a Playwright runner.
- **Exit gate:** WS and Media matrix rows green. The reference app runs Bun Stage 1 on `127.0.0.1` (including a seekable `<video>` and a PDF served with `Content-Type: application/pdf` and a byte-exact body) and Stage 2 (cookie auth, revocation, multi-tenant, a 100 MiB upload over WS) with zero transport imports in frontend code. Snippet harness green for backend §5 Stages 1–2.

### M3 — Desktop Shell (Bun)
- **M3a — Shell runtime spike (no IPC dependency; run first or alongside M0):**
  - **Candidates:**
    - A **Bun-hosted system-webview runtime** (e.g. Electrobun) on Windows and macOS.
    - **Electron**, as the boring baseline. Its main process is Node, and the router is Node-compatible.
  - **Approach:** each candidate is a throwaway app with a stub relay and a fixed-file range responder.
  - **Probes, per runtime × OS:**
    1. **Zero TCP listeners** while the channel and protocol handler are active (socket audit). A runtime that uses localhost sockets internally fails.
    2. **Preload injection:** a string-keyed global is injected before page scripts and only in the top-level `appOrigin` frame.
    3. **Channel:** an independent channel per `connect()` call with FIFO text, and binary either native or (text-only runtimes) via the one-shot `fetch()` path in FIFO order in both directions. A fresh channel never receives another channel's frames. Navigation, reload and crash are observable. The probe records whether the runtime's channel is **binary-capable or text-only**.
    4. **Protocol handler:** streams a `Response` body. A seekable `<video>` (range requests), a 200 MiB unranged download, and cancellation that closes the file handle.
    5. **Origin:** `appOrigin` reports a concrete `location.origin`, `isSecureContext` is recorded, `BrowserRouter` works with SPA fallback, the hybrid WS `Origin` header is sent, and a sandboxed iframe can `postMessage(..., appOrigin)`.
    6. **OS events:** URL-scheme deep links (cold and warm), close-request interception, app-state events, and OS file drop paths.
    7. **Benchmark:** 50 MiB `s2c` and `c2s` through the stub relay, recorded against the Electron baseline.
  - **Dispositions:**
    - **Branch A (at least one runtime passes probes 1–6 on at least one desktop OS):** choose it, preferring the Bun-hosted runtime when it passes, and build the reference adapter on it. OSes that fail are deferred for Bun desktop.
    - **Branch B (none pass):** amend `backend-authoring-bun.md` Stage 3 and the authoring README's Bun desktop cell to defer native desktop hosting for Bun past v0.1. M3b still ships the `/host` services and the `-webview` types, tested over `MemoryPair`.
- **M3b — `-webview` package, host services & shell harness:**
  - **Deliverables (both branches):** `ShellHost`, `DesktopShell`, `ShellDialogs`, `mountIpc`, and the `/preload` helpers (native binary path); `/host` `DialogResultStore`, `DeepLinkQueue` and `createHostService`.
  - **Only if M3a selected a text-only runtime:** the one-shot `fetch()` binary path (`binary: 'fetch'`). Electron and other binary-capable channels never build it.
  - **Branch A only:** the reference adapter (`-webview/<runtime>`, `createDesktopShell`) and `tests/shell-harness`, which runs the M2 reference app inside the shell.
  - **Exit gate:**
    - **Branch A:** the "Desktop shell" matrix row passes inside `tests/shell-harness` on every passing OS. The reference app runs Bun Stage 3 (`shell.createHostService()`, `beforeClose`, `saveRequested`, `pickFile`, `filesDropped`, dialogs, deep links, seekable `<video>`) with zero TCP listeners. Snippet harness green for backend §5 Stage 3.
    - **Branch B:** the host-service subset of that row (dialogs, deep links, `closeView`, `canCloseWindow`, `saveRequested`, `filesDropped` emit, file-grant lifetime) passes over `MemoryPair` with explicit endpoints.

### M4 — Sandboxed Iframe Proxy
- **Deliverables:**
  - `ipc.attachIframe` (with `onDetached`) and `allowService` enforcement in the parent proxy.
  - Child `mode: 'iframe'` (handshake with nonce and backoff, no child handshake/sub-ack timeouts, `pagehide` `closing`).
  - Proxy forwarding of calls, streams (with child credit) and subscriptions through the parent `IpcClient`, plus the 4 `port_ctrl` ops (`accepted`, `reconnected`, `closing`, `detached`).
  - No router or wire changes.
- **Exit gate:**
  - The "Iframes" matrix row passes in Playwright over browser WS, and inside `tests/shell-harness` under Branch A.
  - The M2 reference app embeds a plugin iframe end to end, served from a plugin origin with `Access-Control-Allow-Origin: *` on its scripts.
  - Snippet harness is green for frontend §8.

---

## 5. Rust Track Summary (M5 → M7)

The Rust track is specified in [`runtime-rust.md`](./runtime-rust.md): M5 covers contracts, macros and `export-ts`; M6 the core runtime, Axum WS server and desktop shell; M7 the mobile shells. It replays `spec/vectors/codec/wire/` and `spec/vectors/runtime/` from this revision, and its M5 `export-ts` output is checked against `deriveServiceDesc` from M0. **No M0–M4 deliverable or gate waits on it.**
