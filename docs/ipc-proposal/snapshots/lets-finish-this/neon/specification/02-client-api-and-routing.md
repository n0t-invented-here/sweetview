# 02 — Client API, Positional Signatures, Explicit Ownership, and Discovery (`@mrowr/ipc`)

Normative TypeScript declarations for all core client, discovery, routing, and transport SPI interfaces live in [`api.d.ts`](./api.d.ts) (§4 and §6). This document defines the core client's observable behavioral guarantees.

`@mrowr/ipc` knows nothing about HTTP, SSE, WebSocket, browsers, DOM iframes, or desktop shells. Environment-specific transports and discovery implementations live in `@mrowr/ipc.web` ([`05-web.md`](./05-web.md)) and `@mrowr/ipc.browser` ([`06-browser.md`](./06-browser.md)) and compose into `createIpc(...)` through the `Transport` and `TransportDiscovery` contracts below.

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
   - MUST be synchronous, including before `ipc.ready` resolves and during deferred `TransportDiscovery`.
   - Calling `ipc.use(Service)` does NOT assert that the service is supported (use `ipc.has(...)`).
   - Implementations SHOULD cache the proxy per `(client, Service)` pair.

---

## 2. Explicit Per-Member Transport Ownership

Clients compose transports using **explicit per-member ownership** plus optional unambiguous **wildcard fallbacks**. Array order in `transports: [...]` (whether configured explicitly or returned by a `TransportDiscovery` function) MUST NEVER change where any operation executes.

### 2.1 Binding Forms (`api.d.ts` §6)

- `via(transport).only(...members)` — explicitly assigns the named `BoundMember`s to `transport`.
- `via(transport).calls(...services)` / `.signals(...services)` / `.streams(...services)` — explicitly assigns all members of that kind from the supplied `ServiceReference`s to `transport`.
- `via(transport).all(...services)` — explicitly assigns all members of the supplied `ServiceReference`s to `transport`.
- `customRoutes(label, bindings)` — creates an explicit `RouteBinding` for the members bound with `onCall`, `onStream`, and `onSignal`.
- A bare `Transport` or `via(transport).fallback()` — registers `transport` as a wildcard fallback for every `MemberKind` where `transport.capabilities[capabilityKey(kind)] === true`.

### 2.2 Ownership Plan Validation

Every transport list (explicit OR discovered) MUST pass the following validation **BEFORE** opening any transport connection (`connect(...)`):

- For **explicit** `options.transports` (`TransportEntry | readonly TransportEntry[]`), validation MUST execute **synchronously** inside `createIpc(options)` and throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })` before any I/O.
- For **deferred** `options.transports` (`TransportDiscovery`), validation MUST execute immediately upon discovery resolution, BEFORE calling `connect(...)` on any discovered transport; failure transitions the client to `state = "closed"` and rejects `ipc.ready` with `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })` (and MUST close any transport instances returned if they hold resources, without calling `connect`).

Validation MUST reject with `CONFIG_ERROR` (`outcome: "not-sent"`) if ANY of the following holds:

1. **Empty transport list:** Zero transport entries were supplied (explicit `[]` or discovery resolved to `[]` — wait: if discovery resolves to `[]` because no backend transport was available, implementations MAY reject with `DISCONNECTED`/`not-sent` when discovery itself threw `DISCONNECTED`, and MUST reject `[]` with `CONFIG_ERROR`/`not-sent` so a misconfigured empty list never silently hangs!).
2. **Duplicate explicit assignment:** Two explicit bindings claim the same `operation` (including `via` vs `via`, `via.all` vs `via.only`, `customRoutes` vs `via`, or the same member repeated inside a single `via(transport).only(member, member)` or `customRoutes` call).
3. **Unsupported assigned kind:** An explicit binding assigns member `m` (of kind `k`) to transport `t` where `t.capabilities[capabilityKey(k)] === false`.
4. **Ambiguous wildcard fallback:** Two distinct fallback transports both advertise `capabilities[capabilityKey(k)] === true` for the same `MemberKind` `k`.
   - Disjoint fallbacks are VALID (for example, `[httpTransport({ baseUrl }) /* calls */, sseTransport({ baseUrl }) /* signals */]`).
   - Combining an explicit binding with a fallback for the same kind is VALID (for example, `[via(http).only(Notes.get), via(webSocket).fallback()]`).
5. **Conflicting explicit `clientId`s:** Two transports in the same client specify different non-empty `configuredClientId` values (see §3).

### 2.3 Unique Transport Deduplication

If the same `Transport` instance appears in multiple `RouteBinding` entries, `createIpc` MUST deduplicate unique transport instances so `connect(clientId, options)` and `close()` are each called **at most once** per instance.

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
  - `services === null` means **optimistic kind-level wildcard**: the transport accepts any operation of its supported `capabilities` kinds because no backend manifest was discovered or supplied.
  - A concrete `ServiceManifest` (from discovery, Pipe/WebSocket/SSE `hello`, `customRoutes`, or an explicit `services` option) gives **exact per-member availability**; an empty manifest `{}` serves nothing.
- **No fallback leak or silent migration:** If an explicitly assigned transport omits `operation` from its manifest, permanently closes, or fails at runtime, the client MUST NOT route or retry `operation` on a wildcard fallback or another transport.
- **Local unavailability:** If `resolveFor(operation, kind)` returns `undefined`, invoking `operation` MUST fail locally without I/O with `IpcError("UNSUPPORTED", ..., { outcome: "not-sent" })`.

---

## 3. Logical Client Identity Across Split & Discovered Transports

One `IpcClient` instance represents **one logical caller** (one process, page, or relayed frame) communicating with one backend authority — even when its operations are split across multiple explicit or discovered transports (for example, `httpTransport` + `sseTransport` returned by `webTransports(...)`, or explicit `via(http)` + `via(webSocket)` + `via(sse)`).

1. **Common root `clientId` selection:**
   - Once the transport entries are known (synchronously for explicit entries, or immediately after `TransportDiscovery` resolves), `createIpc` selects `rootClientId`:
     - If zero configured transports specify `configuredClientId`, generate one fresh opaque UUID `rootClientId`.
     - If one or more transports specify the same `configuredClientId`, adopt it as `rootClientId`.
     - If two transports specify different `configuredClientId`s, fail with `CONFIG_ERROR` (§2.2 #5).
2. **Propagation to all transports:**
   - `createIpc` MUST pass `(rootClientId, { authentication, reconnect })` to `transport.connect?.(rootClientId, connectOptions)` on startup for every unique transport (providing client-level `authentication` and `reconnect` defaults unless overridden on the transport).
   - `createIpc` MUST pass `clientId: rootClientId` (plus `frame` and `frameDocumentId` on relayed calls/streams/subscriptions) in `DispatchOptions` / `SubscriptionDispatchOptions` on **every** `call`, `stream`, and `subscribe` invocation — including stateless transports and `customRoutes`.
   - Built-in transports MUST carry `clientId` on the wire (`hello.clientId`, `?clientId=<id>`, `x-ipc-client-id`) and `frame`/`frameDocumentId` when relayed so `emitTo(context.client.id)` works seamlessly across split transports.
3. **Separate authorities:** To talk to two distinct backends (e.g., local desktop shell + remote cloud API), create two separate `IpcClient` instances.
4. **Principal changes:** Credentials (`authentication`) and `clientId` are distinct. Switching authenticated user/account requires closing the old client (`ipc.close()`) and creating a fresh `IpcClient` so no old subscriptions or state carry across principals.

---

## 4. Deferred Transport Discovery & Client Lifecycle

### 4.1 Explicit vs Deferred (`TransportDiscovery`) Initialization

`createIpc(options)` is ALWAYS **synchronous** and immediately returns an `IpcClient` in `state = "connecting"`.

1. **Explicit transports (`TransportEntry | readonly TransportEntry[]`):**
   - Validate ownership plan and `configuredClientId` synchronously (§2.2) before any I/O.
   - Select `rootClientId` (§3) and connect all unique transports in parallel via `transport.connect?.(rootClientId, connectOptions)`.
2. **Deferred transport discovery (`typeof options.transports === "function"`):**
   - Create an internal `discoveryController = new AbortController()`.
   - Invoke `options.transports({ signal: discoveryController.signal, authentication: options.authentication, reconnect: options.reconnect })` **exactly once** during client initialization.
   - **Never rerun discovery on reconnect:** Once discovery resolves, each resulting transport manages its own reconnection policy independently (`04-pipe-protocol.md` §3.3). Discovery MUST NOT be re-invoked when an individual transport disconnects or reconnects.
   - **Cancellation during discovery:** If `ipc.close()` is called while discovery is pending:
     - Abort `discoveryController` immediately, transition `state` to `"closed"`, and reject `ipc.ready` with `IpcError("CANCELLED", ..., { outcome: "not-sent" })`.
     - If the discovery promise subsequently resolves with transport entries, `createIpc` MUST NOT call `connect(...)` on any of them, MUST invoke `close?.()` on any returned transport instances, and MUST NOT change `state` or revive the client.
   - **Discovery rejection:** If the discovery function throws synchronously or rejects (when not already closed), transition `state` to `"closed"` and reject `ipc.ready` with the error (wrapping non-`IpcError` failures as `DISCONNECTED` with `outcome: "not-sent"`).
   - **Validation before connection:** When discovery resolves with `entries`:
     - Pass `entries` through the exact same ownership validation (§2.2), deduplication (§2.3), and shared `rootClientId` selection (§3) as explicit configurations — BEFORE calling `connect(...)` on any transport.
     - If validation fails, transition `state` to `"closed"` and reject `ipc.ready` with `CONFIG_ERROR` (`outcome: "not-sent"`).
   - **Connecting discovered transports:** Call `transport.connect?.(rootClientId, connectOptions)` in parallel across all unique validated transports.
3. **Partial startup failure cleanup:** For BOTH explicit and discovered transport sets, if initializing ANY transport fails (or `ipc.close()` fires while connects are in flight), the client MUST immediately call `close?.()` on every transport that already succeeded or is in flight, transition to `state = "closed"`, and reject `ipc.ready` with that failure (or `CANCELLED` if closed).
4. **No silent authority switching:** Neither core nor any discovery implementation may silently switch to a different backend authority after a selected authority fails to connect or rejects its handshake.

### 4.2 Operations Issued Before `ipc.ready` Resolves

Applies identically during both explicit startup AND deferred `TransportDiscovery`:

- `call(...)`: MUST wait for `ipc.ready` before resolving and dispatching.
- `stream(...)`: MUST wait for `ipc.ready` when iteration first starts (`next()`).
- `subscribe(...)`: MUST return an `Unsubscribe` handle immediately whose `ready` remains pending until `ipc.ready` resolves AND the owning transport confirms registration (`04-pipe-protocol.md` §4).
- `AbortSignal`, `timeoutMs`, and early `sub()` MUST remain active while waiting on `ipc.ready`: cancelling before `ipc.ready` finishes settles the caller promptly with `CANCELLED`/`TIMEOUT` (`outcome: "not-sent"`) and prevents any subsequent dispatch or registration.
- If `ipc.ready` rejects (including discovery failure or discovered `CONFIG_ERROR`), all queued calls, waiting streams, and pending subscriptions MUST fail with that rejection (`outcome: "not-sent"`).

### 4.3 Synchronous Capability Queries (`ipc.has`, `ipc.capabilities`)

1. `ipc.has(target)` MUST execute synchronously (preserving browser click user-activation).
2. Before `ipc.ready` resolves (including during discovery) AND after `ipc.close()`, `ipc.has(...)` MUST return `false`.
3. After `ipc.ready` resolves:
   - `ipc.has(member)` returns `resolveFor(member.operation, member.kind) !== undefined`.
   - `ipc.has(service)` returns `true` iff at least one member in `service.$members` has `ipc.has(member) === true`.
   - **Capability detection without discovery (`services === null`):** When using an explicit wildcard transport with no discovery and no `services` manifest (for example, `createIpc({ transports: httpTransport({ baseUrl: "/ipc" }) })`), `ipc.has(member)` is **optimistic by operation kind** — it returns `true` for any `call` (even optional services omitted by the server, which return server `UNSUPPORTED` if called) and `false` for `signal` and `stream` (when `streams: false`). For **exact per-member capability detection without discovery**, pass a concrete `services` manifest to the transport OR bind members explicitly with `via(...)` / `customRoutes(...)` and **no** wildcard fallback.
4. **Transient reconnect vs permanent closure:**
   - During a temporary `"reconnecting"` outage, `ipc.has(...)` MUST remain `true` for structurally supported members (transient reachability is reported via `ipc.state`, not `ipc.has`).
   - If a transport permanently closes OR a reconnected session advertises a changed `services` manifest, `ipc.has(...)` MUST reflect the updated live availability immediately.
5. `ipc.capabilities` summarizes aggregate `{ calls, signals, streams, transports }` across currently live transports. Feature code MUST check `ipc.has(Member)` for specific operations rather than inspecting `ipc.capabilities.transports` names.

### 4.4 Aggregate State (`ipc.state`, `ipc.onState`) and Partial Outages

1. Starts in `"connecting"`.
2. After initialization, aggregate `ipc.state` across unique live transports is:
   - `"reconnecting"` if ANY transport is `"reconnecting"` (reconnecting takes precedence so UI can show a connection banner).
   - Else `"connecting"` if ANY transport is `"connecting"`.
   - Else `"open"` if ANY transport is `"open"`.
   - Else `"closed"` (if all transports have permanently closed, the client transitions to `"closed"`).
3. **Partial outage isolation:** In a multi-transport client (explicit or discovered — e.g. HTTP + SSE or HTTP + WebSocket + SSE), while one transport is `"reconnecting"` or permanently `"closed"`, all remaining healthy transports MUST continue serving calls, streams, and signals for the members they own.
4. **`onState(listener)`:** Fires synchronously in order, strictly once per state transition (never duplicate adjacent values), until its returned disposer is called. Observers MAY synchronously start new calls/subscriptions inside an `onState("open")` callback without causing re-entrancy errors or double-restoration of that newly created subscription.

### 4.5 Deadlines (`timeoutMs`) and Cancellation (`AbortSignal`)

1. `timeoutMs`, when provided, MUST be a positive finite number (`typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0`). Any invalid `timeoutMs` (`<= 0`, `NaN`, `Infinity`) MUST fail immediately with `IpcError("BAD_INPUT", ..., { outcome: "not-sent" })` without dispatching.
2. Omitting `timeoutMs` imposes no library timeout.
3. `timeoutMs` measures total elapsed time from `call` invocation or from the stream's first `next()` call, covering `ipc.ready` (including discovery), async validation, and wire round-trip.
4. Expiration before dispatch fails with `TIMEOUT` (`outcome: "not-sent"`); expiration after dispatch cancels remotely where possible and fails with `TIMEOUT` (`outcome: "unknown"`).
5. All timers and `AbortSignal` event listeners MUST be cleaned up on settlement so zero handles leak.

### 4.6 Disposal (`ipc.close()`)

1. `ipc.close()` MUST be **synchronous, idempotent, and final** — including when called during discovery, startup (`connecting`), or reconnect backoff (`reconnecting`).
2. Immediately aborts any in-flight `TransportDiscovery`, prevents any new sends, transitions `state` to `"closed"`, cancels all reconnect timers, aborts in-flight calls/streams across **all** transports, unsubscribes/retires all active subscriptions (`sub.closed` resolves `undefined`; any unconfirmed `sub.ready` rejects with `CANCELLED`), and tears down all active `relayPipe` relays.
3. If `ipc.ready` is still pending when `ipc.close()` is called, `ipc.ready` MUST reject with `IpcError("CANCELLED", ..., { outcome: "not-sent" })`.
4. Late async completions from prior in-flight work or discovery MUST NOT reopen the client, change `state`, or invoke callbacks.
5. Every subsequent `call`, `stream`, or `subscribe` on a closed client MUST fail locally with `DISCONNECTED` (`outcome: "not-sent"`), and `ipc.has(...)` MUST return `false`.

---

## 5. Generic Pipe Relaying (`ipc.relayPipe`)

`ipc.relayPipe(childPipe, { name, only? })` is the generic, environment-independent core mechanism for multiplexing a child `Pipe` (such as a browser iframe `MessagePort` wired by `@mrowr/ipc.browser`, a Web Worker, or a child process) over the parent `IpcClient`'s existing transport(s):

1. **Distinct live sibling names:** Calling `relayPipe` with a `name` already held by another live sibling relay on the same parent MUST synchronously throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`.
2. **Handshake gating, fresh `frameDocumentId`, & manifest intersection:**
   - Ignore all frames from `childPipe` arriving before child's `hello` completes.
   - Mint a fresh unique `frameDocumentId` (never reused within the parent) for each `relayPipe` attachment — AND mint a new `frameDocumentId` after retiring the old attachment if a second `hello` arrives on the same `childPipe` (document reload rule).
   - Await `parentIpc.ready`, compute child `services` by intersecting the parent's effective routes with `only` (preserving every allowed member's exact `MemberKind` — NEVER defaulting wildcard members to `"call"`), and reply `{ type: "hello", version: 1, client: { id: "${parentId}:${name}:${frameDocumentId}", transport, window, frame: name }, services, capabilities }`.
3. **Allowlist enforcement (`only`):**
   - Check `only` on every inbound `call`, `stream`, and `subscribe` (typed and by-name).
   - Refused operations MUST return `{ type: "error", id: message.id, error: { code: "FORBIDDEN", message: ..., outcome: "rejected" } }` directly to the child and MUST NOT reach upstream.
4. **Frame & document stamping + composite monotonic IDs:**
   - Ignore/overwrite any `frame` or `frameDocumentId` sent by the child; stamp `{ frame: name, frameDocumentId }` onto every upstream dispatch.
   - Maintain monotonic non-reusable upstream IDs and match replies, items, ends, errors, cancels, and credits by `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` (`04-pipe-protocol.md` §2.3).
5. **Relayed `stream` backpressure & cancellation:** Maintain a bounded `32`-item credit window toward the child; child `{ type: "cancel", id }` MUST abort the upstream stream so the backend generator's `finally` runs.
6. **Relayed `subscribe` with staged `ok` → `item` → `end` ordering:**
   - Parent MUST NOT send `{ type: "ok", id }` upon receiving child's `{ type: "subscribe" }`.
   - Parent subscribes upstream with `{ frame: name, frameDocumentId }` and forwards `{ type: "ok", id }` to the child **ONLY after upstream `sub.ready` resolves** (strictly before forwarding any `{ type: "item", id, value? }` or `{ type: "end", id }`, avoiding microtask inversion).
   - Upstream `sub.closed` failure sends `{ type: "error", id, error }` to child; clean end sends `{ type: "end", id }`.
   - Child `cancel` stops forwarding immediately and cancels upstream.
7. **Isolated teardown:** Calling the disposer returned by `relayPipe`, closing `childPipe`, or closing the parent `ipc` MUST retire ONLY that attachment's operations/subscriptions and invoke `transport.closeFrame?.(name, frameDocumentId)` across all parent transports. Sibling relays, the parent, and any later relay reusing `name` with a newer `frameDocumentId` MUST remain unaffected.

---

## 6. Adapter Obligations (`customRoutes`, `memoryTransport`, `authentication`)

1. **Authentication re-evaluation:** Transports accepting an `AuthenticationProvider` (`authentication()`) MUST re-invoke `authentication()` on every request/connect/reconnect attempt. A transport-specific `authentication` option overrides the client-level `authentication` default passed via `TransportConnectOptions` or `DiscoveryOptions`.
2. **`customRoutes` (`onCall`, `onStream`, `onSignal`):**
   - `onCall` and `onStream` receive `(input, options: DispatchOptions)` including `clientId`, `frame`, `frameDocumentId`, `signal`, and `timeoutMs`.
   - `onSignal` receives `(topic, listener, options: SubscriptionDispatchOptions)` including `clientId`, `frame`, `frameDocumentId`, and `signal`, and MUST return an `Unsubscribe` (via `makeUnsubscribe`) whose `ready` resolves ONLY upon genuine remote registration confirmation.
3. **`memoryTransport` and `createMemoryPipePair`:**
   - MUST deliver messages asynchronously (e.g., via microtask) and clone/serialize JSON payloads so callers cannot observe synchronous re-entrancy or shared object mutation.
   - `memoryTransport(backend, options?)` MUST honor `calls`, `signals`, `streams` capability overrides and optional `window` identity so degraded web deployments and multi-window scenarios can be tested with zero sockets.
