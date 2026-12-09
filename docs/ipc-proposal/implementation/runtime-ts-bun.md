# TypeScript & Bun Runtime Implementation (Primary v0.1)

Implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`. Wire rules are in [`wire-and-transport.md`](./wire-and-transport.md). Contract rules are in [`contracts-and-codegen.md`](./contracts-and-codegen.md).

---

## 1. Packages & Entry Points

| Entry point | Runs in | Contents |
| :--- | :--- | :--- |
| `@mrowr/desktop-common-ipc` | Browsers, webviews, opaque iframes, Bun, Node | `createIpc`, `defineService`, `t`, `ResourceHandle`, `hostService`, `allowService`, `RpcError`, `isRpcError`, `fromReadableStream`, `abortable`, `createRouter`, `createService`, `Target`, `Principal`. **Web APIs only** (`WebSocket`, `MessageChannel`, `AbortController`, `ReadableStream`, `TextEncoder`, `crypto.getRandomValues`) |
| `…/react` | Browsers | `useSyncedResource`, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint` |
| `…/host` | Bun/Node servers & shells | `createMediaRouter`, `MediaOrigin`, `createFileGrants`, `createDialogResultStore`, `createDeepLinkQueue`, `createHostService` (uses `node:fs`, `node:crypto`) |
| `…/testing` | `bun test` | `createMemoryPair`, `createMemoryTransportFactory`, `createMockRouter`, `FakeShellViewTracker`, internal `deriveServiceDesc` |
| `@mrowr/desktop-common-ipc-ws/{bun,node,dev}` | Servers | `createBunWsHandler`, `mountNodeWsServer`, `startDevMediaServer` |
| `@mrowr/desktop-common-ipc-webview` | Desktop shell main process | `ShellHost`, `DesktopShell`, `mountIpc`; `/preload` helpers; reference adapter |

The packages are ESM-only. `zod` is a peer dependency and `react` an optional one. The root, `/react` and `/testing` entry points import internal registries (`WeakMap`s for schema metadata and subscription ownership) from **one shared internal module**, so bundlers never duplicate them. A bundled-subpath test verifies this.

---

## 2. Concurrency Model (TS-Native Invariants)

JS runs one turn at a time, so every invariant is stated as **"no `await` between X and Y"**:
1. **Open:** after waiting for writer capacity, re-check `signal.aborted` and connection state. Then allocate the ID, register it in the pending map and enqueue the frame in the same turn.
2. **Handshake:** after `authenticate()` resolves, check `closed`/timed-out state and the revocation fence, enqueue `welcome` and register the connection in the same turn.
3. **Subscribe:** after validating the topic, check that the connection is open and the count is under `MAX_SUBS`, and insert the pending registry entry in the same turn. Then `await onSubscribe`. On settle, commit only if the entry is still present.
4. **Revoke:** remove matching registry entries and enqueue `sub_ack(ok=false)` / `sub_close` in the same turn. Abort controllers run afterward. The returned promise resolves after that turn.
5. **Identity change (client):** reject mismatched queued calls, settle every subscription, publish the new principal and fire `session.on.change` listeners synchronously, in one turn. Hooks restart before any stale `closed` handlers run.
6. **Every resume after `await`** re-checks `signal.aborted` and connection state before touching shared state.

---

## 3. Client (`createIpc`)

### Public shape
```ts
export interface CreateIpcOptions {
  authProvider?: () => Record<string, string | null | undefined> | Promise<Record<string, string | null | undefined>>;
  fallbackUrl?: string;                       // standalone browser only
  url?: string;                               // explicit remote peer (overrides native)
  transport?: Transport | (() => Transport);  // tests / custom
  mode?: 'iframe'; parentOrigins?: readonly string[];
}
export interface IpcClient {
  use<S extends AnyServiceContract>(service: S): ServiceProxy<S>;
  readonly lifecycle: LifecycleBridge; readonly capabilities: CapabilitiesBridge;
  readonly session: SessionBridge;     readonly endpoint: EndpointBridge;
  attachIframe(el: HTMLIFrameElement, opts: { allow: readonly AllowEntry[] }): () => void;
}
export interface CallOptions { signal?: AbortSignal; timeoutMs?: number } // default timeout: none
export interface Subscription { readonly ready: Promise<void>; readonly closed: Promise<RpcError | undefined>; unsubscribe(): void }
// ServiceProxy<S>:
//   calls:       (input?, opts?: CallOptions) => Promise<z.output<Out>>       (input optional when zero-input)
//   s2c streams: (input, opts?: CallOptions) => AsyncIterable<Uint8Array>     (opens lazily on first next())
//   c2s streams: (input, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, opts?: CallOptions) => Promise<z.output<Out>>
//   on.<signal>(topic, cb: (payload) => void): Subscription
//   handle.<clientCall>(fn: (input, ctx: { signal: AbortSignal }) => Out | Promise<Out>): () => void
```

### Transport resolution (evaluated lazily at first use)
1. **`options.transport`:** use it. A factory enables reconnect and `reauthenticate()`. A single-shot instance makes the client go `closed` when it closes, and `reauthenticate()` rejects `DISCONNECTED` without touching it.
2. **`mode: 'iframe'`:** MessagePort handshake (§4). Never falls back.
3. **`options.url`:** built-in browser `WebSocket`.
4. **Native factory** (`globalThis[Symbol.for('mrowr.ipc.connect')]`): **returns the document's single shared `IpcClient`.** A module-level `WeakMap` keyed by the factory function holds it, as with Electron's one `ipcRenderer` or Tauri's `invoke`. Later `createIpc()` calls that resolve to the same factory get the same instance. Options from the first call win, and a different `authProvider` logs a dev warning. A second `createIpc()` therefore never kills the first. Vite HMR re-running `src/ipc.ts` simply gets the same client back.
5. **`options.fallbackUrl`:** built-in browser `WebSocket` (`ws:` on `http:`, `wss:` on `https:`).
6. **None:** state becomes `closed`, and operations reject `DISCONNECTED`.

`docId` is 128 random bits (hex) from `crypto.getRandomValues()`, never `crypto.randomUUID()`, which is unavailable in opaque iframes and non-secure custom schemes.

### `ipc.use(service)`
- Synchronous and cached per client (`WeakMap<ServiceContract, ServiceProxy>`).
- After `welcome`, a service missing from `welcome.services` makes its operations reject with **`CAPABILITY_UNAVAILABLE`**, and a different version makes them reject with **`VERSION_MISMATCH`**. Unrelated services are unaffected, and the server re-checks both.
- **Calls:** encode with the compiled codec. Local failures reject before anything is sent: `INVALID_INPUT` for bad values, `PAYLOAD_TOO_LARGE` above `MAX_FRAME_BYTES`. Calls queue locally above `MAX_CALLS` (respecting `signal`/`timeoutMs`). `AbortSignal` and timeout send `cancel` and reject at once, while the permit is held until the terminal reply. Replies and domain-error `details` are decoded (`int64` → `bigint`).
- **`s2c` streams:** the returned `AsyncIterable` opens on its first `next()`. Opens queue above `MAX_STREAMS`. Breaking out, aborting or timing out sends `cancel`, and the permit is released on the terminal `stream_end`.
- **`c2s` streams:** slice the producer's output into ≤ 64 KiB chunks within credit and send `stream_end` on EOF. On any reply, abort or producer error, call `Promise.resolve().then(() => it.return?.()).catch(() => {})`, which also catches synchronous throws.
- **Signals (`on.<name>`):**
  - The topic is validated locally (`INVALID_INPUT` → `ready` rejects). The subscription goes into the replay table immediately and `sub_open` is sent once connected.
  - If `welcome` doesn't advertise the service, the subscription settles at once with `CAPABILITY_UNAVAILABLE` and is not replayed.
  - `ready` and `closed` have internal no-op rejection handlers attached, so ignoring them never raises an unhandled rejection.
  - A throwing callback is reported via `reportError` and does not end the subscription.
  - `unsubscribe()` sends `sub_close` (if `sub_open` was sent), removes the entry from the replay table, rejects a pending `ready` with `CANCELLED` and resolves `closed` with `undefined`.
  - Each `Subscription` is registered in the shared internal map (`Subscription → { client, closed: boolean }`) so `/react` hooks can find its owning client.
- **Reverse-call handlers (`handle.<name>`):**
  - Registration is local and always accepted, even when the service isn't advertised: the handler simply never runs.
  - Each handler receives `(input, { signal })`; an inbound `cancel` aborts `signal`, and the client still sends one terminal reply.
  - Modes:
    - `single`: run the sole handler.
    - `stack` (LIFO): run handlers newest-first until one returns `{ handled: true }`; if all decline, reply `{ handled: false }`.
    - `all`: run every handler concurrently (`Promise.all`) and reply with a non-empty array.
  - Zero handlers → `NO_HANDLER`. User code throwing `NO_HANDLER` → `INTERNAL`.

### Helpers
- `fromReadableStream(rs)` returns an explicit `AsyncIterator` (not an `async function*`). `next()` calls `reader.read()`. `return()` calls `reader.cancel()` directly, which unblocks a pending `read()`, then `releaseLock()`.
- `abortable(iter, signal)` races `next()` against `signal`. On abort it calls `it.return?.()` (errors swallowed) and throws `CANCELLED`.

### Bridges
`lifecycle`, `capabilities`, `session` and `endpoint` expose immutable snapshots that work with React 19 `useSyncExternalStore`. All `.on.*` hooks return `() => void`.
- **`lifecycle`:**
  - `state` follows `wire §7`.
  - `ready()` is idempotent per document, resolves on `readyAck`, and is replayed after every reconnect.
  - `on.deepLink`: client side of the deep-link rules in `wire §7`.
  - `on.appStateChange`, `on.stateChange`.
  - `on.reconnected` fires after the replayed `sub_ack`s settle.
- **`capabilities.has(service, member?)`** is `false` before `welcome`, when the service is absent, or when its version differs.
- **`session`:** `ready`, `current`, `reauthenticate()` (`wire §7`), `on.change`, `on.revoked`.
- **`endpoint`:** `current`, `on.change`.

### React (`/react`)
- `useSession(ipc)` subscribes (and so triggers lazy connect) and returns `{ ready, current }`.
- `useLifecycleState(ipc)` returns the current `state`. `useEndpoint(ipc)` returns `EndpointId | null`.
- `useCapability(ipc, service, member?)` returns a `boolean`.

```ts
export function useSyncedResource<T, E extends { rev: number }>(opts: {
  key: string | number;
  load: (signal: AbortSignal) => Promise<{ rev: number; data: T }>;
  subscribe: (onEvent: (ev: E) => void) => Subscription;
  apply: (data: T, ev: E) => T;
}): { data: T | undefined; error: RpcError | null; loading: boolean; refresh(): void };
```
**Revision contract:** `rev` is **contiguous per topic**. Each emitted event is `+1`, and the snapshot's `rev` is the revision of the last event it includes.

`load`, `subscribe` and `apply` live in a ref, so the effect is keyed only on `key`. The hook runs two procedures:
- **`start()`** (mount, `key` change, identity change, `refresh()` on a closed subscription):
  1. Abort any in-flight `load`, unsubscribe the previous subscription, and clear `data` and `error`.
  2. `sub = subscribe(onEvent)`, then `await sub.ready`. If `ready` rejects, set `error` and stop.
  3. Run `reload()`.
- **`reload()`** (after `ready`, on a revision gap, on `lifecycle.on.reconnected` while the subscription is open, on `refresh()` while it is open, and after a buffer overflow):
  1. Buffer incoming events (max 256; overflow schedules another reload).
  2. `await load(signal)`. A stale generation is discarded.
  3. Set `data` and `lastRev`, then drain the buffer.

Each event is then handled the same way:
- `ev.rev <= lastRev` → ignore (already included in the snapshot, or a duplicate).
- `ev.rev === lastRev + 1` → `data = apply(data, ev)`.
- Otherwise (a gap) → `reload()`.

Closure, errors and identity:
- **Server closure** (`sub.closed` resolves with `e`, for example a `FORBIDDEN` revocation): set `error = e`, clear `data` (stale private data must not stay rendered), and never call `load` on the closed subscription. The hook ignores `closed` from a subscription it has already replaced.
- **Error typing:** `error` is always `RpcError | null`. A non-`RpcError` thrown by `load` is wrapped as `INTERNAL`, and an aborted `load` is ignored.
- **Identity:** through the shared subscription map the hook finds the owning client and listens to `session.on.change`. When `(tenantId, userId)` changes, it runs `start()` (subscribe first, then load). An `alice → bob` switch therefore re-renders Bob's data, not a stuck `UNAUTHENTICATED`.
- **Mocks:** hand-rolled `Subscription` mocks without a registered owner skip the identity and reconnect wiring.

---

## 4. Sandboxed Iframes: Parent-Side Proxy (M4, VS Code Webview Pattern)

The server never learns that iframes exist. `ipc.attachIframe` runs a small proxy on the adopted `MessagePort`. The proxy speaks the normal wire protocol to the child and **re-issues each allowed operation through the parent's own `IpcClient`**. The trust boundary does not change: the parent already holds every capability it grants. The server sees the plugin's operations as the parent view's operations (`ctx.endpoint.frameId === 'main'`), so grant a plugin only what the parent view may do. `allowService`, `attachIframe` and child `createIpc({ mode: 'iframe' })` keep their authoring signatures.

| Message | Dir | Shape | Meaning |
| :--- | :--- | :--- | :--- |
| `iframe-hello` | child → parent (`window.postMessage`) | `{ t: 'iframe-hello', proto: 1, nonce }` + transferred port | `nonce`: 128-bit random hex, fixed for the child document |
| `accepted` | parent → child (port) | `{ t: 'port_ctrl', op: 'accepted' }` | Child adopts this port and closes the other candidates |
| `closing` | child → parent (port) | `{ t: 'port_ctrl', op: 'closing' }` | Sent on `pagehide`; parent tears down the grant |
| `detached` | parent → child (port) | `{ t: 'port_ctrl', op: 'detached' }` | Terminal; child goes `closed` |

All other port traffic is ordinary wire frames: strings, plus `Uint8Array` with its `ArrayBuffer` transferred.

**Child (`createIpc({ mode: 'iframe', parentOrigins })`):**
1. Validate each `parentOrigins` entry. Accept an `http:`/`https:` origin where `new URL(o).origin === o`, or a packaged custom-scheme origin matching `/^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(?::[0-9]+)?$/`. Reject `'null'`, `'*'`, paths, queries, fragments and userinfo.
2. Every 250 ms (up to 40 attempts = 10 s), post `iframe-hello` with a **fresh `MessageChannel`** to each `parentOrigin` as the explicit target origin (never `'*'`). Keep the candidate `port2`s.
3. On the first `accepted`, adopt that port, close the others and run the normal client over it (`hello` → `welcome` …). If 10 s pass without acceptance, the state becomes `closed` (`DISCONNECTED`).
4. On `pagehide`, post `closing`. `session.reauthenticate()` rejects `CAPABILITY_UNAVAILABLE`.

**Parent (`ipc.attachIframe(el, { allow })` → cleanup):**
1. Throw unless `el.sandbox` is exactly `allow-scripts`.
2. Accept a hello only if `event.source === el.contentWindow`, `event.origin === 'null'`, the frame is a well-formed `iframe-hello` and `event.ports[0]` is a `MessagePort`.
   - **First nonce:** adopt the port, start the proxy and post `accepted`.
   - **Same nonce** (a retry): close the extra port.
   - **Different nonce** (the iframe navigated or reloaded itself): post `detached` on the old port, close both ports, stop forwarding and stop listening. Re-attaching requires a remount, which the guide's `<iframe key={resolved.href}>` provides. A navigated document can therefore never inherit a grant.

   No `load` listeners or pings are needed: a navigated document never holds the old `port2`, and its new hello carries a new nonce.
3. **Proxy behavior:**
   - **Handshake:** on the child's `hello`, the proxy triggers the parent's lazy connect and awaits the parent `welcome`, then answers locally:
     - `session` is redacted (`{ userId: null, tenantId: null, roles: [] }`).
     - `endpoint` is `{ ...parentEndpoint, frameId: <random>, viewKind: 'iframe', origin: 'null' }`.
     - `services` is every `allow` entry whose pinned `version` equals the parent's advertised version, with members intersected with the parent's advertised members. `clientCalls` are never included.

     If the parent ends in `closed`/`version_mismatch`, the proxy sends `detached`. `ctrl ready` is answered with `readyAck` locally.
   - **Ops:** each `call`/`stream_open`/`sub_open` is checked against the grant (`FORBIDDEN` / `VERSION_MISMATCH`) and against per-child caps of 32 calls, 4 streams and 64 subs (`RATE_LIMITED`). Its payload is decoded with the contract codec (`INVALID_INPUT`) and re-issued on the parent client with a per-op `AbortController`.
     - Results map back to the child's ID as `reply`, `stream_end`, `sub_ack`, `sub_event` or `sub_close`.
     - `s2c` chunks are forwarded within the **child's** `stream_credit`. `c2s` chunks are credited to the child and piped as an `AsyncIterable` into the parent's call.
     - Child `cancel` and `sub_close` abort or unsubscribe the parent-side op, and the terminal-frame rule still applies on the port.
   - **Parent reconnect:** this is invisible to the child. Forwarded in-flight calls fail with retryable `DISCONNECTED`, forwarded subscriptions replay inside the parent client, and new child calls queue in the parent client.
   - **Teardown:** a parent **identity change** or `sessionRevoked` sends `detached`, because the grant was issued under the old principal. So do child `closing`, a child protocol error, an unexpected non-wire object on the port, and the cleanup function. Teardown closes the port, aborts every forwarded op, unsubscribes and removes the window listener.
   - **Never forwarded:** reverse calls, deep links and `appState`.

---

## 5. Router (`createRouter`)

### Public types
```ts
export interface PrincipalInit { readonly userId: string | null; readonly tenantId: string | null; readonly roles: readonly string[] }
export interface AuthInfo extends PrincipalInit {
  /** Throws RpcError('UNAUTHENTICATED') unless both userId and tenantId are non-null. */
  require(): { readonly userId: string; readonly tenantId: string; readonly roles: readonly string[] };
}
export declare const Principal: {
  anonymous(): PrincipalInit;                                        // { userId: null, tenantId: null, roles: [] }
  local(userId?: string, roles?: readonly string[]): PrincipalInit;  // defaults 'local', ['owner']; tenantId: 'local'
  tenant(userId: string, tenantId: string, roles: readonly string[]): PrincipalInit;
};
export interface AuthContext { readonly origin: string; readonly cookies: Readonly<Record<string, string>>; readonly helloAuth?: Readonly<Record<string, string>> }
export interface PeerMeta {
  readonly origin: string; readonly cookies: Readonly<Record<string, string>>;
  readonly endpoint?: Omit<EndpointId, 'frameId'>; // host-assigned (shells, MemoryPair); WS gets a fresh UUID viewId
  readonly bypassAuth?: PrincipalInit;              // MemoryPair only
}
export interface SessionInfo { readonly auth: AuthInfo; readonly endpoint: EndpointId }
export interface OpMeta { readonly service: string; readonly member: string; readonly kind: 'call' | 'stream' | 'subscribe' }
export type Middleware = (meta: OpMeta, ctx: Ctx<AnyServiceContract>, next: () => Promise<unknown>) => Promise<unknown>;

export interface Ctx<S extends AnyServiceContract> {
  readonly auth: AuthInfo; readonly endpoint: EndpointId; readonly signal: AbortSignal;
  emit<N extends SignalName<S>>(signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>): Promise<void>;
  emitTo<N extends SignalName<S>>(target: Target, signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>): Promise<void>;
  revokeSubscriptions<N extends SignalName<S>>(signal: N, topic: TopicIn<S, N>, who?: { userId?: string }): Promise<void>; // tenant = ctx.auth.tenantId
}

export interface RouterOptions {
  authenticate(ctx: AuthContext): PrincipalInit | null | Promise<PrincipalInit | null>; // null → welcome(ok=false, UNAUTHENTICATED)
  onInternalError?(err: unknown, meta: OpMeta, ctx: Ctx<AnyServiceContract>): RpcError;  // default: log + INTERNAL with ref
  serviceMiddleware?: readonly Middleware[];
}

export type SubscriptionFilter<S extends AnyServiceContract, N extends SignalName<S>> =
  { tenantId?: string; userId?: string } &
  ({ service?: undefined } | { service: S; signal?: undefined } | { service: S; signal: N; topic?: TopicIn<S, N> });

export interface Router {
  register(service: RegisteredService): this; // duplicate service name throws
  attachConnection(transport: Transport, peer: PeerMeta, opts?: { handshakeTimeoutMs?: number }): { readonly connId: string; close(reason?: string): void };
  emitTo<S extends AnyServiceContract, N extends SignalName<S>>(target: Target, service: S, signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>): Promise<void>;
  callClient<S extends AnyServiceContract, M extends ClientCallName<S>>(target: Target, service: S, member: M, input?: ClientCallIn<S, M>, opts?: CallOptions): Promise<ClientCallReply<S, M>>;
  callClients<S extends AnyServiceContract, M extends ClientCallName<S>>(target: Target, service: S, member: M, input?: ClientCallIn<S, M>, opts?: CallOptions):
    Promise<Array<{ ok: true; endpoint: EndpointId; value: ClientCallReply<S, M> } | { ok: false; endpoint: EndpointId; error: RpcError }>>;
  revokeSubscriptions<S extends AnyServiceContract, N extends SignalName<S>>(filter: SubscriptionFilter<S, N>): Promise<void>;
  revokeSessions(filter: { userId: string; tenantId?: string }, reason: string): Promise<void>;
  flushSignals(): Promise<void>; // see §9
  // shell seams (used by mountIpc; shipped in M1, exercised by shells in M3b)
  setViewTracker(tracker: ShellViewTracker): void;
  setControlHooks(hooks: RouterControlHooks): () => void;
  sendDeepLink(connId: string, seq: number, route: AppRoute): boolean;
  sendAppState(state: 'active' | 'background' | 'suspended'): void;
}
export interface RouterControlHooks {
  onReady?(view: { viewId: string; docId: string; connId: string; principal: PrincipalInit }): void;
  onDeepLinkAck?(viewId: string, connId: string, seq: number): void;
}
export interface TrackedView {
  readonly viewId: string; readonly windowId: string; readonly docId: string;
  readonly viewKind: 'window' | 'tab' | 'dialog'; readonly origin: string;
  readonly owner: { readonly tenantId: string | null; readonly userId: string };
  readonly state: 'loading' | 'open' | 'disconnected' | 'crashed' | 'closed';
}
export interface ShellViewTracker {
  view(viewId: string): TrackedView | null;
  viewsInWindow(windowId: string): readonly TrackedView[];
  activePrimaryView(tenantId: string | null, userId: string): TrackedView | null;
}
```
- `createRouter` wraps the `PrincipalInit` returned by `authenticate` into an `AuthInfo` (adding `require()`). The `MemoryPair` `bypassAuth` principal is wrapped the same way.
- The router **always** answers `ctrl ready` with `readyAck`, then calls `onReady` if hooks are installed.
- `callClient`/`callClients` accept `{}` or `undefined` for unit-input client calls (`saveRequested`, `beforeClose`, `backRequested`) and omit `i` on the wire. They validate each client reply with the contract codec; a `mode: 'all'` reply must be a non-empty array. The default `timeoutMs` is none, and a disconnect settles the call with `DISCONNECTED`.
- `revokeSubscriptions` takes the object form because outside a handler there is no bound service. Its fields carry the same information as the in-handler `ctx.revokeSubscriptions(signal, topic, { userId })` and run through the same `TopicKey` canonicalizer. An invalid topic rejects with `INVALID_INPUT`.

### Dispatch pipeline (calls, streams, subscriptions)
1. **Lookup:**
   - Unregistered service, or unknown member → `CAPABILITY_UNAVAILABLE`.
   - `v !== svc.version` → `VERSION_MISMATCH`.
   - The dispatcher never emits `NOT_FOUND`, which stays a domain code for handlers.
2. **Caps:** over `MAX_CALLS`/`MAX_STREAMS`/`MAX_SUBS` → `RATE_LIMITED`. A conforming client never triggers this.
3. **`serviceMiddleware`** runs across all three kinds and owns `UNAUTHENTICATED`.
4. **Capability:** an omitted optional handler, or `canAccess(member, sessionInfo) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic codec** → `INVALID_INPUT`.
6. **Handler:**
   - Calls return the output.
   - `s2c` handlers return an `AsyncIterable<Uint8Array>`.
   - `c2s` handlers receive `(input, chunks, ctx)`.
   - Subscriptions run `onSubscribe(topic, ctx) → boolean`.

   Lifecycles follow `wire §6`.
7. **Error mapping:**
   - **Standard code** (`StandardErrorCode`): `details`, if present, must be a valid `t.json()` object, and the error is sent as-is.
   - **Domain code** (declared in `svc.errors`): `details` are validated against the declared schema and **encoded with the service's pre-compiled error codec** (`bigint` → decimal string; unit errors omit `details`).
   - **Anything else** goes through `onInternalError(err, meta, ctx)`: a non-`RpcError` throw, an undeclared code, or `details` that fail their schema. The returned `RpcError` is sent.

### `TopicRegistry`
Entries are keyed by `JSON.stringify([tenantId, service, signal, topicKey])`, and each holds its pending and active subscriptions (`connId`, `subId`, `userId`). Emit walks the matching key and filters by `Target`. Revocation and pending commits follow the invariants in §2. `emit`/`emitTo` validate and encode the payload once per call: an invalid payload rejects `INVALID_INPUT`, and an oversize one rejects `PAYLOAD_TOO_LARGE`, before anything is enqueued.

### `Target`
- **Constructors:** `Target.caller()`, `Target.user(userId, opts?)`, `Target.view(userId, viewId, opts?)`, `Target.activePrimary(userId, opts?)` and `Target.window(userId, windowId, opts?)`, where `opts` is `{ tenantId?: string }`.
- **Inside handlers** (`ctx.emitTo`), the target is always intersected with `ctx.auth.tenantId`. An explicit different tenant matches nobody.
- **Outside handlers** (`router.emitTo`, `callClient`, `callClients`), an omitted `tenantId` defaults to `'local'` for single-tenant desktops. In development (`NODE_ENV !== 'production'`) the router warns once if that default is used while any connected principal has a non-`'local'` tenant. Multi-tenant SaaS passes `{ tenantId }`. `Target.caller()` outside a handler matches nothing.
- **`activePrimary`** uses the view tracker if one is installed, otherwise the most recently connected view of `(tenantId, userId)`.
- **`window`** returns every tracked top-level view in the window except `closed` ones, filtered to the owner. A view without a live connection yields `{ ok: false, endpoint, error: DISCONNECTED }`, with `endpoint` synthesized from `TrackedView`. With no tracker installed the result is `[]`.
- **Reverse calls** go to top-level connections only. Iframes have no server connection.

---

## 6. Host Subpath (`@mrowr/desktop-common-ipc/host`)

### Media (M2)
```ts
export type MediaTarget = { root: string; path: string } | { grant: string };
export type MediaContentType = 'video/mp4' | 'video/webm' | 'video/quicktime' | 'audio/mpeg' | 'audio/ogg' | 'audio/wav'
  | 'audio/mp4' | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'application/pdf' | 'text/plain';
export interface MediaOrigin {
  readonly origin: string;
  registerRoot(rootId: string, dir: string): void;                                     // synchronous (realpathSync + statSync)
  registerFile(grantId: string, absPath: string, opts?: { ttlMs?: number }): void;     // synchronous; default ttl 1 h; max 1024 grants (oldest evicted)
  signUrl(target: MediaTarget, opts: { contentType: MediaContentType; expiresInMs?: number }): string; // default 1 h
}
export interface MediaRouter extends MediaOrigin { handle(req: Request): Promise<Response> }
export function createMediaRouter(opts: { origin: string }): MediaRouter;
```
Per request:
1. Verify the HMAC, expiry and generation.
2. **Resolve the path:**
   - Grants already hold a realpath captured at registration.
   - Root URLs: decode path segments (reject `\0`), then `real = await fs.realpath(join(rootReal, path))`.
3. **Check containment:** reject when `rel = relative(rootReal, real)` is empty, starts with `..`, or is absolute. On `win32`, both sides are first stripped of a `\\?\` prefix and lower-cased.
4. Check that `fs.stat(real)` reports `isFile()`.
5. Open with `fs.open(real, 'r')` and stream ≤ 256 KiB positioned reads (`handle.read(buf, 0, n, pos)`) into a `ReadableStream`. The stream's `cancel()` and completion close the handle.

HTTP semantics are in `wire §8`.

**Threat model:** roots are **trusted workspace directories**. A local process able to rename directories inside a root during the realpath → open window already has the user's file access. No FD caches, lease pools, `(dev, ino)` pinning or `O_NONBLOCK` opens are needed: `stat().isFile()` rejects FIFOs and devices before `open`.

### File grants (M2; used by shells for picked & dropped files)
```ts
export interface FileGrants {
  mint(paths: readonly string[], owner: { tenantId: string | null; userId: string }): ResourceHandle[]; // random 128-bit opaque handles, ttl 1 h
  resolve(handle: ResourceHandle, owner: { tenantId: string | null; userId: string }): string | null;  // null if unknown, expired, or foreign owner
}
export function createFileGrants(opts?: { ttlMs?: number; max?: number }): FileGrants; // max default 1024
```
**Provenance:** handles for native pickers (`shell.dialogs.pickFiles`) and OS drops (`filesDropped`) are minted by **one** shell-owned `FileGrants`. The app's storage driver gets `shell.dialogs`, which exposes `resolve`, and resolves `files.readText({ handle })` and `getResourceUrl({ handle })` through it. For media URLs it calls `shell.mediaOrigin.registerFile(handle, path)` and `signUrl({ grant: handle }, …)`.

### Dialogs, deep links & `hostService` (M3b)
```ts
export interface DialogResultStore {
  reserve(viewId: string, owner: { tenantId: string | null; userId: string; openerViewId: string }): void; // RATE_LIMITED above 32 open dialogs per opener
  release(viewId: string): void;                                                     // launch rollback
  complete(viewId: string, r: { closedBy: 'app' | 'dismissed' | 'crashed'; result?: JsonValue }): void; // first completion wins
  wait(viewId: string, requester: { tenantId: string | null; userId: string; viewId: string }, signal: AbortSignal):
    Promise<{ closedBy: 'app' | 'dismissed' | 'crashed'; result?: JsonValue }>;       // NOT_FOUND if unknown or not the opener
}
export interface DeepLinkQueue {
  push(route: AppRoute): void;                       // to the primary view, or held until the first `ready`
  onReady(viewId: string, connId: string): void;     // (re)send unacked links for the view on this connection
  ack(viewId: string, connId: string, seq: number): void;
  forgetView(viewId: string): void;
}
export interface HostServiceDeps {
  reserveViewId(): string;                           // allocated before the dialog slot, so an instant close is never lost
  launchView(viewId: string, req: { route: string; target: 'dialog' | 'window' | 'tab' }, opener: EndpointId): Promise<void>;
  closeView(viewId: string): Promise<void>;
  dialogs: DialogResultStore;
  filesDropped?: boolean;
  supportedClientCalls?: readonly ('saveRequested' | 'beforeClose' | 'backRequested')[];
}
export function createHostService(deps: HostServiceDeps): RegisteredService;
```
- **`DialogResultStore` slots exist only for `target: 'dialog'`.** Windows and tabs never count against the 32-dialog budget. `awaitViewClosed` on a non-dialog returns `NOT_FOUND`. Results are kept for **5 min** after completion and can be read idempotently by the opener. Any number of concurrent waiters receive the same result.
- **`openView`:**
  1. `viewId = reserveViewId()`.
  2. For dialogs, `reserve` a slot.
  3. `await launchView(...)`. If it rejects, `release` the slot and rethrow.
  4. Return `{ viewId }`.
- **`closeView({ result })`** (Electron `event.reply` + `win.close()`): record `complete(viewId, { closedBy: 'app', result })` if a slot exists, schedule `setTimeout(() => deps.closeView(viewId))`, and return. The reply is enqueued when the handler's promise resolves, before that macrotask runs. Even if teardown wins the race, nothing is lost: the opener reads the result from the store, and a dialog page that is already gone never observes its own `DISCONNECTED`. No transport delivery hook is needed.
- **`awaitViewClosed`** → `dialogs.wait(viewId, requester, ctx.signal)`.
- **Advertising:** `canAccess` advertises only members enabled by `deps`. `filesDropped` is advertised when `deps.filesDropped` is set, and client calls when listed in `supportedClientCalls`. `onSubscribe.filesDropped` allows top-level views of the owner.

---

## 7. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin (`origin.ts`):** `allowedOrigins` must be a non-empty list of explicit origins: empty or `'*'` throws at startup. A missing or unlisted `Origin` gets HTTP `403` **before** upgrade. Cookies are parsed into `AuthContext.cookies`. Every connection goes through `router.attachConnection(transport, peer, { handshakeTimeoutMs: 10_000 })`.
- **Bun (`/bun`):**
  ```ts
  export function createBunWsHandler(router: Router, opts: { allowedOrigins: readonly string[] }): {
    /** Returns undefined when Bun upgraded the request (Bun's contract for `fetch`), or a 400/403 Response. */
    upgrade(req: Request, server: Server): Response | undefined;
    websocket: WebSocketHandler<IpcSocketData>; // maxPayloadLength 1 MiB, backpressureLimit 2 MiB, idleTimeout 120, sendPings true
  };
  ```
  Bun allows **one** `websocket` handler per `Bun.serve`. Apps with other WebSocket endpoints tag their own upgrades with a different `data.kind` and delegate. The IPC handler ignores sockets whose `data.kind !== 'mrowr-ipc'`.
- **Node (`/node`):** `mountNodeWsServer(router, { httpServer, path = '/_ipc', allowedOrigins }): { close(): Promise<void> }` uses `new WebSocketServer({ noServer: true, maxPayload: 1 MiB })` on `httpServer.on('upgrade')`. It handles only `path`, rejects with `403` before `handleUpgrade`, and runs the `ws` ping/pong heartbeat.
- **Dev media (`/dev`):** `startDevMediaServer(rootDir, { hostname = '127.0.0.1', port = 3001 }): DevMediaServer` (`MediaOrigin & { close(): Promise<void> }`) is **synchronous**:
  1. Assert a loopback hostname (`127.0.0.1`, `::1`, `localhost`); anything else throws.
  2. `registerRoot('workspace', rootDir)` with `realpathSync`, so the root is pinned before any socket exists.
  3. Bind `MediaRouter.handle` via `Bun.serve` (synchronous) or `node:http` `listen`.

---

## 8. Desktop Shell Seam (`@mrowr/desktop-common-ipc-webview`, M3b)

Pure TypeScript. It has no `bun:ffi`, no C ABI and no native buffers. A shell runtime (Electron, or the Bun-hosted runtime chosen in M3a) implements `ShellHost` once, usually in ~100–200 lines on top of its own primitives.

```ts
export interface ShellView { readonly viewId: string; readonly windowId: string; readonly docId: string; readonly origin: string; readonly viewKind: 'window' | 'tab' | 'dialog' }
export interface ShellHost {
  readonly appOrigin: string;
  readonly viewTracker: ShellViewTracker;
  onConnection(cb: (c: { view: ShellView; transport: Transport }) => void): () => void; // one per document connection
  onViewClosed(cb: (viewId: string, reason: 'app' | 'dismissed' | 'crashed') => void): () => void;
  onDeepLink(cb: (route: AppRoute) => void): () => void;
  onAppStateChange(cb: (state: 'active' | 'background' | 'suspended') => void): () => void;
  onFilesDropped?(cb: (viewId: string, paths: readonly string[]) => void): () => void;
  revealView(viewId: string, docId: string): void; // first ready per document: show window / hide splash / stop honoring bootFatal
}
export function mountIpc(router: Router, host: ShellHost, opts: { dialogs: DialogResultStore; deepLinks?: DeepLinkQueue; fileGrants?: FileGrants }): () => void;

/** The guide-facing shell object (`@some-shell/runtime` in backend-authoring-bun.md §5 is any wrapper exposing this). */
export interface DesktopShell {
  readonly appOrigin: string;
  readonly mediaOrigin: MediaOrigin;            // served through the runtime's protocol handler → MediaRouter.handle
  readonly dialogs: ShellDialogs;               // native pickers + FileGrants.resolve
  readonly paths: { appData(name: string): string };
  readonly logger: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void; info(obj: object, msg: string): void };
  createHostService(): RegisteredService;      // createHostService(deps) pre-wired to this shell
  mountIpc(router: Router): () => void;         // mountIpc(router, host, { dialogs, deepLinks, fileGrants })
  onCloseRequested(cb: (windowId: string) => Promise<{ allow: boolean; reasons: readonly string[] }>): void;
  onMenuSave(cb: () => unknown): void;
  start(): void;
}
export interface ShellDialogs {
  pickFiles(opts: { accept?: readonly string[]; multiple: boolean }, owner: { tenantId: string | null; userId: string }): Promise<{ cancelled: boolean; handles: ResourceHandle[] }>;
  resolve(handle: ResourceHandle, owner: { tenantId: string | null; userId: string }): string | null;
}
```
**`mountIpc` wiring:**
- `setViewTracker(host.viewTracker)`.
- `onConnection` → `router.attachConnection(transport, { origin: view.origin, cookies: {}, endpoint: view }, { handshakeTimeoutMs: 10_000 })`.
- Control hooks:
  - `onReady` calls `host.revealView` (idempotent per `docId`; this is the native `bootFatal` disarm) and `deepLinks.onReady`.
  - `onDeepLinkAck` calls `deepLinks.ack`.
- Host events:
  - `onDeepLink` → `deepLinks.push`.
  - `onAppStateChange` → `router.sendAppState`.
  - `onViewClosed` → `dialogs.complete(viewId, { closedBy: reason })` (first completion wins) and `deepLinks.forgetView`.
  - `onFilesDropped` → `fileGrants.mint(paths, owner of viewId)`, then `router.emitTo(Target.view(owner.userId, viewId, { tenantId: owner.tenantId }), hostService, 'filesDropped', {}, { handles })`.

**Preload (`/preload`):** `installPreload({ openChannel, reportBootFatal, binary: 'native' | 'fetch' })` implements the shell-channel requirements of `wire §8`:
- Only on the top-level frame of `appOrigin`, it registers `connect()`, which opens one logical connection.
- It forwards `window.onerror`/`unhandledrejection` to `reportBootFatal`. The host ignores these after `revealView`, so the preload never parses wire frames.
- It carries binary frames natively or through the one-shot `fetch()` path, preserving FIFO.

Each reference adapter ships its runtime-specific `openChannel` (Electron: one `MessageChannelMain` per connection via `contextBridge`).

**Reference adapter:** `@mrowr/desktop-common-ipc-webview/<runtime>` for the runtime selected in M3a. It exports a `createDesktopShell({ appId, urlScheme })` satisfying `DesktopShell`, which is what `tests/shell-harness` and the guide-snippet stub of `@some-shell/runtime` use.

---

## 9. Testing (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })`** → `MemoryPair { mountServer(router): void; readonly clientTransport: Transport; close(reason?): void; pauseServerTx(): void; resumeServerTx(): void }`.
  - `clientTransport` is a **single-shot** `Transport`, so `reauthenticate()` on it rejects `DISCONNECTED`.
  - The default `endpoint` is `{ viewId: 'test-view-N', docId: 'test-doc-N', windowId: 'test-window-1', frameId: 'main', viewKind: 'window', origin: 'http://memory.test' }`.
  - It attaches with `bypassAuth` (wrapped into `AuthInfo`) and no handshake timeout, and delivers frames asynchronously in FIFO order.
- **`router.flushSignals(): Promise<void>`** resolves once every frame enqueued **before the call** on `MemoryPair`-attached connections has been delivered and the client's synchronous subscription callbacks have run. Promises returned by callbacks are not awaited. For other transports it resolves once those frames are handed to `transport.send()`. It rejects if a pair closed before delivering.
- **`createMemoryTransportFactory(router, opts)`** returns a `() => Transport` for `createIpc({ transport })`. It supports `{ auth, endpoint? }` (bypass) or `{ origin, cookies?: Record<string, string> | (() => Record<string, string>), endpoint? }`, which runs the real `authenticate()` and revocation fence. Tests can change cookies across `reauthenticate()`, reconnects and `revokeSessions`.
- **`createMockRouter()`** is a real `Router` plus `.register(contract, partialStubs)`. Omitted `onSubscribe` allows the subscription. Unregistered services and unimplemented members reply `CAPABILITY_UNAVAILABLE`.
- **`FakeShellViewTracker`** is an in-memory `ShellViewTracker` with all five view states.
- **`deriveServiceDesc(service)`** (internal) produces the canonical contract IR used by M0 vectors.
- **Test clock:** `createIpc` and `createRouter` accept an internal `clock` option, so timeouts, backoff and heartbeat run without wall-clock sleeps.
