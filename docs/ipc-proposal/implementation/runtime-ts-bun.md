# TypeScript & Bun Runtime Implementation

Implementation design for `@mrowr/desktop-common-ipc` (core client + router + React + testing) and `@mrowr/desktop-common-ipc-ws` (Bun/Node WebSocket server + dev media server).

Zero Bun-only APIs exist inside `@mrowr/desktop-common-ipc` — it runs cleanly in browsers, webviews, Bun, and Node.js using standard Web APIs (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `crypto.subtle`).

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, `on.*` signal, `lifecycle.ready()`, `session.on.change`):

1. **`options.transport`** provided (tests / custom) → use it directly (highest precedence).
2. **`options.mode === 'iframe'`** → wait for parent `MessagePort` handshake (`parentOrigins` validated against `event.origin`); never falls back to WS or native symbol.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native transport).
4. **Native binding present** (`globalThis[Symbol.for('mrowr.ipc.nativeTransport')]`) → bind directly to the shell's native in-process `FrameTransport` (`fallbackUrl` ignored, zero TCP).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (resolves relative `'/_ipc'` to `ws://` on `http:` and `wss://` on `https:`).
6. **None of the above** → fail closed immediately (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED', 'No IPC transport available')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` ensures `ipc.use(todosService)` is **O(1), synchronous, cached, and idempotent** across arbitrary feature modules, UI libraries, and lazy chunks.
- Returned object shape:
  - One method per `call` (validates/normalizes optional input `{}` when omitted, allocates odd `id`, queues until `WELCOME` if handshaking, attaches `AbortSignal` → sends `CANCEL`, enforces `timeoutMs`).
  - One method per `stream`:
    - `server-to-client`: returns an `AsyncIterable<Uint8Array>` backed by a bounded chunk queue + credit replenisher (`256 KiB` window, `128 KiB` watermark); breaking out of `for await` or aborting `signal` sends `CANCEL` immediately.
    - `client-to-server`: sends `STREAM_OPEN (flags=c2s)`, pulls chunks from the passed `AsyncIterable<Uint8Array>` respecting `remainingCredit`, slices chunks `> 64 KiB` cleanly, sends `STREAM_END (flags=0)` strictly on clean iterator completion, and awaits `REPLY`.
  - `.on.<signal>(topic, cb)`:
    - Allocates odd `subId`, sends `SUB_OPEN`, registers `{ cb, readyDeferred, closedDeferred }` in `activeSubs`.
    - Both `ready` and `closed` attach a no-op internal `.catch(() => {})` handler so callers who ignore `sub.ready` / `sub.closed` (like simple toasts) never trigger `UnhandledPromiseRejection` while callers who `await sub.ready` or inspect `sub.closed` still observe the exact `RpcError`!
    - Calling `sub.unsubscribe()` removes from `activeSubs`, sends `SUB_CLOSE (flags=0)`, and resolves `closed` with `undefined`.
  - `.handle.<reverseCall>(fn)`:
    - Registers `fn` in local `reverseHandlers` keyed by `(service.name, method)`.
    - Dispatch semantics match the contract's `mode`:
      - `single`: overwrites/warns on duplicate; invokes handler or replies `NO_HANDLER`.
      - `stack` (LIFO, e.g. `saveRequested`, `backRequested`): walks handlers newest-first; stops at first returning `{ handled: true }`; if none registered, replies `NO_HANDLER`.
      - `all` (e.g. `beforeClose`): runs all registered handlers concurrently (`Promise.all`), returning `Output[]`; if zero handlers registered, replies `NO_HANDLER`.

### Per-Service Version Check
On `WELCOME`, server sends `services: Record<string, { version: number, members: string[] }>`.
When `ipc.use(svc)` invokes any call/stream/signal:
- If `serverSvc` exists and `serverSvc.version !== svc.version` → rejects locally (and server also enforces `req.v === registered.version`) with `RpcError('VERSION_MISMATCH')` without killing unrelated services.

### Reserved Bridges & React Hooks (`@mrowr/desktop-common-ipc/react`)
- `lifecycle`, `capabilities`, `session`, and `endpoint` each maintain an immutable snapshot + `Set<() => void>` listener list compatible with React 19 `useSyncExternalStore`.
- React entrypoint exports 5 tiny hooks (~120 lines total):
  - `useCapability(ipc, service, member?)`: subscribes to `capabilities.on.change`, returns `capabilities.has(service, member)` (triggers lazy connect? No — reads `false` until ready and re-renders cleanly on handshake!).
  - `useSession(ipc)`: subscribes to `session.on.change` (triggers lazy connect!), returns `{ ready, current }`.
  - `useLifecycleState(ipc)`: subscribes to `lifecycle.on.stateChange`, returns `lifecycle.state`.
  - `useEndpoint(ipc)`: subscribes to `endpoint.on.change`, returns `endpoint.current`.
  - `useSyncedResource({ key, load, subscribe, apply })`:
    1. Opens `sub = subscribe(ev => ...)` first and buffers events while `load(signal)` is in flight.
    2. Watches `sub.closed.then(err => { if (err) setError(err); })` for mid-session revocations.
    3. Awaits `sub.ready`, calls `load(ac.signal)` → `{ rev, data }`, drains buffered events strictly where `ev.rev > snap.rev`.
    4. Detects revision gaps (`ev.rev > lastRev + 1`) and triggers a debounced reload; reloads automatically on `lifecycle.on.reconnected`; exposes `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe`)
```ts
// Internal flow inside packages/ipc/src/transport/iframe-parent.ts
// 1. Assert sandbox has 'allow-scripts' and lacks 'allow-same-origin' (unless allowSameOrigin: true).
// 2. Allocate childId, send CONTROL{ op: 'attachChild', cid, allow: serializeAllow(allow) }.
// 3. Listen for first window 'message' with event.source === el.contentWindow && data?.type === 'mrowr-ipc:iframe-hello'.
//    - In default opaque mode, require event.origin === 'null'.
//    - Create MessageChannel(); transfer port2 to el.contentWindow; remove init listener (one-time mount handshake).
//    - Child's HELLO over port1 is answered locally by parent with attenuated WELCOME ({ childEndpoint, session, allowedServices })
//      so child `createIpc({ mode: 'iframe' })` reuses the exact same client mux with zero iframe-specific branches.
//    - ID-remapping bridge: parent maps `childId <-> parentId` (fresh odd ID on parent connection):
//      * On CALL / STREAM_OPEN / SUB_OPEN: inject `cid`, rewrite 4-byte header `id = parentId`, forward to server.
//      * On STREAM_CHUNK / STREAM_CREDIT / STREAM_END / CANCEL / REPLY / SUB_ACK / SUB_EVENT / SUB_CLOSE:
//        rewrite ONLY the 4-byte header `id` (zero CBOR decode/re-encode on bulk chunks or replies!).
// 4. Listen for el 'load': after initial document load completes, ANY subsequent 'load' permanently closes port1,
//    clears the ID map, and sends CONTROL{ op: 'detachChild', cid }.
// 5. Return cleanup() that closes port1, removes listeners, and sends detachChild.
```

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### `createRouter(opts)` Internal Data Structures
```ts
interface RouterState {
  services: Map<string, RegisteredService>;       // duplicate name throws immediately at .register()
  connections: Map<string, ConnectionRecord>;     // viewId/connId -> transport, endpoint, principal, children
  topicIndex: TopicRegistry;                      // canonical CBOR TopicKey -> Set<ActiveSub> + in-flight pending set
  pendingDialogs: Map<string, DialogResultSlot>;  // openerViewId + dialogViewId -> retained terminal result (GC'd on read or opener disconnect)
  deepLinkQueues: Map<string, PendingDeepLink[]>; // viewId -> unacked deep links (flushed after ready)
}
```

### Request / Stream / Subscribe Dispatch Pipeline
Every inbound `CALL`, `STREAM_OPEN`, and `SUB_OPEN` runs the exact same ordered pipeline:

1. **Child allowlist check** (if frame came from an attached iframe `cid`): verify `(service, kind, member)` is in `child.allowlist` → else `FORBIDDEN`.
2. **Service lookup & version check:** look up `services.get(s)`; verify `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs in registration order for **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Unauthenticated requests fail here with `UNAUTHENTICATED` before capability or handler checks!
4. **Capability check:** if optional member handler is `undefined` OR `svc.canAccess?.(member, session) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input validation:** strict Zod parse (with `t.*` scalar/trim normalization) → `INVALID_INPUT` with field path details on failure.
6. **Handler execution:**
   - **Call:** passes `(validatedInput, ctx)` with `ctx.signal` wired to `CANCEL` + disconnect. Unexpected non-`RpcError` throws route through `onInternalError(err, meta, ctx)` (default fallback strips stack/message and returns opaque `INTERNAL` with UUID ref).
   - **Stream (`s2c`):** consumes async generator, slices chunks to `<= 64 KiB`, enforces `remainingCredit`, sends `STREAM_END (flags=0)` only when generator returns cleanly.
   - **Stream (`c2s`):** constructs `IncomingStream` async iterable enforcing `maxBytes` (if set on contract) before yielding chunks; closes cleanly ONLY on `STREAM_END (flags=0)`; any abort/disconnect throws `CANCELLED`/`DISCONNECTED` out of `for await (const chunk of chunks)`.
   - **Subscribe (`SUB_OPEN`):** registers `{ tenantId, userId, topicKey, revoked: false }` in `topicIndex.pending`, awaits `onSubscribe[signal](topic, ctx)` (required at compile time + default-deny at runtime), checks `!pending.revoked && !conn.closed` before inserting into `topicIndex.active`, and replies `SUB_ACK`.

### Topic Registry & Race-Free Revocation
```ts
class TopicRegistry {
  // topicKey = canonical CBOR hex of [service, signal, canonicalTopic]
  // active key = `${tenantId}\0${topicKey}`
  private active = new Map<string, Set<ActiveSub>>();
  private pending = new Set<PendingSub>(); // O(in-flight onSubscribe calls) — zero unbounded growth!

  beginPending(tenantId: string, userId: string, topicKey: string): PendingSub {
    const entry: PendingSub = { tenantId, userId, topicKey, revoked: false };
    this.pending.add(entry);
    return entry;
  }

  commitPending(entry: PendingSub, sub: ActiveSub): boolean {
    this.pending.delete(entry);
    if (entry.revoked || sub.conn.closed) return false;
    const key = `${entry.tenantId}\0${entry.topicKey}`;
    (this.active.get(key) ?? this.active.set(key, new Set()).get(key)!).add(sub);
    return true;
  }

  revoke(filter: { tenantId?: string; userId?: string; service?: AnyServiceContract; signal?: string; topic?: unknown }): void {
    // 1. Flip `p.revoked = true` on any matching in-flight `pending` entry so `commitPending` fails closed.
    // 2. Remove all matching ActiveSub entries from `active` immediately (before returning on this replica).
    // 3. Push SUB_CLOSE (flags=1, RpcError('FORBIDDEN', 'Access revoked')) to each removed subscriber's connection.
  }
}
```
- `ctx.emit(signal, topic, payload)` automatically scopes to `ctx.auth.tenantId` and delivers only to `active` entries for `[tenantId, service, signal, canonicalTopic]`.
- `ctx.emitTo(target, signal, topic, payload)` intersects `target` with `ctx.auth.tenantId` AND `active` subscribers for that topic!
- `ctx.revokeSubscriptions(signal, topic, { userId })` delegates directly to `topicIndex.revoke({ tenantId: ctx.auth.tenantId!, userId, service, signal, topic })`.

### Reverse Calls (`callClient` / `callClients`) & `Target`
- `Target.window(userId, windowId, opts?)` queries the shell's tracked top-level view roster (via `router.viewTracker`, registered automatically by `shell.mountIpc(router)`!). Any tracked view that is loading, disconnected, or crashed synthesizes an immediate `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }` outcome — never silently omitted!
- `Target.activePrimary(userId, opts?)` resolves the currently focused top-level primary view for `(tenantId, userId)` (defaulting `tenantId` to `'local'` on desktop shells).

---

## 3. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

Strictly server-side (`apps/server` only):

- **Origin enforcement (`src/origin.ts`):**
  - `allowedOrigins` is **required** (non-empty array; throws at startup if empty or contains `'*'`).
  - Rejects missing or non-matching `Origin` header with HTTP `403` BEFORE upgrading the WebSocket.
  - Parses `Cookie` header safely into `authCtx.cookies`.
- **Bun adapter (`@mrowr/desktop-common-ipc-ws/bun`):**
  - `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`.
  - Attaches binary WebSocket `message(ws, data)` directly to `router.attachConnection(...)`; rejects text WS frames with close code `1003` (unsupported data).
- **Node adapter (`@mrowr/desktop-common-ipc-ws/node`):**
  - `mountNodeWsServer(router, { wss, allowedOrigins })` wraps `ws` (`WebSocketServer`) with the exact same origin check and binary-frame dispatch.
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):**
  - `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })`:
    - Generates an ephemeral 32-byte random HMAC-SHA256 key at startup.
    - Returns `{ origin, signUrl(relPath, opts?), close() }` (`DevMediaServer` signer handle).
    - Validates HMAC signature + expiry + canonicalized path inside `rootDir` (blocks `..` traversal).
    - Serves full HTTP `Range` (`206 Partial Content`, `Accept-Ranges: bytes`) with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox`, and `Cache-Control: private, no-store`.

---

## 4. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })`:**
  - Two coupled in-process `FrameTransport`s pumping `Uint8Array` frames across microtasks (preserves exact binary wire encoding + CBOR round-trip so tests exercise the REAL codec, NOT direct JS object pass-through!).
  - When `auth` is provided, injects that `Principal` directly on the server connection (bypassing `authenticate`).
- **`createMockRouter()`:**
  - Real `Router` instance with `.register(serviceContract, partialStubs)` shorthand (unimplemented methods throw `NOT_FOUND`; omitted `onSubscribe` defaults to `() => true` strictly inside mocks so unit tests stay concise).
- **`router.flushSignals()`:**
  - Awaits all queued signal emit microtasks + in-flight `MemoryPair` frame deliveries so tests assert deterministically without `setTimeout` sleeps.
