# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

Core `@mrowr/desktop-common-ipc` uses standard Web APIs only (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`) — runs unchanged in browsers, embedded webviews (WebView2, WKWebView, Android WebView), Bun, and Node.js.

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`). Each `createIpc()` instance generates its own per-client random UUID `docId` (so multiple clients on one page — such as hybrid `hostIpc`/`cloudIpc` or parallel test clients — never collide; note that on native single-channel webviews, only one native client per document is active because calling `connect()` terminally supersedes any prior native client):

1. **`options.transport`** provided (tests / custom: `Transport | (() => Transport)`) → use directly (factory form enables clean reconnect/`reauthenticate()` in tests; a single-shot `Transport` rejects `reauthenticate()` cleanly with `DISCONNECTED` rather than re-sending `hello`).
2. **`options.mode === 'iframe'`** → wait for parent `MessagePort` handshake (`parentOrigins` verified unconditionally against `event.origin`); never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; supersedes prior native transport on the same document with terminal `'superseded'`).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service version check:** Checks `welcome.services[svc.name]?.version === svc.version` before sending (and server re-checks); mismatches reject that service's calls with `VERSION_MISMATCH` without affecting unrelated services.
- **Calls:** Supports zero-input omission (`todos.listLists()`) OR `({}, opts)` (`todos.listLists({}, { signal })`); encodes via pre-compiled wire codec (`bigint -> decimal string` for `t.int64()`, rejects lone surrogates locally with `INVALID_INPUT`); pre-checks serialized UTF-8 byte length against `MAX_FRAME_BYTES` (`PAYLOAD_TOO_LARGE`); allocates monotonic odd `id` atomically inside Outbound Writer enqueue; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` back to `bigint` on BOTH `reply(ok=true, o)` AND domain error `reply(ok=false, e.details)`!
- **Streams:**
  - `s2c`: implements the exact `Opening -> Streaming` receiver state machine from [`wire-and-transport.md`](./wire-and-transport.md#s2c-download-termination) (4-chunk bounded queue, `stream_credit(2)` after 2 drained chunks, `cancel` on break/abort).
  - `c2s`: sends `stream_open (dir='c2s')`, races incoming `reply`, `AbortSignal`, producer `next()`, and `remainingTxChunks > 0` + outbound drain; skips `0`-byte producer buffers; slices chunks `> 64 KiB`; discovers and sends `stream_end` immediately on clean EOF even when `remainingTxChunks === 0` (tolerating a late `stream_credit(4)` while awaiting `reply`); on `reply` or `AbortSignal`, immediately interrupts pending `next()` and credit waits, fires `void iterator.return?.()` without blocking, sends `cancel` (on abort), retires `id`, and settles cleanly.
- **Signals (`.on.<name>(topic, cb)`):**
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - On `sub.unsubscribe()`: sends `sub_close`, removes `id` from active and auto-resubscribe tables, resolves `sub.closed` with `undefined`, and ignores late `sub_ack`/`sub_event`/`sub_close`.
  - Registers `(subscription -> client)` in a **module-private `WeakMap<Subscription, IpcClient>`** (shared internally with `/react`, zero global `Symbol.for` exposure!) so `useSyncedResource` hooks `lifecycle.on.reconnected` cleanly.
- **Reverse calls (`.handle.<name>(fn)`):**
  - `stack` (LIFO: `saveRequested`, `backRequested`): invokes newest-first until `{ handled: true }`; replies `NO_HANDLER` if empty.
  - `all` (`beforeClose`): runs all registered handlers concurrently via `Promise.all`; replies **`NO_HANDLER`** if zero handlers are registered (never an empty `[]` array!).
  - `single`: invokes sole handler or replies `NO_HANDLER`.
- **Helper exports (`src/helpers/` & `src/router/`):**
  - `fromReadableStream(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array>` — cleanly releases reader lock on early break/abort (`reader.cancel()` + `reader.releaseLock()`).
  - `abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T>` — races `iterator.next()` against `signal` abort and invokes `void iterator.return?.()` before throwing `RpcError('CANCELLED')`.
  - `Principal` helper object (`Principal.anonymous()`, `Principal.local(userId)`, `Principal.tenant(userId, tenantId, roles)`).

### Reserved Bridges & React Hooks (`@mrowr/desktop-common-ipc/react`)
- `lifecycle`, `capabilities`, `session`, and `endpoint` expose immutable snapshots + `on.change` subscriptions compatible with React 19 `useSyncExternalStore`.
- `capabilities.has(service, member?)`: returns `false` if not ready OR if server service version mismatches `service.version`; `welcome.services[s].members` includes enabled calls, streams, signals, and host `clientCalls`.
- React hooks:
  - `useCapability(ipc, service, member?)`, `useSession(ipc)` (triggers lazy connect), `useLifecycleState(ipc)`, `useEndpoint(ipc)`.
  - `useSyncedResource({ key, load, subscribe, apply })`:
    - Keeps `load`/`subscribe`/`apply` in a ref (effect keyed strictly on `key`, with a monotonic `loadGen` guard invalidating stale loads on `key` change, reconnect, or revocation).
    - **Subscribe-first ordering:** Opens `sub = subscribe(...)` and **explicitly `await sub.ready` BEFORE calling `load(signal)`** (catching `sub.ready` rejection directly without calling `load`), buffering events arriving between `sub.ready` and `load` completion (capped at `256` events — overflow triggers a fresh `load()`). After snapshot resolves, discards buffered events with `ev.rev <= snapshot.rev`, applies `ev.rev === lastRev + 1`, and triggers a fresh reload on any gap (`ev.rev > lastRev + 1`).
    - Hooks `sub.closed`: on revocation/terminal error (even mid-reload!), increments `loadGen`, clears stale data (or retains error state cleanly), surfaces `error`, and prevents `lifecycle.on.reconnected` from calling `load()` on a revoked subscription.
    - Returns `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe(el, opts): () => void`)
Works identically across browsers, WebView2, WKWebView, and Android WebView using standard `MessageChannel` (`port1`/`port2`). Returns a cleanup `() => void` that detaches the child, removes listeners, sends `port_ctrl { op: 'detached' }`, closes `port1`, and sends `detachChild`. `allowService(svc, { calls?, streams?, signals? })` is default-deny for omitted categories.

1. **Sandbox & origin guards:** Asserts `el.sandbox` includes `allow-scripts` and excludes `allow-same-origin` unless `allowSameOrigin: true` is passed; when `allowSameOrigin: true`, explicitly asserts `resolved.origin !== window.location.origin && resolved.origin !== 'null'` (enforcing distinct origin!).
2. Triggers parent lazy connect if `'idle'`, allocates `cid` (`^[a-zA-Z0-9_-]{1,32}$`, never `'main'`), and sends `ctrl{ op: 'attachChild', cid, origin: allowSameOrigin ? resolved.origin : 'null', allow: serializeAllow(allow) }` in parallel with waiting for `iframe-hello` (awaiting `childAttached { cid, ok: true, endpoint, services }` before answering the child's `hello` on `port1`, so server-computed child `EndpointId` with `frameId: cid`, `viewKind: 'iframe'`, verified `origin`, and attenuated `services` are always authoritative and `frameId === 'main'` capabilities like `pickFile` are never advertised to children).
3. **Timer-free initial-load handshake & `ping`/`pong` navigation revocation:**
   - Child (`createIpc({ mode: 'iframe', parentOrigins })`) posts `{ type: 'mrowr-ipc:iframe-hello' }` to `window.parent` immediately at construction (retrying every `50 ms` while waiting for `port2`, while still keeping the IPC `hello` handshake lazy until the first operation!).
   - On the first `iframe-hello` where `event.source === el.contentWindow` and `event.origin === expectedOrigin` (`'null'` in opaque mode, `resolved.origin` in `allowSameOrigin: true`), parent transfers `port2` immediately via `MessageChannel` (`targetOrigin = '*'` for opaque, `resolved.origin` for `allowSameOrigin: true`), and **immediately removes the init listener** so `port2` is handed out **at most once** (navigating the iframe destroys the first document's JS realm and its `port2`!). If `childAttached` resolves `ok: false`, parent sends `port_ctrl { op: 'detached' }` and closes `port1`.
   - **Unconditional `parentOrigins` verification:** Child ALWAYS checks `event.source === window.parent && parentOrigins.includes(event.origin)` before accepting `port2` (even in default opaque sandbox, because `event.origin` is the parent's real origin!).
   - **Liveness-probed revocation on `el` `'load'`:**
     - If `port2` is **already transferred** when `el` fires `'load'`: parent sends `{ t: 'port_ctrl', op: 'ping', seq }` on `port1` (`500 ms` timeout). If the initial document is still alive (i.e., that `'load'` was the initial document's own late/OOP `'load'`), the live child replies `{ t: 'port_ctrl', op: 'pong', seq }` immediately and stays attached; if the iframe navigated, the old document's `port2` is destroyed and cannot reply → parent permanently revokes (closes `port1`, clears mappings, and sends `ctrl { op: 'detachChild', cid }`).
     - If `port2` has **not yet been claimed** when `el` fires `'load'`: allow a single `500 ms` post-load claim window (and revoke immediately on any second `'load'` before claim) so a non-handshaking initial document that later navigates can never let the next document claim `port2`.
4. **Strict `port1` firewall, 3-tier per-child byte budget, retired-ID drop & `port_ctrl` lifecycle:**
   - Child's single initial `hello` on `port1` waits for `childAttached(ok=true)` and is answered locally with the server-computed child `welcome` (`sessionNonce`, `endpoint`, `session`, attenuated `services`); any second `hello` detaches `cid`. Child `lifecycle.ready()` settles locally upon receiving `welcome` without sending `ctrl` to the server. Calling `pluginIpc.session.reauthenticate()` inside `mode: 'iframe'` rejects with `RpcError('CAPABILITY_UNAVAILABLE')`.
   - **Opcode allowlist, retired-ID drop & per-child isolation:** Accepts ONLY `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, `port_ctrl { op: 'pong' }`, and `0x01` `STREAM_CHUNK` (rejecting all `ctrl`, other `port_ctrl`, and `id = 0` after `hello`), enforces `MAX_FRAME_BYTES`, `0x01` length `1..=65536`, monotonic odd `childMaxId`, and **Tier-2 child outbound budgets** (`childQueuedBytes[cid] + nextFrameBytes <= CHILD_OUTBOUND_LIMIT [1 MiB + 256]` AND `parentQueuedBytes + nextFrameBytes <= CHILD_QUEUE_CEILING [3 MiB]`, detaching **ONLY `cid`** on overflow — allowing a legal `1 MiB` child call while guaranteeing flooding/colluding children can NEVER push the parent into its final `1 MiB` control headroom before `CTRL_HARD_LIMIT [4 MiB]`!). **Retired-ID rule on `port1`:** late in-flight continuation/terminal frames (`0x01`, `stream_credit`, `stream_end`, `cancel`, `sub_close`) with valid odd parity and `id <= childMaxId && !childActiveOps.has(id)` are **silently dropped** (never falsely detaching healthy iframes!).
   - **Operation-boundary ID-map bijection `(cid, childOpId) <-> parentOpId`:** Installed before forwarding; released unconditionally on **`reply`** (covers `call`, `c2s` streams, AND rejected `s2c` opens), `s2c` `stream_end`, `sub_ack(ok=false)`, `sub_close`, `cancel`, `detachChild`, or parent disconnect. On `0x01` binary chunks, rewrites ONLY the 4-byte `stream_id` header.
   - **Internal `port_ctrl` parent→child frames:**
     - Parent disconnect: clears old child ID mappings, suspends forwarding, posts `{ t: 'port_ctrl', op: 'parentDisconnected' }` → child enters `'reconnecting'` and fails in-flight calls with `DISCONNECTED`.
     - Parent reconnect + fresh `welcome`: parent re-issues `attachChild` for still-mounted non-revoked iframes; on `childAttached(ok=true)`, posts `{ t: 'port_ctrl', op: 'parentReconnected', sessionNonce, endpoint, session, services }` → child executes the **exact same session-continuity check** from [`wire-and-transport.md`](./wire-and-transport.md#4-docid-sessionnonce-revocation--sessionreauthenticate) (clearing child subs & firing `session.on.revoked` if parent session changed; otherwise re-subscribing and firing `reconnected`!). If `childAttached(ok=false)`, sends `detached` and closes `port1`.
     - Parent `sessionRevoked`: posts `{ t: 'port_ctrl', op: 'parentRevoked', reason }` → child fires `session.on.revoked`, clears auto-resubscribe table and `session.current`, sets `pendingRevocation = true`, and waits for `parentReconnected`.
     - Inbound S→C `ctrl { op: 'detachChild', cid }`: posts `{ t: 'port_ctrl', op: 'detached' }`, closes `port1`, purges all `(cid, *)` ID mappings.

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### Core State (Lean & Decoupled)
```ts
interface RouterState {
  services: Map<string, RegisteredService>;       // duplicate service name throws immediately at .register()
  connections: Map<string, ConnectionRecord>;     // connId -> writer, transport, docId, endpoint, principal, children, activeOps
  viewBindings: Map<string, ViewBinding>;         // WS `(origin, tenantId, userId, docId)` -> stable viewId (5 min idle TTL)
  revokeEpochs: Map<string, number>;              // userId -> monotonic epoch fencing in-flight authenticate()
  topicIndex: TopicRegistry;                      // canonical wire TopicKey -> active subs + in-flight pending set
  viewTracker?: ShellViewTracker;                 // core SPI installed by mountIpc(router, ...) or FakeShellViewTracker in M1 tests
}
```
- **Core `host/` module (`packages/ipc/src/host/` — ships in M1!):**
  - **`ShellViewTracker` interface + `FakeShellViewTracker` (test fake in M1):** Reports top-level view states (`open`, `loading`, `focused`, `crashed`, `closed`) for `Target.window` / `Target.activePrimary` and OS close/crash events.
  - **`DialogResultStore`:** Reserves a slot keyed by `viewId` and bound to `(tenantId, userId, openerViewId)` before `openView` (rolling back if open fails), enforces a per-opener cap of `32` open/unawaited dialogs with a `5 min` TTL starting on terminal close (`closeView` / `dismissed` / `crashed`), rejects duplicate concurrent `awaitViewClosed` waiters for the same `viewId` with `CONFLICT` (releasing waiter lock on cancel/disconnect), keeps terminal results idempotently readable by the authorized opener for a `30 s` retry grace window after first reply enqueue (preventing lost results on mid-reply disconnect!), and returns `{ closedBy, result? }`.
  - **`DeepLinkQueue`:** Keyed by `viewId` (cold-start links before auth attach to primary view on `ready`), max `64` links, single in-flight link per view, ignoring stale `connGen` acks.
  - **`MediaRouter` & `MediaOrigin`:** Single shared RFC 9110 Range + HMAC + confined-open implementation used by both `startDevMediaServer` and native shells.
  - **`createHostService(deps)`:** Implements canonical `hostService` (`openView`, `closeView`, `awaitViewClosed`, `filesDropped`, `saveRequested`, `beforeClose`, `backRequested`) backed by `DialogResultStore` and `ShellViewTracker`.

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
- `createRouter` wraps plain `{ userId, tenantId, roles }` objects returned by `authenticate` with `.require()` and passes `SessionInfo = { auth, endpoint }` (child endpoint when `cid` is set) into `canAccess(member, session)`.
1. **Child allowlist & separate child quota check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`; enforce child's separate cap bucket (`32` calls / `4` streams / `64` subs) → else `RATE_LIMITED`. Protocol violations attributed to `cid` detach **only `cid`** (sending S→C `detachChild`).
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Enforces `UNAUTHENTICATED` before capabilities or handlers. *(For `sub_open`, `PendingSub` storing `(service, signal, cid?)` is admitted synchronously on reader admission BEFORE awaiting middleware!)*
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
  private pending = new Set<PendingSub>();             // stores (service, signal, cid?, abortController); counted in parent 256 / child 64 caps

  // Synchronous on reader admission (checks active + pending cap; nullable for anonymous pre-middleware):
  admitPending(conn: ConnectionRecord, subId: number, service: string, signal: string, cid: string | undefined, tenantId: string | null, userId: string | null): PendingSub;
  attachTopicKey(entry: PendingSub, topicKey: string): void; // binds normalized wire topicKey before onSubscribe

  // Synchronous commit (called on ANY pipeline failure — middleware/capability/validation/onSubscribe — or success; 5-branch order identical to Rust):
  // 1. entry.cancelled || conn.isClosing() -> drop silently, retire id
  // 2. entry.revoked -> enqueue sub_ack(ok=false, FORBIDDEN), retire id
  // 3. Err(rpcErr) -> enqueue sub_ack(ok=false, rpcErr), retire id
  // 4. Ok(false) -> enqueue sub_ack(ok=false, FORBIDDEN), retire id
  // 5. Ok(true) -> tryEnqueue sub_ack(ok=true) BEFORE inserting ActiveSub (overflow -> mark closing, do not insert)
  commitPending(entry: PendingSub, outcome: { ok: true } | { ok: false; err?: RpcError }): void;

  // Cancels PendingSub's AbortController and retires pending/active entries on sub_close, detachChild, or disconnect:
  retire(connId: string, filter?: { subId?: number; cid?: string }): void;

  // Marks matching pending entries `revoked = true` (matching `(service, signal)` when `topicKey == null` during middleware —
  // never rejecting unrelated signals!), aborts their pending AbortControllers, drains matching ActiveSubs, and enqueues
  // sub_close(FORBIDDEN) atomically. Overflowing connections are marked closing and closed after mutation.
  revokeLocal(filter: RevokeFilter): void;
}
```
- Public `ctx.revokeSubscriptions(...)`, `router.revokeSubscriptions(...)`, and `router.revokeSessions(...)` mutate `TopicRegistry` synchronously and return `Promise<void>`.

### Target Resolution (`Target.*`)
- `Target` constructors leave `tenantId` **unset (`undefined`)** unless explicitly passed `{ tenantId }`.
  - **Inside handlers (`ctx.emitTo`):** **ALWAYS intersects** with `ctx.auth.tenantId` — if `target.tenantId` is unset it uses `ctx.auth.tenantId`; if explicitly set to a *different* tenant it delivers to nobody (strict tenant boundary!).
  - **Out-of-handler (`router.callClient`/`callClients`):** Unset `tenantId` defaults to `'local'`.
- `Target.caller()`, `Target.view(userId, viewId, opts?)`, `Target.user(userId, opts?)`, `Target.activePrimary(userId, opts?)` *(falls back to most recently connected top-level view if no `ShellViewTracker` is installed)*, and `Target.window(userId, windowId, opts?)` *(queries `viewTracker` for every top-level view in `windowId`, excluding child iframes `cid != null`; returns `[]` fail-closed if no `ShellViewTracker` is installed; loading/disconnected/crashed views immediately yield `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }`)*.

---

## 3. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin check (`src/origin.ts`):** `allowedOrigins` must be a non-empty explicit array (throws if empty or contains `'*'`). Rejects missing/unlisted `Origin` with HTTP `403` **before** WS upgrade. Sets `maxPayloadLength` / `maxPayload = MAX_FRAME_BYTES` and RFC 6455 `Ping` (`30 s` interval, `15 s` timeout).
- **Bun (`@mrowr/desktop-common-ipc-ws/bun`):** `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`. Handles Bun's `ws.send()` return code (`-1` backpressure → `send()` returns `false` and fires `onDrain` from Bun's `drain(ws)` handler; `0` dropped → immediate close).
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins })` creates an internal `noServer: true` `WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })`, attaches to `httpServer.on('upgrade')` for `path` (ignoring unrelated paths), enforces pre-upgrade HTTP `403` before `wss.handleUpgrade(...)`, and synthesizes `send(): boolean` + `onDrain` by checking `ws.bufferedAmount >= DATA_HIGH_WATER` and firing `onDrain` from `ws.send(frame, cb)`'s callback once `ws.bufferedAmount < DATA_HIGH_WATER / 2`.
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` serves core `MediaRouter` over loopback `127.0.0.1` and returns a `DevMediaServer` (`MediaOrigin` handle `{ origin, signUrl(target, opts?), registerFile(grantId, absPath, opts?), close() }`).

---

## 4. TS Desktop Shell Mount (`@mrowr/desktop-common-ipc-webview`)

Uses core `host/` (`ShellViewTracker`, `DialogResultStore`, `MediaRouter`, `createHostService`) and provides the native OS bridge for Bun FFI desktop shells:
- **`ShellTransportAdapter`:** Creates a `Transport` per verified `(docGen, connGen)` main-frame connection (WebView2 `8 × 65,552`-byte `SharedBuffer` ring with `docToken` + `$openAck` + FIFO-exempt `$rel`; WKWebView single-lane sentinel-flushed `ipc-bin://down` + batched `POST` `ipc-bin://up`).
- **`mountIpc(router, shellAdapter)`:** Connects verified views into `router.attachConnection(...)`, wires `bootFatal`, `lifecycle.ready`, `DeepLinkQueue`, `MediaRouter`, and installs `ShellViewTracker` *(app code wires `shell.onCloseRequested`, `shell.onMenuSave`, and `router.register(shell.createHostService())` explicitly)*.

---

## 5. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })` & `createMemoryTransportFactory(router, { auth?, endpoint? })`:**
  - `createMemoryPair({ auth })` injects the test `Principal` directly (bypassing `authenticate`, no `10 s` handshake timeout), pumps serialized `string | Uint8Array` messages asynchronously, supports configurable pause/resume backpressure (`onDrain`), and registers a per-connection **signal-frame** `FlushHook` with `Router`.
  - `router.flushSignals()` captures each mounted pair's accepted **signal-frame** watermark (`sub_ack`/`sub_event`/`sub_close` — never stalled by unrelated paused RPC traffic!), retains any overflow/close delivery failure through the next flush call (even if a pair disconnected just before `flushSignals()` started!), and rejects loudly if any mounted pair failed to deliver through its watermark (never awaiting Promises returned by user callbacks).
  - `createMemoryTransportFactory` supplies a `() => Transport` factory for tests exercising `session.reauthenticate()` and `sessionRevoked` clean reconnects.
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
