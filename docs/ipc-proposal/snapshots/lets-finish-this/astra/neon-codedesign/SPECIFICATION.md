# SweetIPC v1 · Consumer specification

**Status:** standalone draft for independent implementations. This document defines observable behavior. [api.d.ts](api.d.ts) defines the public TypeScript names, signatures and inference. Together they are the specification of the shared API. [shell.d.ts](shell.d.ts) and [the shell profile](SHELL.md) apply only to hosts exposing desktop features.

| Operation | What the application receives | On unexpected loss of its connection |
| --- | --- | --- |
| `call` | One promise of one result | Reject. Never send it again. |
| `signal` | An independently cancellable listener with `ready` and `closed` | Restore eligible listeners, confirm each again and obtain fresh state where promised. |
| `stream` | One ordered async iteration for the caller | Fail the run. Never start it again. |

## 1. Conformance

**C1 · Scope.** An implementation declares its role (client, backend or both), supported transport profiles and optional facilities. The numbered rules and their tables are requirements for each applicable role. “May” marks a choice. TypeScript implementations expose the declarations applicable to their role. A backend in another language owes the same observable results to a TypeScript client. A deployment can expose any subset of a service.

**C2 · Independence.** Conformance requires no particular source tree, package name, framework, server, threading model or prototype. A consumer can swap conforming providers of the same profile without changing feature code. Concrete endpoints, byte encodings, protocol versions and interoperability between different wire formats are separate agreements. This document makes no claim that two arbitrary providers speak the same wire format.

**C3 · Capabilities.** Every client supports the three operation shapes, synchronous capability queries, errors and lifecycle rules. Transport constructors, host integration and desktop services are required only for claimed profiles. Missing remote operations are discoverable through `has` and fail as specified below. An implementation cannot claim a capability it cannot deliver. An adapter that cannot confirm a subscription must leave that signal unavailable.

## 2. Services, values and handlers

**A1 · Names.** `defineService(name, shape)` produces a reusable descriptor. `Notes.get` and `Notes.$members.get` identify the same member. Its `op` is the case-sensitive pair `notes.get`. Names are nonempty strings without dots. The member names `on`, `$service` and `$members` are reserved. Invalid definitions and duplicate service names in one backend fail synchronously with `CONFIG_ERROR`. Importing a descriptor starts no connection.

**A2 · Shapes.** A call or stream has one input object with named properties or no input. A call has one result, possibly void. `signal<P>()` has no topic. `signal<T, P>()` has a topic of type `T`. A void signal payload carries only the occurrence. Streams have one item type. The service proxy exposes calls and streams as methods and signals only under `on`. Calling `use` is synchronous, including before initialization. It does not establish support.

**A3 · Arguments.** Calls and streams always take input first and options second. No-input methods accept `method()` or `method(undefined, options)`. Payload keys such as `signal`, `timeoutMs` and `to` always belong to the application. Listeners take an optional *contract-defined* topic, then a callback and optional signal options. Generic `ipc.call`, `ipc.stream` and `ipc.subscribe` use the same routing, errors and lifetimes. Generic subscribe uses `undefined` for an absent topic. Unchecked type parameters cannot establish the shape of untrusted data.

**A4 · Values.** Portable values are JSON strings, booleans, finite numbers, null, arrays and objects with string keys. Use decimal strings for integers outside the safe integer range. Absence and null differ. Omit absent optional fields. Reject nonportable inputs before dispatch. No object identity, prototype, shared reference, native handle or mutation of a caller's object crosses the boundary. Topic comparison is by JSON value, ignoring object property order and preserving array order and nulls.

**A5 · Validation.** Type-only declarations require no runtime validator. Where supplied, accept a `parse` schema or Standard Schema v1, await validation, and use the successful value. Typed callers validate call and stream inputs locally. Backends validate declared inputs and topics before invoking application handlers, including by-name access. Typed clients validate replies, signal payloads and stream items before exposing them, preserving order across asynchronous validation. Use schemas whose validated values remain valid across the boundary. An invalid incoming result fails that operation with `BAD_INPUT/unknown`. It never reaches the consumer.

**A6 · Registration.** `createBackend` runs each implementation's setup once. `implement` requires every call and stream handler. A signal without a hook supports ordinary emissions. `implement.partial` advertises only supplied handlers and signals explicitly marked `true`. A missing required handler is a configuration error. The manifest lists actual members by service, member and kind. A mount can further restrict the manifest and must enforce those restrictions on dispatch.

**A7 · Context.** The backend establishes context before admitting work, using the current request or live connection and its authenticated identity. The optional `context` hook can refuse admission. Its returned application fields cannot replace `client`, `signal`, `request` or `fileUrl`. `request` is optional. `ctx.signal` identifies cancellation of this operation alone. Credentials and client identifiers are distinct. A new principal requires a fresh client. Old subscriptions and results cannot migrate to it.

## 3. Client startup, ownership and capabilities

**R1 · Selection.** Explicit `transports` bypass discovery. Otherwise a client uses its injected host, a configured parent relay, or discovery at `url`, in that order. `skipHost` bypasses host and parent. No usable source rejects `ipc.ready` with `DISCONNECTED/not-sent`. A refused or failed selected connection cannot silently change the backend. Separate local and cloud authorities use separate clients.

**R2 · Ownership.** `via(t).only` assigns named members. `calls`, `signals` and `streams` select the corresponding members of the supplied services. `all` selects all of them. `customRoutes` assigns its named bindings explicitly. A bare transport or `via(t).fallback()` offers a fallback for every kind it supports. Configuration is per client and independent of array order.

**R3 · Reject ambiguity.** Before any connection or application I/O, `createIpc` must synchronously reject duplicate explicit assignments, unsupported assigned kinds, overlapping fallbacks of the same kind and conflicting explicit client IDs with `CONFIG_ERROR/not-sent`. A duplicate in a binding may be rejected earlier when constructing it. The same transport can carry disjoint assignments. It connects once.

**R4 · Resolution.** Resolve a member to its explicit owner first. Only an unassigned member can use a fallback. Require matching kind, capability and advertised membership. A null manifest is an explicit wildcard for supported kinds. An empty manifest serves nothing. A missing, disconnected or refusing explicit owner never transfers ownership. A locally unavailable member fails with `UNSUPPORTED/not-sent` without I/O. No implicit polling, transport substitution or retry of calls or streams is allowed.

**R5 · Capability queries.** Before initialization and after disposal `has` returns false. After initialization `has(member)` answers whether a route exists with the last confirmed capabilities. `has(service)` means at least one member. `caps` summarizes the configured transport capabilities and labels. Check the individual member for a feature. Temporary offline status and permission to perform an operation are separate concerns. Recompute availability when the advertised manifest changes and preserve kinds through relay filters.

**R6 · Startup.** `ipc.ready` resolves once all selected transports have initialized and their effective routes are observable. On startup failure reject it, close successful partial connections and retire pending work. Calls and subscriptions issued during startup wait for readiness. Streams wait when iteration starts. Cancellation and timeouts remain active while waiting. An early unsubscribe must prevent later registration.

**R7 · State.** Start in `connecting`. Report `open` after initialization when no required transport is recovering, `reconnecting` during automatic recovery and `closed` on terminal shutdown. For mixed clients, a recovering transport takes precedence in the aggregate state. Unaffected owners continue serving requests. If a transport permanently closes, remove its capabilities. After initialization close the client when all transports are permanently closed. `onState` reports changes in order, once per transition, until its returned disposer is called. Observers may start operations synchronously.

**R8 · Recovery policy.** WebSockets and SSE recover automatically by default. A factory-backed pipe can opt in. Recovery starts after a previously usable connection drops. A failed initial client connection is a startup failure under R6. A fixed pipe cannot reconnect. `reconnect: false` disables recovery. Retry transient failures with increasing, capped delays, defaulting to 250 ms initially and 5 seconds maximum. Jitter may vary the delay within the maximum. A transport setting overrides the client setting. Re-evaluate `auth` on each request or new connection. A handshake refused for authentication, authorization or version mismatch ends recovery of that connection. Refusal of a particular operation affects that operation alone.

**R9 · Disposal.** `ipc.close()` is synchronous, idempotent and final, including during startup or backoff. Prevent new sends immediately. Cancel timers, pending registration, reads and relays. Retire operations on every transport, including stateless HTTP and GET-only SSE. Reject a pending `ipc.ready` with `CANCELLED`. Late completions cannot reopen the client or trigger callbacks. Future operations fail with `DISCONNECTED/not-sent`.


## 4. Calls, errors and cancellation

**E1 · One execution.** Each invocation causes at most one client dispatch and one handler start for that dispatch. The backend returns the value or awaits the promise. A successful void call resolves to `undefined`. Settle exactly once. Never retry a call automatically, even on a transport offering retries. A lost reply after a committed write is possible.

**E2 · Report what is known.** Operational failures expose an `IpcError` with a stable string `code`, human-readable `message`, `outcome` and optional JSON `data`. `toJSON()` preserves these fields. `isIpcError(e, code?)` narrows a library error and optionally matches its code. Application codes are permitted. Preserve explicit remote business errors. Never infer retry safety solely from a code or HTTP status.

| Outcome | Required evidence | Examples |
| --- | --- | --- |
| `not-sent` | No dispatch to the backend | Unsupported local member, pre-abort, offline before send |
| `rejected` | The backend established that the requested effect did not occur | Invalid input before a handler, explicit conflict without a write |
| `unknown` | The effect may have happened | Lost reply, timeout after dispatch, handler exception after a write |

An application constructing an error without an explicit outcome gets `unknown` unless the runtime can establish a stronger fact. An application reporting `rejected` is asserting that no requested effect occurred. A backend response cannot make an already dispatched request `not-sent`.

**E3 · Codes.** These meanings are shared across transports. Failure of a call rejects its promise. A stream reports failure through iteration. A subscription reports it through its handle.

| Code | Meaning |
| --- | --- |
| `CONFIG_ERROR` | Invalid local declaration, binding or configuration |
| `UNSUPPORTED` | Missing operation, kind or capability |
| `BAD_INPUT` | Invalid value or schema failure |
| `UNAUTHENTICATED` / `FORBIDDEN` | Missing identity / denied access |
| `NOT_FOUND` / `CONFLICT` | Missing application resource / rejected precondition |
| `CANCELLED` / `TIMEOUT` | Explicit cancellation / expired operation deadline |
| `OFFLINE` | Owning connection is reconnecting. No dispatch. |
| `DISCONNECTED` | Connection ended or the client is closed |
| `VERSION` | Incompatible peer protocol |
| `INTERNAL` | Unexpected handler or adapter failure |

**E4 · Deadlines.** `timeoutMs` is an optional positive finite duration for the entire operation, measured from call invocation or first stream iteration. Omission adds no library deadline. An invalid duration fails with `BAD_INPUT/not-sent`. A pre-aborted signal fails locally with `CANCELLED`. An abort or deadline while pending settles the caller promptly, including during setup and asynchronous validation. Use `not-sent` before dispatch and `unknown` after dispatch. Ignore later results. Remove timers and abort listeners on termination.

**E5 · Remote cleanup.** Cancellation stops local delivery and requests remote cancellation where possible. On cancellation, disconnect or document retirement known to the backend, abort affected handler signals, release registrations and close iterators. A handler returning a disposer after retirement must have it invoked exactly once. Cancellation cannot undo a committed effect. A lost network connection may delay remote detection.

**E6 · Failure boundaries.** Calls and streams attempted while their owner recovers fail immediately with `OFFLINE/not-sent`. A drop during execution fails those operations with `DISCONNECTED/unknown`. Never queue them for reconnection. A malformed reply or failure to serialize a result after execution is `INTERNAL/unknown`. Losing one operation cannot terminate unrelated operations on a healthy connection.

## 5. Signals and readiness

**S1 · Subscription handle.** `service.on.name(...)` and `ipc.subscribe(...)` return a callable handle immediately. Invoking it unsubscribes. `ready` belongs to this listener alone. `closed` settles once at permanent termination and never rejects. Ignoring either promise must not create an unhandled rejection. An unsupported subscription returns a failed handle. A transient loss during recovery does not end the handle.

**S2 · Confirmation.** The backend checks availability, topic and permission, completes the registration hook successfully and installs the listener before acknowledging it. A signal with no hook and no initial value still needs confirmation. Only a positive acknowledgement matching the current attempt, client, frame and subscription can establish readiness. Sending a request, opening the transport, a generic HTTP success, a connection handshake and receiving the first value are insufficient.

**S3 · Delivery order.** The consumer must observe successful registration before any item. Fulfill `ready` and let already attached readiness handlers run before invoking the first listener callback. Buffer values produced during setup until confirmation. If setup fails or is cancelled, discard them. If the registration attempt is lost, never forward staged values into its replacement. A clean one-shot signal can end during successful setup. In that case confirm, deliver any staged items in order, then close. A failed registration produces no consumer events. Confirm a fresh attempt before delivering its items after every reconnect.

**S4 · Settlement.** The first applicable terminal event wins. Late messages from a previous attempt are ignored. In the table, “normal” means `closed` resolves with `undefined`.

| Event | `ready` if still pending | `closed` |
| --- | --- | --- |
| Backend confirms | Resolve once | Remains pending |
| Registration or startup fails permanently | Reject with the failure | Resolve with the same failure |
| Unsubscribe, abort or explicit client close | Reject with `CANCELLED` | Normal |
| Temporary loss on a recovering transport | Remains pending | Remains pending |
| Loss without recovery | Reject with `DISCONNECTED` | Resolve with that failure |
| Clean server end after registration | Already fulfilled | Normal |
| Server failure, revocation or refused restoration | Reject if never confirmed | Resolve with the failure |

Once fulfilled, `ready` stays fulfilled. It is not a live connection indicator. If `onError` was supplied, call it once for terminal failure, never for normal cancellation or an intermediate retry.

**S5 · No resurrection.** Unsubscribe and abort are idempotent. Stop callbacks immediately. Cancel registration even during an asynchronous topic check, setup hook or recovery delay. A late successful registration must be removed. If cancellation races delivery of a request, both sides must converge to zero live registrations for that handle.

**S6 · Recovery.** Restore only active listeners. A logical subscription can have at most one active registration per connection. Registration started by an `open` observer is already new work and cannot be restored twice. Retry a transient registration failure even when a separate channel for receiving events is still connected. A permanent refusal ends just that subscription. Cancelling during recovery removes it from all subsequent attempts.

**S7 · Occurrences and state.** An ordinary signal delivers occurrences while subscribed. No historical replay or exactly-once delivery across a gap is promised. A service declaring a state signal must supply a current snapshot first on every registration, including recovery. Start observing changes before reading the snapshot. Buffer changes or reread dirty state so a concurrent change cannot leave a quiet subscriber permanently stale. Apply the same rule to delayed reads.

**S8 · Snapshot helper.** `current` calls `listen` before the first `read`, serializes reads, coalesces overlapping invalidations, and publishes only strictly increasing finite revisions within one registration. An invalidation during a read schedules another read. A new registration can repeat the last known revision. On failure call `out.fail`. On disposal or abort stop listening exactly once and suppress pending results. The helper returns the disposer.

**S9 · Emission.** `emit` reaches registered listeners for the member and equal topic. `emitTo(id)` further restricts delivery to the exact logical client. A predicate selects among those listeners using their client and context. Backend-level `emit` and `emitTo` accept the explicit member. Use argument position for topic and payload. No key in a payload is a routing directive. `out.next` targets one listener. `out.end` and `out.fail` are terminal. Ignore subsequent sink writes.

**S10 · Ordering.** Preserve delivery order within each subscription, including across asynchronous validation. A throwing listener terminates only that subscription with `INTERNAL/unknown`. Callback return values do not pace delivery. Never infer an order between a call result and a corresponding notification, or between separate transports. For a signal lacking an initial snapshot, an application can attach, await `sub.ready` and fetch state while buffering or comparing incoming revisions. Readiness closes the registration gap. It cannot order two separate replies.

## 6. Streams

**T1 · One reader, one run.** A stream returns a single-use `AsyncIterable`. Begin work on first iteration. Validate first and dispatch once, even when both input and item schemas are present. Reject a second iterator on the same run with `CONFIG_ERROR`. Only the initiating reader receives its items. Each new method invocation creates an independent run.

**T2 · Completion.** Deliver items in order, then exactly one normal finish or failure while the reader remains active. Clean completion requires positive evidence that the producer finished. Under the standard pipe and NDJSON profiles this means an explicit `end`. Premature EOF, including a valid final item without `end`, fails with `DISCONNECTED/unknown`. Never convert a truncated response into successful completion.

**T3 · Early exit.** Leaving iteration early, including `break`, an exception or iterator `return()`, stops consumption and requests cancellation without manufacturing an application error. Abort, deadline and disconnect fail the reader. Release pending reads and producer capacity. Close an active generator so its cleanup can run. Do not restart a run on reconnect. A job intended to outlive its viewer needs independent ownership, for example a start call and a status signal.

**T4 · Pacing.** A slow consumer must eventually stop further production. Keep buffering bounded at every hop, including HTTP response readers and iframe relays. The standard pipe profile allows 32 outstanding items per stream per hop and replenishes 16 after every 16 consumed. Stop pulling the producer when capacity is exhausted. A blocked connection must resume **all** eligible streams when it drains. Cancellation must unblock waiting producers. These limits count items. Item sizes can vary. Signals do not consume stream credits.


## 7. Identity, lifetimes and relays

**I1 · One logical caller.** One client represents one page or relayed frame at one backend authority. `ctx.client.id` is its stable, opaque correlation ID for that lifetime. A client using HTTP, SSE and WebSocket simultaneously has the same logical identity on all three, including explicit bindings. A frame has its own ID, distinct from its parent and siblings. Each operation reports its actual transport. IDs do not grant permissions.

**I2 · Separate connections.** Each live connection and each registration attempt has a distinct lifetime even when IDs are shared. Closing or replacing one connection retires only its work. A late close, message, acknowledgement, context result or control response cannot remove a replacement, revive a departed client or settle a new operation that reused a local ID. Closing a pipe must leave an independently connected SSE listener for the same page intact.

**I3 · Presence.** `backend.clients()` returns a snapshot of currently connected logical clients, one entry per caller with at least one live attachment. A stateless HTTP request alone does not create lasting presence. `onConnect` fires on first attachment and `onDisconnect` on last departure, including for relayed clients once active. A presence snapshot can name any current transport for that caller. Window counts come from the host's window list. They cannot be inferred from the number of clients.

**I4 · Provenance.** A host assigns `window`. A parent assigns `frame` and associates each relay with its actual child. Neither field comes from application input. An exact target must continue to reach only the originating frame across split transports. Targeting a window by predicate can include all its frames. A parent retains its own identity regardless of child traffic.

**I5 · Frame scope.** `relayPipe` and `relayIframe` connect one child. Use a distinct name for each live sibling. When absent, use the frame's declared name or assign a unique one. `enableIframeBridge` handles direct children of allowed origins. Browser relays check the source window and origin, defaulting to the current origin. `only` is an allowlist of members or complete services. Intersect it with the effective parent routes and preserve each member's kind. Apply the same limits to typed and raw operations. A blocked child cannot bypass its relay by silently choosing another connection.

**I6 · Relay lifetime.** A child subscription becomes ready only after upstream confirmation. A relay must carry cancellation, failures and flow control in both directions as applicable. Calling a relay disposer, replacing a document or removing a frame retires only that attachment and its pending work. An explicit relay owner must invoke its disposer on removal. An automatic bridge owns that cleanup. Reusing a frame name cannot revive old work.

**I7 · Document lifetime.** A new document on the same bridge replaces its predecessor. Retire the old document, calls, streams, listeners and relays before accepting work for the replacement. Assign the new document a fresh logical identity. Closing one window leaves all surviving windows operational, including when the first window opened is the first closed. A backend shared by several windows cannot depend on any one window remaining open.

## 8. Transport profiles

**P1 · Availability.** Enable facilities independently. A deployment can expose fewer members than the transport supports. The following combinations must be expressible by a provider claiming the corresponding profiles.

| Profile | Calls | Signals | Streams |
| --- | --- | --- | --- |
| HTTP JSON alone, including mapped XHR APIs | Yes | No | No |
| GET-only SSE alone | No | Yes | No |
| HTTP JSON + SSE | Yes | Yes | Only with a separately enabled stream endpoint |
| HTTP JSON + NDJSON | Yes | No | Yes |
| WebSocket alone | Yes | Yes | Yes |
| Ordered duplex pipe, including a desktop bridge | Yes | Yes | Yes |
| Mixed or partial service | Per member | Per member | Per member |

**P2 · Discovery.** A web discovery request at `url` identifies supported members, kinds and enabled facilities. Prefer a complete WebSocket route when advertised, otherwise compose the advertised HTTP and SSE facilities. Never drop an operation merely because another transport is present. Conflicting explicit assignments still fail under R3. Explicit transport configuration works without discovery, including a standalone socket, a GET-only event endpoint and legacy HTTP. A discovery failure never silently changes authority.

**P3 · HTTP.** `httpTransport` maps calls to individual JSON requests. Void results have no payload. A raw JSON-only route requires neither a persistent connection nor a streaming decoder. The explicit HTTP adapter offers streams only when enabled by `streams: true` or discovered as supported. An NDJSON stream is its own response, with ordered items and an explicit end or error. Cancelling one response leaves other requests and subscriptions untouched.

**P4 · SSE.** Multiplexed SSE (`multiplex: true`, the explicit SSE default) shares one receiving connection per parent client and authority among listeners and relayed frames. Subscription and cancellation requests travel separately. Registration requires a matching success on the live event channel. A successful control POST alone is insufficient. A lost control request or stale channel response must trigger recovery or an explicit failure. Never leave a listener waiting solely for an unrelated future disconnect.

With `multiplex: false` each subscription uses its own GET and can be cancelled by closing that response. No POST endpoint is required. A confirmation must belong to that GET and the expected subscription ID. Both modes obey S1–S10. A transient connection failure can recover. A definite refusal is terminal. Closing a client closes every outstanding GET.

**P5 · Pipes.** A pipe carries ordered text in both directions for one attachment. `onMessage` receives complete messages. A close notification, explicit detach or host lifecycle event terminates that attachment. `Backend.attach` returns an idempotent detach function. A WebSocket or native bridge may supply the same semantics. A host that cannot signal close through the pipe must arrange explicit retirement. A reconnecting factory supplies a fresh pipe for each attempt. `createMemoryPipePair` and `memoryTransport` preserve operation semantics, including asynchronous completion and cancellation, without network access.

**P6 · Adapter obligations.** Connect a distinct transport object once per client, even if several route entries reference it. The client chooses a common root ID and supplies it to `connect`. A configured transport ID, if supplied, selects that common ID. Transport-specific auth settings override client defaults. Dispatch options carry the root `clientId` and the assigned `frame` on relayed work, including custom routes. A transport must implement every operation kind it advertises, report state and manifest changes, release its work on close and respect the same outcomes, pacing and subscription guarantees.

`onCall` and `onSignal` map existing APIs by member. `makeUnsubscribe` combines teardown, confirmed readiness and final closure into the standard handle. An adapter can use any underlying protocol that supplies the promised evidence. A local listener installation is insufficient evidence of remote registration.

**P7 · Hosting.** `backend.web` describes a mount, default base `/ipc`. `match` accepts that path and its descendants. `fetch` handles ordinary requests. The host passes an upgraded socket to the mount as a pipe with its original request via `attach`. Apply the same `only` filter, context and origin restrictions to upgraded connections and HTTP. Same-origin access is the default for requests carrying an origin. Hosts can opt into additional origins. Keepalive traffic such as `ssePingMs` has no application meaning.

The default full mount offers JSON, multiplexed SSE and WebSocket. A host may disable each with `http`, `sse` and `ws`. HTTP response streaming is a separate `streams` option, off unless enabled. An SSE-only mount supports GET-only subscriptions. A WebSocket-only client may connect directly without an HTTP application endpoint. Each mount advertises only the facilities it actually offers.

**P8 · Resource URLs.** A backend offering file access exposes `fileUrl` on both the backend and the handler context. It returns a resource URL usable by the intended caller. Ordinary IPC carries metadata and the URL. The resource provider supplies the bytes. The standard file profile must support full and single-range reads, including suffix reads, and reject unsatisfiable ranges. Revocation is idempotent and prevents new origin reads. It cannot retract bytes already returned or cached. A custom provider honors the same lifecycle and can receive revocations via the `revokeFileUrl` hook. Without a provider or a serving mount, file access fails explicitly with `UNSUPPORTED`.

## 9. Reading this contract

A provider can be checked against these rules using its public interfaces. Reading source code, reproducing a particular internal state machine or matching a prototype's incidental behavior is never required. If a guide, example, test or implementation disagrees with a rule, the rule controls behavior. The declaration files control TypeScript signatures. A contradiction between those two is a defect in this specification.
