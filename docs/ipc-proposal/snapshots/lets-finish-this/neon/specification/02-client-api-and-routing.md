# 02 — Client API, Positional Signatures, Transport SPI, and Ownership Routing

This document specifies the complete frontend TypeScript API, strict positional invocation rules, the Layer 1A `Transport` SPI, explicit per-member transport ownership (`via`, `customRoutes`), initialization/bootstrap resolution, synchronous capability checks, and client state transitions.

---

## 1. Client Invocation Options and Handles

```ts
export interface CallOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SignalOpts {
  signal?: AbortSignal;
  onError?: (err: IpcError) => void;
}

export type Unsubscribe = (() => void) & {
  readonly ready: Promise<void>;
  readonly closed: Promise<IpcError | undefined>;
};

export interface ReconnectOpts {
  /** Initial backoff delay in milliseconds. Default: 250. */
  initialMs?: number;
  /** Maximum backoff delay in milliseconds. Default: 5000. */
  maxMs?: number;
}
```

### 1.1 `Unsubscribe` Helper

```ts
export function makeUnsubscribe(
  teardown: () => void,
  readyPromise: Promise<void>,
  closedPromise: Promise<IpcError | undefined>,
): Unsubscribe;
```

1. Calling the returned `Unsubscribe` function MUST be **idempotent**: calling it multiple times MUST only tear down the subscription once.
2. `makeUnsubscribe` MUST attach an internal no-op rejection handler (`readyPromise.catch(() => {})`) on `readyPromise` so that callers who ignore `sub.ready` NEVER trigger an unhandled promise rejection in any JS runtime, while callers who DO `await sub.ready` or attach `.catch(...)` still receive the exact rejection.
3. `sub.ready` and `sub.closed` MUST be independent promises with the exact lifecycle defined in [`03-wire-protocol-and-transports.md`](./03-wire-protocol-and-transports.md) §4.

---

## 2. Strict Positional Invocation Signatures

Every `call` and `stream` method on a `ServiceProxy` MUST distinguish application payloads from IPC options **strictly by argument position**. Implementations MUST NEVER inspect properties of an application payload (such as checking for `signal` or `timeoutMs` keys) to guess whether an argument is `CallOpts`.

### 2.1 `ServiceProxy` Type Definition

```ts
export type ServiceProxy<Shape extends ServiceShape> = {
  [K in keyof Shape as Shape[K] extends SignalSpec<any, any> ? never : K]:
    Shape[K] extends CallSpec<infer In, infer Out>
      ? [In] extends [void]
        ? (input?: void, opts?: CallOpts) => Promise<Out>
        : (input: In, opts?: CallOpts) => Promise<Out>
      : Shape[K] extends StreamSpec<infer In, infer Item>
        ? [In] extends [void]
          ? (input?: void, opts?: CallOpts) => AsyncIterable<Item>
          : (input: In, opts?: CallOpts) => AsyncIterable<Item>
        : never;
} & {
  readonly on: {
    [K in keyof Shape as Shape[K] extends SignalSpec<any, any> ? K : never]:
      Shape[K] extends SignalSpec<infer Topic, infer Payload>
        ? [Topic] extends [void]
          ? (cb: (payload: Payload) => void, opts?: SignalOpts) => Unsubscribe
          : (topic: Topic, cb: (payload: Payload) => void, opts?: SignalOpts) => Unsubscribe
        : never;
  };
};
```

### 2.2 Required Invocation Rules

1. **Non-void `call` and `stream`:**
   - Argument 0 is ALWAYS the application input (`input`).
   - Argument 1 is ALWAYS optional IPC options (`opts?: CallOpts`).
   - Example: `settings.save({ timeoutMs: 5000 })` passes `{ timeoutMs: 5000 }` as application input with NO IPC timeout; `settings.save({ timeoutMs: 5000 }, { timeoutMs: 10_000 })` passes `{ timeoutMs: 5000 }` as application input and `10_000` ms as the IPC timeout.
2. **Void-input `call` and `stream`:**
   - Zero arguments (`service.refresh()`) passes `input = undefined` and `opts = {}`.
   - With options (`service.refresh(undefined, { signal, timeoutMs: 5000 })`), argument 0 MUST be `undefined` and argument 1 carries `CallOpts`.
   - Passing an object in argument 0 of a void-input method (e.g. `service.refresh({ timeoutMs: 5000 })`) MUST fail TypeScript typechecking and MUST NOT be reinterpreted as `CallOpts` at runtime.
3. **`signal` (`service.on.<member>`):**
   - Zero-topic signals: `(cb, opts?)`.
   - Topic-keyed signals: `(topic, cb, opts?)`.
   - Because JSON topics are never functions and `cb` is always a function, topic vs callback position is unambiguous without inspecting any object properties.
4. **Proxy caching:** `ipc.use(Service)` MUST be synchronous and SHOULD cache the proxy per `(ipc, Service)` pair (e.g., via `WeakMap`) so repeated `ipc.use(Notes)` calls do not allocate fresh proxies.

---

## 3. Layer 1A: Operation-Level `Transport` SPI

A transport declares only the operation kinds it supports. It does NOT need to emulate a stateful socket if it is stateless (e.g., plain HTTP).

```ts
export type ServiceManifest = Record<string, Record<string, MemberKind>>;

export interface ClientInfo {
  readonly id: string;
  readonly transport: string;
  readonly window?: string;
  readonly frame?: string;
}

export interface TransportCapabilities {
  readonly calls: boolean;
  readonly streams: boolean;
  readonly signals: boolean;
}

export interface DispatchOpts extends CallOpts {
  /** Frame identifier stamped by a parent iframe relay. */
  frame?: string;
}

export interface Transport {
  /** Diagnostic label only (e.g. "http", "sse", "ws", "host", "iframe", "memory"). */
  readonly label: string;
  readonly capabilities: TransportCapabilities;
  /**
   * Advertised operations served by this transport:
   * - `null`: wildcard (accepts any op of its supported capability kinds)
   * - `ServiceManifest`: explicit allowlist of served operations
   */
  readonly services: ServiceManifest | null;
  readonly client?: ClientInfo;
  readonly state: "connecting" | "open" | "reconnecting" | "closed";

  connect?(): Promise<void>;
  onStateChange?(cb: () => void): () => void;
  call?(op: string, input: unknown, opts: DispatchOpts): Promise<unknown>;
  stream?(op: string, input: unknown, opts: DispatchOpts): AsyncIterable<unknown>;
  subscribe?(
    op: string,
    topic: unknown,
    onItem: (value: unknown) => void,
    opts: { signal?: AbortSignal; frame?: string },
  ): Unsubscribe;
  closeFrame?(frame: string): void;
  close?(): void;
}
```

### 3.1 `Transport` Invariants

1. If `capabilities.calls` is `true`, `call` MUST be implemented.
2. If `capabilities.streams` is `true`, `stream` MUST be implemented.
3. If `capabilities.signals` is `true`, `subscribe` MUST be implemented.
4. `connect()` (if present) MUST be idempotent: calling `connect()` multiple times on the same `Transport` instance MUST return the same initialization Promise without opening duplicate connections.
5. `close()` (if present) MUST be idempotent, stop any pending reconnect timers, abort in-flight operations, and transition `state` to `"closed"`.
6. `onStateChange` callbacks MUST be invoked whenever `state` changes and MUST return a cleanup function removing that listener.

---

## 4. Explicit Per-Member Transport Ownership

Clients compose multiple transports using **explicit per-member ownership** plus optional unambiguous **wildcard fallbacks**. Transport array ordering MUST NOT determine which transport executes an operation.

### 4.1 Ownership & Custom Route Types

```ts
export interface RouteBinding {
  readonly $routeBinding: true;
  readonly transport: Transport;
  readonly mode: "explicit" | "fallback";
  readonly members?: ReadonlyArray<BoundMember<any>>;
}

export type TransportEntry = Transport | RouteBinding;

export function via(transport: Transport): {
  only(...members: ReadonlyArray<BoundMember<any>>): RouteBinding;
  calls(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding;
  signals(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding;
  streams(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding;
  all(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding;
  fallback(): RouteBinding;
};

export interface CustomBinding {
  readonly kind: MemberKind;
  readonly op: string;
  readonly call?: (input: unknown, opts: DispatchOpts) => Promise<unknown>;
  readonly stream?: (input: unknown, opts: DispatchOpts) => AsyncIterable<unknown>;
  readonly subscribe?: (
    topic: unknown,
    onItem: (v: unknown) => void,
    opts: { signal?: AbortSignal },
  ) => Unsubscribe;
}

export function onCall<In, Out>(
  member: BoundMember<CallSpec<In, Out>>,
  fn: (input: In, opts: CallOpts) => Promise<Out>,
): CustomBinding;

export function onStream<In, Item>(
  member: BoundMember<StreamSpec<In, Item>>,
  fn: (input: In, opts: CallOpts) => AsyncIterable<Item>,
): CustomBinding;

export function onSignal<Topic, Payload>(
  member: BoundMember<SignalSpec<Topic, Payload>>,
  fn: (
    topic: Topic,
    onItem: (v: Payload) => void,
    opts: { signal?: AbortSignal },
  ) => Unsubscribe,
): CustomBinding;

/**
 * Wraps legacy REST / SSE / WS endpoints as an explicit RouteBinding so custom routes
 * participate directly in conflict detection with `via(...)`.
 */
export function customRoutes(
  label: string,
  bindings: ReadonlyArray<CustomBinding>,
): RouteBinding;
```

### 4.2 Normative Validation Rules (Synchronous at `createIpc`)

When `options.transports` is supplied to `createIpc(options)`, the client MUST validate the entire transport plan **synchronously** before opening any connection and throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })` on any violation:

1. **Duplicate explicit owner:** If two explicit bindings (any combination of `via(...).only/calls/signals/streams/all` and `customRoutes(...)`, even referencing the same `Transport` instance, or the same member listed twice within one `via(t).only(m, m)` call) claim the same `op`, `createIpc` MUST throw `CONFIG_ERROR`.
2. **Duplicate binding inside `customRoutes`:** If two `CustomBinding` entries in the same `customRoutes(...)` call specify the same `op`, `customRoutes` MUST throw synchronously (`CONFIG_ERROR` or `Error`).
3. **Capability mismatch:** If an explicit binding assigns member `m` (of kind `k`) to transport `t` where `t.capabilities[capKey(k)] === false` (e.g., `via(http).only(Notes.changed)`), `createIpc` MUST throw `CONFIG_ERROR`.
4. **Ambiguous wildcard fallback:** Each bare `Transport` or `via(t).fallback()` registers `t` as the wildcard fallback for every `MemberKind` where `t.capabilities[capKey(k)] === true`. If two distinct transports claim fallback ownership for the same `MemberKind`, `createIpc` MUST throw `CONFIG_ERROR`.
   - Disjoint fallbacks are VALID (e.g. `[httpTransport(...), sseTransport(...)]` because HTTP claims `call` + `stream` while SSE claims `signal`).
   - Combining an explicit binding with a fallback for the same kind is VALID (e.g. `[via(http).only(Notes.get), via(ws).fallback()]`): `Notes.get` is explicitly owned by `http`, and every unassigned call/stream/signal routes to `ws`.
5. **Transport instance deduplication:** If the same `Transport` object appears in multiple `RouteBinding` entries (e.g., `via(ws).only(Notes.rename)` and `via(ws).only(Notes.export)`), `createIpc` MUST deduplicate unique transport instances so `connect()` and `close()` are each called at most once per instance.

### 4.3 Deterministic Resolution Algorithm (`resolveFor`)

To resolve the owning transport for `(op, kind)` with `capKey = kind === "call" ? "calls" : kind === "stream" ? "streams" : "signals"`:

```text
resolveFor(op, kind):
  1. If explicitOwners has op:
       { kind: ownedKind, transport } = explicitOwners.get(op)
       if ownedKind !== kind: return undefined
       if not transport.capabilities[capKey]: return undefined
       if transport.services !== null and not manifestHas(transport.services, op, kind):
         return undefined
       return transport        // NEVER falls through to fallbackByKind!

  2. fb = fallbackByKind[kind]
     if fb is undefined: return undefined
     if not fb.capabilities[capKey]: return undefined
     if fb.services !== null and not manifestHas(fb.services, op, kind):
       return undefined
     return fb
```

**Invariants guaranteed by this algorithm:**
- **Order-independence:** Permuting the order of entries in `transports: [...]` MUST produce the exact same resolution for every `(op, kind)`.
- **No fallback leak on explicit refusal:** If an op is explicitly assigned to transport `A`, and `A`'s backend does not advertise `op` in its manifest, `resolveFor` returns `undefined` (`UNSUPPORTED`) rather than silently falling back to wildcard transport `B`.
- **No runtime migration:** Once `resolveFor` selects a transport for an invocation, any runtime failure (`DISCONNECTED`, `OFFLINE`, `TIMEOUT`, server `UNSUPPORTED`, `5xx`, etc.) MUST be surfaced to the caller and MUST NOT retry on another transport.

---

## 5. `createIpc` Client API and Bootstrap

### 5.1 TypeScript Declarations

```ts
export interface IpcClientOptions {
  /** Auto-discovery base URL (e.g. "/ipc" or "http://127.0.0.1:3000/ipc"). */
  url?: string;
  /** Explicit transport(s) and/or via(...) route bindings. Skips host detection & GET discovery. */
  transports?: TransportEntry | ReadonlyArray<TransportEntry>;
  /** Skip checking window.__sweetipc__ and parent iframe bridge (e.g. for a second cloud client). */
  skipHost?: boolean;
  /** Expected parent origin when running inside a cross-origin iframe. Defaults to location.origin. */
  parentOrigin?: string;
  /** Auth headers / pipe hello auth provider. */
  auth?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Reconnect backoff tuning for auto-discovered WebSocket / SSE transports. */
  reconnect?: boolean | ReconnectOpts;
}

export interface RelayPipeOptions {
  name: string;
  only?: ReadonlyArray<TargetRef>;
}

export interface RelayIframeOptions {
  name?: string;
  origin?: string;
  only?: ReadonlyArray<TargetRef>;
}

export interface IpcClient {
  /** Resolves when client initialization (host/iframe/discovery + transport connect) completes. */
  readonly ready: Promise<void>;
  /** Aggregate capability summary across active transports. */
  readonly caps: {
    readonly calls: boolean;
    readonly streams: boolean;
    readonly signals: boolean;
    readonly transports: string[];
  };
  /** Aggregate connection state across active transports. */
  readonly state: "connecting" | "open" | "reconnecting" | "closed";
  /** Subscribe to `state` transitions. Returns unsubscribe function. */
  onState(cb: (state: IpcClient["state"]) => void): () => void;
  /** Synchronous structural capability check (accurate once `ipc.ready` resolves). */
  has(target: TargetRef): boolean;
  /** Returns a typed, cached proxy for the given service contract. */
  use<Name extends string, Shape extends ServiceShape>(
    service: ServiceDef<Name, Shape>,
  ): ServiceProxy<Shape>;
  /** Untyped low-level dispatch by operation name. */
  call<Out = unknown>(op: string, input?: unknown, opts?: CallOpts): Promise<Out>;
  stream<Item = unknown>(op: string, input?: unknown, opts?: CallOpts): AsyncIterable<Item>;
  subscribe<Payload = unknown>(
    op: string,
    topic: unknown,
    onItem: (payload: Payload) => void,
    opts?: SignalOpts,
  ): Unsubscribe;
  /** Iframe relay APIs (see 05-desktop-iframes-and-hosts.md §2). */
  relayPipe(childPipe: Pipe, opts: RelayPipeOptions): () => void;
  relayIframe(iframe: HTMLIFrameElement, opts?: RelayIframeOptions): () => void;
  enableIframeBridge(opts?: { allowedOrigins?: ReadonlyArray<string> }): () => void;
  /** Permanently closes all owned transports and tears down active operations/subscriptions. */
  close(): void;
}

export function createIpc(options?: IpcClientOptions): IpcClient;
```

### 5.2 Bootstrap Resolution Order

When `createIpc(options)` is called:

1. **If `options.transports` is provided:**
   - Synchronously run transport plan validation (§4.2).
   - Asynchronously invoke `connect?.()` on all unique transports in parallel (`Promise.all`).
   - Bind transports and resolve `ipc.ready`. If any `connect()` rejects, close any opened transports, set `state = "closed"`, and reject `ipc.ready`.
2. **Else (automatic bootstrap):**
   - **Step 1 — Desktop host pipe:** If `!options.skipHost` and `typeof window !== "undefined"` and `window.__sweetipc__` is defined:
     - `await window.__sweetipc__` to obtain a `Pipe`.
     - Create `pipeTransport(pipe, { label: "host", clientId, auth: options.auth })`, connect, register as sole transport, and resolve `ipc.ready`.
   - **Step 2 — Parent iframe relay:** Else if `!options.skipHost` and running in a child frame (`window.parent && window.parent !== window` with `MessageChannel` available):
     - Attempt the iframe handshake defined in [`05-desktop-iframes-and-hosts.md`](./05-desktop-iframes-and-hosts.md) §2.1 (default timeout: `400ms`).
     - If a parent responds `"__sweetipc_ready__"`, create `pipeTransport(parentPipe, { label: "iframe", clientId, auth: options.auth })`, connect, register as sole transport, and resolve `ipc.ready`.
   - **Step 3 — Web auto-discovery:** Else if `options.url` is provided:
     - Issue `GET <base>` with `Accept: application/json` and any `options.auth()` headers.
     - On non-2xx response, reject `ipc.ready` with `DISCONNECTED` (`outcome: "not-sent"`).
     - Parse JSON `{ v, services, http?, sse?, ws? }`. If `v !== 1`, reject `ipc.ready` with `VERSION` (`outcome: "rejected"`).
     - Carrier selection priority:
       1. If `ws` is truthy: resolve WebSocket URL relative to `options.url` (converting `http:` → `ws:`, `https:` → `wss:`), create `wsTransport(wsUrl, { clientId, auth, reconnect })`, await `connect()`, and bind as sole transport.
       2. Else:
          - If `http` is truthy: create `httpTransport({ baseUrl: base, clientId, auth, services })`.
          - If `sse` is truthy: create `sseTransport({ baseUrl: base, clientId, auth, multiplex: Boolean(http), services, reconnect })` and await `connect()`.
          - Bind the resulting transport list (1 or 2 disjoint transports). If empty, reject `ipc.ready` with `DISCONNECTED` (`outcome: "not-sent"`).
   - **Step 4 — No transport available:** Set `state = "closed"` and reject `ipc.ready` with `IpcError("DISCONNECTED", ..., { outcome: "not-sent" })`.

### 5.3 Capability Detection (`ipc.has`)

1. `ipc.has(target)` MUST be **synchronous** (never returns a Promise) so UI event handlers can branch synchronously without losing browser user-activation state.
2. For a `BoundMember` `m`: returns `resolveFor(m.op, m.kind) !== undefined`.
3. For a `ServiceDef` `s`: returns `true` iff at least one member in `Object.values(s.$members)` satisfies `ipc.has(m) === true`.
4. Before `ipc.ready` resolves, `ipc.has(...)` returns `false`. Once `ipc.ready` resolves, `ipc.has(...)` reflects the deployment's structural capabilities and MUST remain stable across transient `"reconnecting"` transitions (use `ipc.state` for live connectivity status).

### 5.4 Aggregate `ipc.state` Rules

Once transports are bound, `ipc.state` MUST be derived deterministically from the states of unique active transports:

1. If ANY transport has `state === "reconnecting"` → `"reconnecting"`.
2. Else if ANY transport has `state === "connecting"` → `"connecting"`.
3. Else if ANY transport has `state === "open"` → `"open"`.
4. Else → `"closed"`.

`onState(cb)` MUST fire only when the aggregate `state` value changes.

### 5.5 Dispatch Before `ipc.ready` Settles

- `call(...)`: MUST await `ipc.ready` before resolving the transport and dispatching.
- `stream(...)`: If a transport resolves synchronously, MAY dispatch immediately; otherwise MUST await `ipc.ready` upon iteration (`next()`) before resolving the transport or failing with `UNSUPPORTED`.
- `subscribe(...)`: If `ipc.ready` has already settled, MUST resolve synchronously; if `ipc.ready` is still pending, MUST return an `Unsubscribe` handle whose `ready` remains pending until `ipc.ready` resolves AND the underlying transport confirms registration (see [`03-wire-protocol-and-transports.md`](./03-wire-protocol-and-transports.md) §4). If unsubscribed or aborted before `ipc.ready` settles, MUST reject `sub.ready` with `CANCELLED` (`outcome: "not-sent"`) and resolve `sub.closed(undefined)` without subscribing.

### 5.6 Low-Level Untyped Dispatch (`ipc.call`, `ipc.stream`, `ipc.subscribe`)

`ipc.call(op, input?, opts?)`, `ipc.stream(op, input?, opts?)`, and `ipc.subscribe(op, topic, onItem, opts?)` MUST obey the exact same positional argument rules, `resolveFor` ownership routing, error outcomes, reconnection semantics, and `sub.ready` / `sub.closed` guarantees as `ipc.use(Service)` (without contract schema validation, as no `ServiceDef` schema is attached).

---

## 6. Built-In Transport Constructors

```ts
export function pipeTransport(
  pipeOrFactory: Pipe | (() => Pipe | Promise<Pipe>),
  opts?: {
    label?: string;
    clientId?: string;
    auth?: () => Record<string, string> | Promise<Record<string, string>>;
    capabilities?: Partial<TransportCapabilities>;
    /** Default: false (enabled only when a factory function is passed and opt is truthy). */
    reconnect?: boolean | ReconnectOpts;
  },
): Transport;

export function wsTransport(
  url: string,
  opts?: {
    clientId?: string;
    auth?: () => Record<string, string> | Promise<Record<string, string>>;
    capabilities?: Partial<TransportCapabilities>;
    /** Default: true. */
    reconnect?: boolean | ReconnectOpts;
  },
): Transport;

export function httpTransport(opts: {
  baseUrl: string;
  clientId?: string;
  auth?: () => Record<string, string> | Promise<Record<string, string>>;
  services?: ServiceManifest | null;
  /** Default: true (enables NDJSON POST /stream/<op>). */
  streams?: boolean;
}): Transport;

export function sseTransport(opts: {
  baseUrl: string;
  clientId?: string;
  /** Default: true (1 shared SSE stream + POST /sub). Set false for pure-GET SSE-only servers. */
  multiplex?: boolean;
  auth?: () => Record<string, string> | Promise<Record<string, string>>;
  services?: ServiceManifest | null;
  /** Default: true. */
  reconnect?: boolean | ReconnectOpts;
}): Transport;

export function memoryTransport(
  backend: Backend,
  opts?: {
    window?: string;
    calls?: boolean;
    streams?: boolean;
    signals?: boolean;
  },
): Transport;
```

**`memoryTransport` requirement:** MUST connect the client to a real `Backend` through an asynchronous in-memory `Pipe` pair (delivering frames asynchronously via microtasks, never synchronously re-entrant) and honor `calls`, `streams`, and `signals` capability overrides so tests can exercise degraded deployments (`{ signals: false }`, etc.) without opening sockets.
