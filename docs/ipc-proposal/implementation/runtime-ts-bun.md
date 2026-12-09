# TypeScript & Bun Runtime Implementation (Primary v0.1)

Implementation of `@mrowr/desktop-common-ipc`, `@mrowr/desktop-common-ipc-ws`, and `@mrowr/desktop-common-ipc-webview`. Wire rules are in [`wire-and-transport.md`](./wire-and-transport.md). Contract rules are in [`contracts-and-codegen.md`](./contracts-and-codegen.md).

---

## 1. Packages & Entry Points

| Entry point | Runs in | Contents |
| :--- | :--- | :--- |
| `@mrowr/desktop-common-ipc` | Browsers, webviews, opaque iframes, Bun | `createIpc`, `defineService`, `t`, `ResourceHandle`, `JsonValue` (type), `hostService`, `allowService`, `RpcError`, `isRpcError`, `fromReadableStream`, `abortable`, `createRouter`, `createService`, `Target`, `Principal`; and the types `IpcClient`, `CreateIpcOptions`, `CallOptions`, `Subscription`, `IframeLike`, `IframeDetachReason`, `Transport`, `EndpointId`, `AppRoute`, `PrincipalInit`, `AuthInfo`, `AuthContext`, `PeerMeta`, `SessionInfo`, `Ctx`, `Middleware`, `Router`, `RouterOptions`, `IpcLogger`, `ServiceImpl`, `RegisteredService`, `SubscriptionFilter`, `OpMeta`, `TargetOpts`, `AllowEntry` (the `allowService` result that `attachIframe` and `<IpcIframe>` take), `StandardErrorCode` (contracts §2) and the bridge types `LifecycleBridge`, `CapabilitiesBridge`, `SessionBridge` and `EndpointBridge` (§3, §5; `Transport`: wire §1), so every type a public signature names is importable. **Web APIs only** (`WebSocket`, `MessageChannel`, `AbortController`, `ReadableStream`, `TextEncoder`, `crypto.getRandomValues`). Its `.d.ts` references no DOM-only types (see `IframeLike`, §3), so Bun backends type-check it without the DOM lib |
| `…/react` | Browsers | `useSyncedResource`, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint`, `IpcIframe` (M4) |
| `…/host` | Bun servers & the desktop shell's Worker | `createMediaRouter`, `mediaContentTypeForPath`, `createFileGrants`, `createDialogResultStore`, `createDeepLinkQueue`, `createHostService`, `shellSeamOf`, `originOf`; and the types `MediaRouter`, `MediaOrigin`, `MediaResolution`, `MediaTarget`, `MediaContentType`, `SignUrlOptions`, `FileGrants`, `GrantOwner`, `DialogResultStore`, `DeepLinkQueue`, `HostServiceDeps`, `RouterShellSeam`, `RouterControlHooks`, `ShellViewTracker` and `TrackedView` (§6) (uses `node:fs`, `node:crypto`) |
| `…/testing` | `bun test` | `createMemoryPair`, `createMockRouter`, `FakeShellViewTracker` |
| `@mrowr/desktop-common-ipc-ws/{bun,dev}` | Bun servers | `createBunWsHandler`, `startDevMediaServer` |
| `@mrowr/desktop-common-ipc-webview` | The desktop shell (§8) | Root (Worker side, pure TS): `ShellHost`, `mountIpc`; `/main` (UI thread): `runDesktopShell`, `menuCommand`, `CspAdditions`, `WebPermission`, and its own self-contained `MenuItem`, `MenuTemplate`, `MenuRole`, `NativeIcon` and `NativeWindow` types (§8: structurally compatible with sweetview's, declared in `/main`'s `.d.ts`, which imports nothing from sweetview); `/backend` (Worker): `connectDesktopShell`, `DesktopShell`, `ShellDialogs`; `/build` (build scripts, any OS): `makeMacApp` and `MacAppOptions` (§8, packaging). Depends on `@n1h/sweetview` and `@n1h/sweetview-webview-bun` at runtime; no public `.d.ts` of the package names a sweetview or `bun:ffi` type |

The packages are ESM-only; the shell's init script is bundled into a self-contained string at package build time (§8). `zod` (`^4.6`) is a peer dependency and `react` (`^19`) an optional one. Every entry point imports its cross-entry state from **one shared internal module** (one chunk in the published package), so bundlers never duplicate it and no `Symbol.for` globals are exposed. It holds three `WeakMap`s: the schema metadata (contracts §2), each router's **internals** (`WeakMap<Router, RouterInternals>`: the shell seam read by `shellSeamOf`, §6, and the internal test attach that `pair.mountServer` calls, §9) and the **client-only** `MemoryPair` **test-hooks marker** on the pair's client transport and its `connect` factory (`WeakMap<object, { clock?: MemoryPair['clock'] }>`, §9). The server side reads no marker: `pair.mountServer(router)` attaches each of the pair's server transports through `RouterInternals.attachTest(transport, peer, { bypassAuth?, clock? })`, passing the pair's `auth` principal (in place of `authenticate()`) and its manual clock as arguments, with no handshake timeout. The client looks its transport (or factory) up in the marker map when it resolves it (no handshake timeout, the pair's manual clock), because `createIpc({ transport: pair.connect })` is the public path a test takes. So no test-only field appears on the public `PeerMeta`, `attachConnection` or `CreateIpcOptions`. React hooks take the `IpcClient` explicitly (`useSyncedResource(ipc, …)`, `useSession(ipc)`). A bundled-subpath test verifies that the root, `/react`, `/host` and `/testing` share that one module.

**One build; development warnings:** each package publishes a single ESM build, with no per-environment export conditions. The few non-production warnings (the client's origin diagnostics, wire §7, and its one-time `MAX_SUBS` queueing warning, §3) are gated by the stateless expression `process.env.NODE_ENV !== 'production'`, written literally so Vite, Bun's bundler, esbuild and webpack replace it at build time (as React does) and a production bundle drops the warning code; it is read inside a `try`, so a page loaded without a bundler (no `process`) simply gets no warnings. Under `bun test` (`NODE_ENV=test`) they are on. Server-side warnings (rejected origins, the 30 s cancelled-handler warning) are always on.

**One origin helper (`originOf`, exported from `/host`; the root uses the same internal function):** every place that validates or compares an origin uses it, because WHATWG `new URL(u).origin` is `'null'` for non-special schemes such as the packaged macOS origin `app://<appId>` (the packaged Windows origin, `https://<appId>.app.localhost`, is an ordinary `https:` origin). `originOf(url: string): string | null`:
- parses with `new URL(url)`; a throw → `null`;
- `http:`, `https:`, `ws:`, `wss:` → `u.origin` if `u.hostname` matches `HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/` (DNS labels, an IPv4 address or a bracketed IPv6 address), else `null`;
- `file:`, `ftp:`, `data:`, `javascript:`, `blob:`, `about:` → `null`;
- any other scheme → `null` unless `u.username` and `u.password` are empty, `u.port` is empty (custom schemes have no default port) and `h = u.host.toLowerCase()` matches `/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/` (the `appId` rule, §8); otherwise `` `${u.protocol}//${h}` ``.

The host checks matter because WHATWG parsing alone is too lax for an origin that ends up in a CSP header or an allowlist: a non-special scheme keeps an **opaque host**, which may contain `;`, `*`, `'` and `,` (`new URL("app://x;script-src").host === 'x;script-src'`), and the special schemes accept some of them too. Both host rules admit only the CSP grammar's `host-char`s (letters, digits, `-`), dots and an IPv6 literal, so `app://x;script-src`, `app://*`, `app://'unsafe-inline'` and `http://a;b` all map to `null`.

An **origin entry** (iframe `parentOrigins`, §4; `allowedOrigins`, §7; `MediaRouter` `allowOrigins`, §6; `CspAdditions`, §8) is valid iff `originOf(entry) === entry`, which rejects `'null'`, `'*'`, paths (even a trailing `/`), queries, fragments, userinfo, upper-case hosts, CSP syntax (`;`, `*`, quotes, whitespace) in a host, the `ftp:` scheme and malformed strings. A **URL** (the shell's navigation policy, its IPC sender check and permission requests, §8) is same-origin iff `originOf(url) === appOrigin`; a malformed URL is never same-origin. Incoming `Origin` headers are compared as raw strings against the validated entries.

---

## 2. Concurrency Model (TS-Native Invariants)

JS runs one turn at a time, so every invariant is stated as **"no `await` between X and Y"**:
1. **Open (client) and chunk pump:** after waiting for writer capacity (wire §5), re-check `signal.aborted` and connection state. Then allocate the ID, register it in the pending map and enqueue the frame in the same turn.
2. **Handshake:** after `authenticate()` resolves, check `closed`/timed-out state and the revocation fence, enqueue `welcome` and register the connection in the same turn.
3. **Subscribe:** on receipt of `sub_open`, check `subSlots < MAX_SUBS`, increment `subSlots` and arm the attempt's `SUBSCRIBE_TIMEOUT` deadline (wire §6) in the same turn, and dispatch it at once (a `sub_open` never waits for writer capacity, wire §5). The slot is released (`subSlots` decremented, once) when both conditions of the writer's slot rule hold (wire §5): the attempt has settled and, if it committed as an active entry, that entry has been removed; and its `sub_ack` (`ok=true` or `ok=false`) has been handed to `transport.send()`, which the writer reports for that frame. Whichever happens last releases it. On expiry, wherever the attempt is (middleware, capability check, codec or `onSubscribe`), abort its `signal`, remove its pending entry if one exists and enqueue `sub_ack(ok=false, TIMEOUT)` in one turn. After middleware, the capability check and the topic codec, check that the connection is open, the attempt has not timed out and the ID has not been unsubscribed (if it has, enqueue `sub_ack(ok=false, CANCELLED)` and stop), and insert the pending registry entry in the same turn. Then `await onSubscribe`. On settle, commit only if the entry is still present. A client `sub_close` on a pending entry removes it and aborts its `signal`; the attempt's one `sub_ack(ok=false, CANCELLED)` is then enqueued when it settles or at the deadline, whichever is first.
4. **Revoke:** `revokeSubscriptions` removes matching registry entries and enqueues `sub_ack(ok=false)` / `sub_close` in the same turn; abort controllers run afterward, and the returned promise resolves after that turn. `revokeSessions` fences in-flight handshakes, moves every matching connection to `Closing`, detaches it (targeting, `TopicRegistry`, handler `signal`s, `onConnectionClosed`) and enqueues `sessionRevoked`, all in its first turn; only the ≤ 250 ms flush and `transport.close()` come later (wire §7).
5. **Identity change (client):** reject every queued call and stream, settle every subscription, publish the new principal and fire `session.on.change` listeners synchronously, in one turn. `sessionRevoked` does the same with `current = null`, and in that turn also detaches and closes the transport and clears the continuity baseline; `session.on.revoked` listeners run right after, and the reconnect (with its `authProvider()` call) is queued as a task only after they have all returned (wire §7). `session.signOut()` runs the same turn without `on.revoked` and starts its reconnect at once. Hooks restart before any stale `closed` handlers run.
6. **Every resume after `await`** re-checks `signal.aborted` and connection state before touching shared state.
7. **Emit:** `emit` / `emitTo` / `router.emit` validate and encode the payload, resolve the matching *active* registry entries and enqueue every `sub_event` in the same turn. A revocation, unsubscribe or connection close that runs before that turn is never delivered to, and one that runs after it cannot recall frames already enqueued (the client drops `sub_event`s for an ID it has already closed).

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
/** 'stopped': the plugin cannot continue (the parent client ended for good, or the child broke the protocol).
 *  'sessionChanged': the parent's account switched or its session was revoked (§4, Teardown). A plugin that reloads or
 *  navigates itself is re-attached in place and never detaches. */
export type IframeDetachReason = 'stopped' | 'sessionChanged';

export interface IpcClient {
  use<S extends AnyServiceContract>(service: S): ServiceProxy<S>;
  readonly lifecycle: LifecycleBridge; readonly capabilities: CapabilitiesBridge;
  readonly session: SessionBridge;     readonly endpoint: EndpointBridge;
  attachIframe(el: IframeLike, opts: { allow: readonly AllowEntry[]; onDetached?(reason: IframeDetachReason): void }): () => void;
  close(): void; // wire §7: final; rejects pending work with DISCONNECTED
}
export interface CallOptions { signal?: AbortSignal; timeoutMs?: number } // default timeout: none
export interface Subscription {
  readonly ready: Promise<void>;
  readonly closed: Promise<RpcError | undefined>;
  /** Synchronous mirror of `closed` (like AbortSignal's aborted/reason): set in the same turn the subscription is
   *  marked closed, before `closed` resolves. closeError is the error `closed` resolves with (undefined while open and
   *  after unsubscribe()). */
  readonly isClosed: boolean;
  readonly closeError: RpcError | undefined;
  unsubscribe(): void;
}
// ServiceProxy<S>:
//   calls:       (input, opts?: CallOptions) => Promise<z.output<Out>>
//                zero-input calls: (input?: Record<string, never>, opts?) ; unit outputs resolve Promise<void>
//   s2c streams: (input, opts?: CallOptions) => AsyncIterable<Uint8Array>     (opens lazily on first next())
//   c2s streams: (input, chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, opts?: CallOptions) => Promise<z.output<Out>>
//   on.<signal>(topic, cb: (payload) => void): Subscription
//   handle.<clientCall>(fn: (input, ctx: { signal: AbortSignal }) => Out | Promise<Out>): () => void
```

### Transport resolution (synchronous in `createIpc()`; the transport opens lazily)
`createIpc()` only reads its options and checks for the native global, then returns. Nothing connects until first use (wire §7).
1. **`options.transport`:** use it. A factory enables reconnect and `reauthenticate()`. A single-shot instance makes the client go `closed` when it closes, and `reauthenticate()` rejects `DISCONNECTED` without touching it.
2. **`mode: 'iframe'`:** MessagePort handshake (§4). Never falls back. The child's local concurrency caps are the plugin share, **32 calls, 4 streams and 64 subscriptions** (§4), instead of 128 / 16 / 256.
3. **`options.url`:** built-in browser `WebSocket`.
4. **Native factory** (`globalThis.__mrowrIpcConnect`, installed by the shell's init script before page scripts run): each client calls it per connect attempt and gets its **own independent connection** (wire §8: a fresh `connId` on the window's channel). There is no shared singleton and no "first options win" rule: a second `createIpc()` is simply a second connection. Code that re-runs its client module (Vite HMR re-running `src/ipc.ts`) keeps the live client in `import.meta.hot.data` (frontend guide §1) instead of opening a second connection.
5. **`options.fallbackUrl`:** built-in browser `WebSocket` (`ws:` on `http:`, `wss:` on `https:`), **only when `location.protocol` is `http:` or `https:`**. It is never reached when the native factory is injected (step 4 wins), and on any other origin (a packaged macOS `app:` page without the native factory, `file:`) it is skipped, so a desktop build fails closed (step 6) and never opens a TCP socket. It is also skipped when `location.protocol` is `https:`, `location.port` is empty and `location.hostname` ends with `.app.localhost` (exactly the packaged Windows origin, `https://<appId>.app.localhost`, runtime §8; an `http:` dev server or one with an explicit port on such a name keeps its fallback): the shell injects the factory only into that origin's top frame, so a same-origin `<iframe>` or a page Worker running a client with `fallbackUrl` would otherwise open a `wss://` connection that resolves to `127.0.0.1:443`; there it fails closed too. Desktop-only builds omit `fallbackUrl` anyway (frontend guide §1).
6. **None:** state becomes `closed`, and operations reject `DISCONNECTED`.

**`docId` scope:** each `IpcClient` generates its `docId` once, at creation, and keeps it across its reconnects, so a WS view keeps its `viewId`. Two clients in one browser document are therefore two WS views. It is 128 random bits (hex) from `crypto.getRandomValues()`, never `crypto.randomUUID()`, which exists only in secure contexts (a plain-`http:` LAN dev page is not one). On shells and `MemoryPair` the host assigns the document's `docId`, which is authoritative (wire §2), and `endpoint.current.docId` always reports the one from `welcome.endpoint`.

### `ipc.use(service)`
- Synchronous and cached per client (`WeakMap<ServiceContract, ServiceProxy>`). Everything else the client keys by service is keyed by **`(name, version)`**, never by contract object identity: the reverse-call handler registry, `capabilities.has` and the advertised-services lookup. A contract module that Vite HMR re-evaluates (a new object for the same service) therefore reaches the same handlers and capability answers.
- After `welcome`, a service missing from `welcome.services` makes its operations reject with **`CAPABILITY_UNAVAILABLE`**, and a different version makes them reject with **`VERSION_MISMATCH`**. Unrelated services are unaffected, and the server re-checks both.
- **Calls:** encode with the contract codec. Local failures reject before anything is sent: `INVALID_INPUT` for bad values, `PAYLOAD_TOO_LARGE` above `MAX_FRAME_BYTES`. Calls queue locally above `MAX_CALLS` (respecting `signal`/`timeoutMs`). `AbortSignal` and timeout send `cancel` and reject at once, while the permit is held until the terminal reply (wire §6). Replies and domain-error `details` are decoded (`int64` → `bigint`).
- **`s2c` streams:** the returned `AsyncIterable` opens on its first `next()`. Opens queue above `MAX_STREAMS`. `timeoutMs` bounds only the open (wire §6). Breaking out, aborting or timing out sends `cancel`. The permit is released on the terminal `stream_end`, or on `reply(ok=false)` for a failed open.
- **`c2s` streams:** wait for the server's first `stream_credit` (even for a 0-byte producer), then slice the producer's output into ≤ 64 KiB chunks within credit and send `stream_end` on EOF. On any reply, abort or producer error, call `Promise.resolve().then(() => it.return?.()).catch(() => {})`, which also catches synchronous throws.
- **Signals (`on.<name>`):**
  - The topic is validated locally. The subscription goes into the replay table immediately and `sub_open` is sent once connected.
  - **An initial failure settles both promises:** `sub_ack(ok=false, e)`, a local `INVALID_INPUT` topic, or `CAPABILITY_UNAVAILABLE` when `welcome` doesn't advertise the service rejects `ready` with `e` **and** resolves `closed` with `e`, and the subscription leaves the replay table. A later server `sub_close { e }` resolves `closed` with `e`. A failed replay after a reconnect does too, and also rejects `ready` with `e` when `ready` has not resolved yet (a subscription that was still pending when the connection dropped). Either way the subscription is marked closed synchronously: `isClosed` and `closeError` are set in that turn, before `closed` resolves, so code that runs later (a `reconnected` listener) reads the closure without waiting for promise reactions.
  - **Wire state is per connection** (wire §6): a subscription is *pending* from its `sub_open` on the current connection until that connection's `sub_ack(ok)`, then *active*. A replay re-sends `sub_open`, so a subscription is pending again until its replayed `sub_ack(ok)`, even though its `ready` resolved long ago.
  - A transient disconnect on a reconnectable transport leaves pending and active subscriptions in the replay table (wire §6): a pending `ready` keeps waiting, and both replay on the next `welcome`.
  - `ready` and `closed` have internal no-op rejection handlers attached, so ignoring them never raises an unhandled rejection.
  - A throwing callback is reported via `reportError` and does not end the subscription. (Everywhere in these documents, *reported via `reportError`* means `typeof reportError === 'function' ? reportError(err) : console.error(err)`, so a runtime without `reportError` still logs it.)
  - `unsubscribe()` sends `sub_close` (if `sub_open` was sent on the current connection), removes the entry from the replay table, sets `isClosed` (with `closeError` `undefined`), rejects a pending `ready` with `CANCELLED` and resolves `closed` with `undefined`. A subscription active on the current connection releases its permit at once; one pending on it (including a replay whose `sub_ack` has not arrived yet) keeps the permit until its `sub_ack` arrives (wire §6), so later subscriptions wait in the local queue instead of meeting `RATE_LIMITED`; one not sent on the current connection holds no permit.
  - A non-production client (§1, development warnings) logs one `console.warn` the first time a subscription has to queue above `MAX_SUBS` (256 live subscriptions on one client is almost always a leak).
- **Reverse-call handlers (`handle.<name>`):**
  - Registration is local and always accepted, even when the service isn't advertised: the handler simply never runs.
  - Each handler receives `(input, { signal })`; an inbound `cancel` aborts `signal`, and the client still sends one terminal reply.
  - Modes:
    - `single`: run the sole handler. Registering again replaces the previous handler; each `off()` is identity-checked, so an older registration's `off()` never removes its replacement.
    - `stack` (LIFO): run handlers newest-first, one at a time, until one returns `{ handled: true }`; if all decline, reply `{ handled: false }`. Before each handler, check `signal.aborted` and reply `CANCELLED` if it is set. A handler that throws stops the walk, and the reply carries its error (a user-thrown `NO_HANDLER` → `INTERNAL`).
    - `all`: run every handler concurrently (`Promise.all`) and reply with a non-empty array.
  - Zero handlers (including a service never bound with `ipc.use`) → `NO_HANDLER`. A bound service at a different version → `VERSION_MISMATCH`. User code throwing `NO_HANDLER` → `INTERNAL`.

### Helpers
```ts
export function fromReadableStream<T>(rs: ReadableStream<T>): AsyncIterableIterator<T>;
export function abortable<T>(iter: AsyncIterable<T>, signal: AbortSignal): AsyncIterableIterator<T>;
```
- `fromReadableStream` returns an explicit iterator object (not an `async function*`) whose `[Symbol.asyncIterator]()` returns itself, so `fromReadableStream(file.stream())` is directly a `c2s` producer. `next()` calls `reader.read()`. `return()` calls `reader.cancel()` directly, which unblocks a pending `read()`, then `releaseLock()`.
- `abortable` races `next()` against `signal`. On abort it calls `it.return?.()` **without awaiting it** (a generator blocked in its own `await` settles that `return()` later, and its errors are swallowed) and throws `CANCELLED` at once.

### Bridges
`lifecycle`, `capabilities`, `session` and `endpoint` are **stable objects per client** (destructuring them, as `src/ipc.ts` does, is safe), and their `state`, `current` and `ready` are **live getters** returning immutable snapshots that work with React 19 `useSyncExternalStore`. All `.on.*` hooks return `() => void`, and attaching any `.on.*` listener triggers lazy connect (wire §7).
- **`lifecycle`:**
  - `state` follows `wire §7`.
  - `ready()` is idempotent per client (calls share one promise) and resolves on `readyAck`. Once called, `ctrl ready` is re-sent on **every** `welcome(ok=true)` (same identity, identity change, or the reconnect after `sessionRevoked`; wire §7), so it stays pending across transient drops and the host always learns that the document is mounted. It rejects only when the client reaches a terminal state: `closed` (`DISCONNECTED`, or the `welcome(ok=false)` error) or `version_mismatch` (`VERSION_MISMATCH`). Like `Subscription.ready`, the returned promise has an internal no-op rejection handler, so `void lifecycle.ready()` never raises `unhandledrejection`; the app sees the terminal state through `state`. If `session.reauthenticate()` or `session.signOut()` later revives the client from `closed` (a reconnectable transport, wire §7), the rejected promise is dropped: `ctrl ready` is re-sent on the next `welcome(ok=true)` as before (it was called), and the next `ready()` call returns a fresh promise that resolves on that `readyAck`.
  - `on.deepLink`: client side of the deep-link rules in `wire §7` (held until the first listener; listeners run sequentially; a throwing listener is reported and later links still run).
  - `on.appStateChange`, `on.stateChange`.
  - `on.reconnected` fires from a microtask the client queues once the replayed `sub_ack`s have settled; every failed replay is already marked closed (`isClosed`, `closeError`) by then (wire §7). In an iframe child it fires the same way on the parent's `port_ctrl reconnected` (§4).
- **`capabilities`:**
  - `ready` is `false` until the first `welcome(ok=true)` and `true` afterward. Across a transient reconnect it keeps the last-known services, so `has()` does not flicker, and each later `welcome` replaces them.
  - `has(service, member?)` is `false` before the first `welcome`, when the service is absent, or when its version differs.
  - `on.change` fires whenever `ready` or the advertised services change.
- **`session`:** `ready`, `current`, `reauthenticate()` (`wire §7`; every call supersedes the attempt in progress), `signOut()` (`wire §7`: local sign-out in one turn, then an anonymous reconnect; works offline), `on.change` (fires whenever the published principal changes: identity, roles-only, or `sessionRevoked` / `signOut()` → `null`), `on.revoked`.
- **`endpoint`:** `current`, `on.change`.

### React (`/react`)
Every hook subscribes through the bridges and **triggers lazy connect on mount**, so the four state hooks behave alike.
- `useSession(ipc)` returns `{ ready, current }`.
- `useLifecycleState(ipc)` returns the current `state`. `useEndpoint(ipc)` returns `EndpointId | null`.
- `useCapability(ipc, service, member?)` returns a `boolean`.

```ts
export function useSyncedResource<T, E extends { rev: number }>(ipc: IpcClient, opts: {
  key: string | number;
  load: (signal: AbortSignal) => Promise<{ rev: number; data: T }>;
  subscribe: (onEvent: (ev: E) => void) => Subscription;
  apply: (data: T, ev: E) => T;
}): { data: T | undefined; error: RpcError | null; loading: boolean; refresh(): void };
```
`ipc` is passed explicitly, like `useSession(ipc)`: it is the client whose `session.on.change` and `lifecycle.on.reconnected` the hook follows, and it must be the client that `subscribe` uses.

**Revision contract:** `rev` is **contiguous per topic**. Each emitted event is `+1`, and the snapshot's `rev` is the revision of the last event it includes. Concurrent writers may emit out of order (rev 5 enqueued before rev 4); the hook self-heals, because 5 is a gap that triggers a reload and the late 4 is then `≤ lastRev` and ignored. Every subscriber must therefore see every `rev`: such topics are published with `emit` / `router.emit`, never `emitTo`, whose subset delivery would leave gaps for the other subscribers.

`load`, `subscribe` and `apply` live in a ref, so the effect is keyed only on `ipc` and `key`. The hook keeps **two separate guards**, so a reload never silences its own live subscription:
- **`loadGen`**, bumped by every `start()`, every `reload()` and every Closure (below): a `load` result (or rejection) whose `loadGen` is no longer current is ignored.
- **`currentSub`**, replaced only by `start()`: a `sub.ready` or `sub.closed` reaction runs only while `sub === currentSub`. A `reload()` (after a gap, a reconnect or `refresh()`) therefore never makes the open subscription's later `closed` (a revocation, say) be ignored, while a subscription that `start()` replaced can no longer touch the hook's state.

The hook runs two procedures:
- **`start(mode)`**: `fresh` on mount, `key` change and identity change; `retry` on `refresh()` while the subscription is closed, and on the next `reconnected` after a closure that did not lose access (see Closure below).
  1. Abort any in-flight `load` and unsubscribe the previous subscription. `fresh`: clear `data` and `error` and set `loading = true`. `retry`: keep the current `data` and `error` on screen. Record the identity it starts under: `(tenantId, userId)` of `ipc.session.current` if `ipc.session.ready`, otherwise **`unset`**.
  2. **Turn buffering on, then** `sub = subscribe(onEvent)`, so events that arrive before `ready` are kept, and attach the closure reaction directly (`sub.closed.then(…)`). `await sub.ready`. If `ready` rejects, stop: the same error also resolves `sub.closed` (§3, Signals), and that reaction handles it.
  3. Run `reload()`.
- **`reload()`** (after `ready`, on a revision gap, on `reconnected` while the subscription is open, on `refresh()` while it is open, and after a buffer overflow):
  1. Abort any in-flight `load`. Buffer incoming events (already on when called from `start()`; max 256). An event that would be the 257th is dropped and sets an **overflow** flag instead; the in-flight `load` is never aborted for it.
  2. `await load(signal)`.
  3. **Success:** set `data` and `lastRev`, clear `error` and set `loading = false`. Then, without overflow, drain the buffer and turn buffering off; with overflow, discard the buffer, clear the flag and run `reload()` exactly once more (buffering stays on), because the dropped events may be newer than the snapshot.
  4. **Failure** (an aborted `load` is ignored): turn buffering off, drop the buffer and forget `lastRev`, so events are ignored until the next successful reload.
     - `DISCONNECTED`: leave `data` and `error` as they are. The reconnect replays the subscription and fires `lifecycle.on.reconnected`, which reloads.
     - `FORBIDDEN` / `UNAUTHENTICATED` (the snapshot was refused): handled exactly like a closure with that code (below). The hook unsubscribes its still-open subscription, clears `data`, sets `error` and `loading = false`, and waits for `refresh()` or an identity change, so a refused snapshot never leaves stale data under a live feed.
     - Anything else (including retryable `TIMEOUT` and `RATE_LIMITED`): set `error`, keep the last `data`, and set `loading = false`. `refresh()` or the next `reconnected` retries.

`loading` is `true` only from a `fresh` `start()` until its first reload succeeds or an error or closure is recorded. Background reloads (gap, reconnect, `refresh()`) and `retry` starts keep the current `data` on screen with `loading = false`.

Each event is then handled the same way:
- No `lastRev` (a reload failed) → ignore.
- `ev.rev <= lastRev` → ignore (already included in the snapshot, or a duplicate).
- `ev.rev === lastRev + 1` → `data = apply(data, ev); lastRev = ev.rev`.
- Otherwise (a gap) → `reload()`.

Closure, reconnect, errors and identity:
- **Closure** (`sub.closed` resolves with `e`, for example a failed initial `sub_ack`, a `FORBIDDEN` revocation, a `TIMEOUT` from the server's subscribe deadline or a failed replay; or a `load` refused with `FORBIDDEN` / `UNAUTHENTICATED`), in one turn: bump `loadGen`, abort any in-flight `load` (so a late snapshot can never resurrect revoked data), forget `lastRev`, set `error = e` and set `loading = false`. Then by code:
  - **`FORBIDDEN` / `UNAUTHENTICATED`** (access lost): clear `data`, and unsubscribe the subscription if it is still open (a refused `load`). Only `refresh()` (or an identity change) starts it again; `reconnected` does not.
  - **Anything else** (`RATE_LIMITED`, `TIMEOUT`, `INTERNAL`, `CAPABILITY_UNAVAILABLE`, …): keep the last `data` on screen. `refresh()` or the next `reconnected` runs `start('retry')`.

  The hook never calls `load` on a closed subscription. `closed` resolving `undefined` (the hook's own unsubscribe) is ignored.
- **Reconnect:** the hook decides from the subscription's **synchronous** state (`sub.isClosed`, `sub.closeError`, which the client sets before firing `reconnected`, wire §7), never from the order of promise reactions, so it needs no deferral and no per-reconnect bookkeeping:
  - while the hook is waiting after lost access (Closure, above), nothing;
  - `sub.isClosed` with a `closeError` of `FORBIDDEN` or `UNAUTHENTICATED`: nothing (its closure reaction clears `data`, whether it ran before or runs after);
  - `sub.isClosed` with any other `closeError`, including a replay that failed in this very reconnect: `start('retry')`, which replaces `currentSub`, so that subscription's own closure reaction is a no-op if it has not run yet;
  - otherwise (open): `reload()`. A `start()` still awaiting `sub.ready` across the drop then runs its own `reload()` once `ready` resolves, which aborts this one, so a reconnect during a start costs at most one aborted `load`.

  The retry is a single fresh `sub_open` bounded by the server's `SUBSCRIBE_TIMEOUT`, and if it fails it waits for the *next* `reconnected` or `refresh()`, so it cannot loop. A failed replay therefore never triggers a `load` on its closed subscription, in a top-level client and an iframe child alike.
- **Error typing:** `error` is always `RpcError | null`. A non-`RpcError` thrown by `load` is wrapped as `INTERNAL`.
- **Identity:** the hook listens to `ipc.session.on.change`. If the recorded identity is `unset`, the first published identity is adopted **without** restarting (a hook mounted before the first `welcome` is already subscribed under it). Afterwards, when the published `(tenantId, userId)` differs from the recorded one (a `null` session counts as anonymous), it runs `start('fresh')` (subscribe first, then load). An `alice → bob` switch therefore re-renders Bob's data, not a stuck `UNAUTHENTICATED`. A roles-only change does not restart.

#### `<IpcIframe>` (M4)
The component form of `attachIframe` (§4), so an app embeds a plugin without writing the origin check, principal keying or stopped state itself. `attachIframe` stays the low-level primitive.
```ts
export function IpcIframe(props: {
  ipc: IpcClient;
  src: string;                    // resolved against location.href
  origin: string;                 // the approved http:/https: plugin origin: src must resolve to it, and it must differ from the page's origin
  allow: readonly AllowEntry[];   // read when a plugin mounts; a new array takes effect on the next mount
  sandbox?: string;               // default 'allow-scripts'; checked during render with attachIframe's token rule (§4, parent step 1)
  title?: string; className?: string; style?: CSSProperties;
  renderStopped?: (reload: () => void) => ReactNode; // default: <p role="alert">This plugin stopped. <button>Reload plugin</button></p>
}): ReactElement | null;
```
- **During render** (before any `<iframe>` exists), it throws an `Error` unless all of these hold:
  - `origin` is a concrete web origin: `originOf(origin) === origin` (§1) and it starts with `https://`, or with `http://` when the page itself is on `http:` or the plugin host is loopback (`localhost`, `127.0.0.1`, `[::1]`), so local development works while an `https:` page never embeds a plain-`http:` plugin (which the browser would block as mixed content). This rejects `'null'`, so a `data:`, `blob:`, `file:` or `javascript:` `src` (whose WHATWG origin is `'null'`) can never pass;
  - `originOf(new URL(src, location.href).href) === origin`;
  - `origin !== originOf(location.href)`;
  - the `sandbox` tokens pass `attachIframe`'s rule (§4, parent step 1), so a bad prop fails before the plugin loads, not in an effect after it.

  It renders `null` until `ipc.session.ready`, so the first mount already runs under the real principal.
- **Per plugin:** everything below is keyed by the resolved `href` and the current `(tenantId, userId)`, so a URL change or an account switch mounts a fresh plugin (fresh document, fresh grant, no stopped state).
- **Per mount:** renders `<iframe key={mounts} src sandbox title className style>` and, in an effect keyed on `mounts`, returns `ipc.attachIframe(el, { allow, onDetached })` as its cleanup. A plugin that reloads or navigates itself is re-attached in place by `attachIframe` (§4, parent step 2), so it needs no remount. `onDetached`:
  - `'sessionChanged'`: nothing; the principal key above mounts a fresh plugin;
  - `'stopped'` (the parent client ended for good, or the child broke the protocol): show `renderStopped(reload)`, where `reload` clears the stopped state and bumps `mounts`.

---

## 4. Sandboxed Iframes: Parent-Side Proxy (M4, VS Code Webview Pattern)

The server never learns that iframes exist. `ipc.attachIframe` runs a small proxy on the adopted `MessagePort`, and the proxy has two faces:
- **Toward the child it is a server.** It runs the router's own connection layer on the port (frame-size check, envelope validation, phases, ID rules, stream direction, byte credit, the single-terminal-frame rule and the caps), so any frame the child gets wrong ends the child's session (`'stopped'`) and never reaches the parent's connection.
- **Toward the server it is an ordinary client.** It decodes each allowed op's input with the contract's strict codec and issues it through the parent client's own `ServiceProxy` for that service (`ipc.use(entry.service)`), then encodes the result for the child with the contract's encode codec. The parent connection therefore only ever carries frames the parent client produced itself.

The trust boundary does not change: the parent already holds every capability it grants. The server sees the plugin's operations as the parent view's operations (`ctx.endpoint.frameId === 'main'`), so grant a plugin only what the parent view may do. The whole authoring surface is `allowService`, `<IpcIframe>` (§3) or the lower-level `ipc.attachIframe(el, { allow, onDetached? })`, and the child's `createIpc({ mode: 'iframe', parentOrigins })`.

```ts
export interface AllowEntry { readonly service: AnyServiceContract; readonly calls: readonly string[]; readonly streams: readonly string[]; readonly signals: readonly string[] }
export function allowService<S extends AnyServiceContract>(service: S, members: {
  calls?: readonly CallName<S>[];
  streams?: readonly StreamName<S>[];
  signals?: readonly SignalName<S>[];   // clientCalls can never be granted
}): AllowEntry;
```
Grants are **member-level**, not per-topic: an allowed signal may be subscribed with any topic that the server's `onSubscribe` accepts for the parent's principal. `allowService(hostService, …)` throws: a plugin never drives its parent's window (`closeView`, `openView`) or receives its drops. `attachIframe` throws if two `allow` entries name the same service.

| Message | Dir | Shape | Meaning |
| :--- | :--- | :--- | :--- |
| `iframe-hello` | child → parent (`window.postMessage`) | `{ t: 'iframe-hello', proto: 1, nonce }` + transferred port | `nonce`: 128-bit random hex, fixed for the child document |
| `accepted` | parent → child (port) | `{ t: 'port_ctrl', op: 'accepted' }` | Child adopts this port and closes the other candidates |
| `reconnected` | parent → child (port) | `{ t: 'port_ctrl', op: 'reconnected' }` | The parent client fired `lifecycle.on.reconnected`; the child fires its own, so its `useSyncedResource` reloads |
| `closing` | child → parent (port) | `{ t: 'port_ctrl', op: 'closing' }` | Sent on `pagehide` or a deliberate `close()`; the parent ends that document's session |
| `detached` | parent → child (port) | `{ t: 'port_ctrl', op: 'detached' }` | Terminal; child goes `closed` |

All other port traffic is ordinary wire frames: strings and binary frames. Both sides send binary as an **exact-sized copy**: `const owned = bytes.slice(); port.postMessage(owned, [owned.buffer])`. Transferring the caller's own buffer would hand the untrusted child the rest of a pooled `ArrayBuffer` behind the view and detach it under the caller (wire §1, invariant 2).

**Child (`createIpc({ mode: 'iframe', parentOrigins })`):**
1. Validate `parentOrigins` **synchronously in `createIpc`**, which throws a `TypeError` for an empty list or any invalid entry (a typo fails at startup, not as a silent 10 s handshake timeout). An entry is valid iff `originOf(entry) === entry` (§1): an `http:`/`https:` origin (including the packaged Windows desktop origin `https://com.example.myapp.app.localhost`), or a packaged custom-scheme origin such as the macOS `app://com.example.myapp`; `'null'`, `'*'`, paths, queries, fragments, userinfo, a port on a custom scheme and the `file`, `data`, `javascript`, `blob` and `about` schemes are rejected (`ws:`/`wss:` entries are accepted by `originOf` but never match a parent page).
2. Post `iframe-hello` with a **fresh `MessageChannel`** to each `parentOrigin` as the explicit target origin (never `'*'`) at once, then after 50, 100, 250, 500 and 1000 ms, then every 1000 ms until accepted or 10 s have passed (about 14 attempts). Keep the candidate ports.
3. On the first `accepted`, adopt that port, close the others and run the normal client over it (`hello` → `welcome` …) **without `HANDSHAKE_TIMEOUT`**: the parent's own client enforces it on the real connection, and `detached` is the child's terminal signal. If 10 s pass without acceptance, the child closes every candidate port and the state becomes `closed` (`DISCONNECTED`).
4. On `pagehide` or `close()`, post `closing`. `session.reauthenticate()` rejects `CAPABILITY_UNAVAILABLE`, and `session.signOut()` does nothing.
5. **Local caps:** the child queues above 32 calls, 4 streams and 64 subscriptions (the plugin share, below), holding each permit until the op's terminal frame from the proxy (or, for an active subscription, until it sends `sub_close`), exactly as a top-level client does against a server.
6. On `reconnected`, fire `lifecycle.on.reconnected` from a microtask, as a top-level client does (the proxy has already posted every failed subscription's terminal frame, parent step 3). On `detached`, go `closed`. A reload or full navigation inside the iframe is a new document with a new nonce, which the parent re-attaches in place (parent step 2), so a plugin may use full-page navigation.

**Parent (`ipc.attachIframe(el, { allow, onDetached? })` → cleanup):**
1. Split `el.getAttribute('sandbox')` on ASCII whitespace (ignoring empty tokens). Throw unless it contains `allow-scripts`, or if it contains `allow-same-origin` or any `allow-top-navigation*` token. This is strict opaque-origin sandboxing: without `allow-same-origin` the child's origin is `'null'`, so it can never reach the app origin's cookies, storage or DOM, and without `allow-top-navigation*` it cannot navigate the app away. (VS Code webviews isolate differently, with a distinct `vscode-webview://` origin plus `allow-same-origin`; this library has no such per-plugin origin, so it requires the opaque one.) Other tokens (`allow-forms`, `allow-popups`, `allow-modals`, `allow-downloads`, …) are the app's choice.
2. Accept a hello only if `el.contentWindow !== null && event.source === el.contentWindow` (a detached `<iframe>` has a `null` `contentWindow`, which must never match a `null` `event.source`), `event.origin === 'null'`, the frame is a well-formed `iframe-hello` and `event.ports[0]` is a `MessagePort`. The `message` listener stays installed until the attach ends, and each accepted document gets its own **session** (its port, its proxy state and its relayed ops):
   - **First nonce:** adopt the port, start a session and post `accepted`.
   - **Same nonce as the current session** (a retry): close the extra port.
   - **Different nonce** (the iframe reloaded or navigated itself, as VS Code webviews reload in place): end the current session (post `detached` on its port, close it, cancel its relayed ops) and start a fresh session on the new port with the same grant. Nothing is remounted and `onDetached` is not called.
   - **`closing`** from the child ends its session the same way and keeps listening, so a plugin that reloads itself comes back on its own.

   No `load` listeners or pings are needed: a new document never holds the old port, and its hello carries a new nonce. Which documents may load in the frame at all is enforced by the page's CSP `frame-src` (Plugin hosting, below), never by the hello.
3. **Proxy behavior** (per session):
   - **Handshake:** on the child's `hello`, the proxy triggers the parent's lazy connect and awaits the parent `welcome`, then answers locally:
     - `session` is redacted (`{ userId: null, tenantId: null, roles: [] }`).
     - `endpoint` is `{ ...parentEndpoint, docId: <random>, frameId: <random>, viewKind: 'iframe', origin: 'null' }`: the child gets a fresh opaque `docId` (128 random bits, hex) per session, never the parent's, which on a shell is the document's channel token (wire §8).
     - `services` is every `allow` entry whose pinned `version` equals the parent's advertised version, with members intersected with the parent's advertised members. `clientCalls` are never included.

     If the parent ends in `closed`/`version_mismatch`, the attach detaches with `'stopped'`. `ctrl ready` is answered with `readyAck` locally.
   - **Child-side protocol (server role):** every child frame is checked exactly as a router checks a client's (wire §3 layers 1–2, §4 phases and IDs, and the §5–§6 stream direction, byte credit, `stream_end` and subscription states), by the same internal connection code. A violation, a frame above `MAX_FRAME_BYTES` or a non-wire object on the port detaches with `'stopped'`. Each open is then checked against the grant by `(service, version, member)` (`FORBIDDEN` outside it, `VERSION_MISMATCH` for another version) and its `i`/`topic` decoded with the contract's strict codec (`INVALID_INPUT` for that op only). An open above the child's caps (32 / 4 / 64) is answered `RATE_LIMITED`, as a server answers one above `MAX_*`; a conforming child never sees it.
   - **Forwarding (client role),** through the parent's `ServiceProxy` for the service, with an `AbortSignal` per op that a child `cancel` aborts:
     - **Calls:** `bound[m](input, { signal })`; the result or error is the child's `reply`.
     - **`s2c` streams:** iterate `bound[m](input, { signal })` and send each chunk to the child within the credit the child grants, so a slow child pauses the parent's stream (the proxy holds at most one window).
     - **`c2s` streams:** `bound[m](input, chunks, { signal })`, where `chunks` yields the child's chunks. The proxy sends the child its first `stream_credit` (one window) only when the parent upload first pulls from `chunks`, which happens after the server's own first `stream_credit`, so a child upload (even a 0-byte one) still waits for the server; it then grants back what the parent upload has taken, so it holds at most 1 MiB per stream and a child upload waits at the parent's `DATA_HIGH_WATER` like any upload.
     - **Subscriptions:** `sub = bound.on[n](topic, onEvent)`. The child subscription is **acked** by whichever comes first, `sub.ready` resolving or the first `onEvent`: that moment posts `sub_ack(ok)` and marks it acked, and `onEvent` then posts the `sub_event`. The parent client delivers events only after its own `sub_ack(ok)`, so an event proves the subscription active, and `sub_ack(ok)` always precedes every `sub_event` on the child port even when the parent's `sub_ack` and first event arrive in one batch (the `ready` reaction runs a microtask after the synchronous `onEvent`). When the parent marks `sub` closed with `e` (`sub.isClosed`), post `sub_ack(ok=false, e)` if it is not acked yet, else `sub_close { e }`. A child `sub_close` calls `sub.unsubscribe()` and, for an unacked subscription, posts `sub_ack(ok=false, CANCELLED)`. Because `ready` resolves exactly once, a subscription that was still pending when the parent's connection dropped gets its child `sub_ack(ok)` from the replayed `sub_ack`, and an already-acked one gets nothing more from a replay.

     Results, events and domain errors are encoded for the child with the contract's encode codec, so `bigint`s, applied defaults and domain-error `details` reach the child **value-identical** to what the parent client decoded. A reply that does not fit `MAX_FRAME_BYTES` once encoded for the child is replaced by `INTERNAL` (the callee-side rule, wire §3); such an event is dropped and logged, as a client drops an undecodable one. The parent's own local outcomes (`DISCONNECTED`, `CANCELLED`, `CAPABILITY_UNAVAILABLE`, `PAYLOAD_TOO_LARGE`, …) reach the child as that op's terminal error.
   - **One shared plugin pool per parent client:** the ops that every attached iframe relays through one parent client share **32 calls, 4 streams and 64 subscriptions** in total. The parent client counts a relayed op against this pool on top of its connection caps and holds that permit exactly as long as the connection permit (until the parent op's terminal frame, wire §6); relayed ops above the pool wait in the parent client's queue. So the app's own ops always have at least 96 calls, 12 streams and 192 subscriptions, however many plugins are busy, and a child's open-and-cancel churn never holds more than the pool: a cancelled op keeps its pool permit until the server's terminal frame while the child's next op waits in the parent queue (a cancel of an op still queued there frees it at once, with nothing sent).
   - **Parent reconnect:** relayed in-flight calls and streams fail with retryable `DISCONNECTED` (the parent's own rule), relayed subscriptions replay inside the parent client, and new child ops queue in the parent client. When the parent fires `lifecycle.on.reconnected`, the proxy first posts the terminal frame of every relayed subscription that the parent has marked closed (`sub.isClosed`) and it has not reported yet, then posts `port_ctrl reconnected`, so the child sees each failure **before** `reconnected`, as a top-level view does, whatever order promise reactions run in.
   - **Identity baseline:** at `attachIframe`, the proxy records the parent's `(tenantId, userId)` if `ipc.session.ready`, otherwise **`unset`**. An `unset` baseline adopts the first published identity without detaching (as `useSyncedResource` does), so attaching before the parent's first `welcome` is safe; any later `(tenantId, userId)` change detaches.
   - **Detach:** a parent **identity change** or `sessionRevoked` detaches with `'sessionChanged'`, because the grant was issued under the old principal (`<IpcIframe>` then mounts a fresh plugin document, so no plugin state crosses accounts). A parent client that ends `closed`/`version_mismatch`, or a child protocol error, detaches with `'stopped'`. Detaching ends the current session (posts `detached`, closes the port, cancels every relayed op and unsubscribes), removes the window listener and calls `onDetached(reason)`. The cleanup function detaches without calling `onDetached`.
   - **Never forwarded:** reverse calls, deep links and `appState`.

**Plugin hosting:** an opaque-origin child requests `type="module"` scripts in CORS mode with `Origin: null`, so the plugin origin must serve its scripts with `Access-Control-Allow-Origin: *`. An opaque origin also has no `localStorage`, `sessionStorage`, IndexedDB, cookies or service workers (each throws or is unavailable), so a plugin keeps state in memory or asks the app through a granted service. **The parent page's CSP `frame-src` must list exactly the approved plugin origins**, on the web as in the desktop shell (whose default CSP allows only `'self'` and its media origin, §8; add them with `ui.csp.frameSrc`). It is the control that enforces the plugin origin: a sandboxed child's messages always arrive with origin `'null'`, so the parent can only check that a hello came from that `<iframe>`, while `frame-src` (which also applies to redirects) stops a redirect or a compromised plugin host from loading any other origin into the frame. `frame-src` is page-wide, not per `<iframe>`: with several approved plugin origins, a redirect could still put one approved plugin into another's frame (with that frame's grant), so plugins that must stay apart from each other are embedded on separate pages, each listing only its own origin.

---

## 5. Router (`createRouter`)

### Public types
```ts
/** wire §2. The server only sees top-level endpoints (frameId 'main'); viewKind 'iframe' and origin 'null' appear only in
 *  an iframe child's own endpoint bridge (§4). */
export interface EndpointId {
  readonly viewId: string; readonly docId: string; readonly windowId: string; readonly frameId: string;
  readonly viewKind: 'window' | 'tab' | 'dialog' | 'iframe'; readonly origin: string;
}
/** A deep link (ctrl deepLink, wire §2 and §7): each string ≤ 4096 UTF-8 bytes; query and hash keep their '?' / '#'. */
export interface AppRoute { readonly path: string; readonly query: string; readonly hash: string }
export interface PrincipalInit {
  readonly userId: string | null; readonly tenantId: string | null; readonly roles: readonly string[];
  /** Server-only (never sent in welcome): the credential's session, so revokeSessions can drop just this session. */
  readonly sessionId?: string;
  /** Server-only, epoch ms: the router plainly closes the connection at this time (wire §7, credential expiry).
   *  A non-finite value counts as already expired. */
  readonly expiresAt?: number;
  /** Server-only (never sent in welcome): app-defined facts from the credential (plan, scopes, org settings) that
   *  handlers and middleware read as ctx.auth.claims, like Socket.IO's socket.data or a tRPC createContext result.
   *  Validated as t.json() values when authenticate() returns (an invalid value is logged and the connection closes
   *  without welcome, like a throwing authenticate()). */
  readonly claims?: Readonly<Record<string, JsonValue>>;
}
export interface AuthInfo extends PrincipalInit {
  /** For tenant-scoped (multi-org) handlers. Throws RpcError('UNAUTHENTICATED') when userId is null (signed out) and
   *  RpcError('FORBIDDEN') when only tenantId is null (signed in, but this needs a tenant the user does not have). */
  require(): { readonly userId: string; readonly tenantId: string; readonly roles: readonly string[] };
  /** For handlers that serve tenantless (B2C) users too. Throws RpcError('UNAUTHENTICATED') only when userId is null. */
  requireUser(): { readonly userId: string; readonly tenantId: string | null; readonly roles: readonly string[] };
}
export declare const Principal: {
  anonymous(): PrincipalInit; // { userId: null, tenantId: null, roles: [] }; every other principal is a plain object literal
};
export interface AuthContext { readonly origin: string; readonly cookies: Readonly<Record<string, string>>; readonly helloAuth?: Readonly<Record<string, string>> }
export interface PeerMeta {
  readonly origin: string; readonly cookies: Readonly<Record<string, string>>;
  /** Host-assigned (shells, MemoryPair; TrackedView, §6, so never 'iframe'); its docId is authoritative and hello.docId is ignored.
   *  Without it (WS) the router derives { viewId: docId, docId, windowId: docId, viewKind: 'tab' } from hello.docId (wire §2). */
  readonly endpoint?: TrackedView;
}
export interface SessionInfo { readonly auth: AuthInfo; readonly endpoint: EndpointId }
export interface OpMeta { readonly service: string; readonly member: string; readonly kind: 'call' | 'stream' | 'subscribe' }
export type Middleware = (meta: OpMeta, ctx: Ctx<AnyServiceContract>, next: () => Promise<unknown>) => Promise<unknown>;

export interface Ctx<S extends AnyServiceContract> {
  readonly auth: AuthInfo; readonly endpoint: EndpointId; readonly signal: AbortSignal;
  readonly router: Router; // the router dispatching this op (Socket.IO's `io`): callClient, revokeSessions, emit to other services
  emit<N extends SignalName<S>>(signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>): Promise<void>;
  emitTo<N extends SignalName<S>>(target: Target, signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>): Promise<void>;
  revokeSubscriptions<N extends SignalName<S>>(signal: N, topic: TopicIn<S, N>, who?: { userId?: string }): Promise<void>; // tenant = ctx.auth.tenantId
  /** A typed domain error of S, to throw (contracts §2): `throw ctx.error('LIST_LIMIT_REACHED', 'Maximum of 100 lists.', { max: 100 })`.
   *  DomainErrorDetailsArgs<S, C> is [] for a unit error (z.object({})) and [details: z.input<S['errors'][C]>] otherwise. */
  error<C extends DomainErrorCode<S>>(code: C, message: string, ...details: DomainErrorDetailsArgs<S, C>): RpcError;
}
/** keyof S['errors'] & string; never for a service without `errors`. */
type DomainErrorCode<S extends AnyServiceContract> = keyof NonNullable<S['errors']> & string;

/** Pino-style; `console` satisfies it. */
export interface IpcLogger { warn(obj: object, msg: string): void; error(obj: object, msg: string): void }

export interface RouterOptions {
  /** null → welcome(ok=false, UNAUTHENTICATED). A throw/rejection is logged and the transport closes without welcome (the client retries). */
  authenticate(ctx: AuthContext): PrincipalInit | null | Promise<PrincipalInit | null>;
  /** Default: log + INTERNAL with ref. A throw, a non-RpcError result or one too large to send → logged, bare INTERNAL (§5, step 7). */
  onInternalError?(err: unknown, meta: OpMeta, ctx: Ctx<AnyServiceContract>): RpcError;
  serviceMiddleware?: readonly Middleware[];
  logger?: IpcLogger; // default: console
  /** Fires once when a welcomed connection closes, for any reason, after its subscriptions are removed (Socket.IO `disconnect`). Use it to emit presence departures. A throw is logged. */
  onConnectionClosed?(session: SessionInfo): void;
}

/** undefined → ctx.auth.tenantId inside handlers; outside them 'local' on a router with a shell view tracker installed
 *  (a desktop shell) and INVALID_INPUT on any other router (§5 Target); null → tenantless connections. */
export interface TargetOpts { readonly tenantId?: string | null }
export interface Target { readonly kind: 'caller' | 'user' | 'view' | 'activePrimary' | 'window' } // opaque descriptor
export declare const Target: {
  caller(): Target;
  user(userId: string, opts?: TargetOpts): Target;
  view(userId: string, viewId: string, opts?: TargetOpts): Target;
  activePrimary(userId: string, opts?: TargetOpts): Target;
  window(userId: string, windowId: string, opts?: TargetOpts): Target;
};

/** The input of a client call, typed like a ServiceProxy call (§3): unit-input members take `{}` or nothing, every other
 *  input is required. ClientCallIn<S, M> is z.input of the member's input schema. */
type ClientCallArgs<S extends AnyServiceContract, M extends ClientCallName<S>> = IsUnitClientCallInput<NoInfer<S>, NoInfer<M>> extends true
  ? [input?: Record<string, never>, opts?: CallOptions]
  : [input: ClientCallIn<NoInfer<S>, NoInfer<M>>, opts?: CallOptions];

/** tenantId omitted → every tenant; null → tenantless connections only. `topic` never drives inference (NoInfer). */
export type SubscriptionFilter<S extends AnyServiceContract = AnyServiceContract, N extends SignalName<S> = SignalName<S>> =
  { tenantId?: string | null; userId?: string } &
  ({ service?: undefined } | { service: S; signal?: undefined } | { service: S; signal: N; topic?: TopicIn<NoInfer<S>, NoInfer<N>> });

export interface Router {
  register(service: RegisteredService): this; // duplicate service name throws
  attachConnection(transport: Transport, peer: PeerMeta, opts?: { handshakeTimeoutMs?: number }): { readonly connId: string; close(reason?: string): void };
  emit<S extends AnyServiceContract, N extends SignalName<S>>(service: S, signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>, opts?: TargetOpts): Promise<void>;
  emitTo<S extends AnyServiceContract, N extends SignalName<S>>(target: Target, service: S, signal: N, topic: TopicIn<S, N>, payload: PayloadIn<S, N>): Promise<void>;
  callClient<S extends AnyServiceContract, M extends ClientCallName<S>>(target: Target, service: S, member: M, ...args: ClientCallArgs<S, M>): Promise<ClientCallReply<S, M>>;
  /** Never rejects for a per-connection failure (each is an entry); rejects only for a caller-side error (invalid or oversize input). */
  callClients<S extends AnyServiceContract, M extends ClientCallName<S>>(target: Target, service: S, member: M, ...args: ClientCallArgs<S, M>):
    Promise<Array<{ ok: true; endpoint: EndpointId; value: ClientCallReply<S, M> } | { ok: false; endpoint: EndpointId; error: RpcError }>>;
  revokeSubscriptions<S extends AnyServiceContract = AnyServiceContract, N extends SignalName<S> = SignalName<S>>(filter: SubscriptionFilter<S, N>): Promise<void>;
  /** sessionId given → only that session's connections; tenantId omitted → every tenant, null → tenantless connections.
   *  Matches are detached synchronously, in this call's own turn (no longer targetable, inbound frames ignored); the
   *  promise resolves after each one's ≤ 250 ms sessionRevoked flush and transport close (never waits for a peer that
   *  stopped reading, wire §7). */
  revokeSessions(filter: { userId: string; sessionId?: string; tenantId?: string | null }, reason: string): Promise<void>;
}
export declare function createRouter(opts: RouterOptions): Router;

// ---- Service implementations (createService) ----
// For a contract S: CallIn<S, M> / StreamIn<S, M> = z.output of the input schema (Record<string, never> | undefined for
// zero-input members); CallOut<S, M> / StreamOut<S, M> = z.input of the output schema (void for unit outputs);
// TopicOut<S, N> = z.output of the topic. Required*/Optional* split members on `optionalCapability`.
type CallHandler<S extends AnyServiceContract, M extends CallName<S>> =
  (input: CallIn<S, M>, ctx: Ctx<S>) => CallOut<S, M> | Promise<CallOut<S, M>>;
type StreamHandler<S extends AnyServiceContract, M extends StreamName<S>> = IsS2c<S, M> extends true
  ? (input: StreamIn<S, M>, ctx: Ctx<S>) => AsyncIterable<Uint8Array>
  : (input: StreamIn<S, M>, chunks: AsyncIterable<Uint8Array>, ctx: Ctx<S>) => StreamOut<S, M> | Promise<StreamOut<S, M>>;
type CallImpls<S extends AnyServiceContract> =
  { [M in RequiredCallName<S>]: CallHandler<S, M> } & { [M in OptionalCallName<S>]?: CallHandler<S, M> | undefined };
type StreamImpls<S extends AnyServiceContract> =
  { [M in RequiredStreamName<S>]: StreamHandler<S, M> } & { [M in OptionalStreamName<S>]?: StreamHandler<S, M> | undefined };
type SubscribeImpls<S extends AnyServiceContract> =
  { [N in SignalName<S>]: (topic: TopicOut<S, N>, ctx: Ctx<S>) => boolean | Promise<boolean> };

/** A section is required exactly when the contract declares a member of that kind (and has a required member, for calls
 *  and streams); clientCalls need no server code, so `createService(editorService, {})` is valid. */
export type ServiceImpl<S extends AnyServiceContract> =
  ([RequiredCallName<S>] extends [never] ? { calls?: Partial<CallImpls<S>> } : { calls: CallImpls<S> }) &
  ([RequiredStreamName<S>] extends [never] ? { streams?: Partial<StreamImpls<S>> } : { streams: StreamImpls<S> }) &
  ([SignalName<S>] extends [never] ? { onSubscribe?: undefined } : { onSubscribe: SubscribeImpls<S> }) & {
    /** Capability policy only. Synchronous: evaluated per member when the connection's welcome.services is built (a false
     *  member is not advertised) and again at dispatch (§5, step 4). */
    canAccess?(member: ServiceMemberName<S>, session: SessionInfo): boolean;
  };
/** createMockRouter stubs (§9): every section and member optional; an omitted onSubscribe stub allows the subscription. */
export type PartialServiceImpl<S extends AnyServiceContract> = {
  calls?: Partial<CallImpls<S>>; streams?: Partial<StreamImpls<S>>; onSubscribe?: Partial<SubscribeImpls<S>>;
  canAccess?(member: ServiceMemberName<S>, session: SessionInfo): boolean;
};
/** Opaque: what createService returns and Router.register accepts. */
export interface RegisteredService { readonly service: AnyServiceContract }
export declare function createService<S extends AnyServiceContract>(service: S, impl: ServiceImpl<S>): RegisteredService;
```
The public `Router` stays this small. The shell-only seam (view tracker, `ready` hooks, deep-link and app-state delivery, `principalOf`) is reached through `shellSeamOf(router)` from `/host` (§6), never through `Router` itself.
- `createRouter` wraps the `PrincipalInit` returned by `authenticate` into an `AuthInfo` (adding `require()` and `requireUser()`); `sessionId`, `expiresAt` and `claims` stay on the server (`ctx.auth.sessionId`, `ctx.auth.claims`, also on `SessionInfo.auth` for `canAccess` and `onConnectionClosed`). A `MemoryPair`'s `auth` principal, which `pair.mountServer` passes to the router's internal test attach (§1, §9) in place of calling `authenticate()`, is wrapped the same way. A principal whose `expiresAt` has already passed, or is present but not a finite number (`!Number.isFinite(expiresAt) || expiresAt <= now`), is replaced by `Principal.anonymous()` with one logged `warn` (wire §7, credential expiry).
- Everything the router logs goes to `logger`: a throwing `authenticate()`, the default `onInternalError`, slow-consumer closes, protocol-error closes, undecodable reverse-call replies, and the one `warn` per cancelled operation whose handler has not settled 30 s after its `signal` aborted (naming `service.member`, wire §6).
- On `ctrl ready`, the router **always**, in one turn, marks the connection readied (it becomes the view's most recently readied connection for `sendDeepLink`) and enqueues `readyAck`; only **then** does it call the seam's `onReady` hook with the authoritative `docId`, if one is installed. A deep link that `onReady` sends therefore lands on this connection, after its `readyAck`. All per-connection router state (the readied mark, connection recency for `callClient` and `activePrimary`, its registry entries) is dropped when the connection closes, so on WS, where each connection is its own view (`viewId = docId`), nothing a view leaves behind outlives its last connection.
- **Reverse calls are router-initiated** in v0.1: handlers have no `ctx.callClient`. To ask the calling view from inside a handler, use `ctx.router.callClient(Target.view(userId, ctx.endpoint.viewId, { tenantId }), …)` with the handler's own `ctx.auth`. `Target.caller()` addresses the caller only for `ctx.emitTo`.
- `callClient`/`callClients` accept `{}` or `undefined` for unit-input client calls (`saveRequested`, `beforeClose`, `backRequested`) and omit `i` on the wire; every other input is required at compile time (`ClientCallArgs`). They decode each client reply with the contract's strip codec (unknown keys dropped, as a client decodes a server reply, wire §6); a `mode: 'all'` reply must be a non-empty array, and a reply that fails decoding settles that call (or that `callClients` entry) with `INTERNAL`, logged. The default `timeoutMs` is none, and a disconnect settles the call with `DISCONNECTED`.
- **`callClient` targets a view, not a connection** (use `callClients` to fan out). It tries the target's matching live connections **newest first** and moves to the next only when one replies `NO_HANDLER`, so a second `createIpc()` client or a stale HMR client in the same document never hides the real handler. It rejects **`NO_HANDLER`** when every match replies `NO_HANDLER` or the target matches no live connection. `timeoutMs` bounds the whole `callClient`, fall-through included, not each attempt.
- **`callClients` never rejects for a per-connection failure.** Every target connection yields one entry: a veto, a handler error, `DISCONNECTED`, or `TIMEOUT` once `timeoutMs` passes (which bounds the whole fan-out; still-pending entries settle as `TIMEOUT` and their calls are cancelled). It rejects only for a caller-side error such as invalid or oversize input.
- `router.emit` is the out-of-handler publish for webhooks, cron jobs and change feeds: it delivers to every subscriber of that topic in the tenant (`opts.tenantId`; omitting it is allowed only in a desktop shell, see `Target` below) that `onSubscribe` authorized. `router.emitTo` narrows delivery to a `Target`.
- `revokeSubscriptions` takes the object form because outside a handler there is no bound service. Its fields carry the same information as the in-handler `ctx.revokeSubscriptions(signal, topic, { userId })` and run through the same `TopicKey` canonicalizer (its TS-domain entry point, wire §3). Unlike `emit`, an omitted `tenantId` matches **every** tenant (revocation errs on the side of dropping more), and `tenantId: null` matches tenantless connections only. An invalid topic, or an empty filter (`{}`; use `revokeSessions` to drop everything of a user), rejects with `INVALID_INPUT`.

### Dispatch pipeline (calls, streams, subscriptions)
1. **Receipt & caps** (synchronous, on receipt; wire §5): over `MAX_CALLS`/`MAX_STREAMS`/`MAX_SUBS` (subscriptions count `subSlots`, §2 invariant 3) → `RATE_LIMITED`. Otherwise the open counts toward its cap from here until its slot is released by the writer's slot rule (wire §5: handler settled, and for a subscription that became active also removed, **and** its terminal frame or `sub_ack` handed to `transport.send()`). A call or stream then waits for dispatch while the writer is at `DATA_HIGH_WATER`, keeping only its envelope fields and the frame's raw text (its parsed value is dropped, and the text is parsed again at dispatch, wire §5); a subscription is dispatched at once, takes its `subSlots` slot (§2, invariant 3) and starts its `SUBSCRIBE_TIMEOUT`, which covers steps 2–6.
2. **Lookup:**
   - Unregistered service, or unknown member → `CAPABILITY_UNAVAILABLE`.
   - `v !== svc.version` → `VERSION_MISMATCH`.
   - The dispatcher never emits `NOT_FOUND`, which stays a domain code for handlers.
3. **`serviceMiddleware`** runs across all three kinds and owns `UNAUTHENTICATED`. It wraps steps 4–6 of the **open**; what `next()` resolves with depends on the kind:
   - **Calls and `c2s` streams:** the handler's result (for `c2s`, after the upload has been read). A rejection becomes the terminal `reply(ok=false, e)`. The sticky `maxBytes` code is applied **outside** the chain: once a `c2s` upload has exceeded `maxBytes`, the terminal reply is `PAYLOAD_TOO_LARGE` whatever the chain resolves or rejects with, so a middleware `try/catch` cannot mask it (wire §6).
   - **`s2c` streams:** the handler's `AsyncIterable`, before any chunk is pumped. A rejection in middleware, the capability check, the codec or the synchronous handler call ends the open with `reply(ok=false, e)`. Errors thrown later by the generator body (including before its first yield) never pass through middleware: they go straight to step 7 and end the stream with `stream_end { e }` (wire §6).
   - **Subscriptions:** `onSubscribe`'s boolean. A rejection becomes `sub_ack(ok=false, e)`.
4. **Capability:** an omitted optional handler, or `canAccess(member, sessionInfo) === false` → `CAPABILITY_UNAVAILABLE`.
5. **Input / topic codec** → `INVALID_INPUT`. A subscription then inserts its pending `TopicRegistry` entry in the same turn (§2, invariant 3).
6. **Handler:**
   - Calls return the output.
   - `s2c` handlers return an `AsyncIterable<Uint8Array>`.
   - `c2s` handlers receive `(input, chunks, ctx)`.
   - Subscriptions run `onSubscribe(topic, ctx) → boolean`, still inside the attempt's `SUBSCRIBE_TIMEOUT` from step 1 (wire §6).

   Lifecycles follow `wire §6`.
7. **Error mapping:**
   - **Standard code** (`StandardErrorCode`): `details`, if present, must be a valid `t.json()` object, and the error is sent as-is.
   - **Domain code** (declared in `svc.errors`): `details` are validated against the declared schema and **encoded with that error's codec** (`bigint` → decimal string). A unit error (`z.object({})`) accepts `details` of `undefined` or `{}` and always omits `details` on the wire (wire §2). `ctx.error` builds these with compile-time checked codes and `details` (§5, `Ctx`).
   - **Anything else** goes through `onInternalError(err, meta, ctx)`: a non-`RpcError` throw, an undeclared code, `details` that fail their schema, or a reply too large to send (wire §3). The returned `RpcError` is sent. The call is guarded: if `onInternalError` throws, returns something that is not an `RpcError`, or returns one that is invalid (a domain code or bad `details`) or does not fit in `MAX_FRAME_BYTES` once encoded, the router logs it and sends a bare `new RpcError('INTERNAL', 'Internal error')`, so a buggy hook can never leave an operation without its terminal frame.

### `TopicRegistry`
Entries are keyed by `JSON.stringify([tenantId, service, signal, topicKey])`, where `topicKey` is the `TopicKey` of wire §3 (the wire entry point for `sub_open`, the TS-domain entry point for `emit`, `emitTo` and `revokeSubscriptions`), and each holds its pending and active subscriptions (`connId`, `subId`, `userId`). Emit walks the matching key and filters by `Target`. Emit, revocation and pending commits follow the invariants in §2. `emit`/`emitTo`/`router.emit` validate and encode the payload once per call: an invalid payload rejects `INVALID_INPUT`, and an oversize one rejects `PAYLOAD_TOO_LARGE`, before anything is enqueued.

### `Target`
- **Inside handlers** (`ctx.emitTo`), the target is always intersected with `ctx.auth.tenantId`. An explicit different tenant matches nobody.
- **Outside handlers** (`router.emit`, `router.emitTo`, `callClient`, `callClients`), the default is **static**: an omitted `tenantId` means `'local'` only on a router with a shell view tracker installed (`shellSeamOf(router).setViewTracker`, which `mountIpc` does, §8; tests install `FakeShellViewTracker`), whose views all sign in as the fixed local principal. On any other router (a WS server, SaaS or a dev server) an omitted `tenantId` rejects with `INVALID_INPUT` (`'tenantId is required outside a desktop shell'`) from the first call, whoever is connected, so a cron job or webhook can never silently reach nobody, including on a B2C app whose users are tenantless. An explicit `null` matches tenantless connections, and SaaS passes `{ tenantId }`. `Target.caller()` means something only inside a handler (`ctx.emitTo`): passed to `router.emitTo`, `callClient` or `callClients` it throws, as a rejected promise with `INVALID_INPUT`, instead of silently matching nothing.
- **Ownership comes from connections.** A connection's `(tenantId, userId)` is the principal its handshake produced. Shells never report owners; the tracker only says which views exist.
- **`view`** matches every live connection of that view owned by `(tenantId, userId)`.
- **`activePrimary`** uses the tracker's `activePrimaryView()` (the focused primary view, else the most recently focused one still open, §6; the desktop shell's tracker learns focus from each window's C5 `focus` event, §8) when that view has a live connection owned by `(tenantId, userId)`, otherwise the most recently connected **primary** view of `(tenantId, userId)`. A menu's Save therefore goes to the window the user last worked in, even while the app has no focused window (macOS). Everywhere in this document, a **primary view** is a top-level view whose `viewKind !== 'dialog'`.
- **`window`** (for `callClients`) walks every tracked view in the window. A view with live connections owned by `(tenantId, userId)` yields one entry per connection. A view whose live connections belong to someone else is skipped, and so is one whose connections are **anonymous** (`userId: null`, which no `Target` names): a desktop shell therefore signs every `appOrigin` view in as its fixed local principal (backend guide §5 Stage 3), or a close guard in a still-anonymous view would be skipped and a window whose views are all anonymous would yield `[]` (which `canCloseWindow` treats as fail-closed). A view with **no** live connection (loading, disconnected, or crashed and showing the shell's error screen, wire §8) has no handler to ask, so it yields `{ ok: false, endpoint, error: NO_HANDLER }` (unguarded, as a loading Tauri window has no `beforeunload` handler), with `endpoint` synthesized from `TrackedView`; a loading window therefore never triggers a spurious "Close anyway?". With no tracker installed the result is `[]`.
- **Reverse calls** go to top-level connections only. Iframes have no server connection.

---

## 6. Host Subpath (`@mrowr/desktop-common-ipc/host`)

### Media (M2)
```ts
export type MediaTarget = { root: string; path: string } | { grant: string };
export type MediaContentType = 'video/mp4' | 'video/webm' | 'video/quicktime' | 'audio/mpeg' | 'audio/ogg' | 'audio/wav'
  | 'audio/mp4' | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'application/pdf' | 'text/plain';
export type SignUrlOptions =
  | { contentType: MediaContentType; expiresInMs?: number }   // inline (<video>, <img>, PDF)
  | { download: { filename: string }; expiresInMs?: number }; // attachment, application/octet-stream
export interface MediaOrigin {
  readonly origin: string;
  registerRoot(rootId: string, dir: string): void;            // synchronous (realpathSync + statSync); rootId must match /^[A-Za-z0-9_-]{1,64}$/ (TypeError)
  /** Default expiry: 1 h for roots, the grant's lifetime for grants. Throws RangeError for an expiresInMs that is not a
   *  finite number > 0, for a download filename that is empty, contains \0 or is not well-formed, and for a root path
   *  with an empty, '.' or '..' segment, a \0 or \, or an ill-formed string (wire §8). */
  signUrl(target: MediaTarget, opts: SignUrlOptions): string;
}
/** What resolve() answers: handle()'s status and headers, and the file slice its body would read (none for HEAD,
 *  OPTIONS, 4xx and 405). */
export interface MediaResolution {
  readonly status: number; readonly headers: Headers;
  readonly file?: { readonly path: string; readonly offset: number; readonly length: number };
}
export interface MediaRouter extends MediaOrigin {
  handle(req: Request): Promise<Response>;
  /** handle() without the read (wire §8): the desktop shell answers the engine with the slice, which C++ streams (§8). */
  resolve(req: Request): Promise<MediaResolution>;
}
export function createMediaRouter(opts: {
  origin: string;
  signingSecret?: string | Uint8Array; // default: per-process random key
  grants?: FileGrants;                 // the one grant registry; { grant } URLs resolve through it (without it they return 403)
  allowOrigins?: readonly string[];    // CORS for these exact origins (canvas, WebGL, pdf.js, fetch + Range, OPTIONS preflight); default none (wire §8). Entries: originOf(e) === e (§1), else TypeError
}): MediaRouter;
/** The allowlisted inline type for a file name's extension (case-insensitive), or null: storage drivers then sign a
 *  download URL instead. .mp4/.m4v, .webm, .mov, .mp3, .ogg/.oga, .wav, .m4a, .png, .jpg/.jpeg, .webp, .gif, .pdf, .txt. */
export function mediaContentTypeForPath(path: string): MediaContentType | null;
```
**Stable IDs:** a root ID is one plain URL path segment (`/^[A-Za-z0-9_-]{1,64}$/`, anything else throws `TypeError`), so it never needs encoding in a root URL. `registerRoot` resolves the realpath first. Re-registering a root ID with the **same** realpath is a no-op; a **different** realpath throws (register under a fresh ID). Grant handles are random and bound to one path at `mint`. A signed URL therefore always means the file it was signed for, with no generation counter.

**One grant registry:** there is no media-side copy of a grant. A `{ grant }` URL names a `FileGrants` handle, and the `MediaRouter` looks the handle up in the `FileGrants` it was created with, through its owner-free `lookup(handle)` (the HMAC already proves that the app signed this URL for this handle, like a presigned URL). A grant that ends (its `ttlMs` or eviction) therefore makes its URLs return `403` with no second release step, as Tauri's asset protocol reads its single asset scope.

Per request:
1. Verify the HMAC over the canonical signing input of `wire §8` and the expiry, if the URL has one. A grant URL also requires the grant to be live in `grants`.
2. **Resolve the path:**
   - Grants: `real = await fs.realpath(grantPath)` for the path bound at `mint`. There is no root, so no containment check.
   - Root URLs: split the URL path on `/` and decode **each segment** with `decodeURIComponent` (`signUrl` encoded each one, wire §8; a `URIError` on malformed percent-encoding → `404`; a decoded segment that contains `\0`, `/` or `\`, or is `.` or `..` → `404`), then `real = await fs.realpath(join(rootReal, ...segments))`.
3. **Check containment** (root URLs): with `rel = relative(rootReal, real)`, reject when `rel` is empty, `rel === '..'`, `rel.startsWith('..' + sep)`, or `isAbsolute(rel)`. A file named `..notes.txt` inside the root is therefore allowed. On `win32`, both sides are first normalized: a `\\?\UNC\` prefix becomes `\\`, then a remaining `\\?\` prefix is stripped, then the path is lower-cased.
4. Check that `fs.stat(real)` reports `isFile()`.
5. `resolve` stops here and answers `{ status, headers, file: { path: real, offset, length } }` (HTTP semantics in `wire §8`). `handle` goes on: it opens with `fs.open(real, 'r')` and streams ≤ 256 KiB positioned reads (`handle.read(buf, 0, n, pos)`) into a `ReadableStream`, whose `cancel()` and completion close the handle.

HTTP semantics, including URL lifetime, are in `wire §8`.

**Threat model:** roots are **trusted workspace directories**. A local process able to rename directories inside a root during the realpath → open window already has the user's file access. No FD caches, lease pools, `(dev, ino)` pinning or `O_NONBLOCK` opens are needed: `stat().isFile()` rejects FIFOs and devices before `open`.

### File grants (M2; used by shells for picked & dropped files)
```ts
export interface GrantOwner { readonly tenantId: string | null; readonly userId: string }
export interface FileGrants {
  /** Random 128-bit opaque handles. Throws RpcError('PAYLOAD_TOO_LARGE') and mints nothing when paths.length > max. */
  mint(paths: readonly string[], owner: GrantOwner): ResourceHandle[];
  resolve(handle: ResourceHandle, owner: GrantOwner): string | null; // null if unknown, expired, evicted, or foreign owner
  /** Owner-free: for the MediaRouter only, whose URL signature already proves the app issued this handle's URL.
   *  Storage drivers always use `resolve` (shells hand drivers `ShellDialogs`, which has no `lookup`). */
  lookup(handle: ResourceHandle): string | null;                     // null if unknown, expired or evicted
}
export function createFileGrants(opts?: { ttlMs?: number; max?: number }): FileGrants; // no TTL by default; max default 16_384 (oldest evicted, then NOT_FOUND)
```
**Lifetime:** a grant is bound to its **owner** `(tenantId, userId)` for the **process lifetime**, like Tauri's app-lifetime asset scope, so a long editing session never loses its open file and a handle passed from one window to another (an opener handing its open file to a dialog or a second window) keeps working. Nothing is released when a view closes. Memory stays bounded by `max` (default `16_384`): minting beyond it evicts the oldest grants, and a single `mint` batch larger than `max` is rejected whole, so a batch never evicts its own handles. `ttlMs` is optional for hosts that want a shorter bound. The grant's media URLs end with it (the `MediaRouter` reads the same registry).

**Provenance:** handles for native pickers (`shell.dialogs.pickFiles`, `pickSavePath`), app-known paths (`shell.dialogs.mint`, e.g. Open Recent) and OS drops (`filesDropped`) are minted by **one** shell-owned `FileGrants`, which is also the `grants` of the shell's `MediaRouter`. The app's storage driver gets `shell.dialogs`, which exposes `resolve`, and resolves `files.readText({ handle })` and `getResourceUrl({ handle })` through it: after `resolve` confirms the caller owns the handle, `getResourceUrl` returns `shell.mediaOrigin.signUrl({ grant: handle }, …)`, which stays valid for the grant's lifetime. The backend guide's `createLocalStorage` (§5) is that driver, and the same code serves the dev server with a plain `createFileGrants()` and root URLs.

### Router shell seam (M1; used by `mountIpc`, `DeepLinkQueue` and tests)
```ts
/** Shell-only router hooks. Not on the public Router interface; kept in the router's internals in the shared internal module's WeakMap<Router, RouterInternals> (§1). */
export interface RouterShellSeam {
  setViewTracker(tracker: ShellViewTracker): void;
  setControlHooks(hooks: RouterControlHooks): () => void;
  principalOf(viewId: string): PrincipalInit | null;       // principal of the view's most recent live connection; null if none
  sendDeepLink(viewId: string, route: AppRoute): boolean;  // on the view's most recently readied live connection; false if none
  sendAppState(state: 'active' | 'background' | 'suspended'): void;
}
export function shellSeamOf(router: Router): RouterShellSeam; // throws for an object createRouter did not create
export interface RouterControlHooks {
  onReady?(view: { viewId: string; docId: string; connId: string; principal: PrincipalInit }): void;
}
/** What a shell knows: views that exist and have not closed. Ownership and liveness come from the router's own connections.
 *  The one view type for trackers and ShellHost connections. docId: host-assigned per document load (authoritative).
 *  A *primary* view is one whose viewKind !== 'dialog'. */
export interface TrackedView {
  readonly viewId: string; readonly windowId: string; readonly docId: string;
  readonly viewKind: 'window' | 'tab' | 'dialog'; readonly origin: string;
}
export interface ShellViewTracker {
  view(viewId: string): TrackedView | null;                // null once the view has closed
  viewsInWindow(windowId: string): readonly TrackedView[]; // every not-yet-closed top-level view in the window
  activePrimaryView(): TrackedView | null;                 // the focused primary (viewKind !== 'dialog') view, else the most recently focused one still open; null if none
}
```

### Deep links (M1)
```ts
export interface DeepLinkQueue {
  push(route: AppRoute): void;      // warm: send now to the active primary view, else the readied ones newest first; otherwise hold until the next `ready`
  onReady(viewId: string): void;    // primary views only: moves the view to the newest end of the readied set; sends held links to it in order
  forgetView(viewId: string): void; // removes the view from the readied set
}
export function createDeepLinkQueue(router: Router, tracker: ShellViewTracker): DeepLinkQueue; // sends via shellSeamOf(router).sendDeepLink
```
`DeepLinkQueue` depends only on the M1 seam and tracker, so it ships and is tested in M1 with `FakeShellViewTracker`; `mountIpc` (M3b) wires it to the shell. It implements `wire §7` with one insertion-ordered `readied: Set<string>` of primary `viewId`s: `onReady(viewId)` does `readied.delete(viewId); readied.add(viewId)`, and `forgetView(viewId)` does `readied.delete(viewId)`. `push` tries `sendDeepLink` on `tracker.activePrimaryView()`, then on each view of `readied` in **reverse** insertion order (newest first), stopping at the first that returns `true`; only when none accepts does it hold the link (max 64, oldest dropped and logged) for the next `onReady`. Closing the newest window therefore never strands a warm link while an older readied window is still open. `onReady(viewId)` ignores views whose `tracker.view(viewId)?.viewKind === 'dialog'`: they never enter `readied` nor receive held links. A link that arrives while no view is open (macOS keeps the app running with zero windows) is held the same way: the shell's `onDeepLink` opens the main window first, and the link is delivered after that window's `ready`.

### Dialogs & `hostService` (M3b)
```ts
export interface DialogResultStore {
  reserve(viewId: string, owner: { tenantId: string | null; userId: string; openerViewId: string }): void;
  release(viewId: string): void;                                                     // launch rollback
  complete(viewId: string, r: { closedBy: 'app' | 'dismissed' | 'crashed'; result?: JsonValue }): void; // first completion wins
  wait(viewId: string, requester: { tenantId: string | null; userId: string; viewId: string }, signal: AbortSignal):
    Promise<{ closedBy: 'app' | 'dismissed' | 'crashed'; result?: JsonValue }>;       // NOT_FOUND if unknown or not the opener
  forgetOpener(openerViewId: string): void;                                          // drops every slot and result this view opened
}
export function createDialogResultStore(): DialogResultStore;

export interface HostServiceDeps {
  reserveViewId(): string;                           // allocated before the dialog slot, so an instant close is never lost
  /** width/height/title are hints for the new view; a shell without a native tab bar opens target 'tab' as a window. */
  launchView(viewId: string, req: { route: string; target: 'dialog' | 'window' | 'tab'; width?: number; height?: number; title?: string }, opener: EndpointId): Promise<void>;
  closeView(viewId: string): Promise<void>;
  dialogs: DialogResultStore;
  filesDropped?: boolean;
  supportedClientCalls?: readonly ('saveRequested' | 'beforeClose' | 'backRequested')[];
  logger?: IpcLogger;                                // default: console (e.g. a failing deps.closeView)
}
export function createHostService(deps: HostServiceDeps): RegisteredService;
```
- **`DialogResultStore` slots exist only for `target: 'dialog'`.** `awaitViewClosed` on a window, tab or unknown view returns `NOT_FOUND`. A completed result is kept **until the opener view closes** (`mountIpc` calls `forgetOpener`), so the opener can read it idempotently across reconnects and retries. Any number of concurrent waiters receive the same result. There is deliberately no single-read deletion (a retry after a reply lost to a disconnect must still succeed); retention is bounded by the opener's lifetime, one result of at most one frame per dialog it opened.
- **Principal:** `openView` and `awaitViewClosed` reject `UNAUTHENTICATED` when `ctx.auth.userId === null` (an anonymous view never opens or awaits dialogs). `tenantId` may still be `null`, which the `DialogResultStore` owner types keep as `string | null`.
- **`openView`:**
  1. Validate `route` as a same-origin path: it starts with `/`, does not start with `//` or `/\`, and `new URL(route, 'http://x.invalid').origin === 'http://x.invalid'`. Anything else (absolute URLs, protocol-relative paths) → `INVALID_INPUT`.
  2. `viewId = reserveViewId()`.
  3. For dialogs, `reserve` a slot.
  4. `await launchView(...)`. If it rejects, `release` the slot and rethrow.
  5. Return `{ viewId }`.
- **`closeView({ result })`**: record `complete(viewId, { closedBy: 'app', result })` if a slot exists, schedule `setTimeout(() => { Promise.resolve().then(() => deps.closeView(viewId)).catch((err) => logger.error({ err, viewId }, 'closeView failed')); })` with `logger = deps.logger ?? console` (a synchronous throw or a rejection from `deps.closeView` is logged, never unhandled), and return. `deps.closeView` closes the view directly, without running the shell's `onCloseRequested` guard: the view itself asked to close. A dialog page that closes itself with plain `window.close()` instead (C5 `close-requested` with `source: 'script'`, §8; WebKit honours it only in a document with at most one back-forward entry, so dialog pages should close with `closeView`) is treated as a **user close**: the shell runs `onCloseRequested` for its window (if installed) and, if allowed, reports `onViewClosed(viewId, 'dismissed')`, so the opener's `awaitViewClosed` resolves `{ closedBy: 'dismissed' }` with no result. The reply is enqueued when the handler's promise resolves, before that macrotask runs. Even if teardown wins the race, nothing is lost: the opener reads the result from the store, and a dialog page that is already gone never observes its own `DISCONNECTED`. No transport delivery hook is needed.
- **`awaitViewClosed`** → `dialogs.wait(viewId, requester, ctx.signal)`.
- **Advertising:** `canAccess` advertises only members enabled by `deps`. `filesDropped` is advertised when `deps.filesDropped` is set, and client calls when listed in `supportedClientCalls`. `onSubscribe.filesDropped` allows any non-anonymous principal; delivery is always `Target.view`, so only the drop-target view receives it.

---

## 7. WebSocket Server & Dev Media (`@mrowr/desktop-common-ipc-ws`)

- **Origin (`origin.ts`):** `allowedOrigins` must be a non-empty list of explicit origins, each with `originOf(entry) === entry` (§1), so the packaged desktop origins (`https://com.example.myapp.app.localhost` on Windows, `app://com.example.myapp` on macOS, §8) are accepted next to `https:` ones; an empty list, `'*'`, a path, a trailing `/` or any malformed entry throws at startup. The request's raw `Origin` header is compared by exact string match. A missing or unlisted `Origin` gets HTTP `403` **before** upgrade, and the server logs one `warn` per distinct rejected origin to the handler's `logger` (default `console`), remembering at most 256 distinct origins per handler and logging nothing for later ones, so the set stays bounded under scanning (the browser cannot see the status; the client's own hint is in `wire §7`). Cookies are parsed into `AuthContext.cookies`. Every connection goes through `router.attachConnection(transport, peer, { handshakeTimeoutMs: 10_000 })`. `peer.endpoint` is omitted, so the endpoint is derived from `hello.docId`.
- **Bun (`/bun`):**
  ```ts
  export interface IpcSocketData { readonly kind: 'mrowr-ipc'; readonly origin: string; readonly cookies: Readonly<Record<string, string>> }
  /** Structural subset of Bun's `Server`, so the server passed to `fetch(req, server)` satisfies it in every bun-types version. */
  export interface BunUpgradeServer { upgrade(req: Request, options: { data: IpcSocketData }): boolean }
  export function createBunWsHandler(router: Router, opts: { allowedOrigins: readonly string[]; logger?: IpcLogger /* default: console */ }): {
    /** Returns undefined when Bun upgraded the request (Bun's contract for `fetch`), or a 400/403 Response. */
    upgrade(req: Request, server: BunUpgradeServer): Response | undefined;
    websocket: WebSocketHandler<IpcSocketData>; // maxPayloadLength 1 MiB, backpressureLimit 4 MiB, idleTimeout 120, sendPings true
  };
  ```
  Backpressure follows `wire §1`: `send()` returns `false` on Bun's `-1` **or** when `ws.getBufferedAmount() >= DATA_HIGH_WATER` after the send, and `drain(ws)` fires the transport's `onDrain` only once `ws.getBufferedAmount() < DATA_HIGH_WATER`.

  **Supported Bun and `bun-types`:** `-ws` requires **Bun ≥ 1.4.2** and declares `bun-types` `^1.4` as an optional peer dependency (its `/bun` `.d.ts` names Bun's `WebSocketHandler`; `@types/bun` `^1.4` works equally). Those types declare `ServerWebSocket.getBufferedAmount()`, which the drain gate above calls, `Bun.serve({ idleTimeout })`, which `/dev` and the backend guide's LAN server pass, and `ServerWebSocket.terminate()` (`CLOSE_GRACE`, wire §1). M2 CI type-checks `/bun`, `/dev`, the backend guide's Stage 1 and its LAN server against the newest `bun-types` 1.x, and runs the `-ws` suites on the newest Bun.

  Bun allows **one** `websocket` handler per `Bun.serve`. Apps with other WebSocket endpoints tag their own upgrades with a different `data.kind` and delegate. The IPC handler ignores sockets whose `data.kind !== 'mrowr-ipc'`.
- **Dev media (`/dev`):** `startDevMediaServer(rootDir, { hostname = '127.0.0.1', port = 3001, signingSecret?: string | Uint8Array, allowOrigins?: readonly string[] }): DevMediaServer` (`MediaOrigin & { readonly listening: Promise<void>; close(): Promise<void> }`) **returns synchronously**:
  1. Assert a loopback hostname (`127.0.0.1`, `::1`, `localhost`) and a fixed `port` in `1..=65535`; anything else, including `port: 0`, throws, so `origin` is known synchronously.
  2. `registerRoot('workspace', rootDir)` with `realpathSync`, so the root is pinned before any socket exists. `rootDir` must already exist (a missing one throws here; the backend guide's Stage 1 creates it first).
  3. Bind `MediaRouter.handle` behind a **`Host` check**: a request whose `Host` header is not a loopback name (`127.0.0.1`, `[::1]`, `localhost`) with the bound port gets `403`, so a DNS-rebinding page cannot reach the server under its own hostname. When `port` is `80`, the bare loopback name (no `:80`, as browsers send it) is accepted too. `Bun.serve` binds synchronously (a bind failure such as `EADDRINUSE` throws here), so `listening` is already resolved; it passes `idleTimeout: 120` (Bun's 10 s default would cut a `<video>` range download that the player has paused).

  Passing a stable `signingSecret` keeps signed URLs valid across `bun --watch` restarts. `allowOrigins` is passed through to the `MediaRouter` (wire §8, CORS), e.g. `['http://localhost:5173']` for a page that draws media into a canvas.

---

## 8. Desktop Shell (`@mrowr/desktop-common-ipc-webview`, M3a + M3b)

There is one desktop shell, on our own stack: **`sweetview-webview`** (our C++ fork of `webview/webview` 0.12: WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux), driven through **`@n1h/sweetview-webview-bun`** (`bun:ffi`) by **`@n1h/sweetview`** (window runner, SPSC ring, `src/native`). Desktop apps are real Bun: `bun build --compile ./main.ts ./backend.ts` produces one executable (sweetview's convention for a worker entrypoint), so `bun:sqlite`, `Bun.file` and every other Bun API work in the backend (on Windows with `--windows-hide-console`, so no console window opens beside the app). Windows and macOS ship in v0.1; Linux is deferred (sweetview throws there today), and the C additions below are shaped so WebKitGTK can follow.

### Threads
| Thread | What it is | What runs there |
| :--- | :--- | :--- |
| **UI** | Bun's main thread, blocked in `webview_app_run` (C8) once start-up is done: no JS timers and no I/O promises after that, only native callbacks | `runDesktopShell` (`/main`): every C call except `webview_app_dispatch`; the engines' synchronous callbacks (IPC envelopes, scheme requests, navigation, permission, lifecycle, close, drop, download, accelerator, focus, menu command) and the app-level ones (open-url, second instance, app activation, quit, session end, reopen); the process-shared app-asset table; native windows, menus, pickers and the close confirm; the ring drain; the **native tick** (one 1 s C8 timer, `webview_app_set_timer`, that drives every per-document 15 s boot deadline and the backend watchdog, below) |
| **Worker** | A Bun `Worker` that `runDesktopShell` starts from the `backend` module **after** it has created the main window (hidden), so no Worker record can reach the UI thread while that first creation pumps messages | `connectDesktopShell` (`/backend`): the `ShellHost`, `mountIpc`, the router and all app code, `MediaRouter.resolve`, `FileGrants`, `DialogResultStore`, `DeepLinkQueue`, the download copies, the quit walk and `onBeforeQuit`, and a 1 s heartbeat |
| **Page** | The webview's document | The init script (`__mrowrIpcConnect`, wire §8) and the app |

- **UI → Worker:** `worker.postMessage` (a synchronous enqueue that works while the UI thread is blocked), one message per envelope or event, tagged with its view.
- **Worker → UI:** records in one `SharedArrayBuffer` ring (8 MiB, so it always holds several maximum-size frames) carrying page envelopes, scheme responses and shell commands (start: navigate the hidden main window to the UI when the backend calls `shell.start()`; reveal, open a window, open a picker or a confirm, close a window, hide every window at a committed quit, quit, session end done) in one FIFO, plus one coalesced wakeup through **`webview_app_dispatch(drain)`** (C8), which posts to an app-lifetime target that outlives every window, never to a `webview_t` (sweetview's `worker.ts` targets one window's handle today, which is freed when that window closes). The shell writes with a non-blocking `Ring.tryWrite`, never with `write`'s `Atomics.wait`: while the ring is full it keeps records in an in-memory overflow queue, in order, and flushes it when the drain reports progress (`worker.postMessage({ kind: 'drained' })`), so the Worker's event loop (every other window, the timers, a hybrid cloud WebSocket) never stalls behind a busy UI thread. The shell's transport therefore never returns `false` (wire §1).
- **Wakeup and drain protocol** (one `PENDING` word in the ring's header, next to `READ` and `WRITE`; every access is `Atomics`):
  - Worker, after each `tryWrite` that stored records: `if (Atomics.exchange(PENDING, 1) === 0) webview_app_dispatch(drain)`.
  - UI `drain`: if `draining` is already set, return at once (the running drain's loop picks the records up). Otherwise set `draining` and loop: `Atomics.store(PENDING, 0)`, read every record up to `Atomics.load(WRITE)`, deliver them, `Atomics.store(READ, r)`, and, when at least one record was read, `worker.postMessage({ kind: 'drained' })` (only after the `READ` store, so the Worker's overflow flush always sees the freed space); repeat while `Atomics.load(WRITE) !== READ`, then clear `draining`. Clearing `PENDING` before loading `WRITE` means a record stored after that load finds `PENDING === 0` and posts a fresh wakeup, and one stored before it is read by this pass, so no record is ever stranded.
  - One drain delivers the envelopes for one webview in as few `webview_post_ipc` calls as possible (each a JSON array, wire §8), **at most 1 MiB of envelope text per call** (or one envelope, when that envelope alone is larger): a longer run is split into consecutive calls, in order, so a full 8 MiB ring never becomes one 8 MiB `PostWebMessageAsString` or `evaluateJavaScript` string.
- **What never runs inside the drain, the native tick or an engine callback:** a **UI operation**: a modal (picker, confirm, Save dialog, the browser-process restart confirm), a window creation (`webview_create_with_options` and `webview_init`, which pump nested message loops on Windows), a window teardown and the quit teardown. Each runs from **its own posted task** (`webview_app_dispatch`), one at a time, through the UI-operation queue below.
- **Policy without a round trip:** navigation, new-window and permission decisions are synchronous engine callbacks on the UI thread, so the UI half decides them from data fixed at start-up (`appOrigin`, `mediaOrigin`, `permissions`) and forwards what the Worker must act on (a download, a dropped file, a close request) as events. Every other decision is made in the Worker.

### UI-thread re-entrancy rules
Native modal loops and the library's own nested pumps re-enter the UI thread: on Windows `embed()` (inside `webview_create_with_options`) and `add_user_script_impl()` (inside `webview_init`, through `run_event_loop_while`) pump `GetMessageW` for every message of the thread, and so do `IFileOpenDialog::Show`, `IFileSaveDialog::Show` and `MessageBoxW`; each dispatches the app window's posted tasks while its caller's frame is still live. The shell therefore keeps five rules (M3a probe 3 checks rules 1–4, probe 7 rule 5):
1. **One UI operation at a time, in one FIFO.** The FIFO is **app-wide, deliberately**: while a modal is open on one window (a shell picker, Save dialog or confirm, or on macOS a page's `<input type="file">` sheet), every other window keeps running and receiving frames, but any other window's modal, a new window (`openView`) and the close of another window wait until that modal is dismissed (a close of the modal's own window, or a committed quit, cancels it at once: rule 5); the frontend guide §7 and the backend guide §5 Stage 3 tell app authors so. The UI thread keeps one busy count, `uiBusy` (the running shell operation, plus one per open engine panel), and a FIFO of pending UI operations (a modal, a window creation, a window teardown, the quit teardown). A UI operation is only ever **requested** (by the drain, the native tick, an engine or app callback, or a menu click); a request appends it to the FIFO and, when `uiBusy` is `0` and no pop task is already posted (one `popPosted` flag), posts one task that pops and runs the head. That task clears `popPosted` and **re-checks** before it pops: if `uiBusy` is no longer `0` (an engine panel opened between the post and the run) or the FIFO is empty, it does nothing, and the decrement that brings `uiBusy` back to `0` posts it again, so two operations never run at once. Running increments `uiBusy`, and when the operation returns (a Windows modal's `Show` returns; a macOS sheet's completion handler runs; a creation's `webview_create_with_options` + `webview_init` + first navigation return; a teardown's `webview_destroy` returns) it decrements `uiBusy` and, once that is `0` and the FIFO is non-empty, posts the next pop task. While an operation is active, its nested pumps run **only** the drain (frames to every other window, scheme responses) and the native tick; any other UI operation they deliver waits in the FIFO, so a modal never nests in a creation, two `embed()`s never interleave, and a quit never tears windows down under a live `embed()` frame. A drain inside a nested pump discards envelopes for a view that is being created or torn down (it is not open yet, or already marked closed). **Engine-owned panels count too:** on macOS a page's `<input type="file">` (`runOpenPanelWithParameters:`, today an `NSSavePanel_runModal` nested loop in `NSModalPanelRunLoopMode`, which is one of the common modes) becomes a **sheet** (`beginSheetModalForWindow:completionHandler:` on the webview's window) that raises C5 `file-chooser` `{ open }` around it, whose `{ open: true }` increments `uiBusy` and `{ open: false }` decrements it (so a shell picker requested meanwhile waits); the engine's panel itself is never deferred (the page is waiting for it), which is safe because a sheet nests no run loop.
2. **No nested loop on macOS:** every shell modal there is a **sheet with a completion handler** (`NSOpenPanel` / `NSSavePanel` `beginSheetModalForWindow:completionHandler:`, `NSAlert` `beginSheetModalForWindow:completionHandler:`), so the drain keeps running normally; on **Windows** the modal's own loop dispatches the app window's posted tasks, so drains run **inside** the modal. A close of the window that owns the open modal waits in the FIFO like any other teardown, and rule 5 cancels that modal first, so the wait is never longer than one cancel.
3. **Teardown order** (C8, below) is fixed, so no engine callback can reach a closed `JSCallback`; and C1 windows skip the library's `deplete_run_loop_event_queue()` in `~win32_edge_engine` and `~cocoa_wkwebview_engine` (a nested pump that only existed to make a library-owned window close at once: the teardown task returns to the app loop right away, which finishes the close).
4. **Nested pumps never lose a quit:** the library's nested loops (`embed()`'s `GetMessageW` loop and `run_event_loop_while`, `win32_edge.hh`) re-post `WM_QUIT` (`PostQuitMessage(msg.wParam)`) when they consume it, and `webview_app_run` also checks C8's app-level `quit_requested` flag, so a quit requested during a window creation is never swallowed; the quit itself is a UI operation, so it waits until that creation has returned. A creation that the quit cut short (WebView2 completes the controller creation with an error, such as `E_ABORT` or a cancelled status, once `embed()` has consumed `WM_QUIT`; `webview_create_with_options` then returns an error) is a defined no-op: no window is tracked, nothing is torn down for it, and a pending `openView` rejects `CANCELLED`.
5. **A teardown never strands a modal.** When a window teardown is requested (a close its guard allowed, `closeView`, an opener's close cascading to its owned dialogs, a crashed dialog, the UI-owned closes after a backend failure or a not-responding "Close anyway"), and when a quit is committed (the `hide` record, quit sequence step 3), the drain first **cancels every modal owned by a window that is about to be torn down or hidden**, then requests the teardown or hides the windows. macOS: `[w endSheet:w.attachedSheet returnCode:NSModalResponseCancel]` on each such window that has an attached sheet: a shell picker, Save panel or confirm sheet, and a page's `<input type="file">` sheet, whose hand-built completion handler then answers WebKit's handler with no files and raises C5 `file-chooser` `{ open: false }`. Windows: the open shell dialog, found with `GetWindow(owner, GW_ENABLEDPOPUP)`, is posted `WM_COMMAND` with `IDCANCEL` (a file or Save dialog) or `IDNO` (an `MB_YESNO` confirm, which ignores `IDCANCEL`), the same cancel the test hooks perform. The cancelled modal completes as the user's Cancel would (a picker or Save dialog resolves `{ cancelled: true }` and a download's copy never starts; a "Close anyway?" or "not responding" confirm counts as Cancel, which on a committed quit changes nothing), and its completion decrements `uiBusy`, so the teardown or quit teardown queued behind it runs next. The cancel itself is not a UI operation (it nests no loop: `endSheet:returnCode:` runs the sheet's completion handler before it returns; on Windows the posted command ends the modal's own loop after the drain returns). So `uiBusy` always drains to `0`, and a hidden window never holds a modal nobody can see or dismiss. The browser-process "will close" box is never cancelled this way: it is not owned by a window being torn down, and the quit steps it leads to start only after it returns.

**UI-thread code is synchronous-only.** Everything that runs on the UI thread after start-up runs inside a native callback while JS is blocked in `webview_app_run`: the shell's own handlers, and the two app hooks that `/main` calls there, a menu item's `click` and `onWindowCreated`. They must finish their work before they return: a promise continuation, a timer or an I/O callback they schedule may run only at some later native callback, or never. The shell's handlers therefore never `await`, and app code in a `click` only forwards (`menuCommand(id)`) or calls synchronous `src/native` APIs. M3a probe 3 records when a microtask queued inside a native callback actually runs on each OS (at the callback's return, or at the next one), so the rule is grounded either way.

### C ABI additions (`sweetview-webview`, M3a)
Hooks on engine objects go in C++; OS-shell work stays in sweetview's TypeScript FFI, where its infrastructure already lives (wry's and tao's split). Every function follows the existing conventions (`webview_*`, a `webview_error_t` result, callbacks taking `void *arg`), and each item names its wry precedent.

| # | C API | WebView2 | WKWebView | WebKitGTK | wry precedent |
| :--- | :--- | :--- | :--- | :--- | :--- |
| C1 | `webview_create_with_options(const webview_options_t *)`: `app` (the C8 `webview_app_t`, required: every C1 window belongs to that one app object, whose COM apartment, one-time Cocoa launch, run-loop source and `session_ending` flag the window uses, so no C1 code reaches them through a hidden global), `owner_window` (a dialog's opener, or `NULL`), `debug`, `window`, `start_hidden`, `user_data_dir`, `asset_origin` (the origin that serves the C4 table; `NULL` for `ui: { devUrl }`), `request_origin` (the media origin, answered through C3), `browser_accelerators`, `context_menus` | User-data folder from the option (`%LOCALAPPDATA%\<appId>\WebView2`: caches never roam, and never `%APPDATA%\<exe name>`, which every app run with `bun` shares), carried as a `std::wstring` (never today's fixed `wchar_t userDataFolder[MAX_PATH]`); one request filter per served origin, added with `AddWebResourceRequestedFilterWithRequestSourceKinds(…, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL)` so dedicated, shared and service workers' requests are served too; packaged builds turn off `AreBrowserAcceleratorKeysEnabled` (F5, Ctrl+R, Alt+←/→) and `IsSwipeNavigationEnabled`, and keep the default context menu but strip its `reload`, `back` and `forward` items in `ContextMenuRequested` (Copy, Cut, Paste and Select All keep working in text fields); `start_hidden` suppresses **every** implicit show, including the `window_show()` inside `set_size_impl`, so setting a size or a minimum never reveals the window; a C1 window never calls `dispatch_size_default()` at all (neither its show nor the default 640 × 480 `set_size` that `add_user_script_impl` queues after `webview_init` and that would override the size the shell set), because the shell sizes every window itself; `MIN` and `MAX` hints are kept in CSS pixels and converted in `WM_GETMINMAXINFO` to a frame size at the window's current DPI (`GetDpiForWindow`, then `make_window_frame_size`, as `set_size_impl` already does for the size; today they are stored unscaled and used as frame sizes, so a `minWidth` shrinks on a 200 % display); `make_window_frame_size` (`dpi.hh`, which passes `bMenu = FALSE` to `AdjustWindowRectExForDpi` today) passes `GetMenu(window) != nullptr`, in `set_size_impl`, in the `WM_GETMINMAXINFO` hints and in `on_dpi_changed`, and the shell attaches a primary window's menu bar (`SetMenu`) **before** it sizes the still-hidden window, so the menu bar never eats into the CSS-pixel client size; `owner_window` is passed as `CreateWindowW`'s `hWndParent` (an owned top-level window, never `SetWindowLongPtrW(GWLP_HWNDPARENT)` after creation, which Microsoft's documentation discourages); the `ICoreWebView2Settings` that `embed()` reads is released | `setURLSchemeHandler:forURLScheme:` for `app` and `media`, which must run before the `WKWebView` exists; no `makeKeyAndOrderFront:` while hidden; the webview is a `WKWebView` subclass (also needed for C5 `drop`) whose `willOpenMenu:withEvent:` removes the Reload, Back and Forward items from WebKit's context menu in packaged builds; `allowsBackForwardNavigationGestures` stays `NO`; `set_size_impl` centres the window only for `WEBVIEW_HINT_NONE` and `WEBVIEW_HINT_FIXED`, never for a `MIN` or `MAX` hint (today it calls `NSWindow_center` for every hint); `owner_window` only places a dialog, centred on its opener (never a child window or a sheet: Dialog windows, below) | `webkit_web_context_register_uri_scheme` plus `webkit_security_manager_register_uri_scheme_as_secure` / `_as_cors_enabled`; data dir through `WebKitWebsiteDataManager` | `WebViewBuilder`, `WebContext::new(data_dir)`, `with_visible(false)`, `with_https_scheme` |
| C2 | `webview_set_ipc_handler(w, fn(msg, len, source_url, is_main_frame, arg), arg)` and `webview_post_ipc(w, msg, len)`: the raw channel of wire §8, outside the `webview_bind` JSON/Promise/eval path | Handler: `WebMessageReceived` (`get_Source`), routed in this order: a message carrying additional objects (`ICoreWebView2WebMessageReceivedEventArgs2::get_AdditionalObjects` non-empty) is a **drop** (C5, its `{ x, y }` read with `get_WebMessageAsJson`); a string (`TryGetWebMessageAsString`) whose first two bytes are `o:`, `t:`, `b:` or `c:` (the envelope grammar, wire §8) goes to C2; anything else goes to the existing `webview_bind` path. Post: `PostWebMessageAsString` | Handler: a second script-message handler, `__mrowr_ipc`, reading `frameInfo.isMainFrame` and the sender's `frameInfo.securityOrigin` (a `WKSecurityOrigin`), reported as `source_url` = `<protocol>://<host>` plus `:<port>` when `port` is non-zero, so the host's `originOf(source_url) === appOrigin` check compares the frame's actual security origin, never `frameInfo.request.URL` (the frame's last request, which may lag behind the document or be empty). Post: `evaluateJavaScript` of the init script's receiver | Handler: `script-message-received::__mrowr_ipc` (no frame info: `is_main_frame` is reported unknown). Post: `webkit_web_view_evaluate_javascript` | `with_ipc_handler(Request<String>)`, whose URL drives the origin check |
| C3 | `webview_set_request_handler(w, fn(req_id, method, url, headers, arg), arg)`, `webview_request_respond(w, req_id, status, headers, data, len)` and `webview_request_respond_file(w, req_id, status, headers, path, offset, length)`, for `request_origin` only | `WebResourceRequested` with `GetDeferral`, completed later (C3 is the only deferred path: the C4 table and today's `http://webview.localhost` assets are answered synchronously with `put_Response`); a file body is a bounded file-backed `IStream` over the slice, which WebView2 reads off the UI thread: the stream is **agile** (it implements `IAgileObject` and aggregates the free-threaded marshaler), so those reads never marshal back to the UI thread, and its `Read` returns an error `HRESULT` (`HRESULT_FROM_WIN32(ERROR_HANDLE_EOF)`), never `S_FALSE`, when the file shrinks before the slice's last byte, so a short body is never mistaken for a complete one | Keeps each `WKURLSchemeTask` until it is answered; **tracks `stopURLSchemeTask:` and never touches a stopped task** (that raises an `NSException`); a file body is read **off the main thread** (a serial background queue) in 256 KiB chunks, one chunk in flight at a time, each handed to the main thread through C8's run-loop source (`kCFRunLoopCommonModes`, so streaming continues while a sheet or `NSTerminateLater` runs the loop in `NSModalPanelRunLoopMode`; never the GCD main queue), which checks `stopped` before every `didReceiveData:` and `didFinish`; a stop only sets `stopped`, and the file descriptor is closed **on the background queue** (after its in-flight `pread` returns, never from `stopURLSchemeTask:` on the main thread, which could race a read onto a reused descriptor), so a 200 MiB non-range body (an `<img>`, an inline PDF, a plain `fetch`) never blocks the UI thread and a cancel takes effect mid-transfer | `webkit_uri_scheme_request_finish_with_response` over a `GInputStream` of the slice | `with_asynchronous_custom_protocol(name, fn(req, responder))` |
| C4 | A **process-shared** app-asset table, owned by the C8 app object, whose `webview_app_t` each function takes as its first parameter like every C8 call: `webview_app_set_asset(app, path, mime, data, len)`, `webview_app_set_asset_headers(app, headers)` and `webview_app_set_asset_fallback(app, "index.html")`, filled once at start-up and served by every webview whose C1 `asset_origin` is set (the per-webview `webview_set_asset` copy stays for existing sweetview apps), so `openView` copies nothing; extra headers on every asset response, the per-segment decoder and the SPA fallback with the dot rule (below), all in shared C++ | The table, served for `asset_origin` only (a media-origin URL never gets the SPA fallback) | The same, for a request whose host equals `asset_origin`'s host (ASCII case-insensitively; the scheme handler receives every `app:` URL, so `app://other-host/…` gets `404`, and the `media` handler checks `request_origin`'s host the same way before C3); the path is read **raw** (`CFURLCopyPath`, still percent-encoded), never `[url path]`, which Foundation has already decoded (turning `%2f` into `/` and hiding a malformed `%E0%A4%A`), and decoded by the same C++ decoder as on Windows | Serve the table (today Linux stores it but serves nothing) | Tauri's asset resolver |
| C5 | `webview_set_event_handler(w, fn(kind, json, arg) → int, arg)`: one callback for every engine and window event below; for a decision event the return value allows (`1`) or denies (`0`) | See the table below | | | `with_navigation_handler`, `with_new_window_req_handler`, `with_on_page_load_handler`, `with_drag_drop_handler`, `with_download_started_handler`, tao `CloseRequested` |
| C6 | Bump the pinned WebView2 SDK (`cmake/webview.cmake`, `1.0.1150.38` today, which already declares `DownloadStarting` (`ICoreWebView2_4`), `WindowCloseRequested` and `IsSwipeNavigationEnabled` (`ICoreWebView2Settings6`, since `1.0.992.28`)) to one that declares `ICoreWebView2WebMessageReceivedEventArgs2` / `ICoreWebView2File` (drop paths), `ContextMenuRequested`, `ICoreWebView2NavigationStartingEventArgs3::get_NavigationKind` (C5 `navigation`) and `ICoreWebView2_22` (`AddWebResourceRequestedFilterWithRequestSourceKinds`), and update the fork's own loader with it: `loader.hh`'s `api_version` (`1150` today) rises to the pinned release's build number, and `loader.hh`'s IID constants and `cast_info` table (where `IID_ICoreWebView2WebMessageReceivedEventHandler` and its peers live today; `iid.hh` holds only the generic `cast_info_t` / `cast_if_equal_iid` templates) gain an entry for every new event-handler interface C5 registers, which the handlers' `QueryInterface` uses; M3a pins the exact version and the minimum Evergreen runtime | ✓ | — | — | — |
| C7 | No default grants: remove the unconditional `CLIPBOARD_READ` allow (WebView2, any origin today) and `DOMPasteAllowed` (WKWebView); keep WKWebView's `javaScriptCanAccessClipboard`, which only lets `execCommand('copy'/'cut')` **write** the clipboard; every permission goes through C5 | ✓ | ✓ | — | `with_clipboard` |
| C8 | **App lifetime**, independent of any window: `webview_app_init(app_id)` (first, before any other C8 or C1 call), `webview_app_dispatch(fn, arg)` (thread-safe), `webview_app_run()`, `webview_app_quit()`, `webview_app_session_end_done()`, `webview_app_set_timer(interval_ms, fn, arg) → id` and `webview_app_clear_timer(id)` (repeating **native UI-thread timers** that also fire inside modal loops and nested pumps; the shell uses one, a 1 s tick), `webview_app_shutdown()` and `webview_app_set_event_handler(fn(kind, json, arg) → int, arg)` for the app events below. `webview_app_init(app_id, &app)` returns the process's one **`webview_app_t`**, and every other C8 function takes it as its first argument (left out in the names above); the UI thread passes that pointer to the Worker in its start-up message, as sweetview passes `webviewHandle` today, so the Worker's `webview_app_dispatch` always reaches the same app object, even if the Worker's own `dlopen` ever resolved a second copy of the library; the object itself (its dispatch mutex and `shut_down` flag, a few bytes) is never freed, so a dispatch after shutdown always finds it. Windows never end the loop: `on_window_destroyed` no longer calls `terminate()` for a webview created through C1, so the shell alone decides when the app quits. `webview_app_dispatch` and `webview_app_shutdown` are **mutually exclusive**: both hold one C++ mutex, `shutdown` sets `shut_down` under it before it destroys the app target, and a `dispatch` that finds `shut_down` set returns `WEBVIEW_ERROR_INVALID_STATE` without touching it, so a Worker still inside `dispatch` can never post to a destroyed window | An app-lifetime **hidden top-level window**, never a message-only (`HWND_MESSAGE`) one: Windows sends a message-only window no `WM_QUERYENDSESSION`, `WM_ENDSESSION` or `WM_ACTIVATEAPP`, and `FindWindowW` and `EnumWindows` skip it. It has the shape of sweetview's `message-window.ts`: `CreateWindowExW(WS_EX_TOOLWINDOW, L"sweetview.app.<appId>", nullptr, WS_OVERLAPPED, 0, 0, 0, 0, nullptr /* no parent */, nullptr, hInstance, nullptr)`, a class name per `appId`, never shown, created by `webview_app_init` and destroyed by `webview_app_shutdown`. It receives `WM_APP` tasks, `WM_TIMER` (`SetTimer(app_hwnd, id, …)`), `WM_QUERYENDSESSION` / `WM_ENDSESSION`, `WM_ACTIVATEAPP` (C8 `app-active`) and `WM_COPYDATA` (C8 `second-instance`, admitted through UIPI with `ChangeWindowMessageFilterEx(app_hwnd, WM_COPYDATA, MSGFLT_ALLOW, nullptr)`); `webview_app_quit` sets `quit_requested` and posts `WM_QUIT`. `webview_app_init` also holds an app-lifetime `com_init_wrapper` (`COINIT_APARTMENTTHREADED`; today each `win32_edge_engine` owns its `m_com_init`), so the UI thread stays COM-initialized before the first window and after the last one closed, until `webview_app_shutdown` | `webview_app_dispatch` appends the task to a mutex-guarded queue and signals one version-0 `CFRunLoopSource` that `webview_app_init` added to the main run loop in `kCFRunLoopCommonModes` (`CFRunLoopSourceSignal` + `CFRunLoopWakeUp`); its perform callback runs the queued tasks. That is plain C, so `core/src/webview.cc` stays C++11 with no `-fblocks` (never `CFRunLoopPerformBlock`, which takes a block, and never `dispatch_async_f` onto the main queue, which does not drain while a main-queue block runs). Timers are `CFRunLoopTimer`s in `kCFRunLoopCommonModes`. `webview_app_init` also performs the one-time app launch (today's temporary `NSApplication_run` until `applicationDidFinishLaunching:`, which `window_init` runs for the first window), so a C1 window never starts a nested `NSApplication_run`; the `NSApplicationDelegate` is **process-lifetime**, owned by the app object, never by the first window (`~cocoa_wkwebview_engine` no longer clears `NSApp.delegate`); `applicationShouldTerminateAfterLastWindowClosed:` → `NO`; `windowWillClose:` updates the window count synchronously instead of `dispatch([this] { on_window_destroyed(); })`, which could run after `webview_destroy` freed the engine | `g_idle_add_full` on the default main context; `g_timeout_add`; `GApplication` lifetime | tao's `EventLoop` / `EventLoopProxy` and `ControlFlow::Exit` |

| C8 app event | WebView2 / Win32 | WKWebView / AppKit |
| :--- | :--- | :--- |
| `open-url` `{ url }` | — (argv and `second-instance`, below) | `application:openURLs:`, buffered in C++ until a handler is set |
| `second-instance` `{ argv }` | `WM_COPYDATA` on the app window whose `dwData` is the shell's tag (`0x4D525049`) and whose payload is a UTF-8 JSON array of strings (anything else is ignored and returns `FALSE`); buffered in C++ until a handler is set | — (LaunchServices keeps one instance) |
| `app-active` `{ active }` | `WM_ACTIVATEAPP` on the app window (Windows sends it to every top-level window of the thread) | `applicationDidBecomeActive:` / `applicationDidResignActive:` on the process-lifetime delegate |
| `quit-requested` | — (Windows has no app-level quit; the File menu's Exit sends the same command from the shell) | `applicationShouldTerminate:` (Cmd+Q, the app menu's Quit, Dock → Quit) whose current Apple Event carries no session-end `kAEQuitReason` (next row), **always answered `NSTerminateCancel`** at once; the shell runs the quit walk and, if it completes, calls `webview_app_quit`, so `runDesktopShell` resolves on the UI thread instead of AppKit calling `exit()` |
| `session-ending` | `WM_ENDSESSION` with `wParam` `TRUE` on the app window, including one whose `lParam` has `ENDSESSION_CLOSEAPP` (the Restart Manager or an installer closing the app while the session goes on, below). `WM_QUERYENDSESSION` is answered `TRUE` without an event (the shell never blocks a log-off) and sets C++'s `session_ending` flag: while it is set no `process-gone 'browser'` event is raised (the browser process may end before `WM_ENDSESSION` arrives, and that is the session ending, not a crash); a `WM_ENDSESSION` with `wParam` `FALSE` (the log-off was cancelled) clears it and raises a `'browser'` it held back | `applicationShouldTerminate:` whose current Apple Event (`[[NSAppleEventManager sharedAppleEventManager] currentAppleEvent]`, attribute `kAEQuitReason`) is `kAELogOut`, `kAEReallyLogOut`, `kAERestart`, `kAEShowRestartDialog`, `kAEShutDown` or `kAEShowShutdownDialog` (loginwindow's quit event for a log-out, restart or shut-down), answered `NSTerminateLater` **at once**. Each call is classified from its own Apple Event, with no flag carried over from `NSWorkspaceWillPowerOffNotification` (which arrives asynchronously and, after another app cancelled the log-out, would turn a later Cmd+Q into a session end) |
| `reopen` `{ has_visible_windows }` | — | `applicationShouldHandleReopen:hasVisibleWindows:` (a Dock click with no window open: the shell opens the main window) |

The two `session-ending` paths follow each OS's contract. **Windows** is synchronous: the `WM_ENDSESSION` handler calls `ShutdownBlockReasonCreate(app_hwnd, …)` (the reason Windows shows if the user looks at what is still running), raises the event and then, **pumping the thread's messages** with `MsgWaitForMultipleObjectsEx` against its deadline (never a bare `GetMessageW`, which could block past it; drains and the native tick keep running), waits until the shell calls `webview_app_session_end_done()` (when the Worker's session-end `done` record arrives, below) or **4 s** pass, then calls `ShutdownBlockReasonDestroy`. The Worker's budget on this path is **3 s** (below), so `onBeforeQuit` ends well inside the 5 s Windows allows a `WM_ENDSESSION` handler. Windows may end the process once the handler returns, but need not: under the Restart Manager (`ENDSESSION_CLOSEAPP`) the session goes on and waits for the app to exit by itself. So the handler then sets `quit_requested` and posts `WM_QUIT` (as `webview_app_quit` does; a modal or nested pump still on the stack ends and re-posts it, re-entrancy rule 4), `webview_app_run` returns, and `runDesktopShell` runs step 5 of the quit sequence without the window teardown and without waiting for the Worker's `close` (`onBeforeQuit` has already run and the Worker has parked, below; `worker.terminate()`, `worker.unref()`) and ends the process with `process.exit(0)`, so the app never lingers holding its files and the single-instance mutex. **macOS** never waits inside the delegate call: `applicationShouldTerminate:` raises the event, arms a one-shot **8 s fallback** `CFRunLoopTimer` in `kCFRunLoopCommonModes` (well past the Worker's 5 s budget and the shell's own 5 s deadline, which the 1 s tick checks) and returns `NSTerminateLater` immediately (AppKit then runs the main run loop in `NSModalPanelRunLoopMode`, one of the common modes, so app tasks, drains and the native tick keep running). The shell then ends the process **the same way as on Windows**, never through AppKit's `exit()` while the Worker may still be running JS: once the Worker has written its session-end `done` record (below) or the shell's own deadline on the native tick (5 s) has passed, the drain or the tick calls `webview_app_session_end_done()` (on macOS it only invalidates the fallback timer), `worker.terminate()` and `worker.unref()`, and then `process.exit(0)` (Bun's own exit path); loginwindow takes the app's exit as its answer. The fallback timer fires only if that shell path never ran (a bug, since the tick runs on the same thread), and then calls `[NSApp replyToApplicationShouldTerminate:YES]` once. The UI thread cannot await the Worker's `close` event on this path on either OS (Bun delivers it through the main thread's event loop, which does not run while `webview_app_run` is on the stack), so the Worker stops **itself** first: after `onBeforeQuit` it calls `mountIpc`'s disposer, clears its heartbeat and timers, writes the `done` record and then **parks** (`Atomics.wait` on a ring-header word that is never notified), so no Worker JS is running when the process ends (M3a probe 7 checks, on macOS, that a log-out leaves no crash report, with a parked Worker and with a stalled one). If the event arrives **before the Worker exists** (during the main window's creation, whose nested pumps run before the Worker is started) or after the backend has failed (C8, backend watchdog), there is no `onBeforeQuit` to run: the shell calls `webview_app_session_end_done()` at once and ends the process the same way. On both, the shell runs no close guard and no confirm on this path, only `onBeforeQuit` (below), keeps `uiBusy` above `0` from the event on (so no queued creation, teardown or modal starts while the session ends), and `runDesktopShell` does not resolve: the process ends with `process.exit(0)` without returning to `main.ts`.

| C5 event | WebView2 | WKWebView | WebKitGTK |
| :--- | :--- | :--- | :--- |
| `navigation` `{ url, main_frame, back_forward }` (decision) | `NavigationStarting` (also fires on redirects; cross-document navigations only); `back_forward` from `get_NavigationKind() == COREWEBVIEW2_NAVIGATION_KIND_BACK_OR_FORWARD` (the mouse's back and forward buttons and `history.back()` reach it even with browser accelerator keys off) | a new `WKNavigationDelegate`'s `decidePolicyForNavigationAction:` (the library sets none today), raised for **every** action, including one whose `shouldPerformDownload` is set (`<a download>`), so the shell's navigation rule sees it first; `back_forward` from `navigationType == WKNavigationTypeBackForward` | `decide-policy` (navigation action; `WEBKIT_NAVIGATION_TYPE_BACK_FORWARD`) |
| `new-window` `{ url }` (decision) | `NewWindowRequested`, `put_Handled(TRUE)` | `createWebViewWithConfiguration:` returning nil | `create` returning `NULL` |
| `permission` `{ origin, kind }` (decision) | `PermissionRequested` (every `WebPermission` kind) | `requestMediaCapturePermissionForOrigin:` (macOS 12+): **`camera` and `microphone` only**, reported per `WKMediaCaptureType`: `WKMediaCaptureTypeCamera` as `camera`, `WKMediaCaptureTypeMicrophone` as `microphone`, and the combined `WKMediaCaptureTypeCameraAndMicrophone` (one `getUserMedia({ video: true, audio: true })`) as `kind: 'camera+microphone'`, which the shell grants only when the app lists **both** `camera` and `microphone` in `permissions`; WebKit has no public decision hook for the other kinds (below) | `permission-request` |
| `committed` `{ url }` | `ContentLoading`, `url` from `ICoreWebView2::get_Source` | `didCommitNavigation:`, `url` from the webview's `URL` | `load-changed` `COMMITTED`, `webkit_web_view_get_uri` |
| `load-failed` `{ url, code }` | `NavigationCompleted` with `IsSuccess` false, **except** `WebErrorStatus == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED`, which every navigation the shell denies (`put_Cancel(TRUE)`: an `<a download>` on a media-origin URL, a blocked external link, a back/forward) also produces, and which raises nothing | `didFailProvisionalNavigation:`, **except** `NSURLErrorCancelled` (`-999` in `NSURLErrorDomain`, an interrupted or superseded load) and `WebKitErrorFrameLoadInterruptedByPolicyChange` (`102` in `WebKitErrorDomain`, a navigation the policy delegate denied or turned into a download), which raise nothing; each code is matched together with its error domain, never alone | `load-failed`, except `WEBKIT_NETWORK_ERROR_CANCELLED` and `WEBKIT_POLICY_ERROR_FRAME_LOAD_INTERRUPTED_BY_POLICY_CHANGE` |
| `process-gone` `{ kind: 'content' \| 'browser' }` | `ProcessFailed`: `'browser'` for `COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED` (every controller of the app is dead; held back while C8's `session_ending` flag is set), `'content'` otherwise | `webViewWebContentProcessDidTerminate:` (`'content'`) | `web-process-terminated` |
| `close-requested` `{ source: 'user' \| 'script' }` (decision; the shell **always answers `0`** synchronously and, once the Worker's async `onCloseRequested` and any confirm allow it, closes the window later as a UI operation) | the library's own `WM_CLOSE` (`'user'`); `WindowCloseRequested` after a page's `window.close()` (`'script'`) | `windowShouldClose:` (`'user'`: the close button, Cmd+W, `performClose:`); `WKUIDelegate` `webViewDidClose:` (`'script'`; WebKit honours `window.close()` only for a document whose back-forward list has at most one entry, which M3a probe 6 records) | `close-request` / `delete-event`; `WebKitWebView::close` |
| `drop` `{ paths, x, y, source_url }` | the init script's `chrome.webview.postMessageWithAdditionalObjects` → `ICoreWebView2File::get_Path` (C2 routing); `source_url` is the message's `get_Source` (the same sender gate as an envelope: WebView2 documents `WebMessageReceived` for the top-level document, which M3a probe 2 records, and the UI thread checks the origin regardless) | `performDragOperation:` on the `WKWebView` subclass (file URLs; the point converted with `convertPoint:fromView:nil` into the webview's coordinates, and `y` flipped only when `![self isFlipped]`, so it is relative to the viewport's top-left); `source_url` is the webview's current `URL`; it still calls `super`, so DOM drop events fire | `drag-data-received` / `GtkDropTarget` |
| `download` `{ url }` (decision) | `DownloadStarting` | `decidePolicyForNavigationResponse:` for a response WebKit would download (`canShowMIMEType` false, or an attachment); a deny answers `WKNavigationResponsePolicyCancel` | `download-started` |
| `accelerator` `{ key, mods }` (decision) | `AcceleratorKeyPressed`, **`KEY_DOWN` and `SYSTEM_KEY_DOWN` only** (never `KEY_UP`, so one keystroke fires once); a `1` from the callback calls `put_Handled(TRUE)`, so Ctrl+S never also reaches the page or Edge's Save Page As in `ui: { devUrl }` | not needed: `NSMenu` key equivalents | `GtkShortcutController` |
| `fullscreen` `{ on }` | `ContainsFullScreenElementChanged` (the shell resizes the window itself) | not needed (`fullScreenEnabled` is already set) | `enter-fullscreen` / `leave-fullscreen` |
| `file-chooser` `{ open }` | not needed (WebView2's file chooser runs in its browser process and nests no loop on the UI thread) | `runOpenPanelWithParameters:`, rewritten as an `NSOpenPanel` **sheet** (`beginSheetModalForWindow:completionHandler:` on the webview's window, never `runModal`): `{ open: true }` before the sheet begins and `{ open: false }` from its completion handler, after the page's completion handler ran (re-entrancy rule 1). `core/src/webview.cc` is C++11 without `-fblocks`, so both blocks follow the Clang Block ABI by hand: WebKit's `completionHandler` is kept with `_Block_copy` (`<Block.h>`) when the sheet begins, invoked through its `Block_layout` (`invoke(block, urls)`) and then released with `_Block_release`; the sheet's own completion handler (`void (^)(NSModalResponse)`, which receives no panel) is a hand-built block literal (`Block_layout` with `isa = &_NSConcreteStackBlock`, `flags = BLOCK_HAS_SIGNATURE`, a C `invoke` function and a static descriptor `{ 0, sizeof(literal), "v16@?0q8" }`) whose one captured field points to a heap-allocated **per-sheet context** (the engine, the panel and WebKit's copied handler), so sheets open on two windows at once never share state; AppKit `_Block_copy`s the literal before `beginSheetModalForWindow:completionHandler:` returns, and `invoke` deletes the context once it has run | `run-file-chooser` (deferred with Linux) |
| `focus` `{ focused }` | `WM_ACTIVATE` on the C1 window's procedure (which already calls `focus_webview()` there): `focused` is `LOWORD(wParam) != WA_INACTIVE` | `windowDidBecomeKey:` / `windowDidResignKey:` on the window delegate | `notify::is-active` on the `GtkWindow` |
| `menu-command` `{ id }` | `WM_COMMAND` from the window's menu bar (`HIWORD(wParam) == 0`, `lParam == 0`), `id` its `LOWORD(wParam)` item ID, so File → Save and Exit reach the shell through the same C5 callback, in order with the window's other events (sweetview's `src/native/win32/window.ts` already subclasses that `HWND` with `comctl32`'s `SetWindowSubclass` and could see `WM_COMMAND` too, but that would be a second, separately ordered path into JS) | not needed: `NSMenu` items call their target directly | not needed |

C++ unit tests join the existing `core/tests/src/unit_tests.cc`: the asset header, per-segment decoder and SPA-fallback rules (including the raw-path cases above), the request lifecycle (a respond after a stop is a no-op), the C2 routing order, the navigation decision table, the `load-failed` filter (a cancelled or policy-interrupted load raises nothing), C8's "a window count of zero never ends the loop", a `webview_app_dispatch` racing `webview_app_shutdown` from another thread (it either runs before the shutdown or returns `WEBVIEW_ERROR_INVALID_STATE`), `WM_QUIT` surviving a nested pump, `session_ending` holding back a `'browser'` `process-gone` until a cancelled `WM_ENDSESSION` releases it, and a C1 window that never queues `dispatch_size_default()`. The dispatch-versus-shutdown race and a ten-window create/destroy loop under a dispatch storm from a second thread also run as a **standalone C++ test binary built with AddressSanitizer** (never loaded into Bun, which is not an ASan build).

### App lifetime, last window and teardown (C8, M3a)
The app's lifetime belongs to the shell, never to a window:
- **Start-up order** (`runDesktopShell`, all on the UI thread before the loop): validate the options; on Windows take the single-instance mutex (or forward to the first instance and exit, below); `webview_app_init(appId, &app)`; create the app-scoped `JSCallback`s (drain, app events, tick) and start the 1 s native tick (`webview_app_set_timer(1000, tick)`); load the app-asset table (C4); **create the main window hidden** (C1 + `webview_init`; its nested pumps run before any Worker exists, so nothing can re-enter them); only then start the Worker and post it the start-up message (which carries the `webview_app_t`; `/backend` adds its `message` listener while its module is evaluated, before any app code can `await`, and keeps the message until `connectDesktopShell()` asks for it, so a backend that awaits something before calling `connectDesktopShell()` never misses it); finally `webview_app_run()`.
- **The loop:** `runDesktopShell` calls `webview_app_run()`, which returns only after `webview_app_quit()`. No window count ends it on any OS.
- **Last-window policy:** on **Windows** a close that would leave no window open (after its close check, which covers the window's owned dialogs, below) does not tear that window down itself: it starts the quit sequence (step 1, then straight to step 3: its own close check stands in for the walk), so the order is the same as for every quit (the window is hidden at the commit, then `onBeforeQuit` runs, then the quit teardown destroys it); on **macOS** the app keeps running with zero windows (Cmd+Q, the app menu's Quit and Dock → Quit quit it), a Dock click (`reopen` with no visible window) or a deep link opens the main window again, and `open-url` and Cmd+Q keep working because the app delegate is process-lifetime.
- **Quit sequence** (one path for every trigger: the macOS `quit-requested` event, the Windows last-window close, the File menu's Exit, a `role: 'quit'` menu item):
  1. The UI thread forwards `quit` to the Worker.
  2. The Worker runs the **quit walk**: `onCloseRequested` for each open window, in turn, owned dialogs before their owners. **No window closes during the walk**: a window that allows, or whose veto is answered Close anyway, stays open (and visible) until the quit commits at step 3; Cancel on any confirm aborts the quit, and every window stays open, so an opener is never left without a dialog the walk already passed. While the walk runs, a close request for any window and a second quit request are ignored. A Windows last-window close skips the walk: that close's own check (the window and its owned dialogs) has already allowed it.
  3. The quit is now committed. The Worker first writes a `hide` record; the drain cancels every open modal (re-entrancy rule 5: a shell picker, Save dialog or confirm, and on macOS a page's `<input type="file">` sheet) and then hides every open window at once (`ShowWindow(SW_HIDE)`, `orderOut:`; neither is a UI operation: neither nests a loop), so the app disappears instead of sitting frozen while `onBeforeQuit` runs, and no hidden window keeps a modal that nobody can dismiss. From that record on, a new picker, Save dialog or confirm request resolves as cancelled without opening. Then the Worker runs every `shell.onBeforeQuit` callback and waits for its own in-flight download copies, together bounded by **5 s** (3 s on a Windows session end, below; an unfinished copy is cancelled and its partial file deleted), then calls `mountIpc`'s disposer and writes one `quit` record to the ring.
  4. The drain requests the **quit teardown** (a UI operation, so it waits for any creation or teardown in progress, and for the completion of the modals step 3 cancelled): it tears down every window, owned dialogs before their owners (order below), and calls `webview_app_quit()`.
  5. `webview_app_run()` returns. `runDesktopShell` calls `worker.terminate()` (which returns `void` in Bun: the Worker may still be running, even inside `webview_app_dispatch`) and awaits the Worker's `close` event, bounded at 2 s (if it has not arrived by then, `worker.unref()`, so a stuck Worker can never keep the process alive); then it clears the tick (`webview_app_clear_timer`) and calls `webview_app_shutdown()`, which takes C8's dispatch lock, so a Worker that is still inside `webview_app_dispatch` finishes first and any later call returns `WEBVIEW_ERROR_INVALID_STATE`; it destroys the app window and drops tasks still queued. Then it closes the drain, app-event and tick `JSCallback`s, releases the single-instance mutex, and resolves.
- **Session end** (`session-ending`): the UI thread tells the Worker, which runs only step 3's `onBeforeQuit` part (no walk, no confirm, no `hide`; a 3 s budget on Windows, 5 s on macOS), calls `mountIpc`'s disposer, writes its session-end `done` record and parks; the shell then calls `webview_app_session_end_done()` and ends the process (C8 `session-ending`, above). With no Worker yet, or a failed one, it does so at once.
- **Owned dialogs close with their opener** (both OSes): a window's **owned dialogs** are the dialog windows it opened (`openView` with `target: 'dialog'`) and, in turn, theirs. A close request for a window (the close button, Alt+F4, Cmd+W, a page's `window.close()`) is checked for the window **and its owned dialogs together**: the Worker asks `onCloseRequested` for each owned dialog, innermost first, then for the window, one at a time (a veto's confirm is modal to the window being asked), and Cancel on any confirm keeps all of them open; while that combined check runs, a close request for any of those windows is ignored (one request per window at a time). When the check allows the close, the window's teardown first tears down its owned dialogs, innermost first, in the same UI operation, each completed as `'dismissed'` (`ShellHost.onViewClosed`), and only then the window itself. On Windows, `DestroyWindow` of an opener therefore never finds an owned window (its owner set at creation through C1's `owner_window`) left to destroy behind the shell's back, which would skip that dialog's teardown, leave the shell tracking a dead dialog and so never reach the last-window quit. A close that runs no guard (`closeView`, a crashed dialog, the UI-owned closes after a backend failure or a not-responding "Close anyway") tears the owned dialogs down the same way without asking them.
- **Teardown of one window** (a close, a crashed dialog, the quit teardown), always a UI operation (re-entrancy rule 1), never inside an engine callback, a drain or the tick, and never while another UI operation is active; a window with owned dialogs first tears those down, innermost first, each through the same four steps:
  1. The shell marks the view closed: the tracker drops it, envelopes and scheme responses for it are discarded, and its boot deadline is dropped.
  2. `webview_set_ipc_handler`, `webview_set_request_handler` and `webview_set_event_handler` are set to `NULL`, so nothing can call back into JS for this window; C3 fails every unanswered request (a WebView2 deferral is completed with an error response, a live `WKURLSchemeTask` gets `didFailWithError:`).
  3. `webview_destroy(w)`: on WebView2 it removes every event registration token, completes pending deferrals, calls `ICoreWebView2Controller::Close()` and then releases the COM objects; on WKWebView it removes both script-message handlers (`removeScriptMessageHandlerForName:`; today `~cocoa_wkwebview_engine` removes none, and its TODO about `m_manager`, the `WKUserContentController`, outliving the autorelease pool is a separate leak that this does not rely on), sets every delegate to nil and clears each delegate's back-pointer to the engine before the window closes.
  4. Only after `webview_destroy` returns are the window's `JSCallback`s closed (`sweetview-webview-bun`'s `Webview.destroy()` closes them first today, while `webview_destroy` can still invoke them).
- **Liveness deadlines on one native tick:** the 1 s C8 timer (`SetTimer` on the app window, a `CFRunLoopTimer` in `kCFRunLoopCommonModes`; both fire inside modal loops and nested pumps too) is the only clock the UI thread has once it sits in `webview_app_run`. Each tick compares `performance.now()` against three kinds of deadline: every document's 15 s boot deadline (armed only at a navigation commit whose `url` is on `appOrigin`, wire §8; the error screen's own `webview_set_html` document arms none), the backend's 15 s start deadline (packaged `ui: { dir }` builds only, below) and 10 s heartbeat silence, and each pending close or quit request's 5 s answer deadline (below). A tick does only non-pumping work itself (`webview_set_html` of an error screen, showing a window); anything that closes a window or opens a confirm is requested as a UI operation.
- **Backend watchdog.** The ring's header has a `WORKER_STATE` word (`starting` → `started` at `shell.start()`, or `failed`) and a `HEARTBEAT` counter that the Worker bumps every second. `/backend` installs worker-global `error` **and** `unhandledrejection` listeners at module evaluation (the guide imports it first) that log the uncaught exception or rejection and write `failed` before the Worker ends (a Bun Worker ends on an unhandled rejection without an `error` event). A throw that happens before `/backend` has been evaluated (a failing import ahead of it) installs no listener: the 15 s start deadline below catches it. A Worker that ends any other way, or hangs, stops the heartbeat and is handled as not responding.
  - **Boot failure:** when `WORKER_STATE` is `failed`, or is still `starting` 15 s after the Worker was created (for example `backend.ts` threw before calling `start()`, which never navigates the main window), the UI thread shows the main window with the error screen "*The app could not start.*" (no Reload link: there is no backend to reload) and from then on decides closes and quits itself, exactly as after a backend failure (next item): closing that window quits the app (on macOS too) without forwarding anything to the Worker. A `start()` that arrives after that screen is up is ignored and logged: the main window stays on the error screen, and the user starts the app again. **A `ui: { devUrl }` build has no start deadline** (as its documents have no boot deadline, wire §8): a debugger paused at a breakpoint in `backend.ts` before `shell.start()` must not turn development into an error screen, so there only a `failed` state shows "*The app could not start.*"; the heartbeat rule (not responding, below) still applies to close and quit requests.
  - **Backend failure after start:** `failed` shows every window's error screen ("*The app stopped unexpectedly.*", no Reload link), and from then on the UI thread decides closes and quits itself: a close request tears the window down at once without asking the Worker (still as a UI operation, after re-entrancy rule 5 has cancelled any modal on that window, so a pending WebKit `<input type="file">` sheet's completion handler always runs before its window goes), and closing the last window (on macOS too) or Cmd+Q quits without the Worker (steps 4–5 above, `worker.terminate()` included), so the process never lingers hidden holding the single-instance mutex.
  - **Not responding:** while the heartbeat has not moved for 10 s, documents are left alone, but a close or quit request that the Worker has not answered within 5 s shows the native confirm "*This app is not responding. Close anyway?*"; Close anyway closes that window, or quits through steps 4–5 above without the Worker (no `onBeforeQuit`); Cancel keeps waiting.
- **Process-gone `'browser'`** (WebView2's browser process exited outside a session end; every webview of the app shares it, and no controller can navigate any more, not even to an error screen): the shell neither rebuilds the environment nor relaunches the app (an automatic restart would need a hand-over of the single-instance mutex and a guard against crash loops, which v0.1 does without). It requests one UI operation, a native `MessageBoxW` (`MB_OK | MB_ICONERROR`) "*The app's display stopped unexpectedly. The app will close.*", owned by a **visible** open window (the focused one if any; the main window may have closed first), or by no window (`NULL`) when every open window is still hidden (a crash during boot, before any `ready`) or none is open; when it returns, the Worker runs step 3 of the quit sequence (no walk: no page can answer) and steps 4–5 follow, so the process ends and `runDesktopShell` resolves; the user starts the app again. If the backend has already failed, steps 4–5 follow at once, and if the Worker does not write its `quit` record within 5 s (it is not responding), the UI thread runs steps 4–5 without it. From the first `'browser'` event until the process ends (the box, then the up to 5 s of `onBeforeQuit`, then steps 4–5), later `'browser'` events, close requests and quit requests are ignored, so nothing can start a second box, a confirm or a second quit sequence.

### Bun FFI additions (`@n1h/sweetview-webview-bun`, M3a)
- Bind C1–C8 through the existing lazy fork-library pattern, with real `i32` returns: today `src/ffi.ts` declares every `webview_error_t` symbol `returns: FFIType.void`, so the error code is dropped before `src/webview.ts` sees it; the new bindings (and the existing `webview_error_t` symbols) are declared `FFIType.i32`, and the `Webview` methods in `src/webview.ts` keep their `void` signatures but throw on a non-zero `webview_error_t`. Add a typed `Webview.create(options)` that omits `new Webview()`'s implicit default `set_size(1024, 768)`, leaving every size to the shell, which sizes the still-hidden window (C1 `start_hidden`) before its first navigation so the page never boots in a `0 × 0` viewport.
- Bind `webview_app_dispatch`, `webview_app_set_timer` / `webview_app_clear_timer` and `webview_get_native_handle` in `src/ffi.ts` (sweetview's worker `dlopen`s `webview_dispatch` separately today).
- `Webview.destroy()` follows the teardown order above (null the C handlers, `webview_destroy`, then close the `JSCallback`s) and never calls `webview_terminate`: a window's end never ends the app.
- Pass owned buffers to C instead of `ptr()` of a temporary encoding.
- One non-threadsafe `JSCallback` per handler, which is safe because every engine and app callback fires on the UI thread (as `bindRaw` does today). The drain callback, the app-event handler and the tick are **app-scoped**: created before the first window and closed only after `webview_app_shutdown()`.

### sweetview additions (`@n1h/sweetview`, TypeScript only)
- `Ring.tryWrite` (non-blocking), the `PENDING`/`drain` protocol above with its reentrancy guard, the `WORKER_STATE` and `HEARTBEAT` header words (the header, `HEADER_BYTES = 16` in `src/ring.ts` today with `WRITE`, `READ` and `PENDING` in its first three words, grows to **32 bytes**, so both new words fit with room to spare and the data area stays 8-byte aligned), and a new **`./ring`** subpath export (`Ring` and the Worker-side wakeup over `webview_app_dispatch`), so the Worker half loads it without `./worker`.
- **`MenuItem` gains two optional fields** on its item variant (`src/native/menu.ts`): `accelerator?: string` (`'CmdOrCtrl+S'`, `'Shift+CmdOrCtrl+Z'`: macOS key equivalents; on Windows the menu text's shortcut label and the C5 `accelerator` mapping) and `role?: 'about' | 'hide' | 'hideOthers' | 'unhide' | 'quit' | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'minimize' | 'zoom' | 'close' | 'front'` (macOS: the standard responder-chain selector such as `copy:` or `terminate:`, with no `click`; Windows renders `quit` and `close` as shell commands and leaves the editing roles out of the menu bar, because WebView2's own keys and context menu already handle editing). Every non-test module under `src/native/` (its own files and `win32/` and `darwin/`: everything that `src/native/index.ts`, the `./native` export, reaches) compiles under TypeScript ≥ 7.0 `--strict` with `bun-types` and no DOM lib (sweetview's `typescript` devDependency moves from `^5.9` to `^7.0`). sweetview ships those `.ts` sources, not `.d.ts` files, so the package compiles them when it is built; its public `.d.ts` files never import them: `/main` declares its own self-contained `MenuItem`, `MenuTemplate`, `MenuRole`, `NativeIcon` and `NativeWindow` (§8, the two entry points), structurally compatible with sweetview's (a type test in the package asserts that sweetview's types are assignable to `/main`'s in both directions for the menu types and from sweetview's `NativeWindow` to `/main`'s), and `/build` declares its own `MacAppOptions`, so an app's program never type-checks sweetview's sources and apps never import sweetview themselves.
- `src/native`, Windows and macOS:
  - **Pickers:** `pickFiles` (`IFileOpenDialog` without `FOS_PICKFOLDERS`, with `FOS_ALLOWMULTISELECT` and `SetFileTypes`; `NSOpenPanel`) and `pickSavePath` (`IFileSaveDialog`; `NSSavePanel`), owned by the window on Windows and a **sheet** on the window on macOS (re-entrancy rules 1–2), next to today's `pickFolder`, which gains the same sheet form. Each macOS sheet kind (open panel, save panel, alert) uses **one** completion block, made with `makeBlock` once at first use, whose body completes the one sheet of that kind that is open (re-entrancy rule 1 allows at most one shell modal at a time); never a `makeBlock` per dialog, which retains a `JSCallback` and a block literal for the rest of the process each time.
  - **Native confirm:** `MessageBoxW` owned by the window with `MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2` (its buttons are always the OS's Yes and No; `TaskDialogIndirect`, which allows custom labels, needs comctl32 v6, which `bun.exe`'s manifest does not declare), so the text ends with the question "Close anyway?"; an `NSAlert` sheet with the buttons Close Anyway and Cancel, whose completion handler treats **only** `NSAlertFirstButtonReturn` (Close Anyway) as confirming and every other return code as Cancel, including the `NSModalResponseCancel` that `endSheet:returnCode:` delivers when re-entrancy rule 5 or the test hooks cancel the sheet (it matches no button).
  - **Menus:** macOS: the app menu (`about`, `hide`, `hideOthers`, `unhide`, `quit`), File → Save (`CmdOrCtrl+S`) and Close Window, Edit (`undo` … `selectAll`) and Window (`minimize`, `zoom`, `front`); a `role` item has `target = nil` (it goes down the responder chain) and its menu auto-enables items (`setAutoenablesItems: YES`; `src/native/darwin/menu.ts` sets `NO` today), so Copy, Paste and Undo enable and disable themselves with the focused text field; Windows: an `HMENU` menu bar (`SetMenu` on each primary window, before the shell sizes it, C1; `src/native/win32/app-menu.ts` installs none today) with File → Save and Exit, built **per window** from the template (`DestroyWindow` destroys the menu attached to its `HWND`, so windows never share one `HMENU`), whose clicks reach the shell as the C5 `menu-command` event (C++ forwards the bar's `WM_COMMAND`, C5) and whose shortcuts come from the C5 `accelerator` event, because WebView2 sees keys first (M3a probe 6 records whether Alt, Alt+F and F10 still reach the menu bar while the webview has focus; where WebView2 keeps them, the shell's `accelerator` handler answers `1` and sends the window `WM_SYSCOMMAND` with `SC_KEYMENU`, so the menu bar stays keyboard-accessible); both map an item ID back to its `click`.
  - **App state:** the C8 `app-active` event (`WM_ACTIVATEAPP` on the app window; `applicationDidBecomeActive:` / `applicationDidResignActive:`); a desktop app never reports `'suspended'`.
  - **Window focus:** the C5 `focus` event of each window is forwarded to the Worker (`{ viewId, focused }`, in order with that window's other events), whose `ShellViewTracker` keeps the focused view (or none) and the order in which views were last focused, so `activePrimaryView()` (§6) returns the focused primary view, else the most recently focused primary view still open; a view that has never been focused is not in that order (`activePrimaryView()` is `null` until one is, and `Target.activePrimary` then falls back to the most recently connected primary view, §5). This is what sends a menu's Save and a warm deep link to the window the user is working in when two or more are open.
  - **External links:** `openExternal(url)`: `ShellExecuteW`; `NSWorkspace openURL:` (M3a deliverable, used by the new-window rule).
  - **Deep links and single instance:** on Windows the shell registers `HKCU\Software\Classes\<urlScheme>` for the executable, and a named mutex keyed on `appId` (`Local\sweetview.app.<appId>`) makes a second launch, before it calls `webview_app_init`, forward its argv and exit (tauri-plugin-single-instance's pattern): it finds the first instance's C8 app window with `FindWindowW(L"sweetview.app.<appId>", nullptr)` (retrying every 100 ms for up to 5 s, which covers a first instance that holds the mutex but has not created its window yet; each retry first tries to take the mutex again, so a first instance that is quitting, whose app window is already gone and whose mutex is released at the end of quit step 5 within about 2 s, hands over: the second launch takes the mutex and starts as the first instance, keeping its own argv as a cold start, instead of giving up), calls `AllowSetForegroundWindow` with that window's process ID (`GetWindowThreadProcessId`) so the first instance may bring its window to the front, and sends `WM_COPYDATA` (the C8 tag, argv as UTF-8 JSON) with `SendMessageTimeoutW(…, SMTO_ABORTIFHUNG, 5000, …)`. The first instance's C++ raises C8 `second-instance`, and the shell restores and focuses the main window (opening it if needed) and hands a link found in that argv to the Worker as a deep link. A cold-start link comes from the process's own argv. On macOS `makeMacApp({ urlSchemes })` writes `CFBundleURLTypes`, and links arrive as the C8 `open-url` event. No TCP anywhere.
  - **`makeMacApp` options** (`src/build.ts`'s `MacAppOptions`: `name`, `bundleId`, `binary`, `outDir`, `icns`, `version`, `minimumSystemVersion`, `plist`, `sign`, plus three new ones): `minimumSystemVersion` (`LSMinimumSystemVersion`) defaults to `12.0` (the shell's floor, for `requestMediaCapturePermissionForOrigin:`; `src/build.ts` defaults to `11.0` today); `urlSchemes` (written as `CFBundleURLTypes`); `resources` (folders copied into `Contents/Resources` before signing, such as the built `ui` folder: `Contents/MacOS` holds only code, or `codesign` rejects the bundle) and `usageDescriptions` (`{ camera?, microphone? }`, written as `NSCameraUsageDescription` and `NSMicrophoneUsageDescription`; an app passes one for each of `camera` and `microphone` it lists in `permissions`, because macOS terminates an app that opens a camera without one). The shell re-exports it as `@mrowr/desktop-common-ipc-webview/build` (`makeMacApp`, `MacAppOptions`; §8, the entry points), whose `.d.ts` restates `MacAppOptions` itself, so a packaging script never imports sweetview; its `bundleId` must equal `runDesktopShell`'s `appId` and its `urlSchemes` contain `urlScheme`.
- Close interception moves from `nativeWindow().onCloseRequest` (which on macOS only retargets the red close button) to C5 `close-requested`, which also covers Cmd+W, `performClose:` and `window.close()`; Cmd+Q is the C8 `quit-requested` event.
- **Dialog windows** (`openView` with `target: 'dialog'`) are **owned, non-modal** windows: on Windows the opener's top-level window is their owner, passed as C1's `owner_window` when the dialog is created (they stay above it and minimize with it); on macOS a normal titled window centred on the opener (not a sheet and not a child window), owned by the shell's own bookkeeping only. On both, closing the opener closes its dialogs first, through their close guards (App lifetime, "Owned dialogs close with their opener"). The opener stays interactive; an app that needs modality disables its own UI while it awaits `awaitViewClosed`.

The package uses only sweetview's lower layers (`Webview` from `@n1h/sweetview-webview-bun`, `Ring`, `src/native`), never `createWebviewApp`, which always binds `__sweetview_rpc` and owns its own Worker and ring.

### `ShellHost` and `mountIpc` (Worker, pure TypeScript)
`ShellHost` is the seam between the shell and the router. The Worker half of the shell implements it over the ring; tests implement it in memory.
```ts
export interface ShellHost {
  readonly appOrigin: string;
  readonly viewTracker: ShellViewTracker;
  onConnection(cb: (c: { view: TrackedView; transport: Transport }) => void): () => void; // one per `o` envelope (connect() call; TrackedView, §6)
  /** 'crashed' only for a dialog: a crashed primary view stays open with the error screen (wire §8, requirement 4). */
  onViewClosed(cb: (viewId: string, reason: 'app' | 'dismissed' | 'crashed') => void): () => void;
  onDeepLink(cb: (route: AppRoute) => void): () => void; // with no view open (macOS), the shell opens the main window first (§6, Deep links)
  onAppStateChange(cb: (state: 'active' | 'background' | 'suspended') => void): () => void;
  /** position: the drop point in the view's CSS pixels (relative to its viewport). */
  onFilesDropped?(cb: (viewId: string, paths: readonly string[], position: { x: number; y: number }) => void): () => void;
  revealView(viewId: string, docId: string): void; // first ready per document: show the window (idempotent per docId)
  // The UI thread itself (its native tick, never the Worker) shows a document's window with its error screen if no ready
  // arrives within 15 s of its navigation commit, at once on a main-frame load failure, and on a web-content process
  // crash (wire §8). The error screen replaces the document; its Reload link loads the app URL again. ui: { devUrl }
  // windows are shown at once and have no boot timeout. The backend watchdog (C8) covers a Worker that never starts or dies.
}
export function mountIpc(router: Router, host: ShellHost, opts: {
  dialogs: DialogResultStore; deepLinks?: DeepLinkQueue; fileGrants?: FileGrants;
  logger?: IpcLogger; // default: console (e.g. a failed drop mint or emit)
}): () => void;
```
**`mountIpc` wiring** (through `const seam = shellSeamOf(router)`):
- `seam.setViewTracker(host.viewTracker)`.
- `onConnection` → `router.attachConnection(transport, { origin: view.origin, cookies: {}, endpoint: view }, { handshakeTimeoutMs: 10_000 })`. `view.docId` (the document's token, wire §8) is authoritative over `hello.docId`.
- Control hooks: `onReady` calls `host.revealView(viewId, docId)` (idempotent per `docId`) and `deepLinks.onReady(viewId)`.
- Host events:
  - `onDeepLink` → `deepLinks.push`.
  - `onAppStateChange` → `seam.sendAppState`.
  - `onViewClosed` → `dialogs.complete(viewId, { closedBy: reason })` (first completion wins), `dialogs.forgetOpener(viewId)` and `deepLinks.forgetView(viewId)`. File grants are owner-bound for the process lifetime (§6), so nothing is released.
  - `onFilesDropped(viewId, paths, position)` → `const p = seam.principalOf(viewId)`. If `p?.userId` is null (the view is unknown, closed, not yet connected, or anonymous), the drop is ignored and logged. Otherwise `fileGrants.mint(paths, { tenantId: p.tenantId, userId: p.userId })`, then `router.emitTo(Target.view(p.userId, viewId, { tenantId: p.tenantId }), hostService, 'filesDropped', {}, { handles, position })`. A throwing `mint` (for example `PAYLOAD_TOO_LARGE` for a drop above `max`) or a rejected `emitTo` is caught and logged with `logger.error`, never unhandled.

### The two entry points
An app has two modules, as every sweetview app does: `main.ts` on the UI thread and `backend.ts` in the Worker (plus, for macOS packaging, a build script that imports `/build`). `/main` never loads the router, and its public `.d.ts` imports nothing from sweetview (it restates the menu and window types). `/backend` loads `bun:ffi` for exactly one symbol, `webview_app_dispatch` (the ring wakeup, through sweetview's `./ring` export), and its public `.d.ts` names no `bun:ffi` type.
```ts
// @mrowr/desktop-common-ipc-webview/main (UI thread)
import type { TrackedView } from '@mrowr/desktop-common-ipc/host';

// Self-contained restatements of sweetview's menu and window types (`@n1h/sweetview/native`, with M3a's `accelerator`
// and `role`), so this .d.ts imports nothing from sweetview and an app's program never type-checks sweetview's .ts
// sources. A package type test keeps them structurally compatible with sweetview's.
/** sweetview's Icon: a .ico for Windows; an SF Symbol name or PNG bytes for macOS. */
export interface NativeIcon {
  readonly windows?: { readonly ico: Uint8Array };
  readonly macos?: { readonly symbol?: string; readonly png?: Uint8Array; readonly template?: boolean };
}
/** macOS: the standard responder-chain item (no click). Windows: 'quit' and 'close' are shell commands; the editing roles
 *  are left out of the menu bar (WebView2's own keys and context menu handle editing). */
export type MenuRole = 'about' | 'hide' | 'hideOthers' | 'unhide' | 'quit' | 'undo' | 'redo' | 'cut' | 'copy' | 'paste'
  | 'selectAll' | 'minimize' | 'zoom' | 'close' | 'front';
export type MenuItem =
  | { type?: 'item'; label: string; enabled?: boolean; checked?: boolean; icon?: NativeIcon;
      /** 'CmdOrCtrl+S', 'Shift+CmdOrCtrl+Z' */ accelerator?: string; role?: MenuRole; click?: () => void }
  | { type?: 'submenu'; label: string; enabled?: boolean; icon?: NativeIcon; submenu: MenuTemplate }
  | { type: 'separator' };
export type MenuTemplate = MenuItem[];
/** The native window of one view (sweetview's NativeWindow). */
export interface NativeWindow {
  isVisible(): boolean;
  show(): void;
  hide(): void;
  toggle(): void;
  setIcon(icon: NativeIcon | undefined): void;
  /** Throws a TypeError in the desktop shell: close decisions belong to the backend's onCloseRequested. */
  onCloseRequest(handler: () => void): () => void;
}

/** Web permissions an app may grant to appOrigin; everything is denied by default, and no other kind is ever granted.
 *  Windows (WebView2) decides every kind. macOS (WKWebView) has a public decision hook only for 'camera' and
 *  'microphone' (macOS 12+, and makeMacApp writes their usage descriptions; a getUserMedia asking for both at once is
 *  granted only when both are listed); there 'geolocation' and 'notifications'
 *  are always unavailable whatever this list says, and a 'clipboard-read' is WebKit's own per-read Paste callout, which
 *  the user confirms and the shell neither grants nor denies. */
export type WebPermission = 'camera' | 'microphone' | 'geolocation' | 'notifications' | 'clipboard-read';

/** Sources an app adds to the default CSP's directives. Each entry is one origin, valid iff originOf(o) === o (§1: an
 *  http:, https:, ws: or wss: origin, or a custom-scheme origin such as app://<appId>); anything else (keywords, paths,
 *  wildcards, whitespace, ';') makes runDesktopShell throw a TypeError. script-src takes no origins: its only
 *  loosening is wasmUnsafeEval, which adds 'wasm-unsafe-eval' (WebAssembly compilation, never JS eval). */
export interface CspAdditions {
  readonly connectSrc?: readonly string[]; readonly frameSrc?: readonly string[];
  readonly imgSrc?: readonly string[];     readonly mediaSrc?: readonly string[];
  readonly fontSrc?: readonly string[];    readonly styleSrc?: readonly string[];
  readonly objectSrc?: readonly string[];  readonly wasmUnsafeEval?: boolean;
}

/** Starts the shell on this (the main) thread, starts the backend Worker, creates the main window hidden and runs the
 *  OS event loop. Resolves after the app has quit. Throws (TypeError) for an invalid option, and on an OS the shell
 *  does not support. */
export function runDesktopShell(opts: {
  /** Reverse-DNS app ID (e.g. 'com.example.myapp'): at most 128 characters of dot-separated DNS labels, each 1–63 of
   *  [a-z0-9-] that neither starts nor ends with '-'
   *  (/^(?=.{1,128}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/), so
   *  '<appId>.media.localhost' is always a valid host name; otherwise a TypeError.
   *  It fixes both origins (wire §8, requirement 6), the WebView2 user-data folder, shell.paths.appData and the
   *  single-instance lock. */
  appId: string;
  /** Deep-link scheme, e.g. 'my-app'; must match /^[a-z][a-z0-9+.-]*$/ and must not be one of the shell's own schemes
   *  ('app', 'media') or a built-in web or OS scheme ('http', 'https', 'ws', 'wss', 'file', 'ftp', 'data', 'javascript',
   *  'blob', 'about'); otherwise a TypeError. A link u = new URL(link) on this scheme becomes the AppRoute
   *  { path: '/' + u.host + u.pathname, query: u.search, hash: u.hash } when u.host is non-empty (the host is folded into
   *  the path: 'my-app://workspace/42#s' → { path: '/workspace/42', query: '', hash: '#s' }), else { path: u.pathname, … }
   *  with a '/' prepended when u.pathname lacks one ('my-app:settings' → { path: '/settings', … }), so a path is always
   *  root-relative;
   *  a link that does not parse, is on another scheme or has a part over 4096 UTF-8 bytes is dropped and logged. */
  urlScheme: string;
  /** The Worker module (it calls connectDesktopShell and mounts the router). A relative path resolves against this
   *  entry module, as sweetview's `worker` option does; pass it to `bun build --compile` as a second entrypoint. */
  backend: string | URL;
  /** { dir }: a built UI folder (a Vite `dist`), loaded into the process-shared app-asset table (C4) at start-up. A
   *  relative dir resolves against the folder of the compiled executable, except inside a macOS `.app` bundle
   *  (the executable in `<App>.app/Contents/MacOS`), where it resolves against `Contents/Resources` (makeMacApp's
   *  `resources` option copies it there; `Contents/MacOS` must hold only code, or codesign rejects the bundle); under
   *  `bun run`, against this entry module's folder. Never the working directory, which for an app launched from Finder
   *  or Explorer is not the install folder. csp adds sources to the default CSP below. (An HTML import embedded in
   *  the executable is deferred past v0.1: a Vite `dist` folder is the one packaged form.)
   *  { devUrl }: a loopback http: dev server (Vite), loaded directly so HMR works inside the shell (shown at once, no
   *  app-asset CSP, DevTools on). devUrl must parse as an http: URL whose hostname is 127.0.0.1, [::1] or localhost;
   *  anything else is a TypeError, so a remote or https: page can never become appOrigin and receive the native factory. */
  ui: { dir: string; csp?: CspAdditions } | { devUrl: string };
  /** The main window: CSS-pixel size and title (default: 1100 × 800, the document's <title>). */
  window?: { title?: string; width?: number; height?: number; minWidth?: number; minHeight?: number };
  /** Granted to appOrigin only; every other request, and any request from another origin, is denied. */
  permissions?: readonly WebPermission[];
  /** Builds the application menu from the shell's default one (its File → Save item, `accelerator: 'CmdOrCtrl+S'`,
   *  calls the backend's onMenuSave). Items run on the UI thread, synchronously inside a native callback (§8, UI-thread
   *  code is synchronous-only): a `click` must not await or schedule work. Give a custom item
   *  `click: menuCommand('export-pdf')` (and optionally an `accelerator`) to reach the backend's shell.onMenuCommand;
   *  `role` items (sweetview's MenuItem, §8) keep the standard macOS App, Edit and Window behaviour. */
  menu?(defaults: MenuTemplate): MenuTemplate;
  /** Each native window (the main window, openView windows) right after it is created, before it is shown. Called
   *  synchronously on the UI thread inside a native callback: configure the window and return (no await, no timers).
   *  The shell owns close interception (C5 close-requested and the backend's onCloseRequested): `win.onCloseRequest`
   *  throws a TypeError here. */
  onWindowCreated?(win: NativeWindow, view: TrackedView): void;
}): Promise<void>;
/** A menu item's click handler that forwards `id` to the backend's shell.onMenuCommand. */
export function menuCommand(id: string): () => void;
```
```ts
// @mrowr/desktop-common-ipc-webview/backend (Worker)
/** Resolves once the UI thread's start-up message arrives; rejects outside a Worker started by runDesktopShell. The
 *  module adds its `message` listener when it is evaluated and keeps the start-up message until this is called, so
 *  awaiting other work first never loses it. */
export function connectDesktopShell(): Promise<DesktopShell>;

/** The guide-facing shell object (backend guide §5 Stage 3), on the Worker. */
export interface DesktopShell {
  readonly appOrigin: string;                   // packaged: `https://${appId}.app.localhost` (Windows), `app://${appId}` (macOS); new URL(devUrl).origin for { devUrl }
  readonly mediaOrigin: MediaOrigin;            // origin `https://${appId}.media.localhost` (Windows), `media://${appId}` (macOS); answered through MediaRouter.resolve (grants: the shell's FileGrants)
  readonly dialogs: ShellDialogs;               // native pickers + FileGrants.mint/resolve
  /** join(appDataDir(appId), name) in sweetview's per-user app folder. sweetview's appDataDir does not create the folder,
   *  so appData creates it first (mkdirSync(dir, { recursive: true })), and a first-run `new Database(shell.paths.appData('app.db'))`
   *  never fails with SQLITE_CANTOPEN; `name` itself (a file, or a sub-folder such as 'uploads') is not created. */
  readonly paths: { appData(name: string): string };
  readonly logger: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void; info(obj: object, msg: string): void };
  /** createHostService(deps) pre-wired to this shell: filesDropped: true, supportedClientCalls: ['saveRequested', 'beforeClose'],
   *  logger: this shell's logger. The shell therefore always advertises beforeClose. filesDropped is true on both v0.1
   *  OSes because M3a's drop probe gates each of them (conformance §4: a failed probe is fixed before M3b, never shipped
   *  around); an OS added later advertises it only once its own drop probe passes. */
  createHostService(): RegisteredService;
  mountIpc(router: Router): () => void;         // mountIpc(router, host, { dialogs, deepLinks, fileGrants, logger })
  /** Asked before a window closes (the close button, Alt+F4, Cmd+W, a page's window.close()). On { allow: false,
   *  reasons } the shell shows a native confirm, modal to that window, listing `reasons` and asking "Close anyway?"
   *  (macOS: the buttons Close Anyway and Cancel; Windows: the OS's Yes and No): Close anyway (Yes) closes the window,
   *  Cancel (No) keeps it open. A callback that throws or rejects counts as { allow: false, reasons: ['This window could
   *  not confirm that it is safe to close.'] } (fail closed); the error is logged. Quitting the app (macOS Cmd+Q, the
   *  app menu's Quit, Dock → Quit; the Windows File → Exit) asks it for every open window in turn, and no window closes
   *  while it asks: an allowed window, or a vetoed one answered Close anyway, stays open and the walk continues; Cancel
   *  stops the walk, aborts the quit and keeps every window open. Only when every window has allowed (or been answered
   *  Close anyway) is the quit committed: then all windows are hidden together, any open picker or confirm is cancelled,
   *  and onBeforeQuit runs. Without a callback, windows close at once. One request per window at a time: a close click (or quit) while that
   *  window's check or confirm is still open is ignored, so a double click never stacks two confirms. A window with
   *  open dialogs (openView target 'dialog') is closed together with them: each dialog is asked first, then the window,
   *  and Cancel on any confirm keeps them all open. On Windows, closing the last window quits the app; on macOS the
   *  app keeps running with no window. */
  onCloseRequested(cb: (windowId: string) => Promise<{ allow: boolean; reasons: readonly string[] }>): void;
  /** Runs once when the app quits (after the quit walk allowed it) or the OS session ends (log-out, shut-down; no close
   *  check runs then), before the Worker stops: finish staged writes, flush a database. Every callback and the shell's
   *  own in-flight download copies share one 5 s budget (3 s when Windows is logging off or shutting down, which allows
   *  an app only about 5 s in all); after it the Worker is stopped anyway. */
  onBeforeQuit(cb: () => unknown): void;
  /** The default menu's File → Save item (CmdOrCtrl+S). */
  onMenuSave(cb: () => unknown): void;
  /** Custom menu items built with menuCommand(id) on the UI thread (runDesktopShell's `menu`). */
  onMenuCommand(cb: (id: string) => unknown): void;
  /** Call after mountIpc and the callbacks: only now does the main window load the UI, so no page connects before
   *  the router is mounted. In a packaged ({ dir }) build, call it within 15 s of the Worker starting: after that the
   *  shell has shown its "The app could not start." screen, and a late start() is ignored and logged (§8, backend
   *  watchdog). A { devUrl } build has no such deadline, so a debugger may pause backend.ts before start(). */
  start(): void;
}
export interface ShellDialogs {
  /** Native pickers are modal to windowId. The storage driver passes ctx.endpoint.windowId and the owner from ctx.auth. */
  pickFiles(opts: { accept?: readonly string[]; multiple: boolean; windowId: string }, owner: GrantOwner): Promise<{ cancelled: boolean; handles: ResourceHandle[] }>;
  pickSavePath(opts: { suggestedName?: string; windowId: string }, owner: GrantOwner): Promise<{ cancelled: boolean; handle?: ResourceHandle }>;
  mint(paths: readonly string[], owner: GrantOwner): ResourceHandle[]; // app-known paths (Open Recent, CLI args)
  resolve(handle: ResourceHandle, owner: GrantOwner): string | null;
}
```
```ts
// @mrowr/desktop-common-ipc-webview/build (a packaging script, run with Bun on any OS; imports nothing native)
/** sweetview's MacAppOptions (`@n1h/sweetview/build`, with M3a's urlSchemes, resources and usageDescriptions), restated. */
export interface MacAppOptions {
  /** What Finder, the Dock and the menu bar show; the bundle is `<name>.app`. */
  name: string;
  /** Reverse-DNS bundle ID: use runDesktopShell's appId. */
  bundleId: string;
  /** The compiled macOS executable (`bun build --compile --target=bun-darwin-arm64 ./src/main.ts ./src/backend.ts`). */
  binary: string;
  /** Where `<name>.app` goes; one already there is replaced. */
  outDir: string;
  icns?: string;
  /** CFBundleVersion and CFBundleShortVersionString. Default '0.1.0'. */
  version?: string;
  /** LSMinimumSystemVersion. Default '12.0' (the shell's floor). */
  minimumSystemVersion?: string;
  /** Deep-link schemes, written as CFBundleURLTypes: include runDesktopShell's urlScheme. */
  urlSchemes?: readonly string[];
  /** Folders copied into Contents/Resources before signing (the built 'ui' folder, where a relative ui.dir resolves). */
  resources?: readonly string[];
  /** NSCameraUsageDescription / NSMicrophoneUsageDescription: one for each of 'camera' and 'microphone' in permissions. */
  usageDescriptions?: { readonly camera?: string; readonly microphone?: string };
  /** More Info.plist entries, by key. */
  plist?: Record<string, string | number | boolean>;
  /** codesign identity ('-' for ad hoc), or false to leave the bundle unsigned. Default: ad hoc on macOS. */
  sign?: string | false;
}
/** Wraps the compiled binary in a signed .app bundle and returns the bundle's path (synchronous). */
export function makeMacApp(options: MacAppOptions): string;
```
The package's internal test-hooks entry (`@mrowr/desktop-common-ipc-webview/testing`, never re-exported) scripts what CI cannot click: native picker results, the save path of a download, the answer to the "Close anyway?" confirm (`'closeAnyway' | 'cancel'`), OS file drops, app-state changes, a Worker crash (the Worker throws from a timer, or leaves a promise rejection unhandled), a scripted **Worker stall** (the Worker blocks its own thread, so the heartbeat stops), a scripted UI-thread stall, a session end, a **real modal dismissed by the UI thread** (the hook arms a C8 timer that, on its first tick with the modal open, cancels it the way a user would and clears itself: on Windows it finds the dialog with `GetWindow(owner, GW_ENABLEDPOPUP)`, or, for a box with no owner (the browser-process "will close" box owned by `NULL`), among the UI thread's own top-level dialog windows (`EnumThreadWindows(GetCurrentThreadId(), …)`, class `#32770`), and posts it `WM_COMMAND` with `IDCANCEL` for a file dialog, `IDNO` for the `MB_YESNO` confirm (which ignores `IDCANCEL`) and `IDOK` for the `MB_OK` "will close" box; on macOS it calls `[window endSheet:window.attachedSheet returnCode:NSModalResponseCancel]`), and the socket report of the zero-TCP audit (conformance §3, "Desktop shell — zero TCP, threads & channel", and §4, M3b): the listening TCP sockets of the app's process tree (on macOS including WebKit's XPC helper processes, which are children of `launchd` and are found by their responsible PID, conformance §3) plus every connection that reached the harness's sentinel listeners.

### Init script
The shell builds one self-contained script string at package build time (it imports nothing at runtime), writes `appOrigin` and the `filesDropped` flag into it, and installs it with `webview_init` before the window's first navigation. It implements wire §8: the top-frame and origin gate, the document token (drawn again on every `pageshow` with `event.persisted`, so a back-forward-cache restore is a new document for the host), the non-writable `__mrowrIpcConnect`, the envelope codec (it parses only the outer array and the envelope header), the receiver for host → page messages, and the back-forward-cache close. It captures no page errors.
- **OS file drops on WebView2** (only when the shell advertises `filesDropped`): a capture-phase `dragover`/`drop` listener on `window` calls `preventDefault()` for drags that carry files (so the page never navigates to the file; app `onDrop` handlers still run) and, on `drop`, sends the dropped `File`s with `chrome.webview.postMessageWithAdditionalObjects` together with `{ x: event.clientX, y: event.clientY }`, so C++ reads their native paths (`ICoreWebView2File::get_Path`) and raises the C5 `drop` event. On macOS the drop is read natively (C5). Either way the UI thread checks the payload (`paths` a non-empty array of non-empty strings without `\0`, `x` and `y` finite numbers, and `originOf(source_url) === appOrigin`, the same sender gate as an envelope; anything else is ignored and logged) and forwards it to the Worker, which fires `ShellHost.onFilesDropped` for that view. Files without a native path (dragged from another page) are skipped.

### Engine policy and hardening (UI thread)
Every origin comparison goes through `originOf` (§1).
- **Navigation** (C5 `navigation`, main frame only; a subframe navigation or redirect, such as a plugin's, is governed by the page's CSP `frame-src`, §4): a URL with `originOf(url) === appOrigin` proceeds (an in-app full navigation such as `location.href = '/settings'` or a plain `<a href="/settings">`, served through the SPA fallback), and so does the shell's own error page. A full navigation or `location.reload()` replaces the document without closing the window, so it runs neither `onCloseRequested` nor the page's `beforeClose` guard; the frontend guide therefore has desktop apps navigate client-side only. A URL with `originOf(url) === mediaOrigin.origin` is denied and handed to the Worker as a **download** (below), so `<a href={url} download>` on a media-origin download URL (which the engine navigates to, because `download` is ignored cross-origin) saves the file through the native Save dialog while the page stays put. Every other URL, and a malformed one, is denied (a clicked external link, `location.href = …`, a dropped file), so the privileged top frame never leaves the app. WebView2's `NavigationStarting` also fires for server redirects, which the same rule covers. In a packaged build a **`back_forward`** navigation is denied whatever its URL (the mouse's back and forward buttons, which WebView2 honours even with browser accelerator keys off, and a cross-document `history.back()`), so it can neither drop a document with unsaved changes behind `beforeClose` nor walk back from the error screen into a dead document; same-document history entries (`pushState`, a client-side router's Back) raise no `navigation` event on WebView2, and M3a probe 6 records that they keep working on WKWebView too. `ui: { devUrl }` keeps back/forward, as it keeps Reload. A denied navigation leaves the current document in place and raises no `load-failed` (C5).
- **New windows:** every `window.open` and `target="_blank"` link is denied; an `https:` URL is handed to the OS (sweetview's `openExternal`: `ShellExecuteW`, `NSWorkspace openURL:`) from a posted task, and any other scheme is dropped. App views open only through `hostService.openView`.
- **Permissions:** a request is granted only when `originOf(origin) === appOrigin` and its kind is one the app lists in `permissions` (`camera`, `microphone`, `geolocation`, `notifications`, `clipboard-read`); everything else is denied. WebKit's combined camera-and-microphone request (C5 `kind: 'camera+microphone'`) is granted only when the app lists both `camera` and `microphone`. On macOS only `camera` and `microphone` reach C5 (WKWebView has no public hook for the others: `geolocation` and `notifications` are unavailable there, and `navigator.clipboard.read*` shows WebKit's own per-read Paste callout), so the `WebPermission` doc comment states what each OS honours and M3a probe 6 records it. Fullscreen is not a permission: WebKit allows it already, and on WebView2 the C5 `fullscreen` event makes the shell toggle the window's fullscreen state (a `<video>`'s fullscreen button). Clipboard writes need no grant (`navigator.clipboard.writeText` from a click where the origin is a secure context, and `document.execCommand('copy')` on both engines, which WKWebView allows through `javaScriptCanAccessClipboard`; M3a probe 6 records both); clipboard reads are no longer open to every page (C7).
- **Downloads:** the C5 `download` event is always denied, so the engines' download machinery is never used. A media-origin URL from a denied navigation goes to the Worker, which runs `media.resolve(new Request(url))` with the shell's `MediaRouter`; a `200` with a file and `Content-Disposition: attachment` makes the shell ask for a native Save dialog (modal to the window, named from the header's filename) and copy that file to the chosen path with a chunked copy loop (1 MiB reads and writes through `node:fs/promises` file handles, checking an abort flag between chunks; never a single `Bun.write`, which cannot be stopped mid-copy), so the 5 s quit budget (C8 quit sequence, step 3) can cancel it, close both handles and delete the partial file. Anything else is logged and dropped.
- **No Reload in packaged builds:** C1 turns off WebView2's browser accelerator keys (F5, Ctrl+R, Alt+←/→; the same switch also turns off WebView2's other browser shortcuts: Ctrl+F / F3 find, Ctrl+P print, Ctrl+plus / Ctrl+minus zoom, F12 / Ctrl+Shift+C DevTools and the keyboard's browser Back / Forward keys, all of which `ui: { devUrl }` keeps; editing keys such as Ctrl+C, Ctrl+V, Ctrl+A and Ctrl+Z keep working) and swipe navigation, and strips Reload, Back and Forward from the context menu on both engines (WebView2 `ContextMenuRequested`, the WKWebView subclass's `willOpenMenu:withEvent:`), keeping Copy, Cut and Paste; the default application menu has no Reload or Force Reload item. Reloading a document is not a window close, so it would bypass `onCloseRequested` and the `beforeClose` guard and silently drop unsaved changes. `ui: { devUrl }` keeps all of them for development, and the error screen's Reload link (wire §8, requirement 4) appears only when there is no live page left to lose.
- **PDF:** an inline PDF is shown in an `<iframe src>` (the default `frame-src` allows the media origin) by the engine's own viewer, Chromium's on WebView2 and PDFKit on WKWebView (M3a probe 4 records both); `<object>`/`<embed>` need `ui.csp.objectSrc` (below). WebKitGTK has no inline PDF viewer, which is one more reason Linux is deferred.

### App assets, media and the default CSP
**Origins are deterministic** (wire §8, requirement 6): a packaged build's `appOrigin` is `https://<appId>.app.localhost` on Windows and `app://<appId>` on macOS, and its media origin `https://<appId>.media.localhost` and `media://<appId>`, so a cloud server's `allowedOrigins` (backend guide §5 Stage 2) and a plugin's `parentOrigins` (frontend guide §8) can list them ahead of time. `appOrigin` follows the selected UI, so `authCtx.origin === shell.appOrigin` and the init script's gate work unchanged against the Vite dev server. Views opened with `hostService.openView` take their `width`, `height` and `title` from the call; the shell has no native tab bar, so it opens `target: 'tab'` as a window (`viewKind: 'window'`).

**App assets** (the UI thread, C4): for `ui: { dir }` the shell walks `dir` at start-up, resolves each entry with `realpath`, keeps only regular files whose realpath is contained in the realpath of `dir` (the containment rule of a `MediaRouter` root URL, §6, step 3, including its `win32` normalization, so a symlink never escapes `dir`) and registers each **once per process** with `webview_app_set_asset` under its `/`-separated relative path and MIME type, so every window, `openView` ones included, serves the same table without a copy. A request to `asset_origin` is answered synchronously on the UI thread from that in-memory table: the raw (still percent-encoded) path, on macOS too (C4), is decoded per segment (`decodeURIComponent`; malformed encoding, `\0`, a decoded `/` or `\`, `.` or `..` → `404`) and looked up exactly; a path that is not in the table and whose last segment has no `.` gets the SPA fallback to `index.html` (`BrowserRouter`; the same "dot rule" as `connect-history-api-fallback`'s default, so a missing `/assets/app.js` is a `404`, never HTML, and an app route whose last segment contains a dot, such as `/docs/v1.2`, needs a different spelling), while a path that fails decoding gets `404`, never the fallback. So an encoded separator (`/..%2f..%2fsecret`, `%5c`) never escapes, a request never touches the file system, and the UI is served even when the Worker is gone. Every response carries the `Content-Security-Policy` below and `X-Content-Type-Options: nosniff` (C4). It never serves user files; those go through `mediaOrigin`.

**Media** (the Worker, C3): the shell's `MediaRouter` is created with its one `FileGrants` and `allowOrigins: [appOrigin]` (wire §8, CORS), so canvas, WebGL, pdf.js and `fetch` + `Range` work on media-origin URLs. The UI thread forwards each media-origin request (`req_id`, method, URL, headers) to the Worker; the Worker answers with `media.resolve(req)` (§6), and the UI thread completes it with `webview_request_respond_file` (a slice, read off the UI thread on both engines, C3) or `webview_request_respond` (no body). Before resolving, the Worker caps an open-ended single range (`bytes=a-`) at 1 MiB (`bytes=a-(a+1048575)`), because WKWebView's `didReceiveData:` has no backpressure; players request the next range themselves, as with Tauri's asset protocol. A request the engine cancels (a seek, a closed page) stops the C++ read and closes the file; a late answer to it is a no-op.

The **default CSP** is

```text
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: <mediaOrigin>;
font-src 'self' data:; media-src 'self' blob: <mediaOrigin>; connect-src 'self' <mediaOrigin>;
frame-src 'self' <mediaOrigin>; object-src 'none'; worker-src 'self' blob:; base-uri 'self'; form-action 'self'
```

(one header value; wrapped here for reading) with `<mediaOrigin>` replaced by `shell.mediaOrigin.origin`. `base-uri` and `form-action` stop an injected `<base>` or `<form>` from redirecting relative URLs or submissions off the app. Scripts stay strict (`'self'` only: no inline script, no `eval`), while a **stock Vite build works unchanged**: assets under 4 KiB are inlined as `data:` URLs (images, fonts), CSS-in-JS and Vite's injected `<style>` tags need inline styles, and `blob:` covers `URL.createObjectURL` previews and module workers. `<img>`, `<video>`, inline PDFs, pdf.js and `fetch` + `Range` against the media origin work, and no other origin is reachable. The init script and the host's `evaluateJavaScript` deliveries run regardless of the page's CSP (M3a probe 5 verifies it on each engine, because a CSP-blocked delivery would silently stop IPC). `ui: { devUrl }` pages get no CSP from the shell (the Vite dev server serves them).

**`ui.csp` is additive:** each `CspAdditions` list is appended to its directive (`connectSrc` → `connect-src`, `frameSrc` → `frame-src`, `imgSrc` → `img-src`, `mediaSrc` → `media-src`, `fontSrc` → `font-src`, `styleSrc` → `style-src`, `objectSrc` → `object-src`), so an app never has to restate (and can never accidentally drop) the defaults. The one exception is `object-src 'none'`: a non-empty `objectSrc` replaces `'none'` (which may not be combined with sources) with exactly the listed origins. `script-src 'self'` takes no origins; `wasmUnsafeEval: true` appends `'wasm-unsafe-eval'` to it for apps that compile WebAssembly, which still allows no inline script and no JS `eval`. For example `csp: { connectSrc: ['wss://api.example.com'] }` for a hybrid cloud peer (frontend guide §8), or `csp: { frameSrc: ['https://plugins.example.com'] }` for plugin iframes, which the default `frame-src` otherwise blocks.

**The application menu and native windows** stay on the UI thread, so their escape hatches are `runDesktopShell` options rather than Worker calls: `menu(defaults)` returns the menu to install (sweetview's `MenuTemplate`; the default is the one listed under sweetview additions above, with File → Save wired to `onMenuSave`, and a packaged build's has no Reload), a custom item's `click: menuCommand(id)` reaches the backend's `shell.onMenuCommand`, and `onWindowCreated(win, view)` hands over each window's `NativeWindow` (whose `onCloseRequest` throws: close decisions belong to `onCloseRequested`).

---

## 9. Testing (`@mrowr/desktop-common-ipc/testing`)

- **`createMemoryPair(opts?)`** is the one in-memory transport API:
  ```ts
  export function createMemoryPair(opts?: {
    auth?: PrincipalInit;                                                  // bypass authenticate() (wrapped into AuthInfo)
    origin?: string;                                                       // without `auth`: run the real authenticate() + revocation fence
    cookies?: Record<string, string> | (() => Record<string, string>);     // read on every connection, so tests can change them
    endpoint?: TrackedView;                                                // §6
    latencyMs?: number;                                                    // one-way delivery delay on the pair's clock (default 0)
    clock?: 'real' | 'manual';                                             // default 'real'; 'manual': timers advance only through pair.clock.advance
    tap?(dir: 'c2s' | 's2c', frame: string | Uint8Array, connId: string): void; // every delivered frame, in delivery order (runtime transcripts, conformance §1)
  }): MemoryPair;
  export interface MemoryPair {
    /** Attaches the pair's server side through the router's internal test attach (§1), passing the pair's `auth`
     *  principal and manual clock as arguments, with no handshake timeout. Throws for a router createRouter did not create. */
    mountServer(router: Router): void;
    readonly clientTransport: Transport; // single-shot: one connection; reauthenticate() rejects DISCONNECTED
    readonly connect: () => Transport;   // pre-bound factory: `createIpc({ transport: pair.connect })` for reconnect, reauthenticate and revokeSessions tests
    disconnect(reason?: string): void;   // simulates a network drop: closes every live connection; factory clients reconnect
    setOffline(offline: boolean): void;  // while true, connect() returns a transport that closes at once (a refused socket)
    close(reason?: string): void;        // terminal: closes every connection, and later connect() calls return closed transports
    pauseServerTx(): void; resumeServerTx(): void;
    /** Resolves once every frame already passed to send() on this pair's connections, in either direction, has been
     *  delivered and the receiver's synchronous onMessage handling (subscription callbacks included) has run. */
    flush(): Promise<void>;
    /** The pair's test clock. advance(ms) runs every timer due within ms, in order, settling microtasks between them;
     *  it throws unless the pair was created with clock: 'manual'. */
    readonly clock: { now(): number; advance(ms: number): Promise<void> };
  }
  ```
  - `disconnect()` and `setOffline()` are the drop tools: with `clock: 'manual'`, "server down for 30 s, then up" is `setOffline(true)`, `disconnect()`, `await pair.clock.advance(30_000)`, `setOffline(false)`. `close()` ends the pair for good.
  - **Manual clock:** with `clock: 'manual'`, the pair's delivery latency, the router's timers for the pair's connections (`SUBSCRIBE_TIMEOUT`, `expiresAt`, the 30 s cancelled-handler warning, the ≤ 250 ms `revokeSessions` flush, so a test that holds the pair with `pauseServerTx()` advances the clock by 250 ms before awaiting `revokeSessions`) and the timers of every client connected through `clientTransport` or `connect` (backoff, `timeoutMs`) run on `pair.clock`; `mountServer` hands it to the router, and the client finds it through the client-only test-hooks marker (§1). Library suites use the internal `clock` option below instead.
  - **`flush()`:** frames still held in the router's writer (only while the test holds the pair with `pauseServerTx()`) are not yet passed to `send()`, so they are not waited for; promises returned by callbacks are not awaited. It rejects if the pair closes before delivering. Because a handler's `await ctx.emit(…)` enqueues the event before the handler returns, `await call(); await otherPair.flush()` observes the event on another pair's subscriber (backend guide §6).
  - The default `origin` is `'http://memory.test'`. The default `endpoint` is `{ viewId: 'test-view-N', docId: 'test-doc-N', windowId: 'test-window-N', viewKind: 'window', origin }`, where `N` is unique per pair, so separate pairs are separate windows. It is shared by every connection of the pair (one view), and its `docId` is authoritative, as on shells.
  - It attaches with no handshake timeout and delivers frames asynchronously in FIFO order, each `latencyMs` after it was sent (so `latencyMs: 150` simulates a 300 ms RTT for the M1 tiny-chunk stream test).
  - **Close semantics:** a per-connection `transport.close()` (either side) is graceful: the peer's `onClose` is queued behind every frame already accepted by `send()`, in FIFO order, as a WS close frame or TCP `FIN` would be (wire §1, invariant 4). `pair.disconnect()` and `pair.close()` are abrupt: frames still in flight are dropped, as on a network loss.
  - `send()` returns `false` only while the test has called `pauseServerTx()`; `resumeServerTx()` delivers the held frames and fires `onDrain`. While paused, the server's writer queues and the `OUTBOUND_HARD_LIMIT` slow-consumer close applies as on WS (wire §5).
  - Close pairs at the end of a test (`pair.close()`, ideally in `finally`). A pair holds no timers or sockets, so a forgotten one only keeps memory until the test file ends.
- **Test hooks:** the server side gets its hooks as arguments: `mountServer(router)` attaches each server transport through `RouterInternals.attachTest(transport, peer, { bypassAuth?, clock? })` (§1), so the pair's `auth` principal replaces `authenticate()`, the pair's manual clock drives that connection's timers, and no `HANDSHAKE_TIMEOUT` is armed (wire §2). The client side is reached through the public `createIpc({ transport })`, so the pair's `clientTransport` and `connect` factory are registered in the shared internal module's **client-only** marker `WeakMap` (§1), with the pair's clock under `clock: 'manual'`; the client looks its transport (or factory) up there and then arms no handshake timeout. The root `Router` and client know nothing about `/testing`.
- **`createMockRouter(opts?: Partial<RouterOptions>): MockRouter`** is a real `Router` (default `authenticate` returns `{ userId: 'local', tenantId: 'local', roles: ['owner'] }`) whose `register` also accepts a contract plus partial stubs:
  ```ts
  export interface MockRouter extends Router {
    register(service: RegisteredService): this;
    register<S extends AnyServiceContract>(service: S, stubs: PartialServiceImpl<S>): this; // every createService section, each optional
  }
  ```
  Every declared signal is advertised in `welcome.services`, and an omitted `onSubscribe` stub allows the subscription (so the frontend guide's §9 test subscribes with only a `createList` stub). Unimplemented calls and streams are not advertised and reply `CAPABILITY_UNAVAILABLE`, as do unregistered services.
- **`FakeShellViewTracker`** is an in-memory `ShellViewTracker` (`open(view)`, `close(viewId)`, `focus(viewId | null)`, where `focus(null)` means the app lost focus and `activePrimaryView()` falls back to the most recently focused view still open), installed with `shellSeamOf(router).setViewTracker(fake)`. Combined with `MemoryPair` endpoints, a tracked view with no pair attached stands in for a loading, disconnected or crashed view.
- **Test clock (M0):** `createIpc` and `createRouter` accept an internal `clock` option (not in the public `.d.ts`), so timeouts, backoff, heartbeat and expiry run without wall-clock sleeps.
