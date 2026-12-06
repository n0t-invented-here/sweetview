# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

Core `@mrowr/desktop-common-ipc` uses standard Web APIs only (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`) — runs unchanged in browsers, embedded webviews (WebView2, WKWebView, Android WebView, Electron), Bun, and Node.js.

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`):

1. **`options.transport`** provided (tests / custom: `Transport | (() => Transport)`) → use directly (factory form enables clean reconnect/`reauthenticate()` in tests; a single-shot `Transport` rejects `reauthenticate()` cleanly with `DISCONNECTED` rather than re-sending `hello`).
2. **`options.mode === 'iframe'`** → wait for parent `MessagePort` handshake (`parentOrigins` verified unconditionally against `event.origin`); never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; supersedes prior native transport on the same document with terminal `'superseded'`).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service version check:** Checks `welcome.services[svc.name]?.version === svc.version` before sending (and server re-checks); mismatches reject that service's calls with `VERSION_MISMATCH` without affecting unrelated services.
- **Calls:** Omits `i` when zero-input; encodes via pre-compiled wire codec (`bigint -> decimal string` for `t.int64()`); pre-checks serialized frame length against `MAX_FRAME_BYTES` (`PAYLOAD_TOO_LARGE`); allocates monotonic odd `id`; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` back to `bigint` on reply/event.
- **Streams:**
  - `s2c`: returns an `AsyncIterable<Uint8Array>` backed by a bounded 4-chunk queue (`STREAM_WINDOW = 4`) + auto credit replenisher (`stream_credit { chunks: 2 }` once 2 chunks drain). Breaking `for await` or aborting `signal` sends `cancel` and retires `id` locally.
  - `c2s`: sends `stream_open (dir='c2s', credit=0)`, races incoming `reply`, `AbortSignal`, producer `next()`, and `remainingTxChunks > 0` + outbound drain; skips `0`-byte producer buffers; slices chunks `> 64 KiB`; sends `stream_end` strictly on clean iterator completion (even when `remainingTxChunks === 0`); awaits `reply`. Any incoming `reply` or `AbortSignal` immediately interrupts pending `next()` and credit waits, fires `void iterator.return?.()` without blocking, sends `cancel` (on abort), retires `id`, and settles cleanly.
- **Signals (`.on.<name>(topic, cb)`):**
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - On `sub.unsubscribe()`: sends `sub_close`, removes `id` from active and auto-resubscribe tables, resolves `sub.closed` with `undefined`, and ignores late in-flight events.
  - Attaches a non-enumerable `Symbol.for('mrowr.ipc.subClient')` back-reference so `useSyncedResource` can subscribe to `lifecycle.on.reconnected` without changing its public signature.
- **Reverse calls (`.handle.<name>(fn)`):**
  - `stack` (LIFO: `saveRequested`, `backRequested`): invokes newest-first until `{ handled: true }`; replies `NO_HANDLER` if empty.
  - `all` (`beforeClose`): runs all registered handlers concurrently via `Promise.all`; replies `NO_HANDLER` if empty.
  - `single`: invokes sole handler or replies `NO_HANDLER`.
- **Helper exports (`src/helpers/` & `src/router/`):**
  - `fromReadableStream(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array>` — cleanly releases reader lock on early break/abort (`reader.cancel()` + `reader.releaseLock()`).
  - `abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T>` — races `iterator.next()` against `signal` abort and invokes `void iterator.return?.()` before throwing `RpcError('CANCELLED')`.
  - `Principal` helper object (`Principal.anonymous()`, `Principal.local(userId)`, `Principal.tenant(userId, tenantId, roles)`).

### Reserved Bridges & React Hooks (`@mrowr/desktop-common-ipc/react`)
- `lifecycle`, `capabilities`, `session`, and `endpoint` expose immutable snapshots + `on.change` subscriptions compatible with React 19 `useSyncExternalStore`.
- `capabilities.has(service, member?)`: returns `false` if not ready OR if server service version mismatches `service.version`; `welcome.services[s].members` includes calls, streams, signals, and host `clientCalls` (e.g., `beforeClose`).
- React hooks:
  - `useCapability(ipc, service, member?)`, `useSession(ipc)` (triggers lazy connect), `useLifecycleState(ipc)`, `useEndpoint(ipc)`.
  - `useSyncedResource({ key, load, subscribe, apply })`:
    - Keeps `load`/`subscribe`/`apply` in a ref (effect keyed strictly on `key`, with a monotonic `loadGen` guard invalidating stale loads on `key` change, reconnect, or revocation).
    - Opens `sub = subscribe(...)` first, buffering events (capped at `256` events — overflow triggers a fresh `load()`) while `load` runs; after snapshot resolves, **discards buffered events with `ev.rev <= snapshot.rev`**, applies `ev.rev === lastRev + 1`, and triggers a fresh reload on any gap (`ev.rev > lastRev + 1`).
    - Hooks `sub.closed` (surfaces revocation error and marks subscription closed) and `sub[subClientSymbol].lifecycle.on.reconnected` (reloads snapshot **only** if `sub.closed` has not settled with a terminal error like `FORBIDDEN`).
    - Catches `sub.ready` rejection directly without calling `load`; exposes `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe(el, opts): () => void`)
Works identically across browsers, Electron, WebView2, WKWebView, and Android WebView using standard `MessageChannel` (`port1`/`port2`). Returns a cleanup `() => void` that detaches the child, removes listeners, sends `port_ctrl { op: 'detached' }`, closes `port1`, and sends `detachChild`. `allowService(svc, { calls?, streams?, signals? })` is default-deny for omitted categories.

1. Asserts `el.sandbox` includes `allow-scripts` and excludes `allow-same-origin` (unless `allowSameOrigin: true` opt-in is explicitly passed).
2. Triggers parent lazy connect if `'idle'`, allocates `cid`, sends `ctrl{ op: 'attachChild', cid, allow: serializeAllow(allow) }`, and **waits for `childAttached { cid, ok: true, endpoint, services }`** (server-computed child `EndpointId` with `frameId: cid`, `viewKind: 'iframe'`, `origin: 'null'` in default opaque mode, and attenuated `services` so `frameId === 'main'` capabilities like `pickFile` are never advertised to children).
3. **Race-free initial-load handshake:**
   - Parent attaches `el`'s `'load'` listener immediately (`initialLoadSeen = false`, `armedForRevocation = false`).
   - Child (`mode: 'iframe'`) posts `{ type: 'mrowr-ipc:iframe-hello', loaded: document.readyState === 'complete' }` to `window.parent` on a short retry timer (`50 ms`, capped) and once on `window` `'load'` until its `MessagePort` arrives.
   - On the first `iframe-hello` where `event.source === el.contentWindow` (and `event.origin === 'null'` in default opaque mode, or validated origin when `allowSameOrigin: true`):
     - If `initialLoadSeen` is already `true` → immediately transfer `port2` with `armedForRevocation = true`.
     - Else if `msg.loaded === false` → immediately transfer `port2` with `armedForRevocation = false` (the first `el` `'load'` sets `armedForRevocation = true`).
     - Else (`msg.loaded === true` and `el` `'load'` not yet seen) → wait up to `50 ms` for any in-flight OOP-iframe `el` `'load'` (consuming it if it arrives, otherwise initial `'load'` already fired before `useEffect`), then transfer `port2` with `armedForRevocation = true`.
   - Transfer uses `targetOrigin = '*'` for opaque sandboxes (`event.origin === 'null'`) or the validated `event.origin` for `allowSameOrigin: true`, and removes the init listener immediately so `port2` is handed out **at most once** (navigating the iframe destroys the first document's JS realm and its `port2`).
   - **Unconditional `parentOrigins` verification:** Child ALWAYS checks `event.source === window.parent && parentOrigins.includes(event.origin)` before accepting `port2` (even in default opaque sandbox, because `event.origin` is the parent's real origin).
4. **Strict parent-side firewall, local quotas & `MessagePort`-only lifecycle (`port_ctrl`):**
   - Child `hello` is answered locally by parent with the server-computed child `welcome` (`endpoint`, `session`, attenuated `services`). Child `lifecycle.ready()` settles locally upon receiving `welcome` without sending `ctrl` to the server. Calling `pluginIpc.session.reauthenticate()` inside `mode: 'iframe'` immediately rejects with `RpcError('CAPABILITY_UNAVAILABLE')`.
   - **Opcode allowlist & local quotas:** Accepts ONLY `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, and `0x01` `STREAM_CHUNK` binary frames (verified against the child's active `c2s` stream IDs). Rejects all `ctrl`, `port_ctrl`, and `id = 0` frames from child, enforces `MAX_FRAME_BYTES`, monotonic odd child IDs, and per-child quotas (`32` calls / `4` streams / `64` subs) **locally on `port1`** before forwarding (unconditionally overwriting `cid` on open frames; child violations detach ONLY that `cid` without touching the parent connection).
   - **Operation-boundary ID-map bijection `(cid, childOpId) <-> parentOpId`:** Installed before forwarding; released unconditionally on **`reply`** (covers `call`, `c2s` streams, AND rejected `s2c` opens), `s2c` `stream_end`, `sub_ack(ok=false)`, `sub_close`, `cancel`, `detachChild`, or parent disconnect. On `0x01` binary chunks, rewrites ONLY the 4-byte `stream_id` header.
   - **Internal `port_ctrl` parent→child frames (keeps `port1`/`port2` alive across parent reconnects):**
     - Parent disconnect: parent clears old child ID mappings, suspends forwarding, and posts `{ t: 'port_ctrl', op: 'parentDisconnected' }` → child enters `'reconnecting'` and fails in-flight calls with `DISCONNECTED`.
     - Parent reconnect + fresh `welcome`: parent re-issues `attachChild` for still-mounted non-revoked iframes; on `childAttached(ok=true)`, posts `{ t: 'port_ctrl', op: 'parentReconnected', endpoint, session, services }` → child swaps snapshots, re-subscribes active signals, and fires `reconnected` (if `childAttached(ok=false)`, sends `detached` and closes `port1`).
     - Parent `sessionRevoked`: parent posts `{ t: 'port_ctrl', op: 'parentRevoked', reason }` → child fires `session.on.revoked`, clears auto-resubscribe table and `session.current`, and waits for `parentReconnected`.
     - Inbound S→C `ctrl { op: 'detachChild', cid }`: parent posts `{ t: 'port_ctrl', op: 'detached' }`, closes `port1`, and purges all `(cid, *)` ID mappings.
5. **Post-load navigation revocation:** On `el`'s first `'load'`, set `initialLoadSeen = true` (completing any `50 ms` grace wait and setting `armedForRevocation = true` if `port2` was already transferred). Any `'load'` arriving once `armedForRevocation === true` — or a second `'load'` while `childAttached` is pending — permanently revokes: sends `port_ctrl { op: 'detached' }`, closes `port1`, clears the ID map, cancels pending attach, and sends `ctrl{ op: 'detachChild', cid }`.

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### Core State (Lean & Decoupled)
```ts
interface RouterState {
  services: Map<string, RegisteredService>;       // duplicate service name throws immediately at .register()
  connections: Map<string, ConnectionRecord>;     // connId -> writer, transport, docId, endpoint, principal, children, activeOps
  viewBindings: Map<string, ViewBinding>;         // WS `(origin, tenantId, userId, docId)` -> stable viewId (5 min idle TTL)
  topicIndex: TopicRegistry;                      // canonical wire TopicKey -> active subs + in-flight pending set
  viewTracker?: ShellViewTracker;                 // installed by mountIpc(router, ...) for Target.window
}
```
- **Host state (`src/host/` — decoupled from core `RouterState`):**
  - **`DialogResultStore`:** Atomically reserves a slot keyed by `viewId` and bound to `(tenantId, userId, openerViewId)` *before* native `openView` (rolling back if native open fails), enforces a per-opener cap of `32` open/unawaited dialogs with a `5 min` TTL eviction for fire-and-forget dialogs, arbitrates `closeView({ result })` / OS close (`closedBy: 'dismissed'`) / renderer crash (`closedBy: 'crashed'`) through one atomic terminal transition, rejects duplicate concurrent `awaitViewClosed` waiters for the same `viewId` with `CONFLICT` (releasing waiter lock on cancel/disconnect), retains results across cancelled waits until a non-aborted reply is sent or opener `viewId` expires, and returns `{ closedBy, result? }`.
  - **`DeepLinkQueue`:** Buffers up to `64` unacked deep links per `(tenantId, userId, viewId)` with single in-flight delivery and max `3` consecutive throw retries.

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
- `createRouter` wraps plain `{ userId, tenantId, roles }` objects returned by `authenticate` with `.require()` and passes `SessionInfo = { auth, endpoint }` (child endpoint when `cid` is set) into `canAccess(member, session)`.
1. **Child allowlist & quota check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`; enforce per-child admission caps (`32` calls / `4` streams / `64` subs) → else `RATE_LIMITED`. Protocol violations on a child-owned op detach **only that `cid`** (sending S→C `detachChild`).
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Enforces `UNAUTHENTICATED` before capabilities or handlers. *(For `sub_open`, `PendingSub` is admitted synchronously on reader admission BEFORE awaiting middleware so `sub_close`/`detachChild`/disconnect/revocation during middleware is race-free!)*
4. **Capability check:** omitted optional handler (`undefined`) or `svc.canAccess?.(member, sessionInfo) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic validation:** strict recursive Zod parse (with `t.*` linear-time trim/scalar/well-formed/`int64` checks) → `INVALID_INPUT`.
6. **Handler execution:**
   - Uncaught non-`RpcError` errors route through `onInternalError(err, meta, ctx)` (default strips internal details, logs with UUID ref, returns `INTERNAL`).
   - `c2s` streams follow the unified `Opening -> Streaming -> Committing` state machine (`stream_credit(4)` post-validation, `maxBytes` + chunk credit on separate-terminal `IncomingStream`, `eofObserved` verified before `Ok` reply).
   - `s2c` streams run one independent async pump per stream honoring `remainingTxChunks`, `maxBytes`, and `DATA_HIGH_WATER` drain, passing stream errors through `onInternalError`.
   - On `detachChild`, server cancels all pending/active calls, streams, `PendingSub`s, and `ActiveSub`s tagged with `cid`.

### Unified Subscription Lifecycle & Retirement (`TopicRegistry`)
```ts
class TopicRegistry {
  // topicKey = canonical sorted-key JSON of [service, signal, validatedWireTopic] (-0 -> 0; int64 as decimal string)
  // active key = `${tenantId}\0${topicKey}`
  private active = new Map<string, Set<ActiveSub>>();  // tagged with `cid?`
  private pending = new Set<PendingSub>();             // admitted synchronously before middleware; counted in 256 / 64 caps; tagged with `cid?`

  // Synchronous on reader admission (checks active + pending caps; nullable for anonymous pre-middleware):
  admitPending(conn: ConnectionRecord, subId: number, cid: string | undefined, tenantId: string | null, userId: string | null): PendingSub;
  attachTopicKey(entry: PendingSub, topicKey: string): void; // binds validated wire topicKey before onSubscribe

  // Synchronous commit (called on ANY pipeline failure — middleware/capability/validation/onSubscribe — or success; 5-branch order identical to Rust):
  // 1. entry.cancelled || conn.isClosing() -> drop silently, retire id
  // 2. entry.revoked -> enqueue sub_ack(ok=false, FORBIDDEN), retire id
  // 3. Err(rpcErr) -> enqueue sub_ack(ok=false, rpcErr), retire id
  // 4. Ok(false) -> enqueue sub_ack(ok=false, FORBIDDEN), retire id
  // 5. Ok(true) -> tryEnqueue sub_ack(ok=true) BEFORE inserting ActiveSub (overflow -> mark closing, do not insert)
  commitPending(entry: PendingSub, outcome: { ok: true } | { ok: false; err?: RpcError }): void;

  // Handles client sub_close, detachChild, or connection disconnect at any point (during middleware OR onSubscribe OR active):
  retire(connId: string, filter?: { subId?: number; cid?: string }): void;

  // Marks matching pending entries `revoked = true` (including matching (tenantId, userId) pending entries whose
  // topicKey is still null during middleware — fail-closed!), drains matching ActiveSubs, and enqueues
  // sub_close(FORBIDDEN) atomically. Overflowing connections are marked closing and closed after mutation.
  revokeLocal(filter: RevokeFilter): void;
}
```
- Public `ctx.revokeSubscriptions(...)`, `router.revokeSubscriptions(...)`, and `router.revokeSessions(...)` mutate `TopicRegistry` synchronously and return `Promise<void>`.

### Target Resolution (`Target.*`)
- `Target` constructors leave `tenantId` **unset (`undefined`)** unless explicitly passed `{ tenantId }`: inside handlers (`ctx.emitTo`), unset `tenantId` resolves to `ctx.auth.tenantId`; on out-of-handler `router.callClient`/`callClients`, unset `tenantId` defaults to `'local'`.
- `Target.caller()`, `Target.view(userId, viewId, opts?)`, `Target.user(userId, opts?)`, `Target.activePrimary(userId, opts?)`, and `Target.window(userId, windowId, opts?)` (queries `viewTracker` for **every** top-level view in `windowId`, excluding child iframes `cid != null`; loading/disconnected/crashed views immediately yield `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }`).

---

## 3. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin check (`src/origin.ts`):** `allowedOrigins` must be a non-empty explicit array (throws if empty or contains `'*'`). Rejects missing/unlisted `Origin` with HTTP `403` **before** WS upgrade. Sets `maxPayloadLength` / `maxPayload = MAX_FRAME_BYTES` and RFC 6455 `Ping` (`30 s` interval, `15 s` timeout).
- **Bun (`@mrowr/desktop-common-ipc-ws/bun`):** `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`. Handles Bun's `ws.send()` return code (`-1` backpressure → `send()` returns `false` and fires `onDrain` from Bun's `drain(ws)` handler; `0` dropped → immediate close).
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins, wss? })` attaches to `httpServer.on('upgrade')` for `path` (ignoring unrelated paths so other upgrade listeners coexist), enforces pre-upgrade HTTP `403` origin rejection before `wss.handleUpgrade(...)`, and sets `maxPayload = MAX_FRAME_BYTES` (creates a `noServer: true` `WebSocketServer` if `wss` is omitted; throws if a passed `wss` is already attached).
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` mounts `MediaRouter` over loopback `127.0.0.1` and returns a `DevMediaServer` (`MediaOrigin` handle `{ origin, signUrl(relPathOrGrant, opts?), registerFile(grantId, absPath), close() }`).

---

## 4. TS Desktop Shell SPI (`@mrowr/desktop-common-ipc-webview`)

Symmetrical to Rust's `RawConnection` + `ShellViewTracker`, `@mrowr/desktop-common-ipc-webview` exports the host-side SPI for Bun FFI desktop shells:
- **`ShellTransportAdapter`:** Creates a `Transport` per verified `(docGen, connGen)` main-frame connection (WebView2 `8 × 65,552`-byte `SharedBuffer` ring with `$openAck` & FIFO-exempt `$rel`; WKWebView single-lane batched `POST` uplink + streaming `GET` downlink).
- **`ShellViewTracker`:** Reports top-level window/view states (`open`, `loading`, `focused`, `crashed`, `closed`) for `Target.window` / `Target.activePrimary` and notifies `DialogResultStore` on OS close/crash.
- **`MediaRouter`:** Verifies `MediaOrigin` HMAC-signed URLs (registered roots + picked file grants) and serves `200`/`HEAD`/`206`/`416` + `Content-Range` + safe `Content-Type` over native custom protocols (zero TCP).
- **`mountIpc(router, shellAdapter)`:** Connects verified views into `router.attachConnection(...)`, wires `bootFatal`, `lifecycle.ready`, `deepLink` buffering, and `ShellViewTracker` *(app code wires `shell.onCloseRequested` and `shell.onMenuSave` explicitly)*.

---

## 5. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })` & `createMemoryTransportFactory(router, { auth?, endpoint? })`:**
  - `createMemoryPair({ auth })` injects the test `Principal` directly (bypassing `authenticate`), pumps serialized `string | Uint8Array` messages asynchronously, supports configurable pause/resume backpressure (`onDrain`) for testing saturated outbound queues, and registers a per-connection `FlushHook` with `Router`.
  - `router.flushSignals()` captures each connected pair's accepted-frame sequence watermark (`seq`) at router acceptance (including frames in the writer queue) and resolves only when every pair's client reader has dispatched up through `seq` (rejecting loudly if a pair closed or overflowed before delivering `seq`, and never awaiting Promises returned by user callbacks or stalling on unrelated traffic).
  - `createMemoryTransportFactory` supplies a `() => Transport` factory for tests exercising `session.reauthenticate()` and `sessionRevoked` clean reconnects.
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
