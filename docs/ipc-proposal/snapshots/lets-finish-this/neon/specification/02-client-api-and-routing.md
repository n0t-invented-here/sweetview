# 02 — Client API, Positional Signatures, Explicit Ownership, and Lifecycle

Normative TypeScript declarations for all client and transport interfaces live in [`api.d.ts`](./api.d.ts) (§4 and §6). This document defines the client's observable behavioral guarantees.

---

## 1. Strict Positional Invocation Signatures

Payload contents MUST NEVER be inspected to distinguish application data from IPC options.

1. **`call` and `stream` methods on `ipc.use(Service)`:**
   - Non-void input: `service.method(input, options?)` — argument `0` is ALWAYS application input; argument `1` is ALWAYS optional `CallOptions`.
   - Void input: `service.method()` or `service.method(undefined, options?)` — argument `0` MUST be omitted or `undefined`; passing an object in argument `0` MUST NOT be reinterpreted as `CallOptions`.
   - Payload keys named `timeoutMs`, `signal`, `to`, or `frame` ALWAYS belong to the application.
2. **`signal` listeners on `ipc.use(Service).on`:**
   - Zero-topic signals: `service.on.member(listener, options?)`.
   - Topic-keyed signals: `service.on.member(topic, listener, options?)`.
   - Topic presence is determined by the contract (and unambiguously distinguished from `listener`, which is always a function).
3. **Low-level by-name dispatch (`ipc.call`, `ipc.stream`, `ipc.subscribe`):**
   - `ipc.call(operation, input?, options?)`, `ipc.stream(operation, input?, options?)`, and `ipc.subscribe(operation, topic, listener, options?)` MUST use the exact same routing, logical client identity, deadlines, errors, reconnection, and `sub.ready` / `sub.closed` lifetimes as `ipc.use(Service)` (without contract schema validation).
   - For zero-topic signals, `ipc.subscribe` passes `undefined` as `topic`.
4. **`ipc.use(Service)`:**
   - MUST be synchronous, including before `ipc.ready` resolves.
   - Calling `ipc.use(Service)` does NOT assert that the service is supported (use `ipc.has(...)`).
   - Implementations SHOULD cache the proxy per `(client, Service)` pair.

---

## 2. Explicit Per-Member Transport Ownership

Clients compose transports using **explicit per-member ownership** plus optional unambiguous **wildcard fallbacks**. Array order in `transports: [...]` MUST NEVER change where any operation executes.

### 2.1 Binding Forms (`api.d.ts` §6)

- `via(transport).only(...members)` — explicitly assigns the named `BoundMember`s to `transport`.
- `via(transport).calls(...services)` / `.signals(...services)` / `.streams(...services)` — explicitly assigns all members of that kind from the supplied `ServiceReference`s to `transport`.
- `via(transport).all(...services)` — explicitly assigns all members of the supplied `ServiceReference`s to `transport`.
- `customRoutes(label, bindings)` — creates an explicit `RouteBinding` for the members bound with `onCall`, `onStream`, and `onSignal`.
- A bare `Transport` or `via(transport).fallback()` — registers `transport` as a wildcard fallback for every `MemberKind` where `transport.capabilities[capabilityKey(kind)] === true`.

### 2.2 Synchronous Configuration Validation (MUST Fail Before Any I/O)

During `createIpc(options)`, BEFORE opening any connection or issuing any I/O, the client MUST validate the transport configuration synchronously and throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })` if ANY of the following holds:

1. **Duplicate explicit assignment:** Two explicit bindings claim the same `operation` (including `via` vs `via`, `via.all` vs `via.only`, `customRoutes` vs `via`, or the same member repeated inside a single `via(transport).only(member, member)` or `customRoutes` call).
2. **Unsupported assigned kind:** An explicit binding assigns member `m` (of kind `k`) to transport `t` where `t.capabilities[capabilityKey(k)] === false` (for example, assigning a signal to `httpTransport`, or assigning a stream to `httpTransport({ baseUrl, streams: false })`).
3. **Ambiguous wildcard fallback:** Two distinct fallback transports both advertise `capabilities[capabilityKey(k)] === true` for the same `MemberKind` `k`.
   - Disjoint fallbacks are VALID (e.g. `[httpTransport({ baseUrl }) /* calls */, sseTransport({ baseUrl }) /* signals */]`).
   - Combining an explicit binding with a fallback for the same kind is VALID (e.g. `[via(http).only(Notes.get), via(webSocket).fallback()]`).
4. **Conflicting explicit `clientId`s:** Two transports in the same `createIpc(...)` specify different non-empty `configuredClientId` values (see §3).

### 2.3 Unique Transport Deduplication

If the same `Transport` instance appears in multiple `RouteBinding` entries (e.g., `via(webSocket).only(Notes.rename)` and `via(webSocket).only(Notes.export)`), `createIpc` MUST deduplicate unique transport instances so `connect(clientId)` and `close()` are each called **at most once** per instance.

### 2.4 Deterministic Resolution (`resolveFor`)

Let `capabilityKey(kind)` be `"calls"` for `"call"`, `"streams"` for `"stream"`, and `"signals"` for `"signal"`.

```text
resolveFor(operation, kind):
  1. If explicitOwners has operation:
       { kind: ownedKind, transport } = explicitOwners.get(operation)
       if ownedKind !== kind: return undefined
       if transport.state === "closed" and transport permanently closed: return undefined
       if not transport.capabilities[capabilityKey(kind)]: return undefined
       if transport.services !== null and not manifestHas(transport.services, operation, kind):
         return undefined
       return transport        // MUST NEVER fall through to fallbackByKind!

  2. fallback = fallbackByKind[kind]
     if fallback is undefined: return undefined
     if fallback.state === "closed" and fallback permanently closed: return undefined
     if not fallback.capabilities[capabilityKey(kind)]: return undefined
     if fallback.services !== null and not manifestHas(fallback.services, operation, kind):
       return undefined
     return fallback
```

**Normative routing invariants:**
- **Order-independent:** Reordering `transports: [...]` MUST resolve every `(operation, kind)` to the exact same transport.
- **Manifest semantics (`services === null` vs concrete manifest):**
  - `services === null` (the default on explicit `httpTransport({ baseUrl })` and pure-GET `sseTransport({ baseUrl, multiplex: false })` when no `services` option is supplied) means **optimistic kind-level wildcard**: the transport accepts any operation of its supported `capabilities` kinds because no backend manifest was discovered or supplied.
  - A concrete `ServiceManifest` (obtained from `GET <base>` discovery, Pipe/WebSocket/SSE `hello`, `customRoutes`, or an explicit `services` option) gives **exact per-member availability**; an empty manifest `{}` serves nothing.
- **No fallback leak or silent migration:** If an explicitly assigned transport omits `operation` from its manifest, permanently closes, or fails at runtime, the client MUST NOT route or retry `operation` on a wildcard fallback or another transport.
- **Local unavailability:** If `resolveFor(operation, kind)` returns `undefined`, invoking `operation` MUST fail locally without network I/O with `IpcError("UNSUPPORTED", ..., { outcome: "not-sent" })`.

---

## 3. Logical Client Identity Across Split Transports

One `IpcClient` instance represents **one logical caller** (one page or one relayed frame) communicating with one backend authority, even when its operations are split across HTTP, SSE, WebSocket, and `customRoutes`.

1. **Common root `clientId` selection:**
   - If zero configured transports specify `configuredClientId`, `createIpc` generates one fresh opaque UUID `rootClientId`.
   - If one or more transports specify the same `configuredClientId`, `createIpc` adopts it as `rootClientId`.
   - If two transports specify different `configuredClientId`s, `createIpc` throws `CONFIG_ERROR` (§2.2 #4).
2. **Propagation to all transports:**
   - `createIpc` MUST pass `rootClientId` to `transport.connect?.(rootClientId)` on startup.
   - `createIpc` MUST pass `clientId: rootClientId` (plus `frame` and `frameDocumentId` on relayed calls/streams/subscriptions) in `DispatchOptions` / `SubscriptionDispatchOptions` on **every** `call`, `stream`, and `subscribe` invocation — including stateless `httpTransport`, pure-GET `sseTransport`, and `customRoutes` (`onCall`, `onStream`, `onSignal`).
   - Built-in transports MUST send `clientId` on `hello.clientId`, `?clientId=<id>`, and `x-ipc-client-id` (plus `frame`/`frameDocumentId` on Pipe frames or `x-ipc-frame`/`x-ipc-frame-document-id` on HTTP/SSE when relaying an iframe) so `emitTo(context.client.id)` works seamlessly across HTTP, SSE, and WebSocket for both top-level pages and specific iframe documents.
3. **Separate authorities:** To talk to two distinct backends (e.g., local desktop shell + remote cloud API), create two separate `IpcClient` instances (using `skipHost: true` for the remote client).
4. **Principal changes:** Credentials (`authentication`) and `clientId` are distinct. Switching authenticated user/account requires closing the old client (`ipc.close()`) and creating a fresh `IpcClient` so no old subscriptions or state carry across principals.

---

## 4. Startup, Bootstrap, Capability Queries, State, Deadlines, and Disposal

### 4.1 Bootstrap Selection Order

1. **Explicit `options.transports` provided:** Bypass host detection, parent iframe detection, and `GET` discovery completely. Validate plan synchronously (§2.2), then initialize all unique transports in parallel via `transport.connect?.(rootClientId)`.
   - Works with zero discovery endpoint (e.g., standalone HTTP JSON-only backend, standalone WebSocket, GET-only SSE, or `customRoutes` over legacy REST).
2. **Automatic bootstrap (`options.transports` omitted):**
   - **Step 1 — Desktop host pipe:** If `!options.skipHost` and `window.__sweetipc__` is defined, await `window.__sweetipc__` and connect via `pipeTransport(pipe, { label: "host", authentication })`.
   - **Step 2 — Parent iframe relay:** Else if `!options.skipHost` and running in a child frame (`window.parent && window.parent !== window` with `MessageChannel`), attempt the parent `MessageChannel` handshake (`05` §2.1, default timeout `400ms`). If accepted, connect via `pipeTransport(parentPipe, { label: "iframe", authentication })`.
   - **Step 3 — Web discovery (`options.url`):** Else if `options.url` is set, issue `GET <base>` with `Accept: application/json` and `options.authentication?.()` headers (`03` §5.3 Route 1):
     - Validate `version === 1` (else reject `ipc.ready` with `VERSION`/`rejected`).
     - If discovery field `webSocket` is advertised: connect `webSocketTransport(resolveWebSocketUrl(url, webSocket), { authentication, reconnect })`.
     - Else compose the advertised HTTP/SSE facilities:
       - If `http === true || streams === true`: add `httpTransport({ baseUrl: base, calls: Boolean(http), streams: Boolean(streams), authentication, services })`.
       - If `sse` is advertised: add `sseTransport({ baseUrl: base, multiplex: Boolean(http), authentication, services, reconnect })`.
     - If zero usable facilities were advertised, reject `ipc.ready` with `DISCONNECTED`/`not-sent`.
   - **Step 4 — No source available:** Set `state = "closed"` and reject `ipc.ready` with `DISCONNECTED`/`not-sent`.
3. **No silent authority switching:** If the selected source (host pipe, accepted parent relay, or `url` discovery) fails to connect or is refused, `ipc.ready` MUST reject and MUST NOT silently fall back to a different backend authority.
4. **Partial startup failure cleanup:** If initializing any transport in `options.transports` (or composed HTTP+SSE discovery) fails, the client MUST immediately close all transports that already succeeded, transition to `state = "closed"`, and reject `ipc.ready` with that failure.

### 4.2 Operations Issued Before `ipc.ready` Resolves

- `call(...)`: MUST wait for `ipc.ready` before resolving and dispatching.
- `stream(...)`: MUST wait for `ipc.ready` when iteration first starts (`next()`).
- `subscribe(...)`: MUST return an `Unsubscribe` handle immediately whose `ready` remains pending until `ipc.ready` resolves AND the owning transport confirms registration (`03` §4).
- `AbortSignal`, `timeoutMs`, and early `sub()` MUST remain active while waiting on `ipc.ready`: cancelling before `ipc.ready` finishes settles the caller promptly with `CANCELLED`/`TIMEOUT` (`outcome: "not-sent"`) and prevents any subsequent dispatch or registration.
- If `ipc.ready` rejects, all queued calls, waiting streams, and pending subscriptions MUST fail with that rejection (`outcome: "not-sent"`).

### 4.3 Synchronous Capability Queries (`ipc.has`, `ipc.capabilities`)

1. `ipc.has(target)` MUST execute synchronously (preserving browser click user-activation).
2. Before `ipc.ready` resolves AND after `ipc.close()`, `ipc.has(...)` MUST return `false`.
3. After `ipc.ready` resolves:
   - `ipc.has(member)` returns `resolveFor(member.operation, member.kind) !== undefined`.
   - `ipc.has(service)` returns `true` iff at least one member in `service.$members` has `ipc.has(member) === true`.
   - **Capability detection without discovery (`services === null`):** When a client uses an explicit wildcard transport with no discovery and no `services` manifest (for example, `createIpc({ transports: httpTransport({ baseUrl: "/ipc" }) })`), `ipc.has(member)` is **optimistic by operation kind** — it returns `true` for any `call` (including optional services like `Shell.pickFiles`, which will return server `UNSUPPORTED` if invoked) and `false` for `signal` and `stream` (when `streams: false`). Applications that require **exact per-member capability detection without discovery** MUST either:
     1. Pass a concrete `services` manifest to the transport (`httpTransport({ baseUrl, services })`), OR
     2. Bind members via explicit per-member ownership (`via(http).only(...)` / `via(http).calls(Notes)` / `customRoutes(...)`) with **no** wildcard fallback (in which case unassigned members such as `Shell.*` accurately report `ipc.has(...) === false` even when `transport.services === null`).
4. **Transient reconnect vs permanent closure:**
   - During a temporary `"reconnecting"` outage, `ipc.has(...)` MUST remain `true` for structurally supported members (transient reachability is reported via `ipc.state`, not `ipc.has`).
   - If a transport permanently closes (e.g., permanent `hello` rejection or non-reconnecting drop) OR a reconnected session advertises a changed `services` manifest, `ipc.has(...)` MUST reflect the updated live availability immediately.
5. `ipc.capabilities` summarizes aggregate `{ calls, signals, streams, transports }` across currently live transports. Feature code MUST check `ipc.has(Member)` for specific operations rather than inspecting `ipc.capabilities.transports` names.

### 4.4 Aggregate State (`ipc.state`, `ipc.onState`) and Partial Outages

1. Starts in `"connecting"`.
2. After initialization, aggregate `ipc.state` across unique live transports is:
   - `"reconnecting"` if ANY transport is `"reconnecting"` (reconnecting takes precedence so UI can show a connection banner).
   - Else `"connecting"` if ANY transport is `"connecting"`.
   - Else `"open"` if ANY transport is `"open"`.
   - Else `"closed"` (if all transports have permanently closed, the client transitions to `"closed"`).
3. **Partial outage isolation:** In a mixed client (e.g. HTTP + WebSocket + SSE), while one transport is `"reconnecting"` or permanently `"closed"`, all remaining healthy transports MUST continue serving calls, streams, and signals for the members they own.
4. **`onState(listener)`:** Fires synchronously in order, strictly once per state transition (never duplicate adjacent values), until its returned disposer is called. Observers MAY synchronously start new calls/subscriptions inside an `onState("open")` callback without causing re-entrancy errors or double-restoration of that newly created subscription.

### 4.5 Deadlines (`timeoutMs`) and Cancellation (`AbortSignal`)

1. `timeoutMs`, when provided, MUST be a positive finite number (`typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0`). Any invalid `timeoutMs` (`<= 0`, `NaN`, `Infinity`) MUST fail immediately with `IpcError("BAD_INPUT", ..., { outcome: "not-sent" })` without dispatching.
2. Omitting `timeoutMs` imposes no library timeout.
3. `timeoutMs` measures total elapsed time from `call` invocation or from the stream's first `next()` call, covering `ipc.ready` wait, async validation, and wire round-trip.
4. Expiration before dispatch fails with `TIMEOUT` (`outcome: "not-sent"`); expiration after dispatch cancels remotely where possible and fails with `TIMEOUT` (`outcome: "unknown"`).
5. All timers and `AbortSignal` event listeners MUST be cleaned up on settlement so zero handles leak.

### 4.6 Disposal (`ipc.close()`)

1. `ipc.close()` MUST be **synchronous, idempotent, and final** — including when called during startup (`connecting`) or reconnect backoff (`reconnecting`).
2. Immediately prevents any new sends, transitions `state` to `"closed"`, cancels all reconnect timers, aborts in-flight calls/streams across **all** transports (including stateless `httpTransport` requests and pure-GET SSE requests), unsubscribes/retires all active subscriptions (`sub.closed` resolves `undefined`; any unconfirmed `sub.ready` rejects with `CANCELLED`), and tears down all active iframe relays (`relayPipe`, `relayIframe`, `enableIframeBridge`).
3. If `ipc.ready` is still pending when `ipc.close()` is called, `ipc.ready` MUST reject with `IpcError("CANCELLED", ..., { outcome: "not-sent" })`.
4. Late async completions from prior in-flight work MUST NOT reopen the client, change `state`, or invoke callbacks.
5. Every subsequent `call`, `stream`, or `subscribe` on a closed client MUST fail locally with `DISCONNECTED` (`outcome: "not-sent"`), and `ipc.has(...)` MUST return `false`.

---

## 5. Adapter Obligations (`customRoutes`, `memoryTransport`, `authentication`)

1. **Authentication re-evaluation:** Transports accepting an `AuthenticationProvider` (`authentication()`) MUST re-invoke `authentication()` on every HTTP request, every pure-GET SSE open, every control POST, and every WebSocket/Pipe connect or reconnect attempt. A transport-specific `authentication` option overrides a client-level `authentication` option.
2. **`customRoutes` (`onCall`, `onStream`, `onSignal`):**
   - `onCall` and `onStream` receive `(input, options: DispatchOptions)` including `clientId`, `frame`, `frameDocumentId`, `signal`, and `timeoutMs`.
   - `onSignal` receives `(topic, listener, options: SubscriptionDispatchOptions)` including `clientId`, `frame`, `frameDocumentId`, and `signal`, and MUST return an `Unsubscribe` (constructed via `makeUnsubscribe`) whose `ready` resolves ONLY upon genuine remote registration confirmation — never merely because a local JS callback was installed.
3. **`memoryTransport` and `createMemoryPipePair`:**
   - MUST deliver messages asynchronously (e.g., via microtask) and clone/serialize JSON payloads so callers cannot observe synchronous re-entrancy or shared object mutation.
   - `memoryTransport(backend, options?)` MUST honor `calls`, `signals`, `streams` capability overrides and optional `window` identity so degraded web deployments and multi-window scenarios can be tested with zero sockets.
