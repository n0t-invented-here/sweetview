# 04 — Backend API and Server Semantics

This document specifies the TypeScript backend authoring API (`implement`, `implement.partial`, `createBackend`, `emit` / `emitTo`, `attach`, `web`, `fileUrl`), exact server-side subscription registration ordering, authentication context resolution, and conformance requirements for non-TypeScript backends (Rust, C++, Go).

---

## 1. TypeScript Backend Types

```ts
export type TargetFilter =
  | string
  | ((client: ClientInfo, ctx: Record<string, unknown>) => boolean);

export type ServiceEmitter<Shape extends ServiceShape> = {
  [K in keyof Shape as Shape[K] extends SignalSpec<any, any> ? K : never]:
    Shape[K] extends SignalSpec<infer Topic, infer Payload>
      ? [Topic] extends [void]
        ? [Payload] extends [void]
          ? () => void
          : (payload: Payload) => void
        : (topic: Topic, payload: Payload) => void
      : never;
};

export interface EmitTools<Shape extends ServiceShape> {
  /** Broadcast to all matching subscribers of the signal. */
  readonly emit: ServiceEmitter<Shape>;
  /** Emit only to matching subscribers satisfying `target` (exact client.id or predicate). */
  emitTo(target: TargetFilter): ServiceEmitter<Shape>;
}

export interface HandlerContext extends Record<string, unknown> {
  readonly client: ClientInfo;
  readonly signal: AbortSignal;
  readonly request?: Request;
  fileUrl(filePath: string, opts?: { type?: string; name?: string }): string;
}

type NonSignalKeys<Shape extends ServiceShape> = {
  [K in keyof Shape]: Shape[K] extends SignalSpec<any, any> ? never : K;
}[keyof Shape];

type SignalKeys<Shape extends ServiceShape> = {
  [K in keyof Shape]: Shape[K] extends SignalSpec<any, any> ? K : never;
}[keyof Shape];

type HandlerFor<M> =
  M extends CallSpec<infer In, infer Out>
    ? (input: In, ctx: HandlerContext) => Out | Promise<Out>
    : M extends StreamSpec<infer In, infer Item>
      ? (input: In, ctx: HandlerContext) => AsyncIterable<Item>
      : M extends SignalSpec<infer Topic, infer Payload>
        ? (
            topic: Topic,
            ctx: HandlerContext,
            out: SignalSink<Payload>,
          ) => (() => void) | void | Promise<(() => void) | void>
        : never;

export type ServiceHandlers<Shape extends ServiceShape> = {
  [K in NonSignalKeys<Shape>]: HandlerFor<Shape[K]>;
} & {
  [K in SignalKeys<Shape>]?: HandlerFor<Shape[K]>;
};

export type PartialServiceHandlers<Shape extends ServiceShape> = {
  [K in keyof Shape]?: Shape[K] extends SignalSpec<any, any>
    ? true | HandlerFor<Shape[K]>
    : HandlerFor<Shape[K]>;
};

export interface WebSocketUpgradeServer {
  upgrade?(req: Request, opts?: { headers?: HeadersInit; data?: any }): boolean;
  timeout?(req: Request, sec: number): void;
}

export interface ImplementedService<
  Name extends string = string,
  Shape extends ServiceShape = ServiceShape,
> {
  readonly service: ServiceDef<Name, Shape>;
  readonly partial: boolean;
  readonly setup: (helpers: EmitTools<Shape>) => Record<string, unknown>;
}

export function implement<Name extends string, Shape extends ServiceShape>(
  service: ServiceDef<Name, Shape>,
  factory: (helpers: EmitTools<Shape>) => ServiceHandlers<Shape>,
): ImplementedService<Name, Shape>;

export namespace implement {
  export function partial<Name extends string, Shape extends ServiceShape>(
    service: ServiceDef<Name, Shape>,
    factory: (helpers: EmitTools<Shape>) => PartialServiceHandlers<Shape>,
  ): ImplementedService<Name, Shape>;
}
```

### 1.1 `BackendOptions`, `WebMountOptions`, and `Backend`

```ts
export interface BackendOptions {
  context?: (info: {
    auth: Record<string, string>;
    request?: Request;
    client: ClientInfo;
  }) => Record<string, unknown> | Promise<Record<string, unknown>>;
  fileUrlProvider?: (filePath: string, opts?: { type?: string; name?: string }) => string;
  onConnect?: (client: ClientInfo) => void;
  onDisconnect?: (client: ClientInfo) => void;
}

export interface WebMountOptions {
  base?: string;                    // Default: "/ipc"
  http?: boolean;                   // Default: true
  sse?: boolean;                    // Default: true
  ws?: boolean;                     // Default: true
  only?: ReadonlyArray<TargetRef>;  // Optional allowlist of exposed services/members
  origins?: ReadonlyArray<string>;  // Optional cross-origin allowlist (same-origin allowed by default)
  ssePingMs?: number;               // Default: 15000 (0 disables keepalive comments)
}

export interface Backend {
  readonly manifest: ServiceManifest;
  clients(): ClientInfo[];

  // Strictly positional broadcast emits:
  emit<S extends SignalSpec<void, void>>(member: BoundMember<S>): void;
  emit<S extends SignalSpec<void, any>>(
    member: BoundMember<S>,
    payload: S extends SignalSpec<void, infer P> ? P : never,
  ): void;
  emit<S extends SignalSpec<any, any>>(
    member: BoundMember<S>,
    topic: S extends SignalSpec<infer T, any> ? T : never,
    payload: S extends SignalSpec<any, infer P> ? P : never,
  ): void;

  // Strictly positional targeted emits:
  emitTo<S extends SignalSpec<void, void>>(target: TargetFilter, member: BoundMember<S>): void;
  emitTo<S extends SignalSpec<void, any>>(
    target: TargetFilter,
    member: BoundMember<S>,
    payload: S extends SignalSpec<void, infer P> ? P : never,
  ): void;
  emitTo<S extends SignalSpec<any, any>>(
    target: TargetFilter,
    member: BoundMember<S>,
    topic: S extends SignalSpec<infer T, any> ? T : never,
    payload: S extends SignalSpec<any, infer P> ? P : never,
  ): void;

  /** Attach any bidirectional Pipe (desktop host, custom bridge, memory test). Returns cleanup fn. */
  attach(pipe: Pipe, info: { transport: string; window?: string }): () => void;

  /** Mount HTTP/SSE/WS/File routes over standard Web Fetch Request/Response. */
  web(opts?: WebMountOptions): {
    readonly base: string;
    match(req: Request): boolean;
    fetch(req: Request, server?: WebSocketUpgradeServer): Promise<Response>;
    readonly websocket: {
      open(ws: unknown): void;
      message(ws: unknown, msg: string | Uint8Array): void;
      close(ws: unknown): void;
      drain?(ws: unknown): void;
    };
  };

  fileUrl(filePath: string, opts?: { type?: string; name?: string }): string;
  revokeFileUrl(url: string): void;
}

export function createBackend(
  services: ReadonlyArray<ImplementedService<any, any>>,
  options?: BackendOptions,
): Backend;
```

---

## 2. Service Registration Rules

1. **Duplicate service rejection:** `createBackend` MUST throw synchronously if two `ImplementedService` entries share the same `$service` name.
2. **Full implementation (`implement`):**
   - Every `call` and `stream` member MUST have a handler function; if missing, `createBackend` MUST throw synchronously.
   - `signal` members are OPTIONAL in the returned handler object: omitting a signal registers it as a pure push signal (no `onSubscribe` hook) and still advertises it in `backend.manifest`.
3. **Partial implementation (`implement.partial`):**
   - Only members explicitly present in the returned handler object are registered and advertised in `backend.manifest`.
   - For a `signal` member without an `onSubscribe` hook, setting `memberName: true` registers and advertises it; omitting it leaves it unadvertised (`ipc.has` returns `false` on clients).
4. **Scoped web mounts (`web({ only })`):**
   - When `only` is supplied, the mount MUST filter its advertised manifest (`GET /ipc`, SSE `hello`, WS `hello`) AND enforce `only` on every inbound `call`, `stream`, and `sub` request, returning `UNSUPPORTED` (`outcome: "rejected"`) for excluded operations.

---

## 3. Strictly Positional Backend Emits

Broadcast (`emit`) and targeted (`emitTo`) emits MUST be separated by method name rather than by inspecting a trailing options object on payload arguments:

1. **Argument mapping (zero payload inspection):**
   - `0` args → `(topic = undefined, payload = undefined)`.
   - `1` arg → `(topic = undefined, payload = args[0])`.
   - `2` args → `(topic = args[0], payload = args[1])`.
   - A payload object shaped like `{ to: "alice" }` MUST NEVER be mistaken for a `TargetFilter`.
2. **Subscriber matching:** An emission to `(op, topic, payload, target?)` delivers `payload` to every currently active, non-closed subscriber `sub` where:
   - `sub.op === op`, AND
   - `sub.topicKey === canonicalKey(topic)`, AND
   - If `target` is a `string`: `sub.client.id === target`.
   - If `target` is a function: `target(sub.client, sub.extraCtx) === true`.
3. **Iteration safety:** Backends MUST iterate over a snapshot of active subscribers when emitting so that a listener closing or modifying subscriptions during delivery cannot skip or corrupt iteration.

---

## 4. Exact Server Subscription Registration Sequence (`startSub`)

To guarantee race-free `sub.ready` confirmation and prevent leaking broadcast events to unauthorized subscribers, every backend MUST execute signal registration in the following exact order:

```text
startSub(peer, subKey, op, rawTopic, callbacks, allowed?, request?):
  1. If allowed is defined and op not in allowed:
       callbacks.sendErr(IpcError("UNSUPPORTED", outcome: "rejected"))
       return
  2. Look up signal handler entry for op:
       if not found:
         callbacks.sendErr(IpcError("UNSUPPORTED", outcome: "rejected"))
         return
  3. Validate rawTopic with entry.spec.topic (if present):
       on failure:
         callbacks.sendErr(IpcError("BAD_INPUT", outcome: "rejected"))
         return
  4. If peer.subs already holds an entry for subKey, tear down the previous entry first.
     Create SubEntry (with fresh AbortController `ac`, topicKey = canonicalKey(validTopic), closed = false).
     Insert SubEntry into `peer.subs` under `subKey` (so an early `cancel` or disconnect immediately aborts `ac`).
     MUST NOT insert into global broadcast set `allSubs` yet if `entry.onSubscribe` is present!
  5. If entry.onSubscribe is present:
       Run `disposer = await entry.onSubscribe(validTopic, ctx, sink)` where:
         - sink.next(v): if not sub.closed -> callbacks.sendItem(v)
         - sink.end():   if not sub.closed -> mark closed, remove from allSubs & peer.subs,
                                              abort ac, run disposer,
                                              IF not yet acked: callbacks.sendOk() (mark acked),
                                              callbacks.sendEnd()
         - sink.fail(e): if not sub.closed -> mark closed, remove from allSubs & peer.subs,
                                              abort ac, run disposer,
                                              callbacks.sendErr(reviveError(e, "rejected"))
                                              (MUST NOT send ok!)
       If onSubscribe throws/rejects:
         call sink.fail(err) and return
       If disposer is a function:
         if sub.closed -> invoke disposer() immediately
         else -> store sub.disposer = disposer
  6. If not sub.closed:
       Insert SubEntry into global broadcast set `allSubs`
       If not yet acked: callbacks.sendOk() (mark acked)
```

**Invariants guaranteed by this sequence:**
- Throwing or rejecting inside `onSubscribe` (e.g., `NOT_FOUND` or `FORBIDDEN`) ALWAYS sends `err` and NEVER sends `ok` and NEVER exposes broadcast `emit`s to the rejected subscriber.
- Calling `out.end()` inside `onSubscribe` ALWAYS sends `ok` before `end`.
- Client `cancel` arriving mid-`await onSubscribe` aborts `ctx.signal`, disposes any returned cleanup function, and prevents any `ok`/`item`/`end`/`err` from being sent.
- Plain signals with no `onSubscribe` join `allSubs` and immediately send `ok`.
- Once the client observes `ok` (`await sub.ready`), the subscription is guaranteed to already be in `allSubs` and have any `onSubscribe` listeners attached.

---

## 5. Authentication Context Hook (`context()`)

1. **Invocation timing:**
   - **Pipe / WebSocket:** Invoked once per `hello` handshake. The returned properties are attached to `HandlerContext` for the root peer and all relayed frame peers sharing that pipe, and passed as `ctx` to `TargetFilter` predicates. If `context()` throws/rejects, the backend MUST reply `{ t: "hello", v: 1, error }` and refuse the session.
   - **Multiplexed SSE:** Invoked on `GET /events`. Returned properties are attached to all frame peers sharing that SSE channel. If `context()` throws, respond with HTTP error JSON (`401`/`403`/etc.) before opening the stream. On multi-user servers, `POST /sub`, `POST /cancel`, and `POST /frame-close` SHOULD additionally authenticate via `context()` when credentials are present and verify the caller matches the SSE channel's principal so `x-ipc-client` cannot be abused across users.
   - **Pure-GET SSE / HTTP Call / HTTP Stream:** Invoked per request with `{ auth, request, client }`. If `context()` throws, respond with HTTP error JSON before running the handler.
2. **Lifecycle callbacks:** `onConnect(client)` MUST fire when a peer (root or relayed frame) becomes active; `onDisconnect(client)` MUST fire when that peer is torn down (pipe close, reload second-`hello`, `frame_close`, SSE close).
3. **Reserved context keys:** `client`, `signal`, `request`, and `fileUrl` on `HandlerContext` MUST take precedence over any identically named keys returned by `context()`.

---

## 6. File URLs (`fileUrl` and `revokeFileUrl`)

1. `ctx.fileUrl(filePath, opts?)` and `backend.fileUrl(filePath, opts?)`:
   - If `options.fileUrlProvider` is configured (e.g., native desktop custom scheme or local loopback file server), MUST delegate to `fileUrlProvider`.
   - Otherwise, generates a URL `${base}/file/${token}/${encodeURIComponent(name)}` backed by Route 6 (`03` §5.3), where `token` MUST contain at least 128 bits of cryptographically secure randomness.
2. `backend.revokeFileUrl(url)` MUST immediately remove the token mapping so subsequent requests return `404 Not Found`.
3. `fileUrl` tokens are capability URLs; backends MUST NOT accept arbitrary filesystem paths directly from client URLs — only tokens previously minted by `fileUrl(...)`.

---

## 7. Requirements for Non-TypeScript Backends (Rust, C++, Go)

A backend implemented in Rust, C++, Go, or another language does NOT need to implement the TypeScript DSL (`defineService`, `implement`). It is fully conformant with SweetIPC 1.0 if it:

1. Implements the 11-frame JSON Pipe protocol (`03` §2–§4) and/or the 6 HTTP/SSE/WS/Range routes (`03` §5) for the operations it serves.
2. Advertises its `ServiceManifest` (`{ "<service>": { "<member>": "call" | "signal" | "stream" } }`) in `hello` and `GET <base>`.
3. Computes canonical topic keys identically to `01` §3.
4. Follows the exact `startSub` confirmation ordering in §4 (including sending `{ t: "ok" }` for ordinary event signals with no initial snapshot and sending `{ t: "ok" }` before `{ t: "end" }` on clean one-shot signals).
5. Implements `void` vs `null` encoding (`01` §2), `WireError` codes/outcomes (`01` §4), `credit` flow control (`03` §3.2), reload second-`hello` teardown (`03` §2.3), and `(f, id)` frame scoping + `frame_close` (`03` §2.3, `05` §1–§2).
