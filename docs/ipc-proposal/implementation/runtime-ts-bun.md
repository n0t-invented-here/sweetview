# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

The **root entrypoint `@mrowr/desktop-common-ipc` uses standard Web APIs only** (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`, `crypto.getRandomValues`) — runs unchanged in browsers, embedded webviews (WebView2, WKWebView, Android WebView), opaque sandboxes, Bun, and Node.js. `@mrowr/desktop-common-ipc` ships **ESM-only** with `zod` as a `peerDependency` and shares internal `WeakMap` registries from a single shared internal module across root and `/react` subpaths so bundlers never split them. Server/shell filesystem and host-service utilities live under **`@mrowr/desktop-common-ipc/host`** (never imported by frontends).

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`). Each `createIpc()` instance generates its own per-client random 128-bit hex `docId` via **`crypto.getRandomValues(new Uint8Array(16))`** *(never `[SecureContext]`-only `crypto.randomUUID()`, which is `undefined` inside opaque iframes and WKWebView custom schemes!)* so multiple clients on one page never collide (on native single-channel webviews, calling `connect()` terminally supersedes any prior native client on that document):

1. **`options.transport`** provided (tests / custom: `Transport | (() => Transport)`) → use directly (factory form enables clean reconnect/`reauthenticate()` in tests; a single-shot `Transport` rejects `reauthenticate()` cleanly with `DISCONNECTED` **without** closing the active connection).
2. **`options.mode === 'iframe'`** → child creates fresh `MessageChannel`s per `parentOrigin`, transfers `port1` to `window.parent` via explicit `parentOrigins`, and never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; supersedes prior native transport on the same document with terminal `'superseded'`).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service version check:** Checks `welcome.services[svc.name]?.version === svc.version` before sending (and server re-checks); mismatches reject that service's calls with `VERSION_MISMATCH` without affecting unrelated services.
- **Calls:** Supports zero-input omission (`todos.listLists()`) OR `({}, opts)` (`todos.listLists({}, { signal })`); encodes via pre-compiled wire codec (`bigint -> decimal string` for `t.int64()`, rejects lone surrogates locally with `INVALID_INPUT`); pre-checks serialized UTF-8 byte length against `MAX_FRAME_BYTES` (or `MAX_CHILD_FRAME_BYTES = MAX_FRAME_BYTES - 128` in `mode: 'iframe'`) AND `MAX_JSON_DEPTH = 64` (rejecting locally with `PAYLOAD_TOO_LARGE`); awaits `DATA_HIGH_WATER` then allocates monotonic odd `id` atomically inside Outbound Writer enqueue; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` back to `bigint` on BOTH `reply(ok=true, o)` AND domain error `reply(ok=false, e.details)`.
- **Streams:**
  - `s2c`: implements the exact `Opening -> Streaming` receiver state machine from [`wire-and-transport.md`](./wire-and-transport.md#s2c-download-termination) (4-chunk bounded queue, `stream_credit(2)` after 2 drained chunks, sticky `CleanEof` retiring `id` immediately on clean `stream_end`, `cancel` on break/abort).
  - `c2s`: sends `stream_open (dir='c2s')` (Tier 1), races incoming `reply`, `AbortSignal`, producer `next()`, and `remainingTxChunks > 0` + outbound drain (rechecking cancelled state inside writer critical section after every wait); skips `0`-byte producer buffers; slices chunks `> 64 KiB`; rejects `reply(ok=true)` arriving before client has enqueued `stream_end` as a protocol error; discovers and sends `stream_end` immediately on clean EOF even when `remainingTxChunks === 0` (tolerating a late `stream_credit(4)` while awaiting `reply`); on `reply` or `AbortSignal`, immediately interrupts pending `next()` and credit waits, runs **`Promise.resolve().then(() => iterator.return?.()).catch(() => {})`** (safely catching synchronous throws too!), sends `cancel` (on abort), retires `id`, and settles cleanly.
- **Signals (`.on.<name>(topic, cb)`):**
  - Registers the subscription in the auto-resubscribe table **immediately upon creation** (so a transient `'reconnecting'` while `sub.ready` is still pending replays `sub_open` and settles `sub.ready` cleanly; `sub.ready` rejects only on `unsubscribe()` [`CANCELLED`], `sub_ack(ok=false, e)` [`e`], identity change / `sessionRevoked` [`UNAUTHENTICATED`], or terminal `'closed'`/`'version_mismatch'`).
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - On `sub.unsubscribe()`: sends `sub_close`, removes `id` from active and auto-resubscribe tables, marks synchronous `meta.closed = true`, **rejects `sub.ready` with `RpcError('CANCELLED')` if still pending**, resolves `sub.closed` with `undefined`, and ignores late `sub_ack`/`sub_event`/`sub_close`.
  - On reconnect re-subscribe: if a re-issued `sub_open` receives `sub_ack(ok=false, e)` or times out after `10 s`, removes it from the auto-resubscribe table, marks synchronous **`meta.closed = true`**, rejects pending `sub.ready` (if unsettled), and settles `sub.closed` with `e` (or `RpcError('TIMEOUT')`) inside its per-sub promise **before** `Promise.all` resolves and **before** `lifecycle.on.reconnected()` fires.
  - Registers `(subscription -> { client, closed })` in a **shared internal `WeakMap<Subscription, SubMeta>`** (imported by both root and `/react` from one shared internal module, verified by bundled subpath tests!) so `useSyncedResource` checks `meta.closed` synchronously inside its `lifecycle.on.reconnected` callback (eliminating the `sub.closed` Promise microtask race!).
- **Reverse calls (`.handle.<name>(fn)`):**
  - **`NO_HANDLER` reserved strictly for dispatcher:** User reverse-call handlers MUST NOT throw/return `RpcError('NO_HANDLER')` (if thrown by user code, the dispatcher sanitizes it to `INTERNAL` so `canCloseWindow`'s `NO_HANDLER` check unambiguously means "zero registered handlers"!).
  - `stack` (LIFO: `saveRequested`, `backRequested`; contract-enforced `{ handled: boolean }` output): invokes newest-first until `{ handled: true }`, returning `{ handled: false }` if every handler declines, and replying `NO_HANDLER` only if zero handlers are registered.
  - `all` (`beforeClose`): runs all registered handlers concurrently via `Promise.all`; replies **`NO_HANDLER`** if zero handlers are registered (never an empty `[]` array).
  - `single`: invokes sole handler or replies `NO_HANDLER`.
- **Helper exports (`src/helpers/` & `src/router/`):**
  - `fromReadableStream(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array>` — on early break/abort/finally, invokes **`await reader.cancel().catch(() => {})` strictly BEFORE `reader.releaseLock()`** so cancellation always runs while the reader still owns the lock!
  - `abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T>` — races `iterator.next()` against `signal` abort and invokes `Promise.resolve().then(() => iterator.return?.()).catch(() => {})` before throwing `RpcError('CANCELLED')`.
  - `Principal` helper object (`Principal.anonymous()`, `Principal.local(userId)`, `Principal.tenant(userId, tenantId, roles)`).

### Reserved Bridges & React Hooks (`@mrowr/desktop-common-ipc/react`)
- `lifecycle` (`state`, `ready()`, `on.stateChange`, `on.deepLink`, `on.appStateChange`, `on.reconnected`), `capabilities` (`ready`, `has()`, `on.change`), `session` (`ready`, `current`, `reauthenticate()`, `on.change`, `on.revoked`), and `endpoint` (`current`, `on.change`) expose immutable snapshots compatible with React 19 `useSyncExternalStore`.
- `capabilities.has(service, member?)`: returns `false` if not ready OR if server service version mismatches `service.version`; `welcome.services[s].members` includes enabled calls, streams, signals, and host `clientCalls`.
- React hooks:
  - `useCapability(ipc, service, member?)`, `useSession(ipc)` (triggers lazy connect), `useLifecycleState(ipc)`, `useEndpoint(ipc)`.
  - `useSyncedResource({ key, load, subscribe, apply })`:
    - Keeps `load`/`subscribe`/`apply` in a ref (effect keyed strictly on `key`, with a monotonic `loadGen` guard invalidating stale loads on `key` change, reconnect, or revocation).
    - **Subscribe-first ordering:** Opens `sub = subscribe(...)` and **explicitly `await sub.ready` BEFORE calling `load(signal)`** (catching `sub.ready` rejection directly without calling `load`), buffering events arriving between `sub.ready` and `load` completion (capped at `256` events — overflow triggers a fresh `load()`). After snapshot resolves, discards buffered events with `ev.rev <= snapshot.rev`, applies `ev.rev === lastRev + 1`, and triggers a fresh reload on any gap (`ev.rev > lastRev + 1`).
    - Hooks `sub.closed` AND checks synchronous `meta.closed` inside `lifecycle.on.reconnected`: on revocation/terminal error (even mid-reload or failed reconnect re-sub!), increments `loadGen`, clears stale data, surfaces `error`, and never calls `load()` on a closed/revoked subscription.
    - Returns `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe(el, opts): () => void`)
Works identically across browsers, WebView2, WKWebView, and Android WebView using standard `MessageChannel` (`port1`/`port2`). Returns a cleanup `() => void` that detaches the child, removes listeners, sends `port_ctrl { op: 'detached' }`, closes `port1`, and sends `detachChild`. `allowService(svc, { calls?, streams?, signals? })` is default-deny for omitted categories.

1. **Strict opaque sandbox (v0.1):** Asserts `el.sandbox` includes `allow-scripts` and **forbids `allow-same-origin`** (throwing immediately if `allow-same-origin` is present or `allow-scripts` is missing).
2. **Queued `attachChild` after `'open'`:** Triggers parent lazy connect if `'idle'`, allocates random `cid` (`crypto.getRandomValues()`, `^[a-zA-Z0-9_-]{1,32}$`, never `'main'`) and monotonic `childAttachGen`, and **queues `ctrl { op: 'attachChild', cid, allow: serializeAllow(allow) }` until the parent connection reaches `'open'` (`welcome(ok=true)`)**, binding `cid` to that `welcome`'s `connGen` and principal `(tenantId, userId)`. Child's `hello` on `port1` waits for `childAttached { cid, ok: true, endpoint, services }` so server-computed `EndpointId` (`frameId: cid`, `viewKind: 'iframe'`, `origin: 'null'`) and attenuated `services` are always authoritative.
3. **One-time child-initiated `MessageChannel` handshake (multi-`parentOrigins` safe, zero `targetOrigin = '*'`!):**
   - Child (`createIpc({ mode: 'iframe', parentOrigins })`) allocates a **fresh `MessageChannel` (`{ port1, port2 }`) for EACH configured `parentOrigin`** per attempt (transferring each `port1` once to its single explicit `parentOrigin` — zero `DataCloneError` on multi-origin lists, NEVER `'*'`!), retains all pending `port2` candidates (capped at 20 attempts until acceptance/timeout) listening for `{ t: 'port_ctrl', op: 'accepted' }`, and on the first `accepted` adopts that winning `port2` and `.close()`s every other pending `port2`! Child also registers `window.addEventListener('pagehide', () => activePort2.postMessage({ t: 'port_ctrl', op: 'closing' }))` for instant cleanup on unload/navigation.
   - Parent receives the first `iframe-hello` where `event.source === el.contentWindow && event.origin === 'null'` and `event.ports[0]` is a `MessagePort`, adopts `port1 = event.ports[0]`, **immediately removes the init listener** (accepting at most ONE `port1`), and posts `{ t: 'port_ctrl', op: 'accepted' }` on `port1`. *(Grant provenance boundary: the grant is bound strictly to that single adopted `MessagePort`; opaque sandboxes expose no cross-origin URL introspection on `el.contentWindow`, so deployments requiring pre-handshake origin/redirect provenance enforce parent CSP `frame-src <pluginOrigin>`, and `<iframe key={resolved.href}>` remount/unmount or child `pagehide` tears down the server grant; any intra-sandbox port transfer stays bounded by the server-enforced allowlist.)*
   - On `port_ctrl { op: 'closing' }` (from child `pagehide`) or `childAttached(ok=false)`: parent immediately closes `port1`, clears both per-child queues & ID mappings, and sends `ctrl { op: 'detachChild', cid }`.
4. **Complete `port1` firewall, Tier-1-only child forwarding, atomic commit & principal-change invalidation:**
   - Child's single initial `hello` on `port1` waits for `childAttached(ok=true)` and is answered locally with a **principal-redacted child `welcome`** (`session: { userId: null, tenantId: null, roles: [] }` — never exposing parent user PII/roles — alongside server-computed `endpoint` and attenuated `services`); any second `hello` detaches `cid`. Child `lifecycle.ready()` settles locally upon receiving `welcome` without sending `ctrl` to the server. Calling `pluginIpc.session.reauthenticate()` inside `mode: 'iframe'` rejects with `RpcError('CAPABILITY_UNAVAILABLE')`.
   - **Per-child `2 MiB` ingress queue + Tier-1-only forwarding (child churn can NEVER kill parent!):**
     - Bidirectional `port_ctrl { op: 'ack', bytes }` (`ADAPTER_WINDOW = 1 MiB`, ack at `256 KiB` OR every `5 s` while `consumedBytes > 0`, charging exact raw byte length identically on `port1` and `port2`) gives BOTH directions real `onDrain` backpressure!
     - `port1.onmessage` **immediately handles `port_ctrl { op: 'ack', bytes }` and `{ op: 'closing' }` independently of any blocked forwarder**, validating `0 < bytes <= outstandingInFlightBytes` and **rejecting any unexpected non-`string`/non-`Uint8Array` JS object** (such as a child forging `{ t: 'port_ctrl', op: 'parentReconnected' }`) by detaching `cid`! Valid user frames push into `child.pending` capped at **`CHILD_INGRESS_LIMIT = 2 MiB`** (`ADAPTER_WINDOW [1 MiB] + MAX_FRAME_BYTES [1 MiB]`; rogue child ignoring `ack` detaches ONLY `cid`).
     - One per-child async forwarder drains `child.pending` FIFO: validates the **complete child envelope** (allowed opcodes `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, and `0x01` `STREAM_CHUNK`; valid odd `id` parity & monotonic `childMaxId`; valid field shapes & `0x01` length `1..=65536`; **silently dropping late retired-ID continuations** `id <= childMaxId && !childActiveOps.has(id)`), checks post-rewrite UTF-8 length `<= MAX_FRAME_BYTES` & depth `<= 64`, and **awaits parent's Tier 1 (`DATA_HIGH_WATER [2 MiB]`) for ALL child frames** (including `sub_open`/`sub_close` churn so children NEVER eat into parent's `2 MiB..4 MiB` Tier-2 headroom!).
     - **Atomic commit inside Outbound Writer critical section:** Strictly *after* Tier-1 space is available, the forwarder acquires the Outbound Writer critical section, **rechecks `parentConnGen === capturedConnGen && childAttachGen === capturedAttachGen`** (discarding cleanly if detached/reconnected during wait!), allocates `parentOpId`, installs `(cid, childOpId) <-> parentOpId` + `childActiveOps`, and pushes the rewritten frame to the FIFO atomically! (On `0x01` binary chunks, rewrites ONLY the 4-byte `stream_id` header.) Any validation failure detaches **ONLY `cid`**.
     - `port1` credits `consumedBytes` whenever a frame leaves `child.pending` — whether forwarded to the parent writer, dropped as retired-ID, or dropped on `parentDisconnected` (zero `inFlightBytes` leak!).
   - **Per-child S→C downlink queue (`CHILD_DOWNLINK_LIMIT = 2 MiB`):** Parent routes server S→C frames for `cid` into a non-blocking per-child downlink queue bounded at `2 MiB` (pumped onto `port1` obeying child `port_ctrl` `ack`). If a stalled/rogue child stops acking and overflows `2 MiB`, parent detaches **ONLY `cid`** (sending `detachChild` to the server) without ever stalling the parent reader!
   - **Operation-boundary ID-map release:** Released unconditionally on `reply`, `s2c` `stream_end`, `sub_ack(ok=false)`, `sub_close`, `cancel`, `detachChild`, or parent disconnect.
   - **Parent lifecycle & principal-change invalidation:**
     - Parent disconnect: clears old child ID mappings, discards **BOTH `child.pending` (crediting `consumedBytes`) AND `child.downlink`**, suspends forwarding, posts `{ t: 'port_ctrl', op: 'parentDisconnected' }` → child enters `'reconnecting'` and fails in-flight calls with `DISCONNECTED`.
     - Parent reconnect with **SAME `(tenantId, userId)`**: re-issues `attachChild` for still-mounted iframes; on `childAttached(ok=true)`, posts `{ t: 'port_ctrl', op: 'parentReconnected', endpoint, services }` → **`mode: 'iframe'` keeps its `nextId` strictly monotonic across `parentReconnected`** (and `port1` never resets `childMaxId`!), replays active `sub_open`s (settling failed/timed-out re-subs before `reconnected`), and fires `reconnected`. If `childAttached(ok=false)`, sends `detached` and closes `port1`.
     - Parent **principal change** (`prev.tenantId !== next.tenantId || prev.userId !== next.userId`) OR `sessionRevoked`: parent **permanently detaches/invalidates** the child port (`port_ctrl { op: 'detached' }`, closes `port1`, purges both queues & mappings) so queued/active child ops from User A can NEVER execute under User B!
     - Inbound S→C `ctrl { op: 'detachChild', cid }`: posts `{ t: 'port_ctrl', op: 'detached' }`, closes `port1`, purges all `(cid, *)` ID mappings & queues.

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
  connections: Map<string, ConnectionRecord>;     // connId -> writer, transport, docId, endpoint, principal, children, activeOps, inFlightAuthorizers
  revokeSeq: number;                              // single global monotonic sequence fencing authenticate() vs revokeSessions()
  topicIndex: TopicRegistry;                      // canonical wire TopicKey -> active subs + post-validation pending set
  viewTracker?: ShellViewTracker;                 // core SPI installed by mountIpc(router, ...) or FakeShellViewTracker in tests
}
```
- **Out-of-handler emit (`target` first, matching `ctx.emitTo` & `router.callClient`):** `router.emitTo(target, service, signal, topic, payload)` lets host/shell event sources (such as OS drag-and-drop `hostService.filesDropped`) emit typed signals outside an RPC `ctx` (applying `Target.*` scoping with default `tenantId = 'local'` when unset; passing `Target.caller()` out-of-handler matches zero views and fails closed cleanly!).

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
- `createRouter` wraps plain `{ userId, tenantId, roles }` objects returned by `authenticate` with `.require()` and passes `SessionInfo = { auth, endpoint }` (child endpoint when `cid` is set) into `canAccess(member, session)`.
1. **Child allowlist & separate child quota check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`; enforce child's separate cap bucket (`32` calls / `4` streams / `64` subs & `inFlightAuthorizers`) → else `RATE_LIMITED`. Protocol violations attributed to `cid` detach **only `cid`** (sending S→C `detachChild`).
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`). Enforces `UNAUTHENTICATED` before capabilities or handlers. *(Middleware-window cancels/disconnects/detaches are tracked in `activeOps` and cancel `ctx` immediately!)*
4. **Capability check:** omitted optional handler (`undefined`) or `svc.canAccess?.(member, sessionInfo) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic validation:** compiled strict codec (linear-time trim, scalar bounds, `int64`, `int53`, `__proto__` check) → `INVALID_INPUT`.
6. **Handler execution:**
   - For `sub_open`: after validation succeeds (with exact canonical `topicKey` in hand!), synchronously verify `activeOps.has(subId)` + child attachment + `inFlightAuthorizers` cap, admit `PendingSub` into `TopicRegistry` right before awaiting `onSubscribe(topic, ctx)`, and decrement `inFlightAuthorizers` in `finally` when `onSubscribe` actually completes!
   - Uncaught non-`RpcError` errors route through `onInternalError(err, meta, ctx)` (default strips internal details, logs with UUID ref, returns `INTERNAL`).
   - `c2s` and `s2c` streams follow the exact state machines in [`wire-and-transport.md`](./wire-and-transport.md#3-complete-c2s--s2c-stream-state-machines-ts--rust-11).
   - On `detachChild`, server cancels all pending/active calls, streams, `PendingSub`s, and `ActiveSub`s tagged with `cid`.

### Unified Subscription Lifecycle & Retirement (`TopicRegistry`)
```ts
class TopicRegistry {
  // topicKey = canonical JSON of re-encoded validated wire [service, signal, topic] (-0 -> 0; int64 decimal string; int53 int token)
  // active key = JSON.stringify([tenantId, topicKey]) — zero null/"null"/\0 collision!
  private active = new Map<string, Set<ActiveSub>>();  // tagged with `cid?`
  private pending = new Map<string, PendingSub>();     // keyed by `${connId}:${subId}` — zero redundant revoked/cancelled flags!

  // Checks !conn.isClosing(), activeOps.has(subId), cid attachment, and caps before inserting PendingSub:
  admitPending(conn: ConnectionRecord, subId: number, service: string, signal: string, topicKey: string, cid: string | undefined, tenantId: string | null, userId: string | null): PendingSub | null;

  // Ultra-clean 3-branch commit (if revokeLocal/retire already removed the entry, returns immediately as a no-op!):
  // 1. Err(rpcErr) -> retire id, enqueue sub_ack(ok=false, rpcErr)
  // 2. Ok(false)   -> retire id, enqueue sub_ack(ok=false, FORBIDDEN)
  // 3. Ok(true)    -> tryEnqueue sub_ack(ok=true) BEFORE inserting ActiveSub (overflow -> mark closing / detach cid, do not insert)
  commitPending(entry: PendingSub, outcome: { ok: true } | { ok: false; err?: RpcError }): void;

  // Removes matching pending/active entries on sub_close, detachChild, or disconnect, invoking collected AbortController.abort()
  // callbacks strictly AFTER all connection & registry Map/Set mutations complete!
  retire(connId: string, filter?: { subId?: number; cid?: string }): void;

  // Immediately removes matching PendingSubs, retires their subIds, and enqueues sub_ack(ok=false, FORBIDDEN)
  // (so even a hung onSubscribe cannot leave sub.ready unsettled — its late return is a clean no-op, while
  // `inFlightAuthorizers` stays held until the promise settles!). Drains matching ActiveSubs, enqueues sub_close(FORBIDDEN),
  // closes overflowing connections (or detaches cid), and ONLY THEN invokes collected AbortController.abort() callbacks!
  revokeLocal(filter: SubscriptionFilter): void;
}
```
- Public `ctx.revokeSubscriptions(...)`, `router.revokeSubscriptions(...)`, and `router.revokeSessions(...)` mutate `TopicRegistry` synchronously and return `Promise<void>`. **Exact guarantee:** zero newly enqueued `sub_event`s are emitted to revoked subscriptions after the call resolves (invoke immediately after committing ACL mutations; frames already queued prior to revocation drain in normal FIFO order).

### Target Resolution (`Target.*`)
- `Target` constructors leave `tenantId` **unset (`undefined`)** unless explicitly passed `{ tenantId }`.
  - **Inside handlers (`ctx.emitTo`):** **ALWAYS intersects** with `ctx.auth.tenantId` — if `target.tenantId` is unset it uses `ctx.auth.tenantId`; if explicitly set to a *different* tenant it delivers to nobody (strict tenant boundary).
  - **Out-of-handler (`router.callClient`/`callClients`/`emitTo`):** Unset `tenantId` defaults to `'local'`; passing `Target.caller()` out-of-handler matches zero views and fails closed cleanly.
- `Target.caller()`, `Target.view(userId, viewId, opts?)`, `Target.user(userId, opts?)`, `Target.activePrimary(userId, opts?)` *(falls back to most recently connected top-level view if no `ShellViewTracker` is installed)*, and `Target.window(userId, windowId, opts?)` *(queries `viewTracker` for every top-level view in `windowId`, excluding child iframes `cid != null`; returns `[]` fail-closed if no `ShellViewTracker` is installed; loading/disconnected/crashed views immediately yield `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }`)*.

---

## 3. Server & Shell Host Subpath (`@mrowr/desktop-common-ipc/host`)

Kept strictly outside the browser root entrypoint so frontend bundles stay 100% Web-API-only:
- **`MediaRouter` & `MediaOrigin` (ships in M2):** Calls `node:fs/promises` directly. Implements `registerRoot(rootId, dir)` (monotonic `rootGen`), `registerFile(grantId, absPath, { ttlMs = 3_600_000 })` (monotonic `grantGen`, opens & retains `FileHandle` with **`MAX_FILE_GRANTS = 64` LRU cap** and **reference-counted handle leasing** so active `GET` streams finish cleanly before evicted handles close, positioned reads `FileHandle.read(buf, 0, len, pos)` for safe concurrent `Range` requests), canonical `signUrl(target, { contentType, expiresInMs? })` (generation-bound HMAC-SHA256), and RFC 9110 `GET`/`HEAD` (full representation on `HEAD`, `Range` on `GET`)/`405`/`416` with `Cache-Control` clamped by `min(urlRemainingTtl, grantRemainingTtl)`.
- **`DialogResultStore` (ships in M3b):** Reserves a slot keyed by `viewId` and bound to `(tenantId, userId, openerViewId)` before `openView` (rolling back if open fails), enforces a per-opener cap of `32` open/unawaited dialogs, rejects duplicate concurrent `awaitViewClosed` waiters for the same `viewId` with `CONFLICT` (releasing waiter lock on cancel/disconnect), and retains terminal `{ closedBy, result? }` idempotently for the authorized opener for a **single bounded `5 min` TTL** starting on terminal close (remaining readable across reconnects/retries for the full `5 min` TTL).
- **`DeepLinkQueue` (ships in M3b):** Keyed by `viewId` (cold-start links before auth attach to primary view on `ready`), max `64` links, single in-flight link per view, dropping poison links after `3` unacked replay deliveries across reconnects.
- **`createHostService(deps: HostServiceDeps)` (ships in M3b):** Implements canonical `hostService` backed by `HostServiceDeps { openView(req, opener), closeView(viewId), viewTracker, dialogStore }`.

---

## 4. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin check (`src/origin.ts`):** `allowedOrigins` must be a non-empty explicit array (throws if empty or contains `'*'`). Rejects missing/unlisted `Origin` with HTTP `403` **before** WS upgrade. Sets `maxPayloadLength` / `maxPayload = MAX_FRAME_BYTES`, `10 s` total handshake timeout, RFC 6455 `Ping` (`30 s` interval, `15 s` timeout), and idle `ctrl { op: 'heartbeat' }` (`30 s` interval).
- **Bun (`@mrowr/desktop-common-ipc-ws/bun`):** `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`. Handles Bun's `ws.send()` return code (`-1` backpressure → `send()` returns `false` and fires `onDrain` from Bun's `drain(ws)` handler; `0` dropped → immediate close).
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins })` creates an internal `noServer: true` `WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })`, attaches to `httpServer.on('upgrade')` for `path` (ignoring unrelated paths), enforces pre-upgrade HTTP `403` before `wss.handleUpgrade(...)`, and synthesizes `send(): boolean` + `onDrain` + `30 s` `bufferedAmount`-progress stall close via `ws.bufferedAmount` + `ws.send(frame, cb)`.
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` **asserts a loopback bind address** (`127.0.0.1` / `::1` — failing closed on `0.0.0.0`!), serves `@mrowr/desktop-common-ipc/host`'s `MediaRouter`, and returns a `DevMediaServer` (`MediaOrigin` handle `{ origin, signUrl(target, { contentType, expiresInMs? }), registerFile(grantId, absPath, opts?), close() }`).

---

## 5. TS Desktop Shell Attach Seam (`@mrowr/desktop-common-ipc-webview`)

Explicit, single-delegate-compatible ownership split (loading the standalone **`native/webview-bridge`** C-ABI cdylib via Bun FFI — built once in M3b with zero M5/M6 dependency and reused directly by Rust in M6b!):
- **Shell runtime owns:** Native window creation/closing, the single OS webview delegate (`WKURLSchemeHandler` for `shell.appOrigin` & `shell.mediaOrigin`, Windows `ICoreWebView2` controller/window), static SPA asset serving on `shell.appOrigin`, OS URL-scheme registration, native file pickers (`shell.dialogs`), application menus, and close-button hooks.
- **`@mrowr/desktop-common-ipc-webview` owns:** `preload.js`, composable per-OS native attach hooks called by the shell runtime (`attachWebView2(webviewPtr, { appOrigin, onConnection, onBootFatal })` + `handleWebView2MediaRequest(argsPtr, mediaRouter)`, and on macOS if M3a passes: `configureWkWebView(configPtr, { appOrigin, onConnection, onBootFatal })` + `tryHandleWkSchemeTask(taskPtr): boolean` + `handleWkMediaSchemeTask(taskPtr, mediaRouter)` — **`native/webview-bridge`'s C-ABI media hooks capture `ICoreWebView2Deferral` / retain `WKURLSchemeTask` asynchronously across the Bun FFI boundary and complete back on the OS UI/Main thread so the GUI thread NEVER blocks on async JS `node:fs/promises` I/O!**), and **`mountIpc(router, shellHost)`** wiring those verified `Transport` connections into `router`:

```ts
export interface ShellHostHooks {
  readonly viewTracker: ShellViewTracker;
  onViewConnected(cb: (view: { viewId: string; windowId: string; docId: string; viewKind: 'window' | 'tab' | 'dialog'; transport: Transport }) => void): () => void;
  onDeepLink(cb: (route: AppRoute) => void): () => void;
  onAppStateChange(cb: (state: 'active' | 'background' | 'suspended') => void): () => void;
  onFirstReady(viewId: string, docId: string): void; // one-time splash reveal per docId
}
```
*(In `backend-authoring-bun.md`'s Stage 3 example, `shell.mountIpc(router)` is a thin 5-line wrapper in `@some-shell/runtime` / `tests/shell-harness-bun` calling `attachWebView2` / `configureWkWebView` + `mountIpc(router, shellHost)`!)*

---

## 6. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })` & `createMemoryTransportFactory(router, { auth?, endpoint? } | { origin, cookies?, endpoint? })`:**
  - `createMemoryPair({ auth })` injects the test `Principal` directly (bypassing `authenticate`, no `10 s` handshake timeout), pumps serialized `string | Uint8Array` messages asynchronously, supports configurable pause/resume backpressure (`onDrain`), and registers a FIFO flush hook with `Router`.
  - **`router.flushSignals()`:** Captures each mounted `MemoryPair`'s current outbound FIFO tail sequence at call time and awaits delivery all the way through the mounted client's **synchronous subscription callback dispatch** (retaining any overflow/close failure through the next flush and rejecting loudly if any mounted pair closed/overflowed before delivering — never awaiting Promises returned by user callbacks).
  - **`createMemoryTransportFactory`:** Supports both `{ auth }` (bypass) AND `{ origin, cookies }` (running through `router`'s real `authenticate()` + atomic `revokeSeq` fence!) so tests exercise real credential replacement, `session.reauthenticate()`, and `sessionRevoked` clean reconnects.
- **`FakeShellViewTracker`:** In-memory `ShellViewTracker` test fake supporting open/loading/focused/crashed/closed states for M1 reverse-call tests.
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
