# TypeScript & Bun Runtime Implementation (Primary v0.1)

Primary implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`.

The **root entrypoint `@mrowr/desktop-common-ipc` uses standard Web APIs only** (`WebSocket`, `Uint8Array`, `AbortController`, `MessageChannel`, `ReadableStream`, `crypto.getRandomValues`) — runs unchanged in browsers, embedded webviews (WebView2, WKWebView, Android WebView), opaque sandboxes, Bun, and Node.js. `@mrowr/desktop-common-ipc` ships **ESM-only** with `zod` as a `peerDependency` and `react` as an **optional `peerDependency`**, sharing internal `WeakMap` registries from a single shared internal module across root and `/react` subpaths so bundlers never split them. Server/shell filesystem and host-service utilities live under **`@mrowr/desktop-common-ipc/host`** (never imported by frontends).

---

## 1. Frontend Client (`@mrowr/desktop-common-ipc` — `src/client/`)

### `createIpc(options?)` Transport Resolution
Evaluated lazily on the first operation (`call`, `stream`, signal `.on.*`, `lifecycle.ready()`, or `session.on.change`). Each `createIpc()` instance generates its own per-client random 128-bit hex `docId` via **`crypto.getRandomValues(new Uint8Array(16))`** *(never `[SecureContext]`-only `crypto.randomUUID()`, which is `undefined` inside opaque iframes and WKWebView custom schemes!)* so multiple clients on one page never collide (on native single-channel webviews, calling `connect()` terminally supersedes any prior native client on that document with close reason `'superseded'`, setting `lifecycle.state = 'closed'` and `autoReconnectDisabled = true`):

1. **`options.transport`** provided (tests / custom: `Transport | (() => Transport)`) → use directly (factory form enables clean reconnect/`reauthenticate()` in tests; a single-shot `Transport` rejects `reauthenticate()` cleanly with `DISCONNECTED` **without** closing the active connection).
2. **`options.mode === 'iframe'`** → validates every entry in `parentOrigins` is a concrete origin (`new URL(o).origin === o`, non-`'null'`, non-`'*'`, throwing immediately if invalid!), creates fresh `MessageChannel`s per `parentOrigin`, transfers `port1` to `window.parent` via each explicit `parentOrigin`, and never falls back to WS or native factory.
3. **`options.url`** provided (hybrid remote cloud peer) → connect via built-in browser `WebSocket(resolveWsUrl(url))` (overrides any host-injected native factory).
4. **Native shell factory present** (`globalThis[Symbol.for('mrowr.ipc.connect')]`) → call `connect()` to obtain a fresh per-client `Transport` (`fallbackUrl` ignored, zero TCP; supersedes prior native transport on the same document with close reason `'superseded'`).
5. **`options.fallbackUrl`** provided (standalone browser dev/SaaS) → connect via built-in browser `WebSocket(resolveWsUrl(fallbackUrl))` (`ws://` on `http:`, `wss://` on `https:`).
6. **None of the above** → fail closed (`lifecycle.state = 'closed'`, operations reject with `RpcError('DISCONNECTED')`).

### Composable `ipc.use(service)` Proxy
- `client.serviceCache: WeakMap<ServiceContract, ServiceProxy>` makes `ipc.use(todosService)` synchronous, O(1), cached, and idempotent across features, standalone UI packages, and lazy chunks.
- **Per-service presence & version check:** Checks `!(svc.name in welcome.services)` → rejects with **`NOT_FOUND`** (matching server!); else if `welcome.services[svc.name].version !== svc.version` → rejects with **`VERSION_MISMATCH`** (without affecting unrelated services; server re-checks both).
- **Calls:** Supports zero-input omission (`todos.listLists()`) OR `({}, opts)` (`todos.listLists({}, { signal })`); encodes via pre-compiled wire codec (`bigint -> decimal string` for `t.int64()`, rejects lone surrogates and non-finite numbers locally with `INVALID_INPUT`); pre-checks serialized UTF-8 byte length against `MAX_FRAME_BYTES` (or `MAX_CHILD_FRAME_BYTES = MAX_FRAME_BYTES - 128` in `mode: 'iframe'`) AND `MAX_JSON_DEPTH = 64` (rejecting locally with `PAYLOAD_TOO_LARGE`); **queues local calls above `128` in-flight (or `32` in `mode: 'iframe'`)** respecting `signal`/`timeoutMs` so honest `Promise.all` fan-out or long-poll `awaitViewClosed` never trips server `RATE_LIMITED`; awaits `DATA_HIGH_WATER` then allocates monotonic odd `id` atomically inside Outbound Writer enqueue; wires `AbortSignal` → `cancel`; enforces `timeoutMs`; decodes `t.int64()` back to `bigint` on BOTH `reply(ok=true, o)` AND domain error `reply(ok=false, e.details)`.
- **Streams:**
  - `s2c`: implements the exact `Opening -> Streaming` receiver state machine from [`wire-and-transport.md`](./wire-and-transport.md#s2c-download-termination) (4-chunk bounded queue, `stream_credit(2)` after 2 drained chunks, sticky `CleanEof` retiring wire `id` immediately on clean `stream_end` while holding one local `s2cBufferedStreams` permit [max `16`] until drained/discarded, `cancel` on break/abort).
  - `c2s`: sends `stream_open (dir='c2s')` (Tier 1), races incoming `reply`, `AbortSignal`, producer `next()`, and `remainingTxChunks > 0` + outbound drain (rechecking cancelled state inside writer critical section after every wait); skips `0`-byte producer buffers; slices chunks `> 64 KiB`; rejects `reply(ok=true)` arriving before client has enqueued `stream_end` as a protocol error; discovers and sends `stream_end` immediately on clean EOF even when `remainingTxChunks === 0` (tolerating a late `stream_credit(4)` while awaiting `reply`); on `reply` or `AbortSignal`, immediately interrupts pending `next()` and credit waits, runs **`Promise.resolve().then(() => iterator.return?.()).catch(() => {})`** (safely catching synchronous throws too!), sends `cancel` (on abort), retires `id`, and settles cleanly.
- **Signals (`.on.<name>(topic, cb)`):**
  - Registers the subscription in the auto-resubscribe table **immediately upon creation** (or holds in `reauthGate` while `session.reauthenticate()` awaits `authProvider()`, so a transient `'reconnecting'` while `sub.ready` is still pending replays `sub_open` and settles `sub.ready` cleanly; `sub.ready` rejects only on `unsubscribe()` [`CANCELLED`], `sub_ack(ok=false, e)` [`e`], identity change / `sessionRevoked` [`UNAUTHENTICATED`], or terminal `'closed'`/`'version_mismatch'`).
  - Returns `Subscription` (`{ ready, closed, unsubscribe }`). Both `ready` and `closed` attach internal no-op rejection handlers so callers ignoring them never trigger `UnhandledPromiseRejection`, while callers awaiting them still observe `RpcError`.
  - On `sub.unsubscribe()`: sends `sub_close` (if `sub_open` was enqueued on current `connGen`), removes `id` from active and auto-resubscribe tables, marks synchronous `meta.closed = true`, **rejects `sub.ready` with `RpcError('CANCELLED')` if still pending**, resolves `sub.closed` with `undefined`, and ignores late `sub_ack`/`sub_event`/`sub_close`.
  - On continuous reconnect: queued non-sub calls/streams flush **immediately in parallel** with re-issued `sub_open`s. If any re-issued `sub_open` receives `sub_ack(ok=false, e)` OR times out after `10 s`, it executes the **exact same retirement path as `unsubscribe()`** — if `sub_open` was enqueued on the current `connGen`, **enqueue `sub_close { id }`** (and release any iframe ID mapping!), remove from the auto-resubscribe table, mark synchronous **`meta.closed = true`**, reject pending `sub.ready` (if unsettled), and settle `sub.closed` with `e` (or `RpcError('TIMEOUT')`) inside its per-sub promise **before** `Promise.all` resolves and **before** `lifecycle.on.reconnected()` fires.
  - Registers `(subscription -> { client, closed })` in a **shared internal `WeakMap<Subscription, SubMeta>`** (imported by both root and `/react` from one shared internal module, verified by bundled subpath tests!) so `useSyncedResource` checks `meta?.closed` synchronously inside its `lifecycle.on.reconnected` callback (guarding `undefined` gracefully for hand-rolled test mocks!).
- **Reverse calls (`.handle.<name>(fn)`):**
  - **`NO_HANDLER` reserved strictly for dispatcher:** User reverse-call handlers MUST NOT throw/return `RpcError('NO_HANDLER')` (if thrown by user code, the dispatcher sanitizes it to `INTERNAL` so `canCloseWindow`'s `NO_HANDLER` check unambiguously means "zero registered handlers"!).
  - `stack` (LIFO: `saveRequested`, `backRequested`; contract-enforced `{ handled: boolean }` output): invokes newest-first until `{ handled: true }`, returning `{ handled: false }` if every handler declines, and replying `NO_HANDLER` only if zero handlers are registered.
  - `all` (`beforeClose`): runs all registered handlers concurrently via `Promise.all`; replies **`NO_HANDLER`** if zero handlers are registered (never an empty `[]` array).
  - `single`: invokes sole handler or replies `NO_HANDLER`.
- **Helper exports (`src/helpers/` & `src/router/`):**
  - `fromReadableStream(rs: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array>` — returns an **explicit custom `AsyncIterator`** (NOT an `async function*` whose `return()` queues behind an unresolved `next()`!): `next()` calls `reader.read()` (releasing lock on `{ done: true }`), while `return()` **immediately calls `reader.cancel().catch(() => {})` directly on the active reader** (aborting any pending `read()` immediately!), awaits settlement, and then calls `reader.releaseLock()`.
  - `abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T>` — races `iterator.next()` against `signal` abort and invokes `Promise.resolve().then(() => iterator.return?.()).catch(() => {})` before throwing `RpcError('CANCELLED')`.
  - `Principal` helper object (`Principal.anonymous()`, `Principal.local(userId)`, `Principal.tenant(userId, tenantId, roles)`).

### Reserved Bridges & React Hooks (`@mrowr/desktop-common-ipc/react`)
- `lifecycle` (`state`, `ready()`, `on.stateChange`, `on.deepLink` [retains cold-start links with 0 listeners; `await`s async callbacks sequentially with `(connGen, seq)` fence, sending `deepLinkAck { seq, ok: true }` on success or `deepLinkAck { seq, ok: false }` nack on throw/reject!], `on.appStateChange`, `on.reconnected`), `capabilities` (`ready`, `has()`, `on.change`), `session` (`ready`, `current`, `reauthenticate()`, `on.change`, `on.revoked`), and `endpoint` (`current`, `on.change`) expose immutable snapshots compatible with React 19 `useSyncExternalStore`.
- `capabilities.has(service, member?)`: returns `false` if not ready OR if server service version mismatches `service.version`; `welcome.services[s].members` includes enabled calls, streams, signals, and (for top-level views only) host `clientCalls`.
- React hooks:
  - `useCapability(ipc, service, member?)`, `useSession(ipc)` (triggers lazy connect), `useLifecycleState(ipc)`, `useEndpoint(ipc)`.
  - `useSyncedResource({ key, load, subscribe, apply })`:
    - Keeps `load`/`subscribe`/`apply` in a ref (effect keyed strictly on `key`, with a monotonic `loadGen` guard invalidating stale loads on `key` change, reconnect, or revocation).
    - **Subscribe-first ordering:** Opens `sub = subscribe(...)` and **explicitly `await sub.ready` BEFORE calling `load(signal)`** (catching `sub.ready` rejection directly without calling `load`), buffering events arriving between `sub.ready` and `load` completion (capped at `256` events — overflow triggers a fresh `load()`). After snapshot resolves, discards buffered events with `ev.rev <= snapshot.rev`, applies `ev.rev === lastRev + 1`, and triggers a fresh reload on any gap (`ev.rev > lastRev + 1`).
    - Hooks `sub.closed` AND checks synchronous `subMetaMap.get(sub)?.closed === true` inside `lifecycle.on.reconnected` (defensive optional lookup for hand-rolled test mocks!): on revocation/terminal error (even mid-reload or failed reconnect re-sub!), increments `loadGen`, clears stale data, surfaces `error`, and never calls `load()` on a closed/revoked subscription. Calling **`refresh()`** while the subscription is closed/revoked is a clean no-op (never calling `load()` on revoked data!).
    - Returns `{ data, error, loading, refresh }`.

### Sandboxed Iframe Attenuation (`ipc.attachIframe(el, opts): () => void`)
Works identically across browsers, WebView2, WKWebView, and Android WebView using standard `MessageChannel` (`port1`/`port2`). Returns a cleanup `() => void` that detaches the child, removes listeners, sends `port_ctrl { op: 'detached' }`, closes `port1`, and sends `detachChild`. `allowService(svc, { calls?, streams?, signals? })` is default-deny for omitted categories (never includes `clientCalls` — child iframes never receive reverse calls!).

#### Internal Iframe Port Control Schema (`window.postMessage` init & `port_ctrl` over `MessagePort`)

| Message / `op` | Dir | Shape | Semantics |
| :--- | :--- | :--- | :--- |
| `iframe-hello` | Child → Parent (`window.postMessage`) | `{ t: 'iframe-hello', proto: 1, loaded: boolean }` + transferred `[port1]` | One-time handshake sent by child to each concrete `parentOrigin` using a fresh `MessageChannel` per origin (never `'*'`); `loaded = (document.readyState === 'complete')` establishes initial `load` boundary |
| `accepted` | Parent → Child (`port1`) | `{ t: 'port_ctrl', op: 'accepted' }` | Confirms adopted `port1`; child keeps matching `port2` and `.close()`s all other candidate `port2`s |
| `ping` / `pong` | Parent ↔ Child (`port1`/`port2`) | `{ t: 'port_ctrl', op: 'ping' \| 'pong', seq: number }` | Used strictly on the first observed `el` `'load'` event when `loaded === false` at adoption (`500 ms` timeout) to distinguish the initial document's own `load` (replies `pong` immediately) from a document that navigated away (`port2` gone → detaches!) |
| `ack` | Both (`port1`/`port2`) | `{ t: 'port_ctrl', op: 'ack', bytes: number }` | Pure-backpressure byte credit emitted once `consumedBytes >= 256 KiB` (`ADAPTER_WINDOW = 1 MiB`); sender validates `0 < bytes <= inFlightBytes` |
| `closing` | Child → Parent (`port2`) | `{ t: 'port_ctrl', op: 'closing' }` | Fast-path teardown sent on child `pagehide`; parent immediately detaches `cid` and closes `port1` |
| `parentDisconnected` | Parent → Child (`port1`) | `{ t: 'port_ctrl', op: 'parentDisconnected' }` | Parent transport dropped; parent bumps `portEpoch`, sets `awaitingResumeEpoch = portEpoch`, discards `child.pending` (crediting `consumedBytes`) & `child.downlink`; child enters `'reconnecting'` and fails in-flight calls with `DISCONNECTED` |
| `parentReconnected` | Parent → Child (`port1`) | `{ t: 'port_ctrl', op: 'parentReconnected', epoch: number, endpoint, services }` | Same-principal reconnect succeeded and `childAttached(ok=true)` returned; child must send `resumed { epoch }` before replaying `sub_open`/calls |
| `resumed` | Child → Parent (`port2`) | `{ t: 'port_ctrl', op: 'resumed', epoch: number }` | Causal-ordering barrier: because `port2 -> port1` is FIFO, every pre-disconnect child frame arrives BEFORE `resumed` and is discarded; `epoch < awaitingResumeEpoch` is silently ignored (stale double-reconnect); `epoch === awaitingResumeEpoch` resumes forwarding; `epoch > portEpoch` or unexpected `resumed` detaches `cid` |
| `detached` | Parent → Child (`port1`) | `{ t: 'port_ctrl', op: 'detached' }` | Terminal teardown (cleanup, navigation, parent initial-connect failure, principal change, `sessionRevoked`, child protocol/cap error, or S→C `detachChild`); child enters `'closed'` (`autoReconnectDisabled = true`) |

1. **Strict opaque sandbox token allowlist (v0.1):** Asserts `el.sandbox` includes `allow-scripts`, AND every token present in `el.sandbox` MUST be in `{ 'allow-scripts' }` plus optional app-explicit opt-in `opts.allowSandboxTokens?: ('allow-forms' | 'allow-downloads' | 'allow-popups')[]` — rejecting ALL other tokens (`allow-same-origin`, `allow-top-navigation`, `allow-top-navigation-by-user-activation`, `allow-popups-to-escape-sandbox`, etc.) by throwing immediately!
2. **Queued `attachChild` after `'open'` (and failure settlement):** Triggers parent lazy connect if `'idle'`, allocates random `cid` (`crypto.getRandomValues()`, strict `^[a-zA-Z0-9_-]{1,32}$`, never `'main'`) and monotonic `childAttachGen`, and **queues `ctrl { op: 'attachChild', cid, allow: serializeAllow(allow) }` until the parent connection reaches `'open'` (`welcome(ok=true)`)**, binding `cid` to that `welcome`'s `connGen` and principal `(tenantId, userId)`. If parent initial connect fails (`'closed'` / `'version_mismatch'`) before `childAttached(ok=true)`, parent terminally settles any pending child handshake by sending `port_ctrl { op: 'detached' }` and closing `port1`! Child's `hello` on `port1` waits for `childAttached { cid, ok: true, endpoint, services }` so server-computed `EndpointId` (`frameId: cid`, `viewKind: 'iframe'`, `origin: 'null'`) and capability-intersected `services` are always authoritative.
3. **One-time child-initiated `MessageChannel` handshake & unambiguous parent-observed `load` boundary:**
   - Child (`createIpc({ mode: 'iframe', parentOrigins })`) allocates a **fresh `MessageChannel` (`{ port1, port2 }`) for EACH concrete `parentOrigin`** per attempt (transferring each `port1` once to its single explicit `parentOrigin` — zero `DataCloneError` on multi-origin lists, NEVER `'*'`!), sending `{ t: 'iframe-hello', proto: 1, loaded: document.readyState === 'complete' }`, retains all pending `port2` candidates (capped at 20 attempts until acceptance/timeout) listening for `{ t: 'port_ctrl', op: 'accepted' }`, and on the first `accepted` adopts that winning `port2` and `.close()`s every other pending `port2`! Child also registers `window.addEventListener('pagehide', () => activePort2.postMessage({ t: 'port_ctrl', op: 'closing' }))` as a fast-path cleanup signal.
   - Parent receives the first `iframe-hello` where `event.source === el.contentWindow && event.origin === 'null'`, `typeof event.data?.loaded === 'boolean'`, and `event.ports[0]` is a `MessagePort`, adopts `port1 = event.ports[0]`, **immediately removes the init listener** (accepting at most ONE `port1` per document load), and posts `{ t: 'port_ctrl', op: 'accepted' }` on `port1`.
   - **Unambiguous parent-observed navigation teardown (handles BOTH `iframe-hello`-before-`load` AND `attachIframe`-after-`load`!):** Parent registers `el.addEventListener('load', ...)` on `el`:
     - If `loaded === true` at `port1` adoption (initial `load` already fired before handshake): on the **first** observed `'load'` event on `el`, unconditionally send `port_ctrl { op: 'detached' }`, close `port1`, send `detachChild { cid }`, bump `childAttachGen`, and re-arm the one-time init listener + fresh `cid` for the newly loaded document if still mounted!
     - If `loaded === false` at `port1` adoption (normal case: plugin script connected before its own slow images/fonts finished loading!): on the **first** observed `'load'` event on `el`, mark `initialLoadSeen = true` and verify the adopted document is still alive with `port_ctrl { op: 'ping', seq }` (`500 ms` timeout) — a live initial document replies `{ op: 'pong', seq }` in `< 1 ms`, whereas a document that lied and navigated away has had its `port2` destroyed and detaches (`detached` + `detachChild` + re-arm) on timeout! On any **second** observed `'load'` event on `el`, unconditionally send `detached` + `detachChild`, close `port1`, and re-arm!
     - *(Grant provenance boundary: opaque sandboxes expose no cross-origin URL introspection on `el.contentWindow`, so deployments requiring pre-handshake origin/redirect provenance pair this with parent CSP `frame-src <pluginOrigin>` and `<iframe key={resolved.href}>` remounting.)*
   - On `port_ctrl { op: 'closing' }` or `childAttached(ok=false)`: parent sends `detached` (when not already closing), closes `port1`, clears both per-child queues & ID mappings, and sends `ctrl { op: 'detachChild', cid }`.
4. **Complete `port1` firewall, Tier-1-only child forwarding, atomic commit & `portEpoch` causal reconnect barrier:**
   - **Local `hello` vs forwarded allowlist:** `port1` intercepts and answers the child's single initial `hello` locally (never forwarding `hello` to the server!) with a **principal-redacted child `welcome`** (`session: { userId: null, tenantId: null, roles: [] }` — never exposing parent user PII/roles — alongside server-computed `endpoint` and capability-intersected `services`); any second `hello` detaches `cid`. Child `lifecycle.ready()` settles locally upon receiving `welcome` without sending `ctrl` to the server. Calling `pluginIpc.session.reauthenticate()` inside `mode: 'iframe'` rejects with `RpcError('CAPABILITY_UNAVAILABLE')`.
   - **Per-child `2 MiB` post-`onmessage` ingress queue + pure byte-credit backpressure + Tier-1-only forwarding:**
     - Bidirectional threshold `port_ctrl { op: 'ack', bytes }` (`ADAPTER_WINDOW = 1 MiB`, threshold `256 KiB`, charging exact raw byte length identically on `port1` and `port2` — **pure backpressure, NO periodic timer and NO zero-ack stall close!**) gives BOTH directions real `onDrain` backpressure without disconnecting slow or DevTools-paused iframes. *(Queue-isolation scope: `CHILD_INGRESS_LIMIT = 2 MiB` bounds memory strictly after `port1.onmessage` delivery; cooperative credit bounds honest children, whereas the browser's internal structured-clone queue prior to `onmessage` cannot be bounded from JS for a hostile sender.)*
     - `port1.onmessage` **immediately handles `port_ctrl` (`ack`, `closing`, `pong`, `resumed`) independently of any blocked forwarder**, validating `0 < bytes <= outstandingInFlightBytes` and **rejecting any unexpected non-`string`/non-`Uint8Array` JS object** (such as a child forging `parentReconnected`) by detaching `cid`! For **`resumed`**: validate `Number.isSafeInteger(epoch) && epoch >= 1`; while `awaitingResumeEpoch != null`, **`epoch < awaitingResumeEpoch` is silently ignored** (stale in-flight `resumed` from a rapid double-reconnect!), `epoch === awaitingResumeEpoch` clears `awaitingResumeEpoch = null` and resumes forwarding, and ONLY `epoch > portEpoch` or `resumed` arriving while `awaitingResumeEpoch == null` detaches `cid`! While `awaitingResumeEpoch != null`, all incoming child user frames are **immediately discarded** (still crediting `consumedBytes` for `ack`!) rather than queued into `child.pending`. Otherwise valid user frames push into `child.pending` capped at **`CHILD_INGRESS_LIMIT = 2 MiB`** (rogue child ignoring `ack` detaches ONLY `cid`).
     - One per-child async forwarder drains `child.pending` FIFO: validates the **complete child envelope** (forwarded allowlist strictly `call`, `stream_open`, `stream_credit`, `stream_end`, `cancel`, `sub_open`, `sub_close`, and `0x01` `STREAM_CHUNK`; valid odd `id` parity & monotonic `childMaxId`; valid field shapes & `0x01` length `1..=65536`; **silently dropping late retired-ID continuations** `id <= childMaxId && !childActiveOps.has(id)`), checks post-rewrite UTF-8 length `<= MAX_FRAME_BYTES` & depth `<= 64`, and **awaits parent's Tier 1 (`DATA_HIGH_WATER [2 MiB]`) for ALL child frames** (including `sub_open`/`sub_close` churn so children NEVER eat into parent's Tier-2 headroom!).
     - **Atomic commit inside Outbound Writer critical section:** Strictly *after* Tier-1 space is available, the forwarder acquires the Outbound Writer critical section, **rechecks `parentConnGen === capturedConnGen && childAttachGen === capturedAttachGen && awaitingResumeEpoch == null`** (discarding cleanly if detached/reconnected during wait!), allocates `parentOpId`, installs `(cid, childOpId) <-> parentOpId` + `childActiveOps`, and pushes the rewritten frame to the FIFO atomically! (On `0x01` binary chunks, rewrites ONLY the 4-byte `stream_id` header.) Any validation failure detaches **ONLY `cid`**.
     - `port1` credits `consumedBytes` whenever a frame leaves `child.pending` — whether forwarded to the parent writer, dropped as retired-ID, or discarded while `awaitingResumeEpoch != null` / on `parentDisconnected` (zero `inFlightBytes` leak!).
   - **Per-child S→C downlink queue (`CHILD_DOWNLINK_LIMIT = 2 MiB`):** Parent routes server S→C frames for `cid` into a non-blocking per-child downlink queue bounded at `2 MiB` (pumped onto `port1` obeying child `port_ctrl` `ack`). If a stalled/rogue child stops acking and overflows `2 MiB`, parent detaches **ONLY `cid`** (sending `detachChild` to the server) without ever stalling the parent reader!
   - **Operation-boundary ID-map release:** Released unconditionally on `reply`, `s2c` `stream_end`, `sub_ack(ok=false)`, `sub_close` (including client-side reconnect `10 s` sub timeout!), `cancel`, `detachChild`, or parent disconnect.
   - **Parent lifecycle, `portEpoch` resume barrier & principal-change invalidation:**
     - Parent disconnect: bumps monotonic `portEpoch`, sets **`awaitingResumeEpoch = portEpoch`**, clears old child ID mappings, discards **BOTH `child.pending` (crediting `consumedBytes`) AND `child.downlink`**, suspends forwarding, and posts `{ t: 'port_ctrl', op: 'parentDisconnected' }` → child enters `'reconnecting'` and fails in-flight calls with `DISCONNECTED`.
     - Parent reconnect with **SAME `(tenantId, userId)`**: re-issues `attachChild` for still-mounted iframes; on `childAttached(ok=true)`, posts `{ t: 'port_ctrl', op: 'parentReconnected', epoch: portEpoch, endpoint, services }` → child processes `parentDisconnected` then `parentReconnected` in strict `port2` FIFO order, posts **`{ t: 'port_ctrl', op: 'resumed', epoch }`** FIRST, keeps its `nextId` strictly monotonic across `parentReconnected` (and `port1` never resets `childMaxId`!), flushes queued calls, replays active `sub_open`s (settling failed/timed-out re-subs via `sub_close` before `reconnected`), and fires `reconnected`. Parent clears `awaitingResumeEpoch = null` and resumes forwarding **strictly upon receiving matching `{ t: 'port_ctrl', op: 'resumed', epoch }`** (ignoring stale `epoch < awaitingResumeEpoch`!). If `childAttached(ok=false)`, parent sends `detached` and closes `port1`.
     - Parent **principal change** (`prev.tenantId !== next.tenantId || prev.userId !== next.userId`) OR `sessionRevoked`: parent **permanently detaches/invalidates** the child port (`port_ctrl { op: 'detached' }`, closes `port1`, purges both queues & mappings) so queued/active child ops from User A can NEVER execute under User B!
     - Inbound S→C `ctrl { op: 'detachChild', cid }`: posts `{ t: 'port_ctrl', op: 'detached' }`, closes `port1`, purges all `(cid, *)` ID mappings & queues.

---

## 2. TypeScript Backend Router (`@mrowr/desktop-common-ipc` — `src/router/`)

### Public Router, Auth, Transport-Attachment & View-Tracker Interfaces
```ts
export interface AuthContext {
  readonly origin: string;
  readonly cookies: Readonly<Record<string, string>>;
  readonly helloAuth?: Readonly<Record<string, string>>;
}

export interface PeerMeta {
  readonly origin: string;
  readonly cookies: Readonly<Record<string, string>>;
  readonly endpointOverride?: EndpointId; // set by native shells & MemoryPair; omitted by WS (fresh UUID viewId)
  readonly bypassAuth?: Principal;        // strictly for MemoryPair test bypass
}

export interface TrackedView {
  readonly viewId: string; readonly windowId: string; readonly docId: string;
  readonly viewKind: 'window' | 'tab' | 'dialog';
  readonly state: 'loading' | 'open' | 'disconnected' | 'crashed' | 'closed';
  readonly focused: boolean;
}

export interface ShellViewTracker {
  viewsInWindow(windowId: string): readonly TrackedView[];
  activePrimaryView(): TrackedView | null;
}

export interface SessionFilter { tenantId?: string; userId: string; }
export interface SubscriptionFilter {
  tenantId?: string; userId?: string; service?: ServiceContract; signal?: string; topic?: unknown;
}

export interface RouterControlHooks {
  onReady?(view: { viewId: string; docId: string; connId: string }): void;
  onDeepLinkAck?(viewId: string, seq: number, ok: boolean): void;
}
```
- **Public adapter & shell seams on `Router`** (used cleanly across separate packages `@mrowr/desktop-common-ipc-ws`, `@mrowr/desktop-common-ipc-webview`, and `testing`):
  - `router.attachConnection(transport: Transport, peer: PeerMeta, opts?: { handshakeTimeoutMs?: number }): { close(): void }` — constructs `AuthContext` internally, owns the optional `10 s` handshake timeout, authenticates with the `recentRevocations` fence, and pumps inbound/outbound frames.
  - `router.setViewTracker(tracker: ShellViewTracker): void` — installs `ShellViewTracker` (used by `mountIpc` and `FakeShellViewTracker`).
  - `router.setControlHooks(hooks: RouterControlHooks): () => void`, `router.sendDeepLink(viewId: string, seq: number, route: AppRoute): boolean`, and `router.sendAppState(state: 'active' | 'background' | 'suspended'): void` — public shell control hooks called by `@mrowr/desktop-common-ipc-webview`'s `mountIpc(router, shellHost)`.
- **Out-of-handler emit & reverse calls (`target` first):**
  - `router.emitTo(target, service, signal, topic, payload)` emits typed signals outside an RPC `ctx` (default `tenantId = 'local'` when unset; passing `Target.caller()` out-of-handler matches zero views and fails closed cleanly!). `ctx.emit`, `ctx.emitTo`, and `router.emitTo` pre-validate finite numbers, well-formed strings (no lone surrogates!), `MAX_FRAME_BYTES`, and `MAX_JSON_DEPTH = 64` before enqueuing and reject with `RpcError('PAYLOAD_TOO_LARGE' | 'INVALID_INPUT')` if invalid.
  - `router.callClient` and `router.callClients` accept **`{}` or `undefined`** for `unit`-input client calls (`hostService.saveRequested` / `beforeClose` / `backRequested`), omit `i` on the wire, strictly exclude child iframes, validate client replies against the contract schema (including requiring `arr.length >= 1` for `mode: 'all'`!), and return typed `Promise<Reply>` / `Promise<Array<{ ok: true; endpoint; value } | { ok: false; endpoint; error }>>`.

### Unified Dispatch Pipeline (Calls, Streams, Subscriptions)
- `createRouter` wraps plain `{ userId, tenantId, roles }` objects returned by `authenticate` with `.require()` and passes `SessionInfo = { auth, endpoint }` (child endpoint when `cid` is set) into `canAccess(member, session)`. On `attachChild`, server computes `childAttached.services` as the **intersection** of `allow` with registered services and `canAccess(member, childSessionInfo)` (excluding `clientCalls`).
- **Unified `conn.isClosing()` admission fence:** Every dispatch entry point, `c2s` `Opening -> Streaming` transition, and `c2s` chunk/EOF admission checks `!conn.isClosing()` atomically so `revokeSessions` cuts off new work immediately!
1. **Child allowlist & separate child quota check** (if `cid` set): verify `(service, kind, member)` in `child.allowlist` → else `FORBIDDEN`; enforce child's separate cap bucket (`32` calls / `4` streams / `64` subs / `64` `inFlightAuthorizers` / `8` `detachedExecutions`) → else `RATE_LIMITED`. Protocol violations attributed to `cid` mark `cid` non-admitting, tear down `cid`'s ops, and enqueue S→C `detachChild` onto the strictly reserved parent Tier-2 budget.
2. **Service lookup & version match:** `services.get(s)` + `v === svc.version` → else `NOT_FOUND` / `VERSION_MISMATCH`.
3. **Middleware chain (`serviceMiddleware`):** runs across **calls, streams, and subscriptions** (`meta = { service, member, kind }`), checked against per-connection `detachedExecutions` (`32` top-level / `8` child) & `MAX_ORPHANED_TASKS = 1024` (`RATE_LIMITED`). Enforces `UNAUTHENTICATED` before capabilities or handlers. *(Middleware-window cancels/disconnects/detaches/revocations retire `id` immediately, cancel `ctx`, fence late middleware completion from ever spawning the handler, and hold a detached-execution permit until exit!)*
4. **Capability check:** omitted optional handler (`undefined`) or `svc.canAccess?.(member, sessionInfo) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic validation:** compiled strict codec (linear-time trim, scalar bounds, `int64`, `int53`, `__proto__` check) → `INVALID_INPUT`.
6. **Handler execution:**
   - For `sub_open`: after validation succeeds (with exact canonical `topicKey` in hand!), synchronously verify `!conn.isClosing()`, `activeOps.has(subId)`, child attachment, and `inFlightAuthorizers` cap, admit `PendingSub` into `TopicRegistry` right before awaiting `onSubscribe(topic, ctx)`, and decrement `inFlightAuthorizers` in `finally` when `onSubscribe` completes!
   - Uncaught non-`RpcError` errors route through `onInternalError(err, meta, ctx)` (default strips internal details, logs with UUID ref, returns `INTERNAL`).
   - `c2s` and `s2c` streams follow the exact state machines in [`wire-and-transport.md`](./wire-and-transport.md#3-complete-c2s--s2c-stream-state-machines-ts--rust-11) (including server `s2c` invoking `Promise.resolve().then(() => iterator.return?.()).catch(() => {})` on cancel/disconnect/detach/`maxBytes` abort!).
   - On `detachChild` or server child Tier-2 overflow (`1.25 MiB` per child / `1.5 MiB` aggregate), server marks `cid` non-admitting, enqueues `detachChild { cid }` onto the strictly reserved parent Tier-2 budget, and cancels all pending/active calls, streams, `PendingSub`s, and `ActiveSub`s tagged with `cid`.

### Unified Subscription Lifecycle & Retirement (`TopicRegistry`)
```ts
class TopicRegistry {
  // topicKey = canonical JSON of validated typed [service, signal, topic] (-0 -> 0; int64 decimal string; int53 int token)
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

  // Immediately removes matching PendingSubs, retires their subIds, and enqueues sub_ack(ok=false, FORBIDDEN),
  // drains matching ActiveSubs, enqueues sub_close(FORBIDDEN), closes overflowing connections (or detaches cid on
  // strictly reserved parent Tier-2 budget), and ONLY THEN invokes collected AbortController.abort() callbacks!
  revokeLocal(filter: SubscriptionFilter): void;
}
```
- Public `ctx.revokeSubscriptions(...)`, `router.revokeSubscriptions(...)`, and `router.revokeSessions(...)` mutate `TopicRegistry` synchronously and return `Promise<void>`. **Exact guarantee:** zero newly enqueued `sub_event`s are emitted to revoked subscriptions after the call resolves.

### Target Resolution (`Target.*`)
- `Target` constructors leave `tenantId` **unset (`undefined`)** unless explicitly passed `{ tenantId }`.
  - **Inside handlers (`ctx.emitTo`):** **ALWAYS intersects** with `ctx.auth.tenantId` — if `target.tenantId` is unset it uses `ctx.auth.tenantId`; if explicitly set to a *different* tenant it delivers to nobody (strict tenant boundary).
  - **Out-of-handler (`router.callClient`/`callClients`/`emitTo`):** Unset `tenantId` defaults to `'local'`; passing `Target.caller()` out-of-handler matches zero views and fails closed cleanly.
- `Target.caller()`, `Target.view(userId, viewId, opts?)`, `Target.user(userId, opts?)`, `Target.activePrimary(userId, opts?)` *(falls back to most recently connected top-level view if no `ShellViewTracker` is installed)*, and `Target.window(userId, windowId, opts?)` *(queries `viewTracker` for every top-level view in `windowId`, excluding child iframes `cid != null`; returns `[]` fail-closed if no `ShellViewTracker` is installed; loading/disconnected/crashed views immediately yield `{ ok: false, endpoint, error: RpcError('DISCONNECTED') }`)*. Reverse-call targets (`callClient` / `callClients`) ALWAYS exclude child iframes.

---

## 3. Server & Shell Host Subpath (`@mrowr/desktop-common-ipc/host`)

Kept strictly outside the browser root entrypoint so frontend bundles stay 100% Web-API-only:
- **`MediaRouter` & `MediaOrigin` (ships in M2):** Calls `node:fs/promises` directly. Implements:
  - `registerRoot(rootId, dir)` (monotonic `rootGen`; resolves and **pins `canonicalRoot = await fs.realpath(dir)` AND its `(dev, ino)` identity ONCE at registration**, re-verifying `lstat(canonicalRoot)` matches `(dev, ino)` on open, resolving **`await fs.realpath(candidatePath)`** for intermediate & leaf symlink checks, opening with `O_NOFOLLOW` on POSIX, and verifying `fstat.isFile()` regular file!).
  - `registerFile(grantId, absPath, { ttlMs = 3_600_000 })` (monotonic `grantGen`; opens, verifies `fstat.isFile()`, retains `FileHandle` with **`MAX_FILE_GRANTS = 64` LRU cap** AND **`MAX_ACTIVE_MEDIA_LEASES = 64`** [`503` when full], positioned reads `FileHandle.read(buf, 0, len, pos)`, `Cache-Control: no-store` so eviction takes immediate effect, explicit lease release on stream cancel/close).
  - Canonical `signUrl(target, { contentType, expiresInMs? })` (generation-bound HMAC-SHA256) and RFC 9110 `GET`/`HEAD`/`405` (`Allow: GET, HEAD`)/`416` with full precedence (`If-Range`/malformed/multi-range → `200`; valid unsatisfiable Range → `416`; valid satisfiable Range → `206`, clamped `<= 4 MiB` on native webviews).
- **`DialogResultStore` (ships in M3b):** Reserves a slot keyed by `viewId` and bound to `(tenantId, userId, openerViewId)` BEFORE `launchView` (rolling back if launch fails), enforces a per-opener cap of `32` open/unawaited dialogs, rejects duplicate concurrent `awaitViewClosed` waiters for the same `viewId` with `CONFLICT` (releasing waiter lock on cancel/disconnect), and retains terminal `{ closedBy, result? }` idempotently for the authorized opener for a **single bounded `5 min` TTL** starting on terminal close.
- **`DeepLinkQueue` (ships in M3b):** Keyed by `viewId` (cold-start links before auth attach to primary view on `ready`), max `64` links, single in-flight link per view; retries nacked (`deepLinkAck { seq, ok: false }`) links after `1 s` backoff (or on next `ready`), dropping poison links after `3` total delivery attempts.
- **`HostServiceDeps` & `createHostService(deps)` (ships in M3b):**
  ```ts
  export interface HostServiceDeps {
    reserveViewId(): string; // allocated BEFORE DialogResultStore reservation so no early-close race is possible!
    launchView(viewId: string, req: { route: string; target: 'dialog' | 'window' | 'tab' }, opener: EndpointId): Promise<void>;
    closeView(viewId: string): Promise<void>; // triggered AFTER host.closeView unit reply is enqueued/flushed!
    viewTracker: ShellViewTracker;
    dialogStore: DialogResultStore;
    supportedClientCalls?: readonly ('saveRequested' | 'beforeClose' | 'backRequested')[]; // advertises optional clientCalls in welcome.services.host.members
  }
  ```
  - `openView` reserves `viewId = deps.reserveViewId()` in `dialogStore` BEFORE calling `deps.launchView(viewId, req, ctx.endpoint)` (rolling back slot if `launchView` rejects).
  - `closeView` records `{ closedBy: 'app', result }` in `dialogStore`, returns its unit reply `undefined`, and schedules `deps.closeView(ctx.endpoint.viewId)` **after** the reply frame is enqueued/flushed so the closing dialog's `await host.closeView(...)` resolves cleanly before native window teardown!

---

## 4. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin check (`src/origin.ts`):** `allowedOrigins` must be a non-empty explicit array (throws if empty or contains `'*'`). Rejects missing/unlisted `Origin` with HTTP `403` **before** WS upgrade. Calls `router.attachConnection(transport, peerMeta, { handshakeTimeoutMs: 10_000 })`. Sets `maxPayloadLength` / `maxPayload = MAX_FRAME_BYTES`, RFC 6455 `Ping`/`Pong` (`30 s` interval, `15 s` timeout), and idle `ctrl { op: 'heartbeat' }` (`30 s` interval).
- **Bun (`@mrowr/desktop-common-ipc-ws/bun`):** `createBunWsHandler(router, { allowedOrigins })` returns `{ upgrade(req, server), websocket }`. Sets **`backpressureLimit = 2 * MAX_FRAME_BYTES` (`2 MiB`)** explicitly so a legal max-size frame is never dropped! Handles Bun's `ws.send()` return code (`-1` backpressure → `send()` returns `false` and fires `onDrain` from Bun's `drain(ws)` handler; `0` dropped → immediate close).
- **Node (`@mrowr/desktop-common-ipc-ws/node`):** `mountNodeWsServer(router, { httpServer, path: '/_ipc', allowedOrigins })` creates an internal `noServer: true` `WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })`, attaches to `httpServer.on('upgrade')` for `path` (ignoring unrelated paths), enforces pre-upgrade HTTP `403` before `wss.handleUpgrade(...)`, synthesizes `send(): boolean` + `onDrain` via `ws.bufferedAmount` + `ws.send(frame, cb)`, and enforces liveness via RFC 6455 `Ping`/`Pong`.
- **Dev media server (`@mrowr/desktop-common-ipc-ws/dev`):** `startDevMediaServer(rootDir, { hostname: '127.0.0.1', port: 3001 })` **asserts a loopback bind address** (`127.0.0.1` / `::1` — failing closed on `0.0.0.0`!), serves `@mrowr/desktop-common-ipc/host`'s `MediaRouter`, and returns a `DevMediaServer` (`MediaOrigin` handle `{ origin, signUrl(target, { contentType, expiresInMs? }), registerFile(grantId, absPath, opts?), close() }`).

---

## 5. TS Desktop Shell Attach Seam (`@mrowr/desktop-common-ipc-webview`)

*(Built in M3b ONLY if `>= 1` desktop OS passes the M3a Bun-FFI event-loop & media spike — otherwise native shell delivery ships in Rust M6b without a C ABI!)*

Explicit, single-delegate-compatible ownership split (loading **`native/webview-bridge`** C-ABI cdylib via Bun FFI):
- **Shell runtime owns:** Native window creation/closing, the single OS webview delegate (`WKURLSchemeHandler` for `shell.appOrigin` & `shell.mediaOrigin`, Windows `ICoreWebView2` controller/window), static SPA asset serving on `shell.appOrigin`, OS URL-scheme registration, native file pickers (`shell.dialogs`), application menus, and close-button hooks.
- **`@mrowr/desktop-common-ipc-webview` owns:** `preload.js`, composable per-OS native attach hooks called by the shell runtime (`attachWebView2(webviewPtr, { appOrigin, onConnection, onBootFatal })` + `handleWebView2MediaRequest(argsPtr, mediaRouter)`, and on macOS if M3a passes: `configureWkWebView(configPtr, { appOrigin, onConnection, onBootFatal })` + `tryHandleWkSchemeTaskStart(taskPtr): boolean` + `tryHandleWkSchemeTaskStop(taskPtr)` + `handleWkMediaSchemeTask(taskPtr, mediaRouter)`), and **`mountIpc(router, shellHost)`** calling `router.setViewTracker`, `router.attachConnection`, `router.setControlHooks`, `router.sendDeepLink`, and `router.sendAppState`!
- **Bounded native media streaming across Bun FFI (`200 OK` AND `206`):** `handleWebView2MediaRequest` / `handleWkMediaSchemeTask` verify the signed URL + headers + pinned canonical file/grant via TS `MediaRouter` and pass a bounded streaming handle (streaming `<= 256 KiB`–`1 MiB` chunks directly from the verified `{ path/fd, offset, len, headers }` in `native/webview-bridge` or via bounded C-ABI chunked pull callbacks with explicit buffer ownership & cancellation on `stopURLSchemeTask`/WebView2 `IStream` release — clamping `206` windows to `<= 4 MiB` AND streaming unranged `200 OK` files `> 4 MiB` with zero multi-MB full-file RAM buffering!). Thread-affinity, buffer ownership, and cancellation are proved on BOTH a `> 4 MiB` unranged `200 OK` AND ranged `206` in M3a before fixing the C ABI in M3b.

```ts
export interface ShellHostHooks {
  readonly viewTracker: ShellViewTracker;
  onViewConnected(cb: (view: { viewId: string; windowId: string; docId: string; viewKind: 'window' | 'tab' | 'dialog'; transport: Transport }) => void): () => void;
  onDeepLink(cb: (route: AppRoute) => void): () => void;
  onAppStateChange(cb: (state: 'active' | 'background' | 'suspended') => void): () => void;
  onFirstReady(viewId: string, docId: string): void; // one-time splash reveal per docId
}
```
*(In `backend-authoring-bun.md`'s Stage 3 example, `shell.mountIpc(router)` is a thin 5-line wrapper in `@some-shell/runtime` / `tests/shell-harness-desktop` calling `attachWebView2` / `configureWkWebView` + `mountIpc(router, shellHost)`!)*

---

## 6. Testing Utilities (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })` & `createMemoryTransportFactory(router, opts)`:**
  - `createMemoryPair({ auth?, endpoint? })` returns **`MemoryPair`**: `{ mountServer(router: Router): void; clientTransport(): Transport; close(reason?: string): void; pauseServerTx(): void; resumeServerTx(): void }` (matching `backend-authoring-bun.md:455`'s `pair.mountServer(router)` & `pair.clientTransport()`!). Defaults `endpoint` to `{ viewId: 'test-view-N', docId: 'test-doc-N', windowId: 'test-window-1', frameId: 'main', viewKind: 'window', origin: 'http://memory.test' }` (monotonic `N`), attaches via `router.attachConnection` with `bypassAuth` (no `10 s` handshake timeout), pumps serialized `string | Uint8Array` messages asynchronously, supports configurable pause/resume backpressure (`onDrain`), and registers a FIFO flush hook with `Router`.
  - **`router.flushSignals()`:** Captures each mounted `MemoryPair`'s current outbound FIFO tail sequence at call time and awaits delivery all the way through the mounted client's **synchronous subscription callback dispatch** (retaining any overflow/close failure through the next flush and rejecting loudly if any mounted pair closed/overflowed before delivering — never awaiting Promises returned by user callbacks).
  - **`createMemoryTransportFactory(router, opts)`:** Supports BOTH `{ auth, endpoint? }` (bypass) AND `{ origin, cookies?: Record<string, string> | (() => Record<string, string>), endpoint? }` (mutable getter or static cookies running through `router`'s real `authenticate()` + `recentRevocations` fence!) so tests mutate cookies across `session.reauthenticate()` and reconnects.
- **`FakeShellViewTracker`:** In-memory `ShellViewTracker` test fake supporting open/loading/focused/crashed/closed states for M1 reverse-call tests.
- **`createMockRouter()`:** Real `Router` with `.register(serviceContract, partialStubs)` shorthand (omitted `onSubscribe` allows in mocks; unimplemented calls return `NOT_FOUND`).
- **Injectable test clock option (`clock?`):** `createIpc` and `createRouter` accept an optional internal test clock for deterministic unit tests of `10 s` handshake/resub timeouts and `30 s` / `75 s` heartbeat/Ping-Pong watchdogs without wall-clock sleeps!
