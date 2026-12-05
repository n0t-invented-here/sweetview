# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

Core `@mrowr/desktop-common-ipc` uses standard Web APIs only (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`) — runs unchanged in browsers, embedded webviews, Bun, and Node.js.

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`):

1. **`options.transport`** provided (tests / custom: `Transport | (() => Transport)`) → use directly (factory form enables clean reconnect/reauth in tests).
2. **`options.mode === 'iframe'`** → wait for parent `MessagePort` handshake (`parentOrigins` verified against `event.origin`); never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; supersedes prior native transport on Vite HMR).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service version check:** Checks `welcome.services[svc.name]?.version === svc.version` before sending (and server re-checks); mismatches reject that service's calls with `VERSION_MISMATCH` without affecting unrelated services.
- **Calls:** Omits `i` when zero-input; transcodes `t.int64()` `bigint` fields to decimal strings when `hasInt64` is set; pre-checks serialized frame length against `MAX_FRAME_BYTES` (`PAYLOAD_TOO_LARGE`); allocates monotonic odd `id`; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` back to `bigint` on reply/event.
- **Streams:**
  - `s2c`: returns an `AsyncIterable<Uint8Array>` backed by a bounded chunk queue (`W` = `4` default, configurable up to `MAX_WINDOW = 16`) + auto credit replenisher (`stream_credit { chunks: Math.ceil(W/2) }` once half drains). Breaking `for await` or aborting `signal` sends `cancel`.
  - `c2s`: sends `stream_open (dir='c2s', credit=0)`, waits for initial `stream_credit` (racing against `reply(ok=false)` and `AbortSignal`), slices chunks `> 64 KiB` (coalescing tiny buffered chunks when awaiting credit), sends `0x01` binary frames while `remainingTxChunks > 0`, sends `stream_end` strictly on clean iterator completion (even when `remainingTxChunks === 0`), and awaits `reply`. On `AbortSignal`, sends `cancel`, fires `void iterator.return?.()` without awaiting a blocked `next()`, and rejects immediately with `RpcError('CANCELLED')`.
- **Signals (`.on.<name>(topic, cb)`):**
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - Attaches a non-enumerable `Symbol.for('mrowr.ipc.subClient')` back-reference so `useSyncedResource` can subscribe to `lifecycle.on.reconnected` without changing its frozen public signature.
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
    - Keeps `load`/`subscribe`/`apply` in a ref (effect keyed strictly on `key`).
    - Opens `sub = subscribe(...)` first, buffering events while `load` runs; hooks `sub.closed` (surfaces revocation error) and `sub[subClientSymbol].lifecycle.on.reconnected` (reloads snapshot).
    - Catches `sub.ready` rejection directly without calling `load`.
    - Expects dense monotonic per-topic `rev` (`ev.rev === lastRev + 1`); on gap (`ev.rev > lastRev + 1`) aborts any prior load and reloads snapshot; exposes `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe(el, opts): () => void`)
Returns a cleanup `() => void` that detaches the child, removes listeners, closes `port1`, and sends `detachChild`.

1. Asserts `el.sandbox` includes `allow-scripts` and excludes `allow-same-origin` (unless `allowSameOrigin: true` opt-in is explicitly passed).
2. Triggers parent lazy connect if `'idle'`, allocates `cid`, sends `ctrl{ op: 'attachChild', cid, allow: serializeAllow(allow) }`, and **waits for `childAttached { cid, ok: true, endpoint, services }`** (server-computed child `EndpointId` and attenuated `services`, ensuring `frameId === 'main'` capabilities like `pickFile` are never advertised to children!).
3. **Race-free initial-load handshake:**
   - Child (`mode: 'iframe'`) posts `{ type: 'mrowr-ipc:iframe-hello', readyState: document.readyState }` to `window.parent` on a short retry timer (`50ms`, capped) until its `MessagePort` arrives.
   - Parent attaches an `el` `'load'` listener immediately; if `'load'` fires before `iframe-hello`, sets `initialLoadSeen = true`.
   - On the first `iframe-hello` where `event.source === el.contentWindow` (and `event.origin === 'null'` in default opaque mode, or validated origin when `allowSameOrigin: true`), parent records `awaitingInitialLoad = !initialLoadSeen && msg.readyState !== 'complete'`, transfers `port2` via `MessageChannel` using `targetOrigin = '*'` for opaque sandboxes (`event.origin === 'null'`) or the validated `event.origin` for `allowSameOrigin: true`, and removes the init listener.
   - Child verifies `event.source === window.parent` and (for non-opaque contexts) `parentOrigins.includes(event.origin)` before accepting `port2`.
4. **Strict child firewall & operation-boundary ID-remapping bridge on `port1`:**
   - Child `hello` is answered locally by parent with the server-computed child `welcome` (`endpoint`, `session`, attenuated `services`). Child `lifecycle.ready()` settles locally upon receiving `welcome` without sending `ctrl` to the server.
   - **Opcode allowlist:** Accepts ONLY `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, and `0x01` `STREAM_CHUNK` binary frames (verified against the child's active `c2s` stream IDs). **Explicitly drops/rejects all `ctrl` / `id = 0` frames**, enforces odd client IDs, and unconditionally overwrites `cid` on open frames.
   - Maps `(cid, childOpId) <-> parentOpId` (bijection installed before forwarding). **Operation-boundary release:** releases the mapping on `reply` (for `call` and **`c2s` streams** — NEVER releasing on `c2s` half-close `stream_end`!), `stream_end` (for `s2c` streams only), `sub_ack(ok=false)`, or `sub_close`. On `0x01` binary chunks, rewrites ONLY the 4-byte `stream_id` header — zero JSON/payload re-encoding!
   - Parent `sessionState` (carrying per-child `childServices`) and `sessionRevoked` updates propagate to attached children.
   - **Committed reconnect policy:** On parent disconnect, attached children enter `'reconnecting'` (failing in-flight child calls with `DISCONNECTED`); upon parent reconnect + new `welcome`, parent automatically re-issues `attachChild` for every non-revoked mounted iframe, refreshes child `endpoint`/`services`, and lets children auto-resubscribe cleanly.
5. **Post-load navigation revocation:** If `el` fires `'load'` while `awaitingInitialLoad === true`, clear `awaitingInitialLoad = false` (initial document completed). Any **subsequent** `'load'` event — or any `'load'` arriving after `initialLoadSeen` while `childAttached` is pending — permanently revokes: closes `port1`, clears the ID map, cancels any pending attach, and sends `ctrl{ op: 'detachChild', cid }`.

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### Core State (Lean & Decoupled)
```ts
interface RouterState {
  services: Map<string, RegisteredService>;       // duplicate service name throws immediately at .register()
  connections: Map<string, ConnectionRecord>;     // connId -> transport, docId, endpoint, principal, children, activeOps
  topicIndex: TopicRegistry;                      // canonical TopicKey -> active subs + in-flight pending set
  deepLinkQueues: Map<string, PendingDeepLink[]>; // viewId -> unacked deep links (replayed on next attach/ready)
  viewTracker?: ShellViewTracker;                 // installed by shell.mountIpc(router) for Target.window
}
```
- **`DialogResultStore` (`src/host/`):** Decoupled from core `RouterState`. Atomically reserves a slot keyed by `viewId` and bound to the trusted opener's `viewId` *before* native `openView` (rolling back if native open fails), enforces a per-opener cap of `32` open/unawaited dialogs, arbitrates `closeView({ result })` / OS close (`closedBy: 'dismissed'`) / renderer crash (`closedBy: 'crashed'`) through a single atomic terminal transition, rejects duplicate concurrent `awaitViewClosed` waiters for the same `viewId` with `CONFLICT`, retains results across cancelled `awaitViewClosed` waits (consuming & GC'ing only when a non-aborted reply is enqueued, or when the opener view is permanently destroyed — not on transient WS reconnect), and returns `{ closedBy, result? }` matching `frontend-authoring.md:369-373`.

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
1. **Child allowlist & quota check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`; enforce per-child admission caps (`32` calls / `4` streams / `64` subs) → else `RATE_LIMITED`. Protocol violations on a child-owned op detach **only that `cid`** (never killing the parent connection!).
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Enforces `UNAUTHENTICATED` before capabilities or handlers.
4. **Capability check:** omitted optional handler (`undefined`) or `svc.canAccess?.(member, session) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic validation:** strict recursive Zod parse (with `t.*` trim/scalar/well-formed/`int64` checks) → `INVALID_INPUT`.
6. **Handler execution:**
   - Uncaught non-`RpcError` errors route through `onInternalError(err, meta, ctx)` (default strips internal details, logs with UUID ref, returns `INTERNAL`).
   - `c2s` streams use a separate-terminal `IncomingStream` enforcing `maxBytes` + chunk credit before yielding chunks; terminates cleanly ONLY on explicit `stream_end`.
   - `s2c` streams run one independent async pump per stream honoring `remainingTxChunks` and slicing chunks `<= 64 KiB`.
   - On `detachChild`, server cancels all pending/active calls, streams, `PendingSub`s, and `ActiveSub`s tagged with `cid`.

### Race-Free `TopicRegistry` & `Promise<void>` Revocation
```ts
class TopicRegistry {
  // topicKey = canonical sorted-key JSON of [service, signal, validatedTopic] (normalizing -0 -> 0)
  // active key = `${tenantId}\0${topicKey}`
  private active = new Map<string, Set<ActiveSub>>();     // tagged with `cid?`
  private pending = new Set<PendingSub>();                // counted toward admission caps; tagged with `cid?`

  // Synchronous before awaiting onSubscribe (checks active + pending <= cap):
  beginPending(conn: ConnectionRecord, subId: number, cid: string | undefined, tenantId: string, userId: string, topicKey: string): PendingSub;

  // Synchronous after onSubscribe settles:
  // Preserves typed RpcError from onSubscribe; on `true`, enqueues `sub_ack(ok)` BEFORE inserting into `active`.
  commitPending(entry: PendingSub, sub: ActiveSub): boolean;

  // Handles `sub_close`, `detachChild`, or disconnect while onSubscribe is pending:
  cancelPending(connId: string, subId?: number, cid?: string): void;

  // Drops matching active subs, marks matching pending entries `revoked = true`, and enqueues `sub_close(FORBIDDEN)`.
  // Overflowing slow connections are collected and closed immediately after state mutation completes.
  revokeLocal(filter: RevokeFilter): void;
}
```
- Public `ctx.revokeSubscriptions(...)`, `router.revokeSubscriptions(...)`, and `router.revokeSessions(...)` mutate `TopicRegistry` synchronously and return `Promise<void>` (matching frozen Bun authoring guide `.catch(...)` / `await` usage).

### Target Resolution (`Target.*`)
- `Target.caller()`: current request's `ConnectionRecord`.
- `Target.view(userId, viewId, opts?)`: exact connection matching `(tenantId, userId, viewId)`.
- `Target.user(userId, opts?)`: all connections matching `(tenantId, userId)` (in handlers, `ctx.emitTo` always intersects with `ctx.auth.tenantId`).
- `Target.activePrimary(userId, opts?)`: currently focused top-level primary view for `(tenantId, userId)`.
- `Target.window(userId, windowId, opts?)`: queries `viewTracker` for **every** top-level view in `windowId` (excluding iframes); loading/disconnected/crashed views immediately yield `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }`.

---

## 3. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin check (`src/origin.ts`):** `allowedOrigins` must be a non-empty explicit array (throws if empty or contains `'*'`). Rejects missing/unlisted `Origin` with HTTP `403` **before** WS upgrade. Sets `maxPayloadLength = MAX_FRAME_BYTES`.
- **Bun (`@mrowr/desktop-common-ipc-ws/bun`):** `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`. Routes WS text messages as `string` and binary messages as `Uint8Array` directly into `router.attachConnection(...)`.
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins, wss? })` attaches to `httpServer.on('upgrade')` to enforce pre-upgrade HTTP `403` origin rejection before calling `wss.handleUpgrade(...)` (creates an internal `noServer: true` `WebSocketServer` if `wss` is omitted; throws if a passed `wss` is already attached to an HTTP server). *(See erratum in [`README.md`](./README.md#frozen-guide-errata--carry-forward-refinements).)*
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` creates an ephemeral 32-byte HMAC-SHA256 key, returns a `DevMediaServer` (`MediaOrigin` handle `{ origin, signUrl(relPath, opts?), close() }`), verifies HMAC + expiry + canonical path jail inside `rootDir`, and serves `206 Partial Content` + `Content-Range` + `Accept-Ranges: bytes` + `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox`.

---

## 4. TS Desktop Shell SPI (`@mrowr/desktop-common-ipc-webview`)

Symmetrical to Rust's `RawConnection` + `ShellViewTracker`, `@mrowr/desktop-common-ipc-webview` exports a clean host-side SPI for Bun FFI desktop shells:
- **`ShellTransportAdapter`:** Creates a `Transport` per verified main-frame document (enforcing WebView2 `8 × 65,552`-byte `SharedBuffer` ring or WKWebView ordered `ipc-bin://down` + `seq`-ordered `ipc-bin://up`, `docGeneration`, and `shell.appOrigin`).
- **`ShellViewTracker`:** Reports top-level window/view states (`open`, `loading`, `focused`, `crashed`, `closed`) for `Target.window` / `Target.activePrimary` and notifies `DialogResultStore` on OS close/crash.
- **`MediaRouter`:** Verifies `MediaOrigin` HMAC-signed URLs and streams `206` + `Content-Range` slices over native custom protocols (zero TCP).
- **`mountIpc(router, shellAdapter)`:** Connects verified views into `router.attachConnection(...)`, wires `bootFatal`, `lifecycle.ready`, `deepLink` buffering, and native close-confirm (`beforeClose`) / menu Save (`saveRequested`).

---

## 5. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })`:** Pumps serialized `string | Uint8Array` messages asynchronously (exercising real JSON / `0x01` framing & validation). Registers a per-connection `FlushHook` with `Router` when attached: `router.flushSignals()` captures each connected pair's accepted-frame sequence watermark (`seq`) and resolves once the client reader has dispatched up through `seq` (settling immediately on close, ignored frames, saturated channels, or throwing callbacks — never awaiting Promises returned by user callbacks and never stalled by unrelated traffic).
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
