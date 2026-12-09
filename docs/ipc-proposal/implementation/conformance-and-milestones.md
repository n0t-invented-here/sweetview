# Conformance Testing & Phased Build Roadmap

**Bun / TypeScript ships first (M0 → M4).** Each milestone is a runnable vertical slice, gated by tagged golden vectors, the authoring-guide snippet harness, and the automated tests listed below. The desktop shell spike **M3a has no dependency on any IPC package**, so it runs first or in parallel with M0, and its outcome is known before M3b is planned in detail. The Rust track (M5 → M7) is summarized in §5 and specified in [`runtime-rust.md`](./runtime-rust.md). No Bun/TS milestone depends on it.

---

## 1. Golden Vectors (`spec/vectors/`)

Vectors are data files (JSON/NDJSON) that any runtime can replay.

- **`codec/wire/` (M0; normative for every runtime):**
  - **Frames:** every message type and all 7 `ctrl` ops, including `proto !== 1` → `welcome(ok=false, VERSION_MISMATCH)` and `authenticate() = null` → `welcome(ok=false, UNAUTHENTICATED)`.
  - **Binary:** `0x01` pack/unpack, rejecting non-zero reserved bytes, unknown kinds, and 0-byte or oversize payloads.
  - **Envelope:** layer-1 and layer-2 failures (protocol error) vs layer-3 payload failures (`INVALID_INPUT`, op-scoped).
  - **IDs:** active-ID reuse on open is a protocol error; continuations for unknown IDs are ignored.
  - **Values:**
    - `int53` bounds;
    - canonical `int64` strings (rejecting leading zeros, `-0`, `+`, whitespace and a trailing `\n`);
    - `f64` (`-0` encodes as `0`; `1e400` parses to a non-finite number and the codec rejects it);
    - `t.json()` depth 64 vs 65, `__proto__`, and lone surrogates in strings and keys;
    - optional vs nullable, absent `i`/`o`, an `{}` topic with unknown keys, and duplicate keys (last wins);
    - domain-error `details` (omitted for unit errors, `int64` inside `details`).
  - **Unicode:** scalar counting (`👨‍👩‍👧‍👦`, `🦀`), `White_Space` trim (`\u0085` trimmed, `﻿` not), and a 1 MiB trim stress test.
  - **`TopicKey`:** equivalence (`1` ≡ `1.0`, `-0` ≡ `0`, trimmed ≡ untrimmed, key order).
- **`codec/ts-contracts/` (M0):**
  - **Zod 4 walker:** rejects extra checks, `z.coerce.*`, `.passthrough()`/`.catchall()`, `t.json()` in topics, and `t.int53({ default: 1 }).optional()`.
  - **Contract rules:** frozen defaults, unit domain errors, the `stack` `{ handled }` rule, DAG reuse vs recursion, and `z.input` vs `z.output`.
  - **Errors and IR:** `isRpcError` (3 overloads, runtime and types), and `deriveServiceDesc` IR including the canonical `hostService`.
- **`runtime/` (M1):** op-lifecycle **transcripts**, i.e. frame-by-frame client↔server exchanges with expected local outcomes, for:
  - call (ok, error, cancel → terminal reply, timeout);
  - `s2c` (lazy open, credit, clean and error end, cancel → `stream_end{CANCELLED}`);
  - `c2s` (0-byte upload, full-window EOF, `maxBytes` sticky error, cancel, early `reply(ok)` protocol error);
  - subscribe (ok, `FORBIDDEN`, throw, `SUB_ACK_TIMEOUT`, revoke-while-pending, revoke-while-active);
  - reverse call (`single`/`stack`/`all`, `NO_HANDLER`, cancel);
  - reconnect (continuous vs identity change);
  - `sessionRevoked`;
  - the deep-link replay sequence.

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
3. **Ambient stubs.** `ambient.d.ts` gives honest types to identifiers the guides deliberately elide:
   - **Frontend:** `getInMemoryAccessToken`, `setInMemoryAccessToken`, `ac`, `signal`, `handle`, `writer`, `toast`, `navigate`, `drawerOpen`, `setDrawerOpen`, `flushDrafts`, `list`, `name`, `showInline`, `showToast`, `showPermissionDenied`, `openInPageModal`, `pickViaHtmlInput`, and the components `AccessDenied`, `ReloadBanner`, `ConnectionErrorScreen`, `Splash`, `LoginScreen`, `Banner`.
   - **Backend:** `AppDeps`, `makeAuthService`, `createDevAuthDriver`, `createSqliteTodoRepo`, `createScopedLocalStorage`, `verifySession`, `createProdAuthDriver`, `createPostgresTodoRepo`, `createS3Storage`, `prodLogger`, `onSessionRevoked`, `onListAccessRevoked`, `serveStaticFrontend`, `createLocalAuthDriver`, `createLocalStorageWithNativePickers`, `fakeAuthDriver`, `createInMemoryTodoRepo`, `fakeStorage`, `silentLogger`.
4. **Prelude.** A snippet with no `import` statements (e.g. the §6 `useEffect(() => { void lifecycle.ready(); }, [])` fragment) gets `prelude.ts` prepended: React hooks plus every export of `@/ipc`. Fragments compile as modules (`module: esnext`, `target: es2022`, top-level `await` allowed).
5. **Check.** `tsc --noEmit --strict --jsx react-jsx` over `out/`. The two test snippets (frontend §9, backend §6) are also **executed** under `bun test` against the real runtime.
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
| **Framing & validation** | All `codec/wire` vectors. `JSON.parse` throw / bad envelope closes the connection; bad payload fails only its op with `INVALID_INPUT`. Outbound oversize → `PAYLOAD_TOO_LARGE` locally, never sent. `Authenticating` phase rejects every client frame, including a second `hello` | M0 |
| **Calls & terminal frames** | CRUD over lazy `MemoryPair`. Domain error `details` validated and encoded server-side (`int64` → string → `bigint`); an undeclared code or invalid `details` goes through `onInternalError`. Cancel rejects locally at once and the permit is held until the terminal reply: **40 rapid aborts at `MAX_CALLS` never produce `RATE_LIMITED`**. Unregistered service → `CAPABILITY_UNAVAILABLE` on client and server; version skew → `VERSION_MISMATCH` | M0 |
| **Streams** | `runtime/` stream transcripts. Lazy `s2c` open and permit queueing above 16. 50 MiB `s2c` and `c2s` with a slow consumer keep ≤ 4 chunks buffered per direction. `abortable` blocked pull runs the generator's `finally`. `fromReadableStream` cancels the reader before `releaseLock`. `maxBytes` is sticky | M1 |
| **Subscriptions & `useSyncedResource`** | Subscribe-first, buffer during load, contiguous-`rev` gap → reload, overflow → reload, reconnect → reload. Revocation (`FORBIDDEN`) clears data and sets `error`. **`alice → bob` identity change restarts and shows Bob's data**. `refresh()` on a closed subscription reopens it. `error` is always `RpcError \| null`. `SUB_ACK_TIMEOUT` behaves the same on first and replayed opens. Zero events after `revokeSubscriptions` resolves. `flushSignals` ordering. The bundled root and `/react` share one `WeakMap` | M1 |
| **Tenancy & ACLs** | Multi-org `alice` (t1 & t2) never sees cross-tenant emits. `charlie` and cross-tenant `bob` get `FORBIDDEN`. Out-of-handler `Target.caller()` matches nothing. Dev warning on the defaulted `'local'` tenant. Typed object-form `router.revokeSubscriptions` | M1 |
| **Auth, reconnect & revocation** | Anonymous connect. Infinite backoff (a server down for 30 s then up recovers without app code). `authProvider()` re-runs on every attempt. `reauthenticate()`: token and cookie flows, single-shot rejection without closing, no `on.revoked` on explicit reauth. Calls queued across an identity change → `UNAUTHENTICATED`. Continuous reconnect flushes calls in parallel with sub replay, then fires `reconnected`. `sessionRevoked` keeps `AuthGate` mounted. Revocation fence: `revokeSessions` during a slow `authenticate()` → no `welcome`. All of this uses `createMemoryTransportFactory` with mutable cookies | M1 |
| **Reverse calls** | `stack` LIFO, `all` concurrent non-empty, `NO_HANDLER` only with zero handlers, user-thrown `NO_HANDLER` → `INTERNAL`. Handler `ctx.signal` aborts on cancel and the terminal reply is still sent. `canCloseWindow` fails closed on veto, timeout, empty set, or disconnected/crashed/loading views (`FakeShellViewTracker`). `.handle.*` on an unadvertised service is a silent no-op | M1 |
| **WS, origin & liveness** | Bun and Node `403` before upgrade; empty or `'*'` allowlist throws. `createBunWsHandler().upgrade` returns `undefined` on upgrade. Bun `backpressureLimit`/`drain` and Node `bufferedAmount` drain. Slow consumer above 4 MiB closes and the client resyncs. 10 s handshake timeout (injectable clock). Browser 75 s watchdog with sleep/visibility reset (Playwright + clock) | M2 |
| **Media** | `MediaRouter.handle` with `GET`/`HEAD`/`405`/`206`/`416`/`If-Range`/multi-range, a seekable `<video>` in Playwright, PDF, a short read on shrink, MIME allowlist, tampered/expired/re-registered URL → `403`, a directory (and on POSIX a FIFO) → `404`, symlink escapes (leaf, intermediate, root) rejected, and Windows `\\?\` and case-insensitive containment (on Windows CI). `startDevMediaServer` registers the root synchronously and throws on a non-loopback host | M2 |
| **Desktop shell** | Zero TCP listeners (socket audit). One shared native client per document (a second `createIpc()` returns the same client, so nothing is superseded). `reauthenticate()` reconnects the same document. Frames are never delivered across connections. Navigation, reload and crash close the transport. `bootFatal` is shown before the first `ready` and ignored after `revealView`. Deep links: cold-start buffer, zero-listener hold, throw → replay on next `ready`, acks only from the delivering connection. Dialogs: an instant close is never lost, the 32 cap applies to dialogs only, multiple waiters, 5 min retention, `closeView` result visible to the opener even if teardown wins. `filesDropped` handles resolve through `shell.dialogs`. Media through the protocol handler | M3b |
| **Iframes** | `allow-scripts`-only sandbox. `parentOrigins` validation (http/https and a packaged custom scheme). Retry handshake: the same nonce is ignored and a different nonce (navigation or reload) detaches. A navigated document never inherits the grant. Allowlist and version pin enforced by the proxy. Child caps 32/4/64. Redacted `session`. No `clientCalls`. Parent reconnect is invisible to the child. Parent identity change and `sessionRevoked` detach. `pagehide` → `closing`. A forged object on the port detaches. Streams obey child credit | M4 |

---

## 4. Roadmap

### M0 — Wire Codec, Contracts & Calls over `MemoryPair`
- **Deliverables:**
  - `spec/vectors/codec/{wire,ts-contracts}/`.
  - `src/wire` (envelope validation, `0x01`, `TopicKey`).
  - `src/contract`: `defineService`, the walker, `t.*`, `ResourceHandle`, `hostService`.
  - Outbound writer (single FIFO, same-turn ID allocation).
  - `createIpc` (lazy; `transport` option only), `ipc.use` with calls, cancel and timeout.
  - `createRouter`, `createService`, `serviceMiddleware`, `AuthInfo.require()`, `Principal`.
  - Server-side error mapping (domain `details` codec), `RpcError` and `isRpcError`.
  - `/testing` `createMemoryPair` and `createMockRouter`.
- **Exit gate:** every M0 vector and every "Framing & validation" and "Calls & terminal frames" test is green in `bun test`.

### M1 — Streams, Signals, Reverse Calls, Bridges, Reconnect & React
- **Deliverables:**
  - **Vectors and protocol:** `spec/vectors/runtime/`, `s2c`/`c2s` streams, `TopicRegistry`, `ctx.emit*`, typed `revokeSubscriptions`, `revokeSessions` + fence, and `router.flushSignals()`.
  - **Server-side features:** reverse calls with `signal`, `Target.*`, `setViewTracker`, and the shell control seams (`setControlHooks`, `sendDeepLink`, `sendAppState`). The router always answers `readyAck`.
  - **Client:** the bridges, the reconnect/backoff loop, identity continuity, `reauthenticate()`, the client side of deep links, and the test clock.
  - **Testing and React:** `createMemoryTransportFactory`, `FakeShellViewTracker`, `/react` hooks including `useSyncedResource`.
  - **Harness:** the guide-snippet harness (§2).
  - **No iframe code paths exist in M1.**
- **Exit gate:** all `runtime/` transcripts and every M1 matrix row green. Snippet harness green for frontend §1–§7 and §9 and backend §1–§4 and §6, with both test snippets executed.

### M2 — Browser WS, Bun/Node WS Server, `/host` Media & Reference App
- **Deliverables:**
  - **Browser client:** WS client in the root (`fallbackUrl`/`url`, `bufferedAmount` drain, heartbeat watchdog).
  - **`/host`:** `createMediaRouter` and `createFileGrants`.
  - **`-ws`:** `bun.ts` (`idleTimeout`/`sendPings`, `backpressureLimit`, single-handler note), `node.ts`, `origin.ts`, and `dev.ts` (synchronous `startDevMediaServer`).
  - **Reference app:** `tests/reference-app` (Vite + Bun; `todos` + `files` + `auth` + `hostService` capability gates) with a Playwright runner.
- **Exit gate:** WS and Media matrix rows green. The reference app runs Bun Stage 1 on `127.0.0.1` (including a seekable `<video>` and a PDF) and Stage 2 (cookie auth, revocation, multi-tenant) with zero transport imports in frontend code. Snippet harness green for backend §5 Stages 1–2.

### M3 — Desktop Shell (Bun)
- **M3a — Shell runtime spike (no IPC dependency; run first or alongside M0):**
  - **Candidates:**
    - A **Bun-hosted system-webview runtime** (e.g. Electrobun) on Windows and macOS.
    - **Electron**, as the boring baseline. Its main process is Node, and the router is Node-compatible.
  - **Approach:** each candidate is a throwaway app with a stub relay and a fixed-file range responder.
  - **Probes, per runtime × OS:**
    1. **Zero TCP listeners** while the channel and protocol handler are active (socket audit). A runtime that uses localhost sockets internally fails.
    2. **Preload injection:** the preload is injected before page scripts and only in the top-level `appOrigin` frame.
    3. **Channel:** a per-document channel with FIFO text, and binary either native or via the one-shot `fetch()` path in FIFO order. A fresh channel per connection never receives stale frames. Navigation, reload and crash are observable.
    4. **Protocol handler:** streams a `Response` body. A seekable `<video>` (range requests), a 200 MiB unranged download, and cancellation that closes the file handle.
    5. **Origin:** `appOrigin` reports a concrete `location.origin`, `isSecureContext` is recorded, `BrowserRouter` works with SPA fallback, the hybrid WS `Origin` header is sent, and a sandboxed iframe can `postMessage(..., appOrigin)`.
    6. **OS events:** URL-scheme deep links (cold and warm), close-request interception, app-state events, and OS file drop paths.
    7. **Benchmark:** 50 MiB `s2c` and `c2s` through the stub relay, recorded against the Electron baseline.
  - **Dispositions:**
    - **Branch A (at least one runtime passes probes 1–6 on at least one desktop OS):** choose it, preferring the Bun-hosted runtime when it passes, and build the reference adapter on it. OSes that fail are deferred for Bun desktop.
    - **Branch B (none pass):** amend `backend-authoring-bun.md` Stage 3 and the authoring README's Bun desktop cell to defer native desktop hosting for Bun past v0.1. M3b still ships the `/host` services and the `-webview` types, tested over `MemoryPair`.
- **M3b — `-webview` package, host services & shell harness:**
  - **Deliverables (both branches):** `ShellHost`, `DesktopShell`, `ShellDialogs`, `mountIpc`, and the `/preload` helpers; `/host` `DialogResultStore`, `DeepLinkQueue` and `createHostService`.
  - **Branch A only:** the reference adapter (`-webview/<runtime>`, `createDesktopShell`) and `tests/shell-harness`, which runs the M2 reference app inside the shell.
  - **Exit gate:**
    - **Branch A:** the "Desktop shell" matrix row passes inside `tests/shell-harness` on every passing OS. The reference app runs Bun Stage 3 (`shell.createHostService()`, `beforeClose`, `saveRequested`, `pickFile`, `filesDropped`, dialogs, deep links, seekable `<video>`) with zero TCP listeners. Snippet harness green for backend §5 Stage 3.
    - **Branch B:** the host-service subset of that row (dialogs, deep links, `closeView`, `canCloseWindow`, `saveRequested`, `filesDropped` emit) passes over `MemoryPair` with explicit endpoints.

### M4 — Sandboxed Iframe Proxy
- **Deliverables:**
  - `ipc.attachIframe` and `allowService` enforcement in the parent proxy.
  - Child `mode: 'iframe'` (handshake with nonce and retries, `pagehide` `closing`).
  - Proxy forwarding of calls, streams (with child credit) and subscriptions through the parent `IpcClient`, plus the 3 `port_ctrl` ops.
  - No router or wire changes.
- **Exit gate:**
  - The "Iframes" matrix row passes in Playwright over browser WS, and inside `tests/shell-harness` under Branch A.
  - The M2 reference app embeds a plugin iframe end to end.
  - Snippet harness is green for frontend §8.

---

## 5. Rust Track Summary (M5 → M7)

The Rust track is specified in [`runtime-rust.md`](./runtime-rust.md): M5 covers contracts, macros and `export-ts`; M6 the core runtime, Axum WS server and desktop shell; M7 the mobile shells. It replays `spec/vectors/codec/wire/` and `spec/vectors/runtime/` from this revision, and its M5 `export-ts` output is checked against `deriveServiceDesc` from M0. **No M0–M4 deliverable or gate waits on it.**
