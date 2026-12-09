# Conformance Testing & Phased Build Roadmap

**Bun / TypeScript ships first (M0 → M4).** Each milestone is a runnable vertical slice, gated by tagged golden vectors, the authoring-guide snippet harness, and the automated tests listed below. The desktop shell spike **M3a has no dependency on any IPC package**, so it runs first or in parallel with M0, and its outcome is known before M3b is planned in detail. The Rust track (M5 → M7) is summarized in §5 and specified in [`runtime-rust.md`](./runtime-rust.md). No Bun/TS milestone depends on it.

---

## 1. Golden Vectors (`spec/vectors/`)

Wire and runtime vectors are data files (JSON/NDJSON) that any runtime can replay. Contract-walker vectors are small `.ts` fixture files, because a Zod contract is code, not data; they sit next to the JSON vectors and run under `bun test`.

- **`codec/wire/` (M0; normative for every runtime):**
  - **Frames:** every message type and all 6 `ctrl` ops, including `proto !== 1` → `welcome(ok=false, VERSION_MISMATCH)`, `authenticate() = null` → `welcome(ok=false, UNAUTHENTICATED)`, and a throwing `authenticate()` → close without `welcome`.
  - **Binary:** `0x01` pack/unpack, rejecting non-zero reserved bytes, unknown kinds, and 0-byte or oversize payloads.
  - **Envelope:** layer-1 and layer-2 failures (protocol error, including `chunks` outside `1..=16`) vs layer-3 payload failures (`INVALID_INPUT`, op-scoped).
  - **IDs:** active-ID reuse on open is a protocol error; continuations for unknown IDs are ignored.
  - **Values:**
    - `int53` bounds;
    - canonical `int64` strings (`/^(?:0|-?[1-9][0-9]*)$/`: rejecting leading zeros, `-0`, `+`, whitespace and a trailing `\n`);
    - `f64` (`-0` encodes as `0`; `1e400` parses to a non-finite number and the codec rejects it);
    - `t.json()` depth 64 vs 65, `__proto__`, and lone surrogates in strings and keys;
    - optional vs nullable, absent `i`/`o`, an `{}` topic with unknown keys, and duplicate keys (last wins);
    - domain-error `details` (omitted for unit errors, `int64` inside `details`).
  - **Oversize:** a caller-side frame above `MAX_FRAME_BYTES` → local `PAYLOAD_TOO_LARGE`, never sent; an oversize handler reply → `onInternalError` (`INTERNAL`).
  - **Unicode:** scalar counting (`👨‍👩‍👧‍👦`, `🦀`), `White_Space` trim (`\u0085` trimmed, `\uFEFF` not), and a 1 MiB trim stress test.
  - **`TopicKey`:** equivalence (`1` ≡ `1.0`, `-0` ≡ `0`, trimmed ≡ untrimmed, key order).
- **`codec/ts-contracts/` (M0, `.ts` fixtures):**
  - **Zod 4 walker:** rejects extra checks, `z.coerce.*`, `.passthrough()`/`.catchall()`, `t.json()` in topics, and `t.int53({ default: 1 }).optional()`; accepts `t.*` helpers with `.describe()`/`.meta()`. One fixture pins the `zod/v4/core` `_zod.def` shape the walker reads, across the supported `zod ^4.1` range.
  - **Wire schemas:** strict `decode` rejects unknown request keys; strip `decode` drops unknown keys in replies and domain-error `details`; `encode` drops undeclared repo-row columns; `t.int64()` round-trips through its `z.codec`; `encode` of a `t.trimmedString()` field and of a `-0` `z.number()` succeeds (both are bidirectional codecs) and puts the trimmed string and `0` on the wire; `z.strictObject` behaves exactly like `z.object`; `z.record(z.string(), T)` round-trips and rejects a `__proto__` key; a function default (`.default(() => 50)`) is frozen like a value default.
  - **Omitted defaults:** `encode` accepts an omitted `.default()` field and omits it on the wire, and the receiver's `decode` applies the frozen default, for an omitted `z.boolean().default(false)` (`files.pickFile({ accept: ['.md'] })`), an omitted `t.int53({ default: 50 })` (`todos.search({ query: 'milk' })`) and an omitted `t.int64({ default: 42n })` (decodes to `42n`).
  - **Contract rules:** frozen defaults, unit domain errors, the `stack` `{ handled }` rule, DAG reuse vs recursion, `z.input` vs `z.output`, and `const` literal inference of names without `as const`.
  - **Errors:** `isRpcError` (3 overloads, runtime and types, including a service with no `errors`) and `RpcError` `retryable` defaulting to `false`.
- **`runtime/` (M1):** op-lifecycle **transcripts**, i.e. frame-by-frame client↔server exchanges with expected local outcomes, for:
  - call (ok, error, cancel → terminal reply, timeout);
  - `s2c` (lazy open, 16 initial credits, credit of 8 after 8 consumed, clean and error end, cancel → `stream_end{CANCELLED}`, failed open → `reply(ok=false)` releases the permit, `timeoutMs` bounding only the open);
  - `c2s` (0-byte upload waits for the first `stream_credit`, the first grant is 16, full-window EOF, `maxBytes` sticky error whether the handler returns or throws, cancel, early `reply(ok)` protocol error);
  - subscribe (ok, `FORBIDDEN`, throw, revoke-while-pending, revoke-while-active, unsubscribe-while-pending keeps counting until `onSubscribe` settles, an over-cap open counted from receipt before middleware runs);
  - held opens under inbound pushback (a held open's ID is active from receipt; **cancel-while-held** → its terminal `CANCELLED` at once; **unsubscribe-while-held** → removed silently, nothing owed; an over-cap open while not reading → `RATE_LIMITED` counted as unsolicited);
  - reverse call (`single`/`stack`/`all`, `NO_HANDLER` including an unbound service, `VERSION_MISMATCH`, cancel);
  - reconnect (continuous with pending and active subscriptions surviving the drop, a failed replay resolving `closed` before `reconnected`, roles-only change, identity change failing every queued call);
  - `sessionRevoked` (transport closed at once, `session.on.change` to `null`, then `on.revoked` once; the next `welcome` flushes work queued after the revocation; a single-shot transport goes `closed`);
  - deep links (a cold-start link held until the first non-dialog `ready`, a warm link sent at once with no ack frame, a link held by the client until its first listener).

  These transcripts replace prose state machines as the normative detail.

*(`codec/rust-macros/` belongs to the Rust track; Bun never runs it.)*

---

## 2. Guide-Snippet Compile Harness (`tests/guide-snippets/`)

The authoring guides are part of the spec, so their code must compile unchanged. **A guide bug is fixed in the guide, never papered over here:** the harness adds no declaration for a missing import, a DOM-global collision or any other mistake in a snippet.

1. **Extract.** `extract.ts` copies every ` ```ts ` / ` ```tsx ` block from `frontend-authoring.md` and `backend-authoring-bun.md`. A block whose first line is a path comment (`// packages/core/src/router.ts`) is written to that path under `out/<guide>/`; any other block goes to `out/<guide>/<section>-<n>.tsx`.
2. **Resolve modules:**
   - `tsconfig` `paths`: `@/ipc` and `@/features/{todos,files,auth}/ipc` → the corresponding frontend §1 snippets; `@my-app/{todos,files,auth}-contract` → the backend §2 snippets; `@my-app/core` → a barrel re-exporting `packages/core/src/{services/todos,services/files,reverse-calls,router}.ts` (backend §3–§4).
   - **Relative imports** between snippets resolve by path (`router.ts` → `./services/todos`, `./services/files`). Relative imports with no snippet behind them are **fixture modules** from `tests/guide-snippets/fixtures/`, copied to the imported path:
     - typed stubs `packages/core/src/{logger,storage,deps}.ts` and `packages/core/src/repos/todo-repo.ts` (`Logger`, `StorageDriver`, `AppDeps`, `TodoRepo`). `Logger` is assignable to `IpcLogger`, and `StorageDriver.readText(auth, handle, { maxBytes, signal })` throws `RpcError('PAYLOAD_TOO_LARGE')` when the file is larger than `maxBytes`, checking the size before reading;
     - **runnable** `packages/core/src/services/auth.ts` (`makeAuthService` for `authService`) and `packages/core/test/test-fixtures.ts`: `fakeAuthDriver`, `fakeStorage`, `silentLogger`, and `createInMemoryTodoRepo()` with real `(tenantId, userId)` ACLs (a list is visible only to its creator inside the creator's tenant, `rev` is contiguous per list), so the backend §6 test executes for real.
   - `@some-shell/runtime` → a stub exporting `createDesktopShell(opts: { appId: string; urlScheme: string }): DesktopShell` (type from `-webview`).
   - Real `react`, `react-router`, `vite`, `zod` and `bun-types` are harness devDependencies.
3. **Ambient stubs.** `ambient.d.ts` (one per guide) gives honest types only to the app-specific helpers the guides deliberately leave to the reader:
   - **Frontend:** `getInMemoryAccessToken`, `setInMemoryAccessToken`, `toast`, `navigate`, `drawerOpen`, `setDrawerOpen`, `flushDrafts`, `list`, `showInline`, `showToast`, `showPermissionDenied`, `openInPageModal`, `pickViaHtmlInput`, and the components `AccessDenied`, `ReloadBanner`, `ConnectionErrorScreen`, `Splash`, `Spinner`, `LoginScreen`, `Banner`.
   - **Backend:** the deployment drivers `createDevAuthDriver`, `createSqliteTodoRepo`, `createScopedLocalStorage`, `verifySession`, `createProdAuthDriver` (its driver has `createSession(email, password): Promise<{ sessionId: string; maxAgeSeconds: number } | null>` and `endSession(cookieHeader: string): Promise<{ userId: string } | null>`), `createPostgresTodoRepo`, `createS3Storage`, `prodLogger` (a `Logger`, so also an `IpcLogger`), `onSessionRevoked`, `onListAccessRevoked`, `serveStaticFrontend`, `createLocalAuthDriver` and `createLocalStorageWithNativePickers`.
4. **Prelude.** A snippet with no `import` statements (e.g. the frontend §6 `useEffect(() => { void lifecycle.ready(); }, [])` fragment) gets `prelude.ts` prepended: React hooks, every export of `@/ipc`, and the feature bindings `todos`, `files` and `auth` from `@/features/{todos,files,auth}/ipc`. Fragments compile as modules (`module: esnext`, `target: es2022`, top-level `await` allowed).
5. **Check.** `tsc --noEmit --strict --jsx react-jsx` with three `tsconfig`s, so `bun-types` never meets the DOM lib:
   - `out/frontend-authoring` (every frontend snippet except tests): `lib: ["es2022", "dom", "dom.iterable"]`, `types: ["vite/client"]`, plus an `env.d.ts` declaring `interface ImportMetaEnv { readonly VITE_HOST_ORIGINS?: string }` for the §8 plugin snippet.
   - `out/backend-authoring-bun` (every backend snippet except tests): `lib: ["es2022"]`, `types: ["bun-types"]` and **no DOM lib**, which also proves the root package's `.d.ts` is DOM-free (`IframeLike`).
   - **Test snippets** (any snippet importing `bun:test`: frontend §9's test and backend §6): `lib: ["es2022"]`, `types: ["bun-types"]`, no DOM lib.

   The two test snippets are also **executed** under `bun test` against the real runtime.
6. **Gating:**

   | Milestone | Snippets compiled |
   | :--- | :--- |
   | M1 | Frontend §1–§7 and §9; backend §1–§4 and §6 |
   | M2 | Backend §5 Stages 1–2 |
   | M3b | Backend §5 Stage 3 |
   | M4 | Frontend §8 |

---

## 3. Test Matrix (Bun/TS)

| Area | Required automated tests | Gate |
| :--- | :--- | :--- |
| **Framing & validation** | All `codec/wire` vectors. `JSON.parse` throw / bad envelope closes the connection; bad payload fails only its op with `INVALID_INPUT`. Caller-side oversize → `PAYLOAD_TOO_LARGE` locally, never sent; oversize handler reply → `INTERNAL` via `onInternalError`. `Authenticating` phase rejects every client frame, including a second `hello` | M0 |
| **Calls & terminal frames** | CRUD over lazy `MemoryPair`. Domain error `details` validated and encoded server-side (`int64` → string → `bigint`); an undeclared code or invalid `details` goes through `onInternalError`. Cancel rejects locally at once and the permit is held until the terminal reply: **40 rapid aborts at `MAX_CALLS` never produce `RATE_LIMITED`**. Unregistered service → `CAPABILITY_UNAVAILABLE` on client and server; version skew → `VERSION_MISMATCH`. `createMockRouter().register` accepts both a registered service and `(contract, partialStubs)`, advertises every declared signal in `welcome.services` and omits unimplemented calls. Calls omitting defaulted fields (`files.pickFile({ accept })`, `todos.search({ query })`) succeed end to end | M0 |
| **Streams** | `runtime/` stream transcripts. Lazy `s2c` open and permit queueing above 16. The fixed `STREAM_WINDOW = 16` on every transport: 50 MiB `s2c` and `c2s` with a slow consumer keep ≤ 16 chunks buffered per direction. `timeoutMs` on a stream bounds only its open, never a long transfer. A 0-byte `c2s` sends nothing before the first `stream_credit`. `abortable` blocked pull runs the generator's `finally`. `fromReadableStream(file.stream())` is an `AsyncIterableIterator` usable directly as a `c2s` producer and cancels the reader before `releaseLock`. `maxBytes` is sticky | M1 |
| **Subscriptions & `useSyncedResource`** | An omitted `onSubscribe` stub in `createMockRouter` allows the subscription (the frontend §9 test). `useSyncedResource(ipc, …)`: subscribe-first with buffering from the `subscribe()` call, so an event emitted between `sub_ack` and the start of `load` is applied. Contiguous-`rev` gap → reload, overflow → reload, reconnect → reload; out-of-order revs from two concurrent writers self-heal. Revocation (`FORBIDDEN`) clears data and sets `error`, and a revocation that lands while `load` is in flight never lets the late snapshot resurrect data. A closure or replay failure with any other code (`RATE_LIMITED`, `INTERNAL`) keeps `data`, sets `error`, and the next `reconnected` or `refresh()` restarts it with `data` still on screen. A replay that fails on reconnect never triggers a `load` (its `closed` reaction runs before the hook's deferred `reconnected` work). A pending subscription survives a transient disconnect and resolves `ready` after the replay. **`alice → bob` identity change restarts and shows Bob's data**; a roles-only change does not restart; a hook mounted before the first `welcome` adopts that identity without restarting. `loading` is `true` only until the first snapshot or error; background reloads keep `data`. A `load` rejecting `DISCONNECTED` recovers on `reconnected` with no `error`; one rejecting `TIMEOUT` sets `error`, keeps `data`, and `refresh()` clears it on success. `refresh()` on a closed subscription reopens it. `error` is always `RpcError \| null`. A `sub_ack` that never arrives leaves `ready` pending (no client timeout) until `unsubscribe()`. Zero events after `revokeSubscriptions` resolves; `emit` resolves and enqueues in one turn (invariant 7). 300 subscribe/unsubscribe cycles against a slow `onSubscribe` never run more than `MAX_SUBS` handlers at once, and `inFlightSubscribes` is counted from receipt, before a slow `serviceMiddleware`. Out-of-handler `router.emit` reaches every authorized subscriber in its tenant and no one else. `flushSignals` ordering. **Bundled-subpath test:** when a bundler splits or duplicates the chunks of the root, `/testing` and `/host`, `router.flushSignals()` still awaits a pair's `Symbol.for('mrowr.ipc.transportFlush')`, `shellSeamOf` still finds `Symbol.for('mrowr.ipc.shellSeam')`, and the root and `/testing` still share one schema `WeakMap` (one internal module) | M1 |
| **Tenancy & ACLs** | Multi-org `alice` (t1 & t2) never sees cross-tenant emits. `charlie` and cross-tenant `bob` get `FORBIDDEN`. Out-of-handler `Target.caller()` matches nothing; `{ tenantId: null }` matches only anonymous connections. A warning (in production too) on the defaulted `'local'` tenant while non-`'local'` principals are connected. Typed object-form `router.revokeSubscriptions` (type parameters default when no `service` is given); an omitted `tenantId` revokes across every tenant and `tenantId: null` only anonymous connections; an empty filter rejects `INVALID_INPUT` | M1 |
| **Auth, reconnect & revocation** | Anonymous connect. Infinite backoff (a server down for 30 s then up recovers without app code); `online` only cuts an active backoff wait short and never revives `closed`. A throwing `authenticate()` closes without `welcome` and the client retries instead of entering `closed`. `authProvider()` re-runs on every attempt, and a throwing or rejecting `authProvider()` is a failed attempt that retries with backoff. `void lifecycle.ready()` on a client that ends `closed` or `version_mismatch` rejects without an `unhandledrejection` event. Router warnings and errors go to `RouterOptions.logger`. `reauthenticate()`: token and cookie flows, single-shot rejection without closing, no `on.revoked` on explicit reauth. Every call queued across an identity change → `UNAUTHENTICATED`. Continuous reconnect flushes calls in parallel with sub replay, then fires `reconnected`. `sessionRevoked` closes the old transport at once, keeps `AuthGate` mounted, fires `session.on.change` (to `null`) and then `on.revoked` exactly once, and a `signIn` queued after it is flushed on the next `welcome`; on a single-shot transport it ends in `closed`. `revokeSessions` resolves only after the matching connections have closed. `ipc.close()` is final. Revocation fence: `revokeSessions` during a slow `authenticate()` → no `welcome`, and the `revoked` map is empty again once no handshake is in flight (no clock involved). All of this uses `createMemoryPair({ origin, cookies })` with mutable cookies and `transport: pair.connect` | M1 |
| **Reverse calls** | `single` re-registration replaces the previous handler, and the older `off()` does not remove the new one. `stack` LIFO, `all` concurrent non-empty, `NO_HANDLER` only with zero handlers (including a service the client never bound), `VERSION_MISMATCH` for a bound service at another version, user-thrown `NO_HANDLER` → `INTERNAL`. `callClient` to a target with no live connection → `NO_HANDLER`; with two clients in one view where only the older one has a handler, `callClient` falls through to it, and `timeoutMs` bounds the whole fall-through. Handler `ctx.signal` aborts on cancel and the terminal reply is still sent. `canCloseWindow` fails closed on veto, timeout, empty set, or tracked views without a live connection (`FakeShellViewTracker` installed via `shellSeamOf(router)`); views connected as another user are skipped. `.handle.*` on an unadvertised service is a silent no-op. The public `Router` type exposes no shell hooks | M1 |
| **WS, origin & liveness** | Bun and Node `403` before upgrade, with one server `warn` per rejected origin and the client's dev `console.warn` after 3 pre-open failures; empty or `'*'` allowlist throws. `createBunWsHandler().upgrade` returns `undefined` on upgrade and accepts Bun's `server` through the structural `BunUpgradeServer`. WS endpoints keep `viewId = docId` across reconnects. Bun: `backpressureLimit` 4 MiB, a partial `drain` above `DATA_HIGH_WATER` keeps the writer paused, and a burst of 1 MiB frames to a slow reader is never dropped; Node `bufferedAmount` drain. Slow consumer: a client that stops reading is closed once queued **events** exceed 4 MiB, and then resyncs; **a non-reading client flooding over-cap opens, or opening and cancelling held opens, is closed at 4 MiB** (their `RATE_LIMITED`/`CANCELLED` replies count as unsolicited); ten concurrent 1 MiB replies to a slow but draining reader never close it, and new inbound opens wait while the writer is above `DATA_HIGH_WATER`. Stall guard: a reader that stops reading with only solicited replies queued is closed after 60 s without a drain (injectable clock). 10 s handshake timeout (injectable clock). Browser 75 s watchdog with sleep/visibility reset (Playwright + clock). `fallbackUrl` on a non-`http(s)` page goes `closed` without opening a socket. `createBunWsHandler`/`mountNodeWsServer` log through their `logger` option | M2 |
| **Media** | `MediaRouter.handle` with `GET`/`HEAD`/`405`/`206`/`416`/`If-Range`/multi-range, a seekable `<video>` in Playwright, a PDF (asserting `Content-Type: application/pdf`, its CSP header and byte-exact body in headless runs, plus one **headed** Chromium run that renders it inline in an `<iframe>`, since headless Chromium does not render PDFs), a short read on shrink, MIME allowlist, tampered/expired URL → `403`, malformed percent-encoding (`URIError`) → `404`. Re-registering a root ID with the same realpath is a no-op and with a different realpath throws. A grant URL resolves through the `FileGrants` passed to `createMediaRouter`, stays valid past 1 h, and returns `403` once its view's grants are released (`releaseView`), with no media-side release call. A `download` URL serves `application/octet-stream` with `Content-Disposition: attachment` (UTF-8 filename) and `CSP: sandbox`. The guide's `VideoPlayer` re-signs an expired root URL on `error` and resumes at the same position, and shows its error message when `getResourceUrl` fails or the file is gone. A stable `signingSecret` keeps URLs valid across a dev-server restart. A directory (and on POSIX a FIFO) → `404`, symlink escapes (leaf, intermediate, root) rejected, a file named `..notes.txt` inside the root served, and Windows `\\?\`, `\\?\UNC\` and case-insensitive containment (on Windows CI). `startDevMediaServer` registers the root synchronously, throws on a non-loopback host, and on Node rejects `listening` on a bind failure | M2 |
| **Desktop shell** | Zero TCP listeners (socket audit). `globalThis.__mrowrIpcConnect` exposed through the preload (string key). The host refuses a connect whose sender is not the top frame on `appOrigin` (Electron: `event.senderFrame` check), even if a subframe obtains the factory. Two `createIpc()` clients in one document hold independent connections: closing or reauthenticating one leaves the other open, and frames never cross connections. `welcome.endpoint.docId` equals the host-assigned `docId`, which drives `revealView`. Navigation, reload and crash close the document's transports. `bootFatal` (`error`/`unhandledrejection` listeners) is shown before the first `ready` and ignored after `revealView`. **Text-only runtimes only:** base64-wrapped binary frames keep FIFO order with text. Deep links: a cold-start link is held until the first non-dialog `ready`; a **warm** link reaches the focused view at once, and with no focused view (app in the background) the most recently readied non-dialog view; a dialog view never receives one, even when it is the only or latest view to send `ready`; the client holds links until its first listener; a throwing listener is reported and later links still run. Dialogs: an instant close is never lost, multiple waiters, the result stays readable until the opener closes, `closeView` result visible to the opener even if teardown wins, `closeView` does not trigger the window's `onCloseRequested` guard, a throwing `deps.closeView` is logged, `openView` rejects absolute and `//host` routes. File grants: picked and dropped handles resolve through `shell.dialogs`, still resolve after 1 h, and stop resolving (and their media URLs return `403`) once their view closes; pickers are modal to the calling window. A drop on a view with no live connection is ignored. Media through the protocol handler | M3b |
| **Iframes** | `attachIframe` accepts a real `<iframe>` through `IframeLike`. Sandbox: `allow-scripts` required; `allow-same-origin` and `allow-top-navigation*` rejected; `allow-forms`/`allow-popups`/`allow-modals`/`allow-downloads` accepted; tokens split on any ASCII whitespace. Duplicate service names in `allow` and `allowService(hostService, …)` throw. `parentOrigins` validation (http/https and a packaged custom scheme; `file:`, `data:`, `javascript:`, `blob:` and `about:` rejected); `mode: 'iframe'` without `parentOrigins` is a type error. Handshake retry backoff (at once, then after 50, 100, 250, 500 and 1000 ms, then every 1 s; 10 s cap): the same nonce is ignored and a different nonce (navigation or reload) detaches with `'navigated'`. A navigated document never inherits the grant. Member-level allowlist and version pin enforced by the proxy. An honest child at the normal caps never sees `RATE_LIMITED`. A `sub_ack` and `sub_event` arriving at the parent in the same tick reach the child in that order. Redacted `session`. No `clientCalls`. No child handshake timeout: a parent reconnecting for 30 s does not fail the child's pending ops. A binary frame whose `Uint8Array` is a view into a larger `ArrayBuffer` reaches the other side as exactly its own bytes, and the sender's buffer is not detached. Parent reconnect: forwarded in-flight calls fail `DISCONNECTED`, subscriptions replay in the parent, and the child receives `reconnected` so its `useSyncedResource` reloads. Parent identity change and `sessionRevoked` detach (`onDetached` reports the reason), and the guide's `PluginFrame` (mounted only after `session.ready`) remounts a working plugin after `alice → bob` and after the plugin reloads itself. Child `pagehide` detaches with `'pagehide'` and a deliberate child `close()` with `'childClosed'`; `PluginFrame` remounts on the first but not the second (no remount loop). A forged object on the port detaches. Streams obey child credit, and a 0-byte child upload gets its first credit only after the server's. A plugin module script served with `Access-Control-Allow-Origin: *` loads in the opaque iframe | M4 |

---

## 4. Roadmap

### M0 — Wire Codec, Contracts & Calls over `MemoryPair`
- **Deliverables:**
  - `spec/vectors/codec/{wire,ts-contracts}/`.
  - `src/wire` (envelope validation, `0x01`, `TopicKey`).
  - `src/contract`: `defineService`, the walker, wire-schema derivation over Zod 4 `decode`/`encode` (strict, strip and encode variants), `t.*`, `ResourceHandle`, `hostService`.
  - Outbound writer (single FIFO, inbound pushback, unsolicited-frame slow-consumer limit, same-turn ID allocation).
  - The `hello` / `welcome` handshake (protocol version, `authenticate()` → `welcome` or close, `welcome.services`).
  - `createIpc` (lazy; `transport` option only), `ipc.use` with calls, cancel and timeout, `ipc.close()`.
  - `createRouter`, `createService`, `serviceMiddleware`, `AuthInfo.require()`, `Principal`.
  - Server-side error mapping (domain `details` codec), `RpcError` and `isRpcError`.
  - `/testing` `createMemoryPair` and `createMockRouter`.
- **Exit gate:** every M0 vector and every "Framing & validation" and "Calls & terminal frames" test is green in `bun test`.

### M1 — Streams, Signals, Reverse Calls, Bridges, Reconnect & React
- **Deliverables:**
  - **Vectors and protocol:** `spec/vectors/runtime/`, `s2c`/`c2s` streams with the fixed 16-chunk window, `TopicRegistry`, `ctx.emit*`, `router.emit`, typed `revokeSubscriptions`, `revokeSessions` + fence, and `router.flushSignals()`.
  - **Server-side features:** reverse calls with `signal` (newest-first `NO_HANDLER` fall-through), `Target.*`, and the `/host` `shellSeamOf(router)` seam (`setViewTracker`, `principalOf`, `setControlHooks`, `sendDeepLink`, `sendAppState`). The router always answers `readyAck`.
  - **Client:** the bridges, the reconnect/backoff loop, identity continuity, `reauthenticate()`, `sessionRevoked` handling, the client side of deep links, and the test clock.
  - **Testing and React:** `createMemoryPair` `origin`/`cookies`/`connect` (real `authenticate()` and reconnects), `FakeShellViewTracker`, `/react` hooks including `useSyncedResource`.
  - **Harness:** the guide-snippet harness (§2).
  - **No iframe code paths exist in M1.**
- **Exit gate:** all `runtime/` transcripts and every M1 matrix row green. Snippet harness green for frontend §1–§7 and §9 and backend §1–§4 and §6, with both test snippets executed.

### M2 — Browser WS, Bun/Node WS Server, `/host` Media & Reference App
- **Deliverables:**
  - **Browser client:** WS client in the root (`fallbackUrl`/`url`, `bufferedAmount` drain, heartbeat watchdog, origin diagnostics).
  - **`/host`:** `createMediaRouter` and `createFileGrants`.
  - **`-ws`:** `bun.ts` (`idleTimeout`/`sendPings`, `backpressureLimit` 4 MiB with `getBufferedAmount()`-gated drain, structural `BunUpgradeServer`, single-handler note), `node.ts`, `origin.ts`, and `dev.ts` (`startDevMediaServer`, returning synchronously with a `listening` promise).
  - **Reference app:** `tests/reference-app` (Vite + Bun; `todos` + `files` + `auth` + `hostService` capability gates) with a Playwright runner.
- **Exit gate:**
  - WS and Media matrix rows green.
  - **Node lane:** the M0–M1 suites, the `-ws/node` tests against the real `ws` package (not Bun's built-in `ws` shim) and the `/host` media tests also pass under Node (current LTS) in CI, since an Electron main process runs the router on Node.
  - The reference app runs Bun Stage 1 on `127.0.0.1` (including a seekable `<video>` and a PDF served with `Content-Type: application/pdf` and a byte-exact body, rendered inline in the headed check) and Stage 2 (cookie auth, sign-out through `POST /logout` + `revokeSessions`, revocation, multi-tenant, a 100 MiB upload over WS) with zero transport imports in frontend code.
  - Snippet harness green for backend §5 Stages 1–2.

### M3 — Desktop Shell (Bun)
- **M3a — Shell runtime spike (no IPC dependency; run first or alongside M0):**
  - **Candidates:**
    - A **Bun-hosted system-webview runtime** (e.g. Electrobun) on Windows and macOS.
    - **Electron**, as the boring baseline. Its main process is Node, and the router is Node-compatible; the guides tell apps to keep Bun-only modules (`bun:sqlite`) behind repository/driver factories for this case.
  - **Approach:** each candidate is a throwaway app with a stub relay and a fixed-file range responder.
  - **Probes, per runtime × OS:**
    1. **Zero TCP listeners** while the channel and protocol handler are active (socket audit). A runtime that uses localhost sockets internally fails.
    2. **Preload injection:** a string-keyed global is injected before page scripts and only in the top-level `appOrigin` frame.
    3. **Channel:** an independent channel per `connect()` call with FIFO text and binary in both directions (binary native, or base64-wrapped by the adapter on a text-only channel). A fresh channel never receives another channel's frames. Navigation, reload and crash are observable. The probe records whether the runtime's channel is **binary-capable or text-only**.
    4. **Protocol handler:** streams a `Response` body. A seekable `<video>` (range requests), a PDF that the engine's own viewer renders inline, a 200 MiB unranged download, and cancellation that closes the file handle.
    5. **Origin:** `appOrigin` reports a concrete `location.origin`, `isSecureContext` is recorded, `BrowserRouter` works with SPA fallback, the hybrid WS `Origin` header is sent, and a sandboxed iframe can `postMessage(..., appOrigin)`.
    6. **OS events:** URL-scheme deep links (cold, warm focused and warm unfocused), close-request interception, app-state events, and OS file drop paths.
    7. **Benchmark:** 50 MiB `s2c` and `c2s` through the stub relay, recorded against the Electron baseline.
  - **Disposition:** the spike only picks the runtime; it cannot come up empty. Electron passes probes 1–6 natively on Windows and macOS (`MessageChannelMain`, `protocol.handle` with a privileged standard scheme, `open-url`/`second-instance`), so per OS choose the Bun-hosted runtime when it passes probes 1–6 there, and Electron otherwise. Build the reference adapter on the chosen runtime; probe 7 is recorded, not gating.
- **M3b — `-webview` package, host services & shell harness:**
  - **Deliverables:** `ShellHost`, `DesktopShell`, `ShellDialogs`, `mountIpc`, and the `/preload` helpers; `/host` `DialogResultStore`, `DeepLinkQueue` and `createHostService`; the reference adapter (`-webview/<runtime>`, `createDesktopShell`) and `tests/shell-harness`, which runs the M2 reference app inside the shell.
  - **Exit gate:** the "Desktop shell" matrix row passes inside `tests/shell-harness` on Windows and macOS. The reference app runs Bun Stage 3 (`shell.createHostService()`, `beforeClose`, `saveRequested`, `pickFile`, `filesDropped`, dialogs, deep links cold and warm with the window focused and unfocused, seekable `<video>`) with zero TCP listeners. Snippet harness green for backend §5 Stage 3.

### M4 — Sandboxed Iframe Proxy
- **Deliverables:**
  - `ipc.attachIframe` (with `onDetached` and the sandbox-token rule) and `allowService` enforcement in the parent proxy.
  - Child `mode: 'iframe'` (handshake with nonce and a backed-off retry, no child handshake timeout, `closing` with `cause: 'pagehide' | 'close'`).
  - Proxy forwarding of calls, streams (with child credit, lazy first `c2s` credit, exact-sized binary copies) and subscriptions (in-order `sub_ack`/`sub_event`) through the parent `IpcClient`, plus the 4 `port_ctrl` ops (`accepted`, `reconnected`, `closing`, `detached`).
  - No router or wire changes.
- **Exit gate:**
  - The "Iframes" matrix row passes in Playwright over browser WS, and inside `tests/shell-harness`.
  - The M2 reference app embeds a plugin iframe end to end, served from a plugin origin with `Access-Control-Allow-Origin: *` on its scripts.
  - Snippet harness is green for frontend §8.

---

## 5. Rust Track Summary (M5 → M7)

The Rust track is specified in [`runtime-rust.md`](./runtime-rust.md): M5 covers contracts, macros and `export-ts`; M6 the core runtime, Axum WS server and desktop shell; M7 the mobile shells. It replays `spec/vectors/codec/wire/` and `spec/vectors/runtime/` from this revision, and its M5 `export-ts` output is checked with `deriveServiceDesc`, an internal helper that M5 itself builds (contracts §1). **No M0–M4 deliverable or gate waits on it.**
