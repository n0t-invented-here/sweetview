# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

The **root entrypoint `@mrowr/desktop-common-ipc` uses standard Web APIs only** (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`) — runs unchanged in browsers, embedded webviews (WebView2, WKWebView, Android WebView), Bun, and Node.js. Server/shell filesystem and host-service utilities live under the separate subpath **`@mrowr/desktop-common-ipc/host`** (never imported by frontends).

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`). Each `createIpc()` instance generates its own per-client random UUID `docId` (so multiple clients on one page — such as hybrid `hostIpc`/`cloudIpc` or parallel test clients — never collide; on native single-channel webviews, calling `connect()` terminally supersedes any prior native client on that document):

1. **`options.transport`** provided (tests / custom: `Transport | (() => Transport)`) → use directly (factory form enables clean reconnect/`reauthenticate()` in tests; a single-shot `Transport` rejects `reauthenticate()` cleanly with `DISCONNECTED` rather than re-sending `hello`).
2. **`options.mode === 'iframe'`** → wait for parent `MessagePort` handshake (`parentOrigins` verified unconditionally against `event.origin`); never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; supersedes prior native transport on the same document with terminal `'superseded'`).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service version check:** Checks `welcome.services[svc.name]?.version === svc.version` before sending (and server re-checks); mismatches reject that service's calls with `VERSION_MISMATCH` without affecting unrelated services.
- **Calls:** Supports zero-input omission (`todos.listLists()`) OR `({}, opts)` (`todos.listLists({}, { signal })`); encodes via pre-compiled wire codec (`bigint -> decimal string` for `t.int64()`, rejects lone surrogates locally with `INVALID_INPUT`); pre-checks serialized UTF-8 byte length against `MAX_FRAME_BYTES` (or `MAX_CHILD_FRAME_BYTES = MAX_FRAME_BYTES - 128` in `mode: 'iframe'`, rejecting locally with `PAYLOAD_TOO_LARGE`); awaits `DATA_HIGH_WATER` then allocates monotonic odd `id` atomically inside Outbound Writer enqueue; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` back to `bigint` on BOTH `reply(ok=true, o)` AND domain error `reply(ok=false, e.details)`.
- **Streams:**
  - `s2c`: implements the exact `Opening -> Streaming` receiver state machine from [`wire-and-transport.md`](./wire-and-transport.md#s2c-download-termination) (4-chunk bounded queue, `stream_credit(2)` after 2 drained chunks, `cancel` on break/abort).
  - `c2s`: sends `stream_open (dir='c2s')` (Tier 1), races incoming `reply`, `AbortSignal`, producer `next()`, and `remainingTxChunks > 0` + outbound drain (rechecking active/cancelled state inside writer critical section after every wait); skips `0`-byte producer buffers; slices chunks `> 64 KiB`; discovers and sends `stream_end` immediately on clean EOF even when `remainingTxChunks === 0` (tolerating a late `stream_credit(4)` while awaiting `reply`); on `reply` or `AbortSignal`, immediately interrupts pending `next()` and credit waits, runs **`Promise.resolve(iterator.return?.()).catch(() => {})`** (non-blocking, never creating unhandled rejections or masking the reply/error), sends `cancel` (on abort), retires `id`, and settles cleanly.
- **Signals (`.on.<name>(topic, cb)`):**
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - On `sub.unsubscribe()`: sends `sub_close`, removes `id` from active and auto-resubscribe tables, **rejects `sub.ready` with `RpcError('CANCELLED')` if still pending** (internal no-op handler prevents unhandled rejection), resolves `sub.closed` with `undefined`, and ignores late `sub_ack`/`sub_event`/`sub_close`.
  - On reconnect re-subscribe: if a re-issued `sub_open` receives `sub_ack(ok=false, e)` or times out after `10 s`, removes it from the auto-resubscribe table and settles `sub.closed` with `e` (or `RpcError('TIMEOUT')`) **before** `lifecycle.on.reconnected()` fires.
  - Registers `(subscription -> client)` in a **module-private `WeakMap<Subscription, IpcClient>`** (shared internally with `/react`, zero global `Symbol.for` exposure) so `useSyncedResource` hooks `lifecycle.on.reconnected` cleanly.
- **Reverse calls (`.handle.<name>(fn)`):**
  - `stack` (LIFO: `saveRequested`, `backRequested`; contract-enforced `{ handled: boolean }` output): invokes newest-first until `{ handled: true }`, returning `{ handled: false }` if every handler declines, and replying `NO_HANDLER` only if zero handlers are registered.
  - `all` (`beforeClose`): runs all registered handlers concurrently via `Promise.all`; replies **`NO_HANDLER`** if zero handlers are registered (never an empty `[]` array).
  - `single`: invokes sole handler or replies `NO_HANDLER`.
- **Helper exports (`src/helpers/` & `src/router/`):**
  - `fromReadableStream(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array>` — cleanly releases reader lock on early break/abort (`Promise.resolve(reader.cancel()).catch(() => {})` + `reader.releaseLock()`).
  - `abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T>` — races `iterator.next()` against `signal` abort and invokes `Promise.resolve(iterator.return?.()).catch(() => {})` before throwing `RpcError('CANCELLED')`.
  - `Principal` helper object (`Principal.anonymous()`, `Principal.local(userId)`, `Principal.tenant(userId, tenantId, roles)`).

### Reserved Bridges & React Hooks (`@mrowr/desktop-common-ipc/react`)
- `lifecycle`, `capabilities`, `session`, and `endpoint` expose immutable snapshots + `on.change` subscriptions compatible with React 19 `useSyncExternalStore`.
- `capabilities.has(service, member?)`: returns `false` if not ready OR if server service version mismatches `service.version`; `welcome.services[s].members` includes enabled calls, streams, signals, and host `clientCalls`.
- React hooks:
  - `useCapability(ipc, service, member?)`, `useSession(ipc)` (triggers lazy connect), `useLifecycleState(ipc)`, `useEndpoint(ipc)`.
  - `useSyncedResource({ key, load, subscribe, apply })`:
    - Keeps `load`/`subscribe`/`apply` in a ref (effect keyed strictly on `key`, with a monotonic `loadGen` guard invalidating stale loads on `key` change, reconnect, or revocation).
    - **Subscribe-first ordering:** Opens `sub = subscribe(...)` and **explicitly `await sub.ready` BEFORE calling `load(signal)`** (catching `sub.ready` rejection directly without calling `load`), buffering events arriving between `sub.ready` and `load` completion (capped at `256` events — overflow triggers a fresh `load()`). After snapshot resolves, discards buffered events with `ev.rev <= snapshot.rev`, applies `ev.rev === lastRev + 1`, and triggers a fresh reload on any gap (`ev.rev > lastRev + 1`).
    - Hooks `sub.closed`: on revocation/terminal error (even mid-reload or failed reconnect re-sub!), increments `loadGen`, clears stale data (retaining error state cleanly), surfaces `error`, and prevents `lifecycle.on.reconnected` from calling `load()` on a revoked subscription.
    - Returns `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe(el, opts): () => void`)
Works identically across browsers, WebView2, WKWebView, and Android WebView using standard `MessageChannel` (`port1`/`port2`). Returns a cleanup `() => void` that detaches the child, removes listeners, sends `port_ctrl { op: 'detached' }`, closes `port1`, and sends `detachChild`. `allowService(svc, { calls?, streams?, signals? })` is default-deny for omitted categories.

1. **Strict opaque sandbox (v0.1):** Asserts `el.sandbox` includes `allow-scripts` and **forbids `allow-same-origin`** (throwing immediately if `allow-same-origin` is present or `allow-scripts` is missing).
2. Triggers parent lazy connect if `'idle'`, allocates `cid` (`^[a-zA-Z0-9_-]{1,32}$`, never `'main'`), binds `cid` to the parent's active `connGen` and principal `(tenantId, userId)`, and sends `ctrl { op: 'attachChild', cid, allow: serializeAllow(allow) }` in parallel with waiting for `iframe-hello` (awaiting `childAttached { cid, ok: true, endpoint, services }` before answering the child's `hello` on `port1`, so server-computed child `EndpointId` with `frameId: cid`, `viewKind: 'iframe'`, `origin: 'null'`, and attenuated `services` are always authoritative and `frameId === 'main'` capabilities like `pickFile` are never advertised to children).
3. **Timer-free one-time `MessagePort` grant & `pagehide` cleanup (zero heuristic timers!):**
   - Child (`createIpc({ mode: 'iframe', parentOrigins })`) posts `{ type: 'mrowr-ipc:iframe-hello' }` to `window.parent` when constructed (retrying while unclaimed; IPC `hello` remains lazy until first op) and registers `window.addEventListener('pagehide', () => port2.postMessage({ t: 'port_ctrl', op: 'closing' }))` for instant cleanup on unload/navigation.
   - **Unconditional `parentOrigins` verification:** Child ALWAYS checks `event.source === window.parent && parentOrigins.includes(event.origin)` before accepting `port2` (`event.origin` is the parent's real origin even inside opaque sandboxes).
   - **One-time transfer:** On the first `iframe-hello` where `event.source === el.contentWindow && event.origin === 'null'`, parent transfers `port2` (`targetOrigin = '*'`) and **immediately removes the init listener** — `port2` is handed out **at most once** (navigating the iframe destroys the first document's JS realm and its `port2`, so no subsequent document can ever use `port2` or acquire a new one; if `el` fires a **2nd `'load'`** event while `port2` is still unclaimed, parent immediately removes the init listener and sends `detachChild`). *(Trust boundary: assumes `src` on `pluginOrigin` does not open-redirect before claiming the one-time handshake; deployments wanting defense-in-depth enforce parent CSP `frame-src <pluginOrigin>`.)*
   - On `port_ctrl { op: 'closing' }` (from child `pagehide`) or `childAttached(ok=false)`: parent immediately closes `port1`, purges all `(cid, *)` mappings, and sends `ctrl { op: 'detachChild', cid }`.
4. **Strict `port1` firewall, `port_ctrl` `ack` backpressure, post-rewrite size check & principal-change invalidation:**
   - Child's single initial `hello` on `port1` waits for `childAttached(ok=true)` and is answered locally with a **principal-redacted child `welcome`** (`session: { userId: null, tenantId: null, roles: [] }` — never exposing parent user PII/roles — alongside server-computed `endpoint` and attenuated `services`); any second `hello` detaches `cid`. Child `lifecycle.ready()` settles locally upon receiving `welcome` without sending `ctrl` to the server. Calling `pluginIpc.session.reauthenticate()` inside `mode: 'iframe'` rejects with `RpcError('CAPABILITY_UNAVAILABLE')`.
   - **Bidirectional `port_ctrl { op: 'ack', bytes }` (`ADAPTER_WINDOW = 1 MiB`, ack every `256 KiB` consumed):** Both `port1` and `port2` implement real `onDrain` backpressure across `MessagePort` (parent's `port1` credits `consumedBytes` strictly when a child's frame is dequeued and handed off to the parent's `transport.send()`!). Honest children pause cleanly inside their own writer even when the parent socket is backpressured; only a rogue child ignoring `ack` can trip `CHILD_OUTBOUND_LIMIT`!
   - **Opcode allowlist, retired-ID drop, post-rewrite size check & Tier-2 isolation:** Accepts ONLY `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, `port_ctrl { op: 'ack' | 'closing' }`, and `0x01` `STREAM_CHUNK` (rejecting all `ctrl`, other `port_ctrl`, and `id = 0` after `hello`), enforces `0x01` length `1..=65536`, monotonic odd `childMaxId`, **post-rewrite UTF-8 frame size `<= MAX_FRAME_BYTES`** (after `id` rewrite + `cid` insertion), and Tier-2 caps (`childQueuedBytes[cid] + nextFrameBytes <= CHILD_OUTBOUND_LIMIT [1 MiB + 64 KiB]` AND `parentQueuedBytes + nextFrameBytes <= CHILD_QUEUE_CEILING [3 MiB + 256 KiB]`), detaching **ONLY `cid`** on violation. **Retired-ID rule on `port1`:** late in-flight continuation/terminal frames (`0x01`, `stream_credit`, `stream_end`, `cancel`, `sub_close`) with valid odd parity and `id <= childMaxId && !childActiveOps.has(id)` are **silently dropped**.
   - **Operation-boundary ID-map bijection `(cid, childOpId) <-> parentOpId`:** Installed before forwarding; released unconditionally on `reply`, `s2c` `stream_end`, `sub_ack(ok=false)`, `sub_close`, `cancel`, `detachChild`, or parent disconnect. On `0x01` binary chunks, rewrites ONLY the 4-byte `stream_id` header.
   - **Parent lifecycle & principal-change invalidation:**
     - Parent disconnect: clears old child ID mappings, drops queued child frames, suspends forwarding, posts `{ t: 'port_ctrl', op: 'parentDisconnected' }` → child enters `'reconnecting'` and fails in-flight calls with `DISCONNECTED`.
     - Parent reconnect with **SAME `(tenantId, userId)`**: re-issues `attachChild` for still-mounted iframes; on `childAttached(ok=true)`, posts `{ t: 'port_ctrl', op: 'parentReconnected', endpoint, services }` → child replays active `sub_open`s (settling failed/timed-out re-subs before `reconnected`) and fires `reconnected`. If `childAttached(ok=false)`, sends `detached` and closes `port1`.
     - Parent **principal change** (`prev.tenantId !== next.tenantId || prev.userId !== next.userId`) OR `sessionRevoked`: parent **permanently detaches/invalidates** the child port (`port_ctrl { op: 'detached' }`, closes `port1`, purges mappings) so queued/active child ops from User A can NEVER execute under User B!
     - Inbound S→C `ctrl { op: 'detachChild', cid }`: posts `{ t: 'port_ctrl', op: 'detached' }`, closes `port1`, purges all `(cid, *)` ID mappings.

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### Core State (Lean & Decoupled)
```ts
export interface SessionFilter { tenantId?: string; userId: string; }
export interface SubscriptionFilter {
  tenantId?: string; userId?: string; service?: ServiceContract; signal?: string; topic?: unknown;
}

interface RouterState {
  services: Map<string, RegisteredService>;       // duplicate service name throws immediately at .register()
  connections: Map<string, ConnectionRecord>;     // connId -> writer, transport, docId, endpoint, principal, children, activeOps
  revokeSeq: number;                              // global monotonic sequence fencing authenticate() vs revokeSessions()
  recentRevocations: Array<{ seq: number; filter: SessionFilter; expiresAt: number }>; // 30 s bounded ring
  topicIndex: TopicRegistry;                      // canonical wire TopicKey -> active subs + in-flight pending set
  viewTracker?: ShellViewTracker;                 // core SPI installed by mountIpc(router, ...) or FakeShellViewTracker in tests
}
```
- **Out-of-handler emit:** `router.emitTo(service, signal, topic, payload, target)` lets host/shell event sources (such as OS drag-and-drop `hostService.filesDropped`) emit typed signals outside an RPC `ctx` (applying `Target.*` scoping with default `tenantId = 'local'` when unset).

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
- `createRouter` wraps plain `{ userId, tenantId, roles }` objects returned by `authenticate` with `.require()` and passes `SessionInfo = { auth, endpoint }` (child endpoint when `cid` is set) into `canAccess(member, session)`.
1. **Child allowlist & separate child quota check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`; enforce child's separate cap bucket (`32` calls / `4` streams / `64` subs) → else `RATE_LIMITED`. Protocol violations attributed to `cid` detach **only `cid`** (sending S→C `detachChild`).
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Enforces `UNAUTHENTICATED` before capabilities or handlers. *(For `sub_open`, `PendingSub` is admitted synchronously on reader admission BEFORE awaiting middleware, opportunistically computing canonical `topicKey` via `tryCanonicalizeTopic` without short-circuiting `UNAUTHENTICATED`!)*
4. **Capability check:** omitted optional handler (`undefined`) or `svc.canAccess?.(member, sessionInfo) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic validation:** compiled strict codec (linear-time trim, scalar bounds, `int64`, `int53`, `__proto__` check) → `INVALID_INPUT`.
6. **Handler execution:**
   - Uncaught non-`RpcError` errors route through `onInternalError(err, meta, ctx)` (default strips internal details, logs with UUID ref, returns `INTERNAL`).
   - `c2s` and `s2c` streams follow the exact state machines in [`wire-and-transport.md`](./wire-and-transport.md#3-complete-c2s--s2c-stream-state-machines-ts--rust-11).
   - On `detachChild`, server cancels all pending/active calls, streams, `PendingSub`s, and `ActiveSub`s tagged with `cid`.

### Unified Subscription Lifecycle & Retirement (`TopicRegistry`)
```ts
class TopicRegistry {
  // topicKey = canonical JSON of re-encoded validated wire [service, signal, topic] (-0 -> 0; int64 decimal string; int53 int token)
  // active key = JSON.stringify([tenantId, topicKey]) — zero null/"null"/\0 collision!
  private active = new Map<string, Set<ActiveSub>>();  // tagged with `cid?`
  private pending = new Set<PendingSub>();             // stores (service, signal, topicKey?, cid?, abortController); counted in parent 256 / child 64 caps

  // Synchronous on reader admission (checks active + pending cap; opportunistically computes canonical topicKey without rejecting invalid input before middleware):
  admitPending(conn: ConnectionRecord, subId: number, service: string, signal: string, topicKey: string | null, cid: string | undefined, tenantId: string | null, userId: string | null): PendingSub;

  // Synchronous commit (called on ANY pipeline failure — middleware/capability/validation/onSubscribe — or success; 5-branch order identical to Rust):
  // 1. entry.cancelled || conn.isClosing() -> drop silently, retire id
  // 2. entry.revoked -> enqueue sub_ack(ok=false, FORBIDDEN), retire id
  // 3. Err(rpcErr) -> enqueue sub_ack(ok=false, rpcErr), retire id
  // 4. Ok(false) -> enqueue sub_ack(ok=false, FORBIDDEN), retire id
  // 5. Ok(true) -> tryEnqueue sub_ack(ok=true) BEFORE inserting ActiveSub (overflow -> mark closing, do not insert)
  commitPending(entry: PendingSub, outcome: { ok: true } | { ok: false; err?: RpcError }): void;

  // Retires pending/active entries on sub_close, detachChild, or disconnect, invoking AbortController.abort() strictly AFTER all Map/Set mutations finish!
  retire(connId: string, filter?: { subId?: number; cid?: string }): void;

  // Marks matching pending entries `revoked = true` (matching exact topicKey when filter.topic is set so unrelated topics are never rejected!),
  // drains matching ActiveSubs, enqueues sub_close(FORBIDDEN) atomically, closes any newly overflowing connections,
  // and ONLY THEN invokes collected pending AbortController.abort() callbacks (preventing synchronous reentrancy!).
  revokeLocal(filter: SubscriptionFilter): void;
}
```
- Public `ctx.revokeSubscriptions(...)`, `router.revokeSubscriptions(...)`, and `router.revokeSessions(...)` mutate `TopicRegistry` synchronously and return `Promise<void>`. **Exact guarantee:** zero newly enqueued `sub_event`s are emitted to revoked subscriptions after the call resolves (invoke immediately after committing ACL mutations; frames already queued prior to revocation drain in normal FIFO order).

### Target Resolution (`Target.*`)
- `Target` constructors leave `tenantId` **unset (`undefined`)** unless explicitly passed `{ tenantId }`.
  - **Inside handlers (`ctx.emitTo`):** **ALWAYS intersects** with `ctx.auth.tenantId` — if `target.tenantId` is unset it uses `ctx.auth.tenantId`; if explicitly set to a *different* tenant it delivers to nobody (strict tenant boundary).
  - **Out-of-handler (`router.callClient`/`callClients`/`emitTo`):** Unset `tenantId` defaults to `'local'`.
- `Target.caller()`, `Target.view(userId, viewId, opts?)`, `Target.user(userId, opts?)`, `Target.activePrimary(userId, opts?)` *(falls back to most recently connected top-level view if no `ShellViewTracker` is installed)*, and `Target.window(userId, windowId, opts?)` *(queries `viewTracker` for every top-level view in `windowId`, excluding child iframes `cid != null`; returns `[]` fail-closed if no `ShellViewTracker` is installed; loading/disconnected/crashed views immediately yield `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }`)*.

---

## 3. Server & Shell Host Subpath (`@mrowr/desktop-common-ipc/host`)

Kept strictly outside the browser root entrypoint so frontend bundles stay 100% Web-API-only:
- **`HostFs` SPI & `MediaRouter` / `MediaOrigin` (ships in M2):** Small filesystem interface (`openConfined(rootId, relPath)`, `openPickedFile(absPath)`) with default Node/Bun `node:fs/promises` implementation (realpath containment + `O_NOFOLLOW`/reparse-point check + `fstat` on open handle; retained `FileHandle` per `registerFile` grant; `Cache-Control` clamped by `min(urlRemainingTtl, grantRemainingTtl)`). Consumed identically by `startDevMediaServer` and desktop shells.
- **`DialogResultStore` (ships in M3b):** Reserves a slot keyed by `viewId` and bound to `(tenantId, userId, openerViewId)` before `openView` (rolling back if open fails), enforces a per-opener cap of `32` open/unawaited dialogs, rejects duplicate concurrent `awaitViewClosed` waiters for the same `viewId` with `CONFLICT` (releasing waiter lock on cancel/disconnect), and retains terminal `{ closedBy, result? }` idempotently for the authorized opener for a **single bounded `5 min` TTL** starting on terminal close (surviving mid-reply disconnects cleanly with zero second clock).
- **`DeepLinkQueue` (ships in M3b):** Keyed by `viewId` (cold-start links before auth attach to primary view on `ready`), max `64` links, single in-flight link per view, ignoring stale `connGen` acks.
- **`createHostService(deps: HostServiceDeps)` (ships in M3b):** Implements canonical `hostService` backed by `HostServiceDeps { openView(req, opener), closeView(viewId), viewTracker, dialogStore }` (the shell runtime provides native window/dialog creation and passes `HostServiceDeps`).

---

## 4. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin check (`src/origin.ts`):** `allowedOrigins` must be a non-empty explicit array (throws if empty or contains `'*'`). Rejects missing/unlisted `Origin` with HTTP `403` **before** WS upgrade. Sets `maxPayloadLength` / `maxPayload = MAX_FRAME_BYTES` and RFC 6455 `Ping` (`30 s` interval, `15 s` timeout).
- **Bun (`@mrowr/desktop-common-ipc-ws/bun`):** `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`. Handles Bun's `ws.send()` return code (`-1` backpressure → `send()` returns `false` and fires `onDrain` from Bun's `drain(ws)` handler; `0` dropped → immediate close).
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins })` creates an internal `noServer: true` `WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })`, attaches to `httpServer.on('upgrade')` for `path` (ignoring unrelated paths), enforces pre-upgrade HTTP `403` before `wss.handleUpgrade(...)`, and synthesizes `send(): boolean` + `onDrain` via `ws.bufferedAmount` + `ws.send(frame, cb)`.
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` serves `@mrowr/desktop-common-ipc/host`'s `MediaRouter` over loopback `127.0.0.1` and returns a `DevMediaServer` (`MediaOrigin` handle `{ origin, signUrl(target, opts?), registerFile(grantId, absPath, opts?), close() }`).

---

## 5. TS Desktop Shell Mount (`@mrowr/desktop-common-ipc-webview`)

Explicit ownership split so app shells (like `some-shell-runtime` in the authoring guides or our minimal in-repo `tests/shell-harness-bun`) remain cleanly decoupled:
- **Shell runtime owns:** Native window creation/closing, bundled static asset serving on `shell.appOrigin`, OS URL-scheme registration, native file pickers (`shell.dialogs`), application menus, and OS close-button callbacks.
- **`@mrowr/desktop-common-ipc-webview` owns:** `preload.js`, OS binary channel adapters (WebView2 `SharedBuffer` ring + `$ack`/`$close`; WKWebView same-origin `/_ipc_bin/` if macOS passes M3a), and `mountIpc(router, shellAdapter)` wiring against this crisp SPI:

```ts
export interface ShellAdapter {
  readonly appOrigin: string;
  readonly mediaOrigin: MediaOrigin;
  readonly viewTracker: ShellViewTracker;
  onViewConnected(cb: (view: { viewId: string; windowId: string; docId: string; viewKind: 'window' | 'tab' | 'dialog'; transport: Transport }) => void): () => void;
  onDeepLink(cb: (route: AppRoute) => void): () => void;
  onAppStateChange(cb: (state: 'active' | 'background' | 'suspended') => void): () => void;
  onBootFatal(cb: (viewId: string, err: { message: string; stack?: string }) => void): () => void;
  onFirstReady(viewId: string, docId: string): void; // one-time splash reveal per docId
}
```
- `mountIpc(router, shellAdapter)` attaches each verified main-frame view into `router`, installs `shellAdapter.viewTracker`, and wires `DeepLinkQueue`, `appState`, `readyAck` / `onFirstReady`, and `bootFatal` *(app code registers `shell.createHostService()` and wires `shell.onCloseRequested` / `shell.onMenuSave` explicitly)*.

---

## 6. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })` & `createMemoryTransportFactory(router, { auth?, endpoint? } | { origin, cookies?, endpoint? })`:**
  - `createMemoryPair({ auth })` injects the test `Principal` directly (bypassing `authenticate`, no `10 s` handshake timeout), pumps serialized `string | Uint8Array` messages asynchronously, supports configurable pause/resume backpressure (`onDrain`), and registers a FIFO flush hook with `Router`.
  - **`router.flushSignals()`:** Captures each mounted `MemoryPair`'s current outbound FIFO tail sequence at call time and awaits delivery through that strict FIFO barrier (retaining any overflow/close failure through the next flush and rejecting loudly if any mounted pair closed/overflowed before delivering through the barrier — never awaiting Promises returned by user callbacks).
  - **`createMemoryTransportFactory`:** Supports both `{ auth }` (bypass) AND `{ origin, cookies }` (running through `router`'s real `authenticate()` + `revokeSeq` fence!) so tests exercise real credential replacement, `session.reauthenticate()`, and `sessionRevoked` clean reconnects.
- **`FakeShellViewTracker`:** In-memory `ShellViewTracker` test fake supporting open/loading/focused/crashed/closed states for M1 reverse-call tests.
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
