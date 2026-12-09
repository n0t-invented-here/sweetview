# TypeScript & Bun Runtime Implementation (Primary v0.1)

Implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`. Wire rules are in [`wire-and-transport.md`](./wire-and-transport.md). Contract rules are in [`contracts-and-codegen.md`](./contracts-and-codegen.md).

---

## 1. Packages & Entry Points

| Entry point | Runs in | Contents |
| :--- | :--- | :--- |
| `@mrowr/desktop-common-ipc` | Browsers, webviews, opaque iframes, Bun, Node | `createIpc`, `defineService`, `t`, `ResourceHandle`, `hostService`, `allowService`, `RpcError`, `isRpcError`, `fromReadableStream`, `abortable`, `createRouter`, `createService`, `Target`, `Principal`. **Web APIs only** (`WebSocket`, `MessageChannel`, `AbortController`, `ReadableStream`, `TextEncoder`, `crypto.getRandomValues`). Its `.d.ts` references no DOM-only types (see `IframeLike`, §3), so Bun backends type-check it without the DOM lib |
| `…/react` | Browsers | `useSyncedResource`, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint` |
| `…/host` | Bun/Node servers & shells | `createMediaRouter`, `MediaOrigin`, `createFileGrants`, `createDialogResultStore`, `createDeepLinkQueue`, `createHostService` (uses `node:fs`, `node:crypto`) |
| `…/testing` | `bun test` | `createMemoryPair`, `createMemoryTransportFactory`, `createMockRouter`, `FakeShellViewTracker`, internal `deriveServiceDesc` |
| `@mrowr/desktop-common-ipc-ws/{bun,node,dev}` | Servers | `createBunWsHandler`, `mountNodeWsServer`, `startDevMediaServer` |
| `@mrowr/desktop-common-ipc-webview` | Desktop shell main process | `ShellHost`, `DesktopShell`, `mountIpc`; `/preload` helpers; reference adapter |

The packages are ESM-only. `zod` (`^4.1`) is a peer dependency and `react` an optional one. The root, `/react` and `/testing` entry points import internal registries (`WeakMap`s for schema metadata and subscription ownership) from **one shared internal module**, so bundlers never duplicate them. A bundled-subpath test verifies this.

---

## 2. Concurrency Model (TS-Native Invariants)

JS runs one turn at a time, so every invariant is stated as **"no `await` between X and Y"**:
1. **Open (client) and chunk pump:** after waiting for writer capacity (wire §5), re-check `signal.aborted` and connection state. Then allocate the ID, register it in the pending map and enqueue the frame in the same turn.
2. **Handshake:** after `authenticate()` resolves, check `closed`/timed-out state and the revocation fence, enqueue `welcome` and register the connection in the same turn.
3. **Subscribe:** after validating the topic, check that the connection is open and `activeEntries + inFlightSubscribes < MAX_SUBS`, insert the pending registry entry and increment `inFlightSubscribes` in the same turn. Then `await onSubscribe` (decrementing in `finally`). On settle, commit only if the entry is still present.
4. **Revoke:** remove matching registry entries and enqueue `sub_ack(ok=false)` / `sub_close` in the same turn. Abort controllers run afterward. The returned promise resolves after that turn.
5. **Identity change (client):** reject every queued call and stream, settle every subscription, publish the new principal and fire `session.on.change` listeners synchronously, in one turn. `sessionRevoked` does the same with `current = null` and also clears the continuity baseline. Hooks restart before any stale `closed` handlers run.
6. **Every resume after `await`** re-checks `signal.aborted` and connection state before touching shared state.

---

## 3. Client (`createIpc`)

### Public shape
```ts
interface CommonIpcOptions {
  authProvider?: () => Record<string, string | null | undefined> | Promise<Record<string, string | null | undefined>>;
}
export type CreateIpcOptions =
  | (CommonIpcOptions & {
      mode?: undefined;
      fallbackUrl?: string;                       // standalone browser only
      url?: string;                               // explicit remote peer (overrides native)
      transport?: Transport | (() => Transport);  // tests / custom
    })
  | { mode: 'iframe'; parentOrigins: readonly string[] }; // sandboxed plugin child (§4); parentOrigins required
export declare function createIpc(options?: CreateIpcOptions): IpcClient;

/** Structural subset of HTMLIFrameElement, so the root .d.ts needs no DOM lib. A real <iframe> element satisfies it. */
export interface IframeLike { readonly contentWindow: unknown; getAttribute(name: 'sandbox'): string | null }
export type IframeDetachReason = 'navigated' | 'closing' | 'identityChanged' | 'revoked' | 'parentClosed' | 'protocolError';

export interface IpcClient {
  use<S extends AnyServiceContract>(service: S): ServiceProxy<S>;
  readonly lifecycle: LifecycleBridge; readonly capabilities: CapabilitiesBridge;
  readonly session: SessionBridge;     readonly endpoint: EndpointBridge;
  attachIframe(el: IframeLike, opts: { allow: readonly AllowEntry[]; onDetached?(reason: IframeDetachReason): void }): () => void;
  close(): void; // wire §7: final; rejects pending work with DISCONNECTED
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

### Transport resolution (synchronous in `createIpc()`; the transport opens lazily)
`createIpc()` only reads its options and checks for the native global, then returns. Nothing connects until first use (wire §7).
1. **`options.transport`:** use it. A factory enables reconnect and `reauthenticate()`. A single-shot instance makes the client go `closed` when it closes, and `reauthenticate()` rejects `DISCONNECTED` without touching it.
2. **`mode: 'iframe'`:** MessagePort handshake (§4). Never falls back.
3. **`options.url`:** built-in browser `WebSocket`.
4. **Native factory** (`globalThis.__mrowrIpcConnect`, installed by the preload before page scripts run): each client calls it per connect attempt and gets its **own independent connection** (wire §8), as each Electron `MessageChannelMain` is independent. There is no shared singleton and no "first options win" rule: a second `createIpc()` is simply a second connection. Code that recreates its client (for example Vite HMR re-running `src/ipc.ts`) disposes the old one with `import.meta.hot?.dispose(() => ipc.close())`.
5. **`options.fallbackUrl`:** built-in browser `WebSocket` (`ws:` on `http:`, `wss:` on `https:`).
6. **None:** state becomes `closed`, and operations reject `DISCONNECTED`.

`docId` is 128 random bits (hex) from `crypto.getRandomValues()`, never `crypto.randomUUID()`, which is unavailable in opaque iframes and non-secure custom schemes. On shells and `MemoryPair` the host-assigned `docId` is authoritative (wire §2), and `endpoint.current.docId` always reports the one from `welcome.endpoint`.

### `ipc.use(service)`
- Synchronous and cached per client (`WeakMap<ServiceContract, ServiceProxy>`).
- After `welcome`, a service missing from `welcome.services` makes its operations reject with **`CAPABILITY_UNAVAILABLE`**, and a different version makes them reject with **`VERSION_MISMATCH`**. Unrelated services are unaffected, and the server re-checks both.
- **Calls:** encode with the contract codec. Local failures reject before anything is sent: `INVALID_INPUT` for bad values, `PAYLOAD_TOO_LARGE` above `MAX_FRAME_BYTES`. Calls queue locally above `MAX_CALLS` (respecting `signal`/`timeoutMs`). `AbortSignal` and timeout send `cancel` and reject at once, while the permit is held until the terminal reply. Replies and domain-error `details` are decoded (`int64` → `bigint`).
- **`s2c` streams:** the returned `AsyncIterable` opens on its first `next()`, announcing the client's window in `stream_open.win`. Opens queue above `MAX_STREAMS`. Breaking out, aborting or timing out sends `cancel`. The permit is released on the terminal `stream_end`, or on `reply(ok=false)` for a failed open.
- **`c2s` streams:** wait for the server's first `stream_credit` (even for a 0-byte producer), then slice the producer's output into ≤ 64 KiB chunks within credit and send `stream_end` on EOF. On any reply, abort or producer error, call `Promise.resolve().then(() => it.return?.()).catch(() => {})`, which also catches synchronous throws.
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
```ts
export function fromReadableStream<T>(rs: ReadableStream<T>): AsyncIterableIterator<T>;
export function abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterableIterator<T>;
```
- `fromReadableStream` returns an explicit iterator object (not an `async function*`) whose `[Symbol.asyncIterator]()` returns itself, so `fromReadableStream(file.stream())` is directly a `c2s` producer. `next()` calls `reader.read()`. `return()` calls `reader.cancel()` directly, which unblocks a pending `read()`, then `releaseLock()`.
- `abortable` races `next()` against `signal`. On abort it calls `it.return?.()` (errors swallowed) and throws `CANCELLED`.

### Bridges
`lifecycle`, `capabilities`, `session` and `endpoint` expose immutable snapshots that work with React 19 `useSyncExternalStore`. All `.on.*` hooks return `() => void`.
- **`lifecycle`:**
  - `state` follows `wire §7`.
  - `ready()` is idempotent per document, resolves on `readyAck`, and is replayed after every reconnect.
  - `on.deepLink`: client side of the deep-link rules in `wire §7` (held until the first listener, deduplicated by `seq`, acked when every listener resolves).
  - `on.appStateChange`, `on.stateChange`.
  - `on.reconnected` fires after the replayed `sub_ack`s settle. In an iframe child it fires on the parent's `port_ctrl reconnected` (§4).
- **`capabilities.has(service, member?)`** is `false` before `welcome`, when the service is absent, or when its version differs.
- **`session`:** `ready`, `current`, `reauthenticate()` (`wire §7`), `on.change` (fires whenever the published principal changes: identity, roles-only, or `sessionRevoked` → `null`), `on.revoked`.
- **`endpoint`:** `current`, `on.change`.

### React (`/react`)
Every hook subscribes through the bridges and **triggers lazy connect on mount**, so the four state hooks behave alike.
- `useSession(ipc)` returns `{ ready, current }`.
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
  1. Abort any in-flight `load`, unsubscribe the previous subscription, clear `data` and `error`, and record the identity `(tenantId, userId)` it starts under.
  2. **Turn buffering on, then** `sub = subscribe(onEvent)`, so events that arrive before `ready` are kept. `await sub.ready`. If `ready` rejects, set `error` and stop.
  3. Run `reload()`.
- **`reload()`** (after `ready`, on a revision gap, on `lifecycle.on.reconnected` while the subscription is open, on `refresh()` while it is open, and after a buffer overflow):
  1. Buffer incoming events (already on when called from `start()`; max 256; overflow schedules another reload).
  2. `await load(signal)`. A stale generation is discarded.
  3. Set `data` and `lastRev`, drain the buffer, then turn buffering off.

Each event is then handled the same way:
- `ev.rev <= lastRev` → ignore (already included in the snapshot, or a duplicate).
- `ev.rev === lastRev + 1` → `data = apply(data, ev)`.
- Otherwise (a gap) → `reload()`.

Closure, errors and identity:
- **Server closure** (`sub.closed` resolves with `e`, for example a `FORBIDDEN` revocation): set `error = e`, clear `data` (stale private data must not stay rendered), and never call `load` on the closed subscription. The hook ignores `closed` from a subscription it has already replaced.
- **Error typing:** `error` is always `RpcError | null`. A non-`RpcError` thrown by `load` is wrapped as `INTERNAL`, and an aborted `load` is ignored.
- **Identity:** through the shared subscription map the hook finds the owning client and listens to `session.on.change`. When the published `(tenantId, userId)` differs from the identity recorded by `start()` (a `null` session counts as anonymous), it runs `start()` (subscribe first, then load). An `alice → bob` switch therefore re-renders Bob's data, not a stuck `UNAUTHENTICATED`. A roles-only change does not restart.
- **Mocks:** hand-rolled `Subscription` mocks without a registered owner skip the identity and reconnect wiring.

---

## 4. Sandboxed Iframes: Parent-Side Proxy (M4, VS Code Webview Pattern)

The server never learns that iframes exist. `ipc.attachIframe` runs a small proxy on the adopted `MessagePort`. The proxy speaks the normal wire protocol to the child and **re-issues each allowed operation through the parent's own `IpcClient`**. The trust boundary does not change: the parent already holds every capability it grants. The server sees the plugin's operations as the parent view's operations (`ctx.endpoint.frameId === 'main'`), so grant a plugin only what the parent view may do. `allowService`, `attachIframe` and child `createIpc({ mode: 'iframe' })` keep their authoring signatures (`onDetached` is an optional addition).

```ts
export interface AllowEntry { readonly service: AnyServiceContract; readonly calls: readonly string[]; readonly streams: readonly string[]; readonly signals: readonly string[] }
export function allowService<S extends AnyServiceContract>(service: S, members: {
  calls?: readonly CallName<S>[];
  streams?: readonly StreamName<S>[];
  signals?: readonly SignalName<S>[];   // clientCalls can never be granted
}): AllowEntry;
```
Grants are **member-level**, not per-topic: an allowed signal may be subscribed with any topic that the server's `onSubscribe` accepts for the parent's principal.

| Message | Dir | Shape | Meaning |
| :--- | :--- | :--- | :--- |
| `iframe-hello` | child → parent (`window.postMessage`) | `{ t: 'iframe-hello', proto: 1, nonce }` + transferred port | `nonce`: 128-bit random hex, fixed for the child document |
| `accepted` | parent → child (port) | `{ t: 'port_ctrl', op: 'accepted' }` | Child adopts this port and closes the other candidates |
| `reconnected` | parent → child (port) | `{ t: 'port_ctrl', op: 'reconnected' }` | The parent client fired `lifecycle.on.reconnected`; the child fires its own, so its `useSyncedResource` reloads |
| `closing` | child → parent (port) | `{ t: 'port_ctrl', op: 'closing' }` | Sent on `pagehide` or `close()`; parent tears down the grant |
| `detached` | parent → child (port) | `{ t: 'port_ctrl', op: 'detached' }` | Terminal; child goes `closed` |

All other port traffic is ordinary wire frames: strings, plus `Uint8Array` with its `ArrayBuffer` transferred. The port is an in-process leg, so both ends use `STREAM_WINDOW = 4`.

**Child (`createIpc({ mode: 'iframe', parentOrigins })`):**
1. Validate each `parentOrigins` entry. Accept an `http:`/`https:` origin where `new URL(o).origin === o`, or a packaged custom-scheme origin matching `/^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+(?::[0-9]+)?$/`. Reject `'null'`, `'*'`, paths, queries, fragments and userinfo.
2. Post `iframe-hello` with a **fresh `MessageChannel`** to each `parentOrigin` as the explicit target origin (never `'*'`) at 0, 50, 100, 200 and 500 ms, then every 1 000 ms, until 10 s have passed (≈ 14 attempts). Keep the candidate ports.
3. On the first `accepted`, adopt that port, close the others and run the normal client over it (`hello` → `welcome` …) **without `HANDSHAKE_TIMEOUT` or `SUB_ACK_TIMEOUT`**: the parent's own client enforces both on the real connection, and `detached` is the child's terminal signal. If 10 s pass without acceptance, the state becomes `closed` (`DISCONNECTED`).
4. On `pagehide` or `close()`, post `closing`. `session.reauthenticate()` rejects `CAPABILITY_UNAVAILABLE`.
5. On `reconnected`, fire `lifecycle.on.reconnected`. On `detached`, go `closed`.

**Parent (`ipc.attachIframe(el, { allow, onDetached? })` → cleanup):**
1. Throw unless `el.getAttribute('sandbox')` holds exactly the single token `allow-scripts`.
2. Accept a hello only if `event.source === el.contentWindow`, `event.origin === 'null'`, the frame is a well-formed `iframe-hello` and `event.ports[0]` is a `MessagePort`. The `message` listener stays installed until teardown, so retries and navigations are seen:
   - **First nonce:** adopt the port, start the proxy and post `accepted`.
   - **Same nonce** (a retry): close the extra port.
   - **Different nonce** (the iframe navigated or reloaded itself): detach with reason `'navigated'` (post `detached` on the old port, close both ports, stop forwarding and stop listening). Re-attaching requires a remount, which the guide's `<iframe key>` (URL plus principal) provides. A navigated document can therefore never inherit a grant.

   No `load` listeners or pings are needed: a navigated document never holds the old port, and its new hello carries a new nonce.
3. **Proxy behavior:**
   - **Handshake:** on the child's `hello`, the proxy triggers the parent's lazy connect and awaits the parent `welcome`, then answers locally:
     - `session` is redacted (`{ userId: null, tenantId: null, roles: [] }`).
     - `endpoint` is `{ ...parentEndpoint, frameId: <random>, viewKind: 'iframe', origin: 'null' }`.
     - `services` is every `allow` entry whose pinned `version` equals the parent's advertised version, with members intersected with the parent's advertised members. `clientCalls` are never included.

     If the parent ends in `closed`/`version_mismatch`, the proxy detaches with `'parentClosed'`. `ctrl ready` is answered with `readyAck` locally.
   - **Ops:** each `call`/`stream_open`/`sub_open` is checked against the grant (`FORBIDDEN` / `VERSION_MISMATCH`) and against per-child caps of 32 calls, 4 streams and 64 subs (`RATE_LIMITED`). Its payload is decoded with the contract codec (`INVALID_INPUT`) and re-issued on the parent client with a per-op `AbortController`.
     - Results map back to the child's ID as `reply`, `stream_end`, `sub_ack`, `sub_event` or `sub_close`. A parent-side `TIMEOUT` maps to the same code on the child's op.
     - `s2c` chunks are forwarded within the **child's** `stream_credit`. `c2s` chunks are credited to the child and piped as an `AsyncIterable` into the parent's call.
     - Child `cancel` and `sub_close` abort or unsubscribe the parent-side op, and the terminal-frame rule still applies on the port.
   - **Parent reconnect:** forwarded in-flight calls fail with retryable `DISCONNECTED`, forwarded subscriptions replay inside the parent client, and new child calls queue in the parent client. When the parent fires `lifecycle.on.reconnected`, the proxy posts `port_ctrl reconnected`, so the child's live views reload exactly as top-level ones do.
   - **Teardown:** a parent **identity change** (`'identityChanged'`) or `sessionRevoked` (`'revoked'`) detaches, because the grant was issued under the old principal. So do child `closing` (`'closing'`), a child protocol error or an unexpected non-wire object on the port (`'protocolError'`), and the cleanup function. Teardown posts `detached`, closes the port, aborts every forwarded op, unsubscribes and removes the window listener, then calls `onDetached(reason)`. The cleanup function detaches without calling `onDetached`.
   - **Never forwarded:** reverse calls, deep links and `appState`.

**Plugin hosting:** an opaque-origin child requests `type="module"` scripts in CORS mode with `Origin: null`, so the plugin origin must serve its scripts with `Access-Control-Allow-Origin: *`.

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
  /** Host-assigned (shells, MemoryPair); its docId is authoritative and hello.docId is ignored.
   *  Without it (WS) the router derives { viewId: docId, docId, windowId: docId, viewKind: 'tab' } from hello.docId (wire §2). */
  readonly endpoint?: Omit<EndpointId, 'frameId'>;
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

/** undefined → ctx.auth.tenantId inside handlers, 'local' outside; null → anonymous (tenantless) connections. */
export interface TargetOpts { readonly tenantId?: string | null }
export interface Target { readonly kind: 'caller' | 'user' | 'view' | 'activePrimary' | 'window' } // opaque descriptor
export declare const Target: {
  caller(): Target;
  user(userId: string, opts?: TargetOpts): Target;
  view(userId: string, viewId: string, opts?: TargetOpts): Target;
  activePrimary(userId: string, opts?: TargetOpts): Target;
  window(userId: string, windowId: string, opts?: TargetOpts): Target;
};

export type SubscriptionFilter<S extends AnyServiceContract, N extends SignalName<S>> =
  { tenantId?: string; userId?: string } &
  ({ service?: undefined } | { service: S; signal?: undefined } | { service: S; signal: N; topic?: TopicIn<S, N> });

export interface Router {
  register(service: RegisteredService): this; // duplicate service name throws
  attachConnection(transport: Transport, peer: PeerMeta, opts?: { handshakeTimeoutMs?: number; streamWindow?: number }): { readonly connId: string; close(reason?: string): void }; // adapters set streamWindow (WS 32, default 4)
  emit<S extends AnyServiceContract, N extends SignalName<S>>(service: S, signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>, opts?: TargetOpts): Promise<void>;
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
  principalOf(viewId: string): PrincipalInit | null; // principal of the view's most recent live connection; null if none
  sendDeepLink(connId: string, seq: number, route: AppRoute): boolean;
  sendAppState(state: 'active' | 'background' | 'suspended'): void;
}
export interface RouterControlHooks {
  onReady?(view: { viewId: string; docId: string; connId: string; principal: PrincipalInit }): void;
  onDeepLinkAck?(viewId: string, seq: number): void;
}
/** What a shell knows: views that exist and have not closed. Ownership and liveness come from the router's own connections. */
export interface TrackedView {
  readonly viewId: string; readonly windowId: string; readonly docId: string;
  readonly viewKind: 'window' | 'tab' | 'dialog'; readonly origin: string;
}
export interface ShellViewTracker {
  view(viewId: string): TrackedView | null;                // null once the view has closed
  viewsInWindow(windowId: string): readonly TrackedView[]; // every not-yet-closed top-level view in the window
  activePrimaryView(): TrackedView | null;                 // the focused primary view, if any
}
```
- `createRouter` wraps the `PrincipalInit` returned by `authenticate` into an `AuthInfo` (adding `require()`). The `MemoryPair` `bypassAuth` principal is wrapped the same way.
- The router **always** answers `ctrl ready` with `readyAck`, then calls `onReady` with the authoritative `docId` if hooks are installed.
- `callClient`/`callClients` accept `{}` or `undefined` for unit-input client calls (`saveRequested`, `beforeClose`, `backRequested`) and omit `i` on the wire. They validate each client reply with the contract codec; a `mode: 'all'` reply must be a non-empty array. The default `timeoutMs` is none, and a disconnect settles the call with `DISCONNECTED`. `callClient` calls the target's most recently connected match (use `callClients` to fan out) and rejects **`NO_HANDLER`** when the target matches no live connection.
- `router.emit` is the out-of-handler publish for webhooks, cron jobs and change feeds: it delivers to every subscriber of that topic in the tenant (`'local'` when omitted) that `onSubscribe` authorized. `router.emitTo` narrows delivery to a `Target`.
- `revokeSubscriptions` takes the object form because outside a handler there is no bound service. Its fields carry the same information as the in-handler `ctx.revokeSubscriptions(signal, topic, { userId })` and run through the same `TopicKey` canonicalizer. An invalid topic, or an empty filter (`{}`; use `revokeSessions` to drop everything of a user), rejects with `INVALID_INPUT`.

### Dispatch pipeline (calls, streams, subscriptions)
1. **Lookup:**
   - Unregistered service, or unknown member → `CAPABILITY_UNAVAILABLE`.
   - `v !== svc.version` → `VERSION_MISMATCH`.
   - The dispatcher never emits `NOT_FOUND`, which stays a domain code for handlers.
2. **Caps:** over `MAX_CALLS`/`MAX_STREAMS`/`MAX_SUBS` (subscriptions count `activeEntries + inFlightSubscribes`) → `RATE_LIMITED`.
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
   - **Domain code** (declared in `svc.errors`): `details` are validated against the declared schema and **encoded with that error's codec** (`bigint` → decimal string; unit errors omit `details`).
   - **Anything else** goes through `onInternalError(err, meta, ctx)`: a non-`RpcError` throw, an undeclared code, `details` that fail their schema, or a reply too large to send (wire §3). The returned `RpcError` is sent.

### `TopicRegistry`
Entries are keyed by `JSON.stringify([tenantId, service, signal, topicKey])`, and each holds its pending and active subscriptions (`connId`, `subId`, `userId`). Emit walks the matching key and filters by `Target`. Revocation and pending commits follow the invariants in §2. `emit`/`emitTo`/`router.emit` validate and encode the payload once per call: an invalid payload rejects `INVALID_INPUT`, and an oversize one rejects `PAYLOAD_TOO_LARGE`, before anything is enqueued.

### `Target`
- **Inside handlers** (`ctx.emitTo`), the target is always intersected with `ctx.auth.tenantId`. An explicit different tenant matches nobody.
- **Outside handlers** (`router.emit`, `router.emitTo`, `callClient`, `callClients`), an omitted `tenantId` defaults to `'local'` for single-tenant desktops, and an explicit `null` matches anonymous connections. In development (`NODE_ENV !== 'production'`) the router warns once if the `'local'` default is used while any connected principal has a non-`'local'` tenant. Multi-tenant SaaS passes `{ tenantId }`. `Target.caller()` outside a handler matches nothing.
- **Ownership comes from connections.** A connection's `(tenantId, userId)` is the principal its handshake produced. Shells never report owners; the tracker only says which views exist.
- **`view`** matches every live connection of that view owned by `(tenantId, userId)`.
- **`activePrimary`** uses the tracker's `activePrimaryView()` when that view has a live connection owned by `(tenantId, userId)`, otherwise the most recently connected top-level view of `(tenantId, userId)`.
- **`window`** (for `callClients`) walks every tracked view in the window. A view with live connections owned by `(tenantId, userId)` yields one entry per connection. A view whose live connections belong to someone else is skipped. A view with **no** live connection (loading, disconnected or crashed) yields `{ ok: false, endpoint, error: DISCONNECTED }` for the caller-supplied user, with `endpoint` synthesized from `TrackedView`. With no tracker installed the result is `[]`.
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
  registerFile(grantId: string, absPath: string, opts?: { ttlMs?: number }): void;     // synchronous; default ttl 1 h, refreshed on re-register; max 1024 grants (oldest evicted)
  signUrl(target: MediaTarget, opts: { contentType: MediaContentType; expiresInMs?: number }): string; // default 1 h
}
export interface MediaRouter extends MediaOrigin { handle(req: Request): Promise<Response> }
export function createMediaRouter(opts: { origin: string; signingSecret?: Uint8Array }): MediaRouter; // default: per-process random key
```
**Generations:** `registerRoot`/`registerFile` resolve the realpath first. Re-registering an ID with the **same** realpath keeps its generation (live URLs keep working) and refreshes the TTL; a **different** realpath bumps the generation, so URLs signed for the old file stop matching.

Per request:
1. Verify the HMAC, expiry and generation.
2. **Resolve the path:**
   - Grants already hold a realpath captured at registration.
   - Root URLs: decode path segments (reject `\0`), then `real = await fs.realpath(join(rootReal, path))`.
3. **Check containment:** with `rel = relative(rootReal, real)`, reject when `rel` is empty, `rel === '..'`, `rel.startsWith('..' + sep)`, or `isAbsolute(rel)`. A file named `..notes.txt` inside the root is therefore allowed. On `win32`, both sides are first stripped of a `\\?\` prefix and lower-cased.
4. Check that `fs.stat(real)` reports `isFile()`.
5. Open with `fs.open(real, 'r')` and stream ≤ 256 KiB positioned reads (`handle.read(buf, 0, n, pos)`) into a `ReadableStream`. The stream's `cancel()` and completion close the handle.

HTTP semantics, including URL lifetime, are in `wire §8`.

**Threat model:** roots are **trusted workspace directories**. A local process able to rename directories inside a root during the realpath → open window already has the user's file access. No FD caches, lease pools, `(dev, ino)` pinning or `O_NONBLOCK` opens are needed: `stat().isFile()` rejects FIFOs and devices before `open`.

### File grants (M2; used by shells for picked & dropped files)
```ts
export interface GrantOwner { readonly tenantId: string | null; readonly userId: string }
export interface FileGrants {
  mint(paths: readonly string[], owner: GrantOwner & { readonly viewId: string }): ResourceHandle[]; // random 128-bit opaque handles
  resolve(handle: ResourceHandle, owner: GrantOwner): string | null; // null if unknown, released, expired, or foreign owner
  releaseView(viewId: string): void;                                 // drops every grant minted for the view
}
export function createFileGrants(opts?: { ttlMs?: number; max?: number }): FileGrants; // no TTL by default; max default 1024 (oldest evicted)
```
**Lifetime:** a grant lives as long as the view it was minted for, as a picked path does in an Electron or Tauri window, so a long editing session never loses its open file. `mountIpc` calls `releaseView` when the view closes. `ttlMs` is optional for hosts that want a shorter bound.

**Provenance:** handles for native pickers (`shell.dialogs.pickFiles`, `pickSavePath`), app-known paths (`shell.dialogs.mint`, e.g. Open Recent) and OS drops (`filesDropped`) are minted by **one** shell-owned `FileGrants`. The app's storage driver gets `shell.dialogs`, which exposes `resolve`, and resolves `files.readText({ handle })` and `getResourceUrl({ handle })` through it. For media URLs it calls `shell.mediaOrigin.registerFile(handle, path)` (same path → same generation) and `signUrl({ grant: handle }, …)`.

### Dialogs, deep links & `hostService` (M3b)
```ts
export interface DialogResultStore {
  reserve(viewId: string, owner: { tenantId: string | null; userId: string; openerViewId: string }): void; // RATE_LIMITED above 32 open dialogs per opener
  release(viewId: string): void;                                                     // launch rollback
  complete(viewId: string, r: { closedBy: 'app' | 'dismissed' | 'crashed'; result?: JsonValue }): void; // first completion wins
  wait(viewId: string, requester: { tenantId: string | null; userId: string; viewId: string }, signal: AbortSignal):
    Promise<{ closedBy: 'app' | 'dismissed' | 'crashed'; result?: JsonValue }>;       // NOT_FOUND if unknown or not the opener
}
export function createDialogResultStore(): DialogResultStore;  // 32 open dialogs per opener, 5 min result retention

export interface DeepLinkQueue {
  push(route: AppRoute): void;                       // to tracker.activePrimaryView(), or held until the first `ready`
  onReady(viewId: string, connId: string): void;     // (re)send the view's unacked links on this connection
  ack(viewId: string, seq: number): void;            // from any of the view's connections
  forgetView(viewId: string): void;
}
export function createDeepLinkQueue(router: Router, tracker: ShellViewTracker): DeepLinkQueue; // sends via router.sendDeepLink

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
  1. Validate `route` as a same-origin path: it starts with `/`, does not start with `//` or `/\`, and `new URL(route, 'http://x.invalid').origin === 'http://x.invalid'`. Anything else (absolute URLs, protocol-relative paths) → `INVALID_INPUT`.
  2. `viewId = reserveViewId()`.
  3. For dialogs, `reserve` a slot.
  4. `await launchView(...)`. If it rejects, `release` the slot and rethrow.
  5. Return `{ viewId }`.
- **`closeView({ result })`** (Electron `event.reply` + `win.close()`): record `complete(viewId, { closedBy: 'app', result })` if a slot exists, schedule `setTimeout(() => deps.closeView(viewId))`, and return. The reply is enqueued when the handler's promise resolves, before that macrotask runs. Even if teardown wins the race, nothing is lost: the opener reads the result from the store, and a dialog page that is already gone never observes its own `DISCONNECTED`. No transport delivery hook is needed.
- **`awaitViewClosed`** → `dialogs.wait(viewId, requester, ctx.signal)`.
- **Advertising:** `canAccess` advertises only members enabled by `deps`. `filesDropped` is advertised when `deps.filesDropped` is set, and client calls when listed in `supportedClientCalls`. `onSubscribe.filesDropped` allows any non-anonymous principal; delivery is always `Target.view`, so only the drop-target view receives it.

---

## 7. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin (`origin.ts`):** `allowedOrigins` must be a non-empty list of explicit origins: empty or `'*'` throws at startup. A missing or unlisted `Origin` gets HTTP `403` **before** upgrade, and the server logs one `warn` per distinct rejected origin (the browser cannot see the status; the client's own hint is in `wire §7`). Cookies are parsed into `AuthContext.cookies`. Every connection goes through `router.attachConnection(transport, peer, { handshakeTimeoutMs: 10_000, streamWindow: 32 })`. `peer.endpoint` is omitted, so the endpoint is derived from `hello.docId`.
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
- **Dev media (`/dev`):** `startDevMediaServer(rootDir, { hostname = '127.0.0.1', port = 3001, signingSecret? }): DevMediaServer` (`MediaOrigin & { close(): Promise<void> }`) is **synchronous**:
  1. Assert a loopback hostname (`127.0.0.1`, `::1`, `localhost`); anything else throws.
  2. `registerRoot('workspace', rootDir)` with `realpathSync`, so the root is pinned before any socket exists.
  3. Bind `MediaRouter.handle` via `Bun.serve` (synchronous) or `node:http` `listen`.

  Passing a stable `signingSecret` keeps signed URLs valid across `bun --watch` restarts.

---

## 8. Desktop Shell Seam (`@mrowr/desktop-common-ipc-webview`, M3b)

Pure TypeScript. It has no `bun:ffi`, no C ABI and no native buffers. A shell runtime (Electron, or the Bun-hosted runtime chosen in M3a) implements `ShellHost` once, usually in ~100–200 lines on top of its own primitives.

```ts
export interface ShellView { readonly viewId: string; readonly windowId: string; readonly docId: string; readonly origin: string; readonly viewKind: 'window' | 'tab' | 'dialog' } // docId: host-assigned per document load (authoritative)
export interface ShellHost {
  readonly appOrigin: string;
  readonly viewTracker: ShellViewTracker;
  onConnection(cb: (c: { view: ShellView; transport: Transport }) => void): () => void; // one per connect() call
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
  readonly dialogs: ShellDialogs;               // native pickers + FileGrants.mint/resolve
  readonly paths: { appData(name: string): string };
  readonly logger: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void; info(obj: object, msg: string): void };
  createHostService(): RegisteredService;      // createHostService(deps) pre-wired to this shell
  mountIpc(router: Router): () => void;         // mountIpc(router, host, { dialogs, deepLinks, fileGrants })
  onCloseRequested(cb: (windowId: string) => Promise<{ allow: boolean; reasons: readonly string[] }>): void;
  onMenuSave(cb: () => unknown): void;
  start(): void;
}
export interface ShellDialogs {
  /** Native pickers are modal to windowId. The storage driver passes ctx.endpoint.{windowId, viewId} and ctx.auth. */
  pickFiles(opts: { accept?: readonly string[]; multiple: boolean; windowId: string }, owner: GrantOwner & { viewId: string }): Promise<{ cancelled: boolean; handles: ResourceHandle[] }>;
  pickSavePath(opts: { suggestedName?: string; windowId: string }, owner: GrantOwner & { viewId: string }): Promise<{ cancelled: boolean; handle?: ResourceHandle }>;
  mint(paths: readonly string[], owner: GrantOwner & { viewId: string }): ResourceHandle[]; // app-known paths (Open Recent, CLI args)
  resolve(handle: ResourceHandle, owner: GrantOwner): string | null;
}
```
**`mountIpc` wiring:**
- `setViewTracker(host.viewTracker)`.
- `onConnection` → `router.attachConnection(transport, { origin: view.origin, cookies: {}, endpoint: view }, { handshakeTimeoutMs: 10_000 })`. `view.docId` is authoritative over `hello.docId`.
- Control hooks:
  - `onReady` calls `host.revealView(viewId, docId)` (idempotent per `docId`; this is the native `bootFatal` disarm) and `deepLinks.onReady(viewId, connId)`.
  - `onDeepLinkAck` calls `deepLinks.ack(viewId, seq)`.
- Host events:
  - `onDeepLink` → `deepLinks.push`.
  - `onAppStateChange` → `router.sendAppState`.
  - `onViewClosed` → `dialogs.complete(viewId, { closedBy: reason })` (first completion wins), `deepLinks.forgetView(viewId)` and `fileGrants.releaseView(viewId)`.
  - `onFilesDropped(viewId, paths)` → `const p = router.principalOf(viewId)`. If `p?.userId` is null (the view is unknown, closed, not yet connected, or anonymous), the drop is ignored and logged. Otherwise `fileGrants.mint(paths, { tenantId: p.tenantId, userId: p.userId, viewId })`, then `router.emitTo(Target.view(p.userId, viewId, { tenantId: p.tenantId }), hostService, 'filesDropped', {}, { handles })`.

**Preload (`/preload`):** `installPreload({ openChannel, reportBootFatal, binary: 'native' | 'fetch' })` implements the shell-channel requirements of `wire §8`:
- Only on the top-level frame of `appOrigin`, it registers `globalThis.__mrowrIpcConnect`. Each call opens a new, independent channel via `openChannel()`.
- It forwards `error` and `unhandledrejection` events (via `window.addEventListener`) to `reportBootFatal`. The host ignores these after `revealView`, so the preload never parses wire frames.
- `binary: 'native'` carries `Uint8Array`s directly. `binary: 'fetch'` (built only if M3a selects a text-only runtime) uses the one-shot `fetch()` path with one outbound promise chain and serialized inbound delivery.

**Electron (`openChannel`):** for each `connect()`, the preload creates a `MessageChannel` in the isolated world and transfers one port to the main process with `ipcRenderer.postMessage`, where it arrives as a `MessagePortMain`. The other port stays in the isolated world: `contextBridge.exposeInMainWorld('__mrowrIpcConnect', …)` exposes `connect()`, which returns a plain object of bridged functions implementing `Transport`. Ports never cross the context bridge, and `Uint8Array`s are copied across it, which satisfies the ownership invariant.

**Reference adapter:** `@mrowr/desktop-common-ipc-webview/<runtime>` for the runtime selected in M3a. It exports a `createDesktopShell({ appId, urlScheme })` satisfying `DesktopShell`, which is what `tests/shell-harness` and the guide-snippet stub of `@some-shell/runtime` use.

---

## 9. Testing (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair({ auth?, endpoint? })`** → `MemoryPair { mountServer(router): void; readonly clientTransport: Transport; close(reason?): void; pauseServerTx(): void; resumeServerTx(): void }`.
  - `clientTransport` is a **single-shot** `Transport`, so `reauthenticate()` on it rejects `DISCONNECTED`.
  - The default `endpoint` is `{ viewId: 'test-view-N', docId: 'test-doc-N', windowId: 'test-window-1', frameId: 'main', viewKind: 'window', origin: 'http://memory.test' }`. Its `docId` is authoritative, as on shells.
  - It attaches with `bypassAuth` (wrapped into `AuthInfo`) and no handshake timeout, and delivers frames asynchronously in FIFO order.
  - Close pairs at the end of a test (`pair.close()`). A pair holds no timers or sockets, so a forgotten one only keeps memory until the test file ends.
- **`router.flushSignals(): Promise<void>`** resolves once every frame enqueued **before the call** on `MemoryPair`-attached connections has been delivered and the client's synchronous subscription callbacks have run. Promises returned by callbacks are not awaited. For other transports it resolves once those frames are handed to `transport.send()`. It rejects if a pair closed before delivering.
- **`createMemoryTransportFactory(router, opts)`** returns a `() => Transport` for `createIpc({ transport })`. It supports `{ auth, endpoint? }` (bypass) or `{ origin, cookies?: Record<string, string> | (() => Record<string, string>), endpoint? }`, which runs the real `authenticate()` and revocation fence. Tests can change cookies across `reauthenticate()`, reconnects and `revokeSessions`.
- **`createMockRouter(opts?: Partial<RouterOptions>): MockRouter`** is a real `Router` (default `authenticate` returns `Principal.local()`) whose `register` also accepts a contract plus partial stubs:
  ```ts
  export interface MockRouter extends Router {
    register(service: RegisteredService): this;
    register<S extends AnyServiceContract>(service: S, stubs: PartialServiceImpl<S>): this; // every createService section, each optional
  }
  ```
  Omitted `onSubscribe` allows the subscription. Unregistered services and unimplemented members reply `CAPABILITY_UNAVAILABLE`.
- **`FakeShellViewTracker`** is an in-memory `ShellViewTracker` (`open(view)`, `close(viewId)`, `focus(viewId)`). Combined with `MemoryPair` endpoints, a tracked view with no pair attached stands in for a loading, disconnected or crashed view.
- **`deriveServiceDesc(service)`** (internal) produces the canonical contract IR used by M0 vectors.
- **Test clock:** `createIpc` and `createRouter` accept an internal `clock` option, so timeouts, backoff and heartbeat run without wall-clock sleeps.
