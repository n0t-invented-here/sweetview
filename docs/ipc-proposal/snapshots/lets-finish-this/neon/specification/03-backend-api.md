# 03 — Backend API, Server Semantics, and Transport Host Dispatcher SPI (`@mrowr/ipc`)

Normative TypeScript declarations for all core backend symbols live in [`api.d.ts`](./api.d.ts) (§5). This document defines server-side registration, positional emits, logical presence across independent connections, staged subscription registration, authentication context, the minimal `BackendDispatcher` SPI for external transport hosts (`@mrowr/ipc.web`, etc.), and cross-language backend conformance.

`@mrowr/ipc` backends have zero HTTP, Fetch `Request`/`Response`, resource URL, browser, or desktop shell dependencies. Web hosting composes via `createWebHost(backend, options)` in `@mrowr/ipc.web` ([`05-web.md`](./05-web.md)), resource URLs compose via `createResources(options)` in `@mrowr/ipc.resources` ([`07-resources.md`](./07-resources.md)), and desktop `Shell` composes via `createDesktopHost(options).shellService` in `@mrowr/ipc.desktop` ([`08-desktop.md`](./08-desktop.md)).

---

## 1. Service Registration (`implement`, `implement.partial`, `createBackend`)

1. **Setup execution:** `createBackend(services, options?)` MUST invoke each `ImplementedService`'s setup factory **exactly once** during construction.
2. **Duplicate service rejection:** If two `ImplementedService` entries share the same `$service` name, `createBackend` MUST synchronously throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`.
3. **Full implementation (`implement`):**
   - Every `call` and `stream` member MUST have a handler function; if any is missing, `createBackend` MUST synchronously throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`.
   - `signal` members are optional: omitting a signal registers it as an ordinary push signal (supporting `emit`/`emitTo` and confirming `sub.ready` with `{ type: "ok" }`) and advertises it in `backend.manifest`.
4. **Partial implementation (`implement.partial`):**
   - Advertises ONLY supplied handler functions and signals explicitly marked `true`.
   - Omitted members are absent from `backend.manifest` and fail with `UNSUPPORTED` (`outcome: "rejected"`) if invoked by name.
5. **Attachment/host allowlist restrictions (`only`):**
   - Both `backend.attach(pipe, { transport, only? })` and `backend.dispatcher` requests (`only?`) filter the advertised `ServiceManifest` to ONLY the members in `only` and MUST refuse excluded operations (typed or by-name) with `UNSUPPORTED`/`rejected`.

---

## 2. Strictly Positional Backend Emits (`emit` and `emitTo`)

Broadcast (`emit`) and targeted (`emitTo(target)`) emissions are strictly separated by method; no key inside a signal payload (such as `{ to: string }`) is ever interpreted as a routing directive.

1. **Positional argument mapping:**
   - `0` args → `(topic = undefined, payload = undefined)` (zero-topic void signal).
   - `1` arg → `(topic = undefined, payload = args[0])` (zero-topic payload signal).
   - `2` args → `(topic = args[0], payload = args[1])` (topic-keyed signal — including keyed `void`-payload signals, which MUST pass `(topic, undefined)` as enforced by `EmitArgs` in [`api.d.ts`](./api.d.ts)).
2. **Delivery matching:** An emission to `(operation, topic, payload, target?)` delivers `payload` to every currently **active** (already confirmed — NEVER `"registering"` or `"closed"`) subscription `entry` across ALL live physical attachments where:
   - `entry.operation === operation`, AND
   - `entry.topicKey === canonicalKey(topic)` (`01-data-model-and-contracts.md` §3), AND
   - If `target` is a `string`: `entry.client.id === target` (exact logical client match across split transports).
   - If `target` is a function: `target(entry.client, entry.extraContext) === true`.
3. **Iteration snapshot safety:** Implementations MUST iterate over a snapshot of active subscribers so that a subscriber closing or unsubscribing during emission cannot corrupt delivery to remaining subscribers.
4. **Sink isolation (`sink`):** `sink.next(value)` targets ONLY that single subscription. `sink.end()` and `sink.fail(error)` are terminal — any subsequent calls to `sink.next`, `sink.end`, or `sink.fail` on the same sink MUST be silently ignored.

---

## 3. Logical Client Presence and Independent Physical Attachments

One logical client (`clientId`, or `${rootId}:${frame}:${frameDocumentId}` for a specific document occupying a relayed frame) MAY hold multiple simultaneous physical connections to the same backend (for example, an HTTP call, a WebSocket stream, and an SSE subscription running concurrently).

1. **Logical vs physical separation:**
   - Every live physical connection (each `backend.attach(pipe, ...)`, each WebSocket upgrade, each Multiplexed SSE stream, and each Pure-GET SSE stream via `backend.dispatcher.openAttachment(...)`) MUST be assigned a distinct internal `attachmentId`.
   - Active calls, streams, and subscriptions belong to their **specific `attachmentId`** and are keyed by the full composite identity `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`, NOT solely by `clientId` or `id`.
   - Closing or replacing attachment `A1` MUST tear down ONLY the operations and subscriptions owned by `A1`, leaving attachment `A2` (e.g., an SSE subscription for the same logical `clientId` when a WebSocket closes) completely intact.
   - Late messages, closes, `context()` results, or HTTP control POSTs carrying a stale `x-ipc-connection-id` from a closed/superseded attachment MUST be rejected/ignored and MUST NEVER interfere with its replacement.
2. **Presence (`backend.clients()`, `onConnect`, `onDisconnect`):**
   - A logical client (`ClientInfo`) is considered connected while it has **at least one** live physical attachment (`attachmentCount >= 1`).
   - `onConnect(client)` MUST fire when a logical client transitions `0 → 1` live attachments (including for relayed frame clients once they first attach/send work on a live attachment).
   - `onDisconnect(client)` MUST fire when a logical client transitions `1 → 0` live attachments.
   - `backend.clients()` MUST return a snapshot with **one** entry per currently connected logical client (deduplicated across simultaneous connections; `transport` MAY name any currently live attachment's transport for that caller).
   - Stateless `backend.dispatcher.call(...)` and `backend.dispatcher.stream(...)` invocations (such as HTTP JSON calls and HTTP NDJSON streams) MUST NOT create lasting presence in `backend.clients()` or fire `onConnect`/`onDisconnect`.
3. **Window counts:** Window counts come from the desktop host's window list (`Shell.windows`, [`08-desktop.md`](./08-desktop.md)), NEVER by counting `backend.clients()`.

---

## 4. Normative Staged Subscription Registration Algorithm (`startSubscription`)

To guarantee that consumer callbacks NEVER receive items from a registration that subsequently fails or cancels, and that `sub.ready` confirmation ALWAYS precedes any delivered item or clean close, every backend (both Pipe attachments and `BackendDispatcher` attachments) MUST execute registration in the following exact sequence (where `subscriptionKey` is the full composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)`):

```text
startSubscription(attachment, peer, subscriptionKey, operation, rawTopic, callbacks, allowed?, extraContext?):
  1. If allowed is defined and operation not in allowed:
       callbacks.sendError(IpcError("UNSUPPORTED", outcome: "rejected"))
       return

  2. Look up signal handler entry for operation:
       if not found:
         callbacks.sendError(IpcError("UNSUPPORTED", outcome: "rejected"))
         return

  3. Create SubscriptionEntry `entry`:
       state = "registering"         // "registering" | "active" | "closed"
       staged = []                   // FIFO buffer for items emitted during setup
       pendingEnd = false            // set if sink.end() called cleanly during setup
       controller = new AbortController()
       disposer = null
     If attachment.subscriptions already has subscriptionKey, tear down that previous entry first.
     Insert `entry` into attachment.subscriptions[subscriptionKey] IMMEDIATELY so an early `cancel`,
     `closeFrame`, reload, or disconnect during async validation or onSubscribe
     marks `entry.state = "closed"`, aborts `controller`, and discards `entry.staged`.
     MUST NOT insert `entry` into global broadcast set `activeSubscriptions` yet!

  4. Validate rawTopic with handler.spec.topic (if present, awaiting async validation):
       on validation error:
         if entry.state !== "closed":
           markClosed(entry, discardStaged = true)
           callbacks.sendError(IpcError("BAD_INPUT", outcome: "rejected"))
         return
       if entry.state === "closed" or attachment.closed:
         return                      // cancelled/disconnected during async validation!
     entry.topicKey = canonicalKey(validTopic)

  5. If handler.onSubscribe is present:
       sink = {
         next(value):
           if entry.state === "closed" or entry.pendingEnd: return
           if entry.state === "registering":
             entry.staged.push(value)  // STAGE — MUST NOT send on wire yet!
           else:                       // entry.state === "active"
             callbacks.sendItem(value)

         end():
           if entry.state === "closed" or entry.pendingEnd: return
           if entry.state === "registering":
             entry.pendingEnd = true   // record clean one-shot end; wait for onSubscribe to finish!
           else:                       // entry.state === "active"
             markClosed(entry, discardStaged = true)
             callbacks.sendEnd()

         fail(error):
           if entry.state === "closed": return
           markClosed(entry, discardStaged = true)
           callbacks.sendError(reviveError(error, "rejected")) // NEVER sends ok or staged items!
       }

       try:
         disposer = await handler.onSubscribe(
           validTopic,
           makeContext(peer, entry.controller.signal, extraContext),
           sink,
         )
       catch error:
         sink.fail(error)              // discards staged items; sends ONLY error!
         return

       if typeof disposer === "function":
         if entry.state === "closed":
           invoke disposer() once      // retired while onSubscribe was awaiting
         else:
           entry.disposer = disposer

       if entry.state === "closed" or attachment.closed:
         entry.staged.length = 0
         invokeAndClearDisposer(entry)
         return                        // cancelled/disconnected/failed during onSubscribe!

       if entry.pendingEnd:            // clean one-shot signal completed during setup!
         items = entry.staged.splice(0)
         markClosed(entry, discardStaged = true)
         callbacks.sendOk()            // 1. confirm registration FIRST
         for value of items:
           callbacks.sendItem(value)   // 2. deliver staged items in FIFO order
         callbacks.sendEnd()           // 3. close cleanly
         return

  6. Activation (normal active subscription):
       items = entry.staged.splice(0)
       entry.state = "active"
       callbacks.sendOk()              // 1. confirm registration FIRST
       for value of items:
         callbacks.sendItem(value)     // 2. flush staged items in FIFO order
       activeSubscriptions.add(entry)  // 3. admit live broadcast emits AFTER ok & staged items
```

**Guaranteed properties of this algorithm:**
- **Zero leaked data on failure or cancellation:** If `onSubscribe` calls `sink.next(snapshot)` and then throws (or fails an async check, or client cancels mid-setup), `staged` is discarded and zero `item` frames are ever transmitted.
- **Strict wire order:** `ok` ALWAYS precedes every `item`, and staged setup items ALWAYS precede both `end` (on one-shot signals) and live broadcast `emit`s (on ongoing signals).
- **Zero broadcast leak during setup:** Because `entry` is added to `activeSubscriptions` only in Step 6, broadcasts emitted while an async `onSubscribe` is still checking authorization NEVER reach that unconfirmed subscriber.
- **Disposer called exactly once:** Even when a handler returns a disposer *after* the subscription was cancelled or closed mid-`await`, the disposer is invoked exactly once and never leaked.
- **Applies identically to initial registration and every reconnect attempt.**

---

## 5. Authentication Context Hook (`context()`) and Merging With Transport Hosts

1. **Admission before work:** `BackendOptions.context({ authentication, client })` MUST run BEFORE admitting operations:
   - **Pipe (`backend.attach`):** Once per `hello` handshake (passing `{ ...(options.authentication ?? {}), ...(hello.authentication ?? {}) }`). Failure replies `{ type: "hello", version: 1, error }` and refuses the session.
   - **Dispatcher attachment (`backend.dispatcher.openAttachment`):** Once before returning the `BackendAttachment` (used by Multiplexed SSE `GET /events` and Pure-GET SSE `GET /events/<operation>`).
   - **Stateless dispatcher operations (`backend.dispatcher.call`, `backend.dispatcher.stream`):** Per invocation before validating/invoking the handler.
2. **Merging host-supplied context (`@mrowr/ipc.web` or other transport hosts):**
   - Transport hosts MAY perform environment-specific admission first (for example, `WebHostOptions.context({ request, authentication, client })` in `@mrowr/ipc.web`) and supply resulting application fields via `options.context` on `backend.attach(...)` or `backend.dispatcher.*`.
   - Core builds `HandlerContext` as `{ ...backendContext, ...hostContext, client, signal }`.
   - **Reserved context keys:** `client` and `signal` on `HandlerContext` MUST NEVER be overwritten by properties returned from either `BackendOptions.context()` or a transport host's `context`.

---

## 6. Minimal Backend Transport Host SPI (`backend.dispatcher` & `backend.attach`)

Because transport hosts such as `@mrowr/ipc.web` (and future packages such as `@mrowr/ipc.grpc` or `@mrowr/ipc.http2`) live in separate packages from `@mrowr/ipc`, `Backend` exposes a minimal, environment-agnostic dispatch boundary (`api.d.ts` §5) without introducing a plugin framework or emulating fake sockets:

1. **`backend.attach(pipe, options)`:** Attaches any duplex `Pipe` (native WebView bridge, Unix domain socket, Windows named pipe, WebSocket upgrade from `web.attach(pipe, request)`, or in-memory test pair) using the 11-frame Pipe protocol (`04-pipe-protocol.md`), honoring optional `window`, `only`, `authentication`, and host-derived `context`.
2. **`backend.dispatcher.call(request)`:** Executes a single stateless `call` through the exact same allowlist (`only`), `context()`, input schema validation, handler execution, boundary isolation, and `IpcError` normalization used by Pipe — without creating a persistent attachment or presence entry.
3. **`backend.dispatcher.stream(request)`:** Runs allowlist, `context()`, and input schema validation BEFORE resolving `AsyncIterable<unknown>` so transport hosts (such as HTTP NDJSON `POST /stream/<operation>`) can return structured error responses before committing streaming headers, and propagates `request.signal` cancellation into the generator's `finally` block.
4. **`backend.dispatcher.openAttachment(options)`:** Creates a live physical attachment (`attachmentId`) participating in logical presence (`backend.clients()`, `onConnect`, `onDisconnect`) and exposing `subscribe(...)` (running §4's staged `startSubscription`), `cancel(key)`, `closeFrame(frame, frameDocumentId?)`, and idempotent `close()`.

---

## 7. Non-TypeScript Backends (Rust, C++, Go)

A backend written in Rust, C++, Go, or another language does NOT need the TypeScript authoring DSL (`defineService`, `implement`). It is fully conformant to SweetIPC 1.0 for its claimed transport profile(s) iff it:

1. Implements the normative wire/HTTP formats in [`04-pipe-protocol.md`](./04-pipe-protocol.md) and/or [`05-web.md`](./05-web.md) for its claimed profile(s) (e.g., HTTP JSON-only requires ONLY Routes 1–2 or Route 2 alone; Pipe/WebSocket requires the 11-frame Pipe protocol).
2. Advertises its actual `ServiceManifest` and enabled facilities accurately in `hello` and `GET <base>`.
3. Implements `void` vs `null` distinction (`01-data-model-and-contracts.md` §2), `WireError` codes and outcomes (`01` §4), and canonical topic equality (`01` §3).
4. Enforces the staged `startSubscription` ordering in §4 (never emitting `item` before `ok`, discarding staged items on failure/cancel, emitting `ok` → staged items → `end` on clean one-shot signals).
5. Maintains independent physical attachment lifetimes (`§3`, including unique multiplexed SSE `connectionId` verification via `x-ipc-connection-id` on control POSTs), composite monotonic non-reusable operation ID scoping `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` (`04-pipe-protocol.md` §2.3), stream `credit` flow control (`04` §3.2), reload second-`hello` teardown (`04` §2.3), and `(frame, frameDocumentId)` `closeFrame` isolation (`02` §5).
