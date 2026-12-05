# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

Core `@mrowr/desktop-common-ipc` uses standard Web APIs only (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`) — runs unchanged in browsers, embedded webviews, Bun, and Node.js.

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`):

1. **`options.transport`** provided (tests / custom) → use directly.
2. **`options.mode === 'iframe'`** → wait for parent `MessagePort` handshake (`parentOrigins` checked against `event.origin`); never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; safe under Vite HMR & hybrid dual clients).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service version check:** Checks `welcome.services[svc.name]?.version === svc.version` before sending (and server re-checks); mismatches reject that service's calls with `VERSION_MISMATCH` without affecting unrelated services.
- **Calls:** Omits `i` when zero-input; validates/strips `undefined`; allocates monotonic odd `id`; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` string fields back to `bigint` on reply/event.
- **Streams:**
  - `s2c`: returns an `AsyncIterable<Uint8Array>` backed by a bounded 4-chunk queue + auto credit replenisher (`stream_credit { chunks: 2 }` once 2 chunks drain). Breaking `for await` or aborting `signal` sends `cancel`.
  - `c2s`: sends `stream_open (dir='c2s')`, waits for `stream_credit`, slices chunks `> 64 KiB`, sends `0x01` binary frames while `remainingCredit > 0`, sends `stream_end` strictly on clean iterator completion, and awaits `reply`. Aborting `signal` races any pending `iterator.next()` or credit wait and sends `cancel`.
- **Signals (`.on.<name>(topic, cb)`):**
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - Attaches a non-enumerable `Symbol.for('mrowr.ipc.subClient')` back-reference so `useSyncedResource` can subscribe to `lifecycle.on.reconnected` without changing its frozen public signature.
- **Reverse calls (`.handle.<name>(fn)`):**
  - `stack` (LIFO: `saveRequested`, `backRequested`): invokes newest-first until `{ handled: true }`; replies `NO_HANDLER` if empty.
  - `all` (`beforeClose`): runs all registered handlers concurrently via `Promise.all`; replies `NO_HANDLER` if empty.
  - `single`: invokes sole handler or replies `NO_HANDLER`.
- **Helper exports (`src/helpers/`):**
  - `fromReadableStream(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array>` — cleanly releases reader lock on early break/abort (`reader.cancel()` + `reader.releaseLock()`).
  - `abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T>` — races `iterator.next()` against `signal` abort and calls `iterator.return?.()` before throwing `RpcError('CANCELLED')`.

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

### Sandboxed Iframe Attenuation (`ipc.attachIframe`)
1. Asserts `el.sandbox` includes `allow-scripts` and excludes `allow-same-origin` (unless `allowSameOrigin: true` opt-in is explicitly passed).
2. Triggers parent lazy connect if `'idle'`, allocates `cid`, sends `ctrl{ op: 'attachChild', cid, allow: serializeAllow(allow) }`, and **waits for `childAttached { cid, ok: true }`** before issuing attenuated `welcome` to the child.
3. **Race-free handshake:** Child (`mode: 'iframe'`) posts `{ type: 'mrowr-ipc:iframe-hello' }` to `window.parent` on a short retry timer (`50ms`, capped) until its `MessagePort` arrives (prevents cached-iframe deadlock when `<iframe>` loads before parent `useEffect` runs!).
4. Parent accepts the first message with `event.source === el.contentWindow` (and `event.origin === 'null'` in default opaque mode), transfers `port2` via `MessageChannel`, removes the init listener, and records `attached = true`.
5. **Strict child firewall & ID-remapping bridge on `port1`:**
   - Child `hello` is answered locally by parent with attenuated `welcome` (child's `EndpointId`, parent's `session`, and `services` intersected with `allow`).
   - **Opcode allowlist:** Accepts ONLY `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, and `0x01`/`0x02` binary frames. **Explicitly drops/rejects all `ctrl` / `id = 0` frames** (prevents privilege escalation via spoofed `attachChild` or `ready`), enforces odd client IDs, and unconditionally overwrites `cid` on open frames.
   - Maps `(cid, childOpId) <-> parentOpId` (bijection installed before forwarding, released on terminal `reply`/`stream_end`/`sub_close`/`sub_ack(err)`). On `0x01` binary chunks, rewrites ONLY the 4-byte `streamId` header — zero JSON/payload re-encoding!
   - Parent `sessionState` / `sessionRevoked` updates propagate to attached children; on parent disconnect/reconnect, children receive disconnect and must re-attach cleanly (or parent re-runs `attachChild` and replays child `welcome`).
6. **Post-load navigation revocation:** Once `attached = true`, any subsequent `el` `'load'` event permanently closes `port1`, clears the ID map, and sends `ctrl{ op: 'detachChild', cid }`.

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### Core State (Lean & Decoupled)
```ts
interface RouterState {
  services: Map<string, RegisteredService>;       // duplicate service name throws immediately at .register()
  connections: Map<string, ConnectionRecord>;     // connId -> transport, endpoint, principal, children, activeOps
  topicIndex: TopicRegistry;                      // canonical JSON TopicKey -> active subs + in-flight pending set
  deepLinkQueues: Map<string, PendingDeepLink[]>; // viewId -> unacked deep links (replayed on next attach/ready)
  viewTracker?: ShellViewTracker;                 // installed by shell.mountIpc(router) for Target.window
}
```
*(Dialog result retention lives in a dedicated `DialogResultStore` inside the `host` module — not coupled into core `RouterState`. It allocates slots atomically before `openView`, enforces a per-opener cap of 32 open/unawaited dialogs, retains results even if an `awaitViewClosed` caller cancels, synthesizes `{ closedBy: 'dismissed' | 'crashed' }` on OS close/crash, and GCs slots on read or opener disconnect.)*

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
1. **Child allowlist check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`.
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Enforces `UNAUTHENTICATED` before capabilities or handlers.
4. **Capability check:** omitted optional handler (`undefined`) or `svc.canAccess?.(member, session) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic validation:** strict recursive Zod parse (with `t.*` trim/scalar/int64 checks) → `INVALID_INPUT`.
6. **Handler execution:**
   - Uncaught non-`RpcError` errors route through `onInternalError(err, meta, ctx)` (default strips internal details, logs with UUID ref, returns `INTERNAL`).
   - `c2s` streams use a separate-terminal `IncomingStream` enforcing `maxBytes` (if set on contract) + chunk credit (`4` chunks) before yielding chunks; terminates cleanly ONLY on explicit `stream_end`.
   - `s2c` streams run one independent async pump per stream honoring `remainingCredit` and slicing chunks `<= 64 KiB`.

### Race-Free `TopicRegistry` & `Promise<void>` Revocation
```ts
class TopicRegistry {
  // topicKey = canonical sorted-key JSON of [service, signal, validatedTopic]
  // active key = `${tenantId}\0${topicKey}`
  private active = new Map<string, Set<ActiveSub>>();
  private pending = new Set<PendingSub>();

  // Called synchronously before awaiting onSubscribe:
  beginPending(conn: ConnectionRecord, subId: number, tenantId: string, userId: string, topicKey: string): PendingSub;

  // Called synchronously after onSubscribe resolves `true`:
  // Enqueues `sub_ack(ok)` onto conn BEFORE exposing sub in `active` so no emit/revoke can beat `sub_ack`!
  commitPending(entry: PendingSub, sub: ActiveSub): boolean;

  // Handles `sub_close` arriving while onSubscribe is still pending:
  cancelPending(connId: string, subId: number): void;

  // Drops matching active subs, marks matching pending entries `revoked = true`, and pushes `sub_close(FORBIDDEN)`.
  // Slow connections whose outbound queue overflows are closed immediately (never dropping revocations).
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
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins })` (or `verifyClient` / `noServer: true` on `httpServer.on('upgrade')`) owns the **pre-upgrade** HTTP `403` origin decision before calling `wss.handleUpgrade(...)`.
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` creates an ephemeral 32-byte HMAC-SHA256 key, returns a `DevMediaServer` handle `{ origin, signUrl(relPath, opts?), close() }`, verifies HMAC + expiry + jail inside `rootDir`, and serves `206 Partial Content` Range responses with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`.

---

## 4. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })`:** Pumps serialized `string | Uint8Array` messages asynchronously (exercising real JSON/binary framing & validation!). Tracks an in-flight dispatch counter so `router.flushSignals()` awaits until all client callbacks/channels have actually processed queued `sub_event` frames (zero race with assertions).
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
