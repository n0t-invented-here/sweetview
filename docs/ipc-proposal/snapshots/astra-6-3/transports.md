# Transport notes · one contract, several ways to carry it

This document proposes adapter behavior. The small frame examples are for a **new** message-based backend. Keeping an existing HTTP or socket protocol is a first-class option. [The guide](authoring.md) shows the calls the feature makes.

## Start with routes

A session is the frontend's set of bindings for one authority. It can contain zero persistent connections. A route owns one operation for its whole lifetime. In a mixed app, this table might be the entire configuration.

```ts
const session = connect([
  rest.bind(Library.get, Library.rename),
  sse.bind(Library.watch),
  ws.bind(Library.scrub),
  native.bind(Shell.pickFile, Shell.openInspector),
])
```

`bind` on an adapter contributes routes. `session.bind(Library)` produces the feature's typed methods. Fail startup on duplicate owners. Prefer an explicit selection to a hidden "fastest available" order. Don't run side effects on a fallback destination.

| Deployment | get / rename | watch current clip | scrub conversation |
| --- | --- | --- | --- |
| JSON endpoints only | HTTP | Absent. Show a snapshot | Absent |
| One SSE resource only | Absent | SSE if it actually sends snapshots | Absent |
| HTTP + SSE | HTTP | SSE | Absent by default |
| WebSocket only | Correlated socket requests | Socket subscription | Socket channel if implemented |
| Read-only WebSocket | Absent | Socket subscription | Absent |
| HTTP + WebSocket | Existing REST | Socket subscription | Optional socket channel |
| All three | HTTP | SSE | Socket channel |
| In-process webview host | Bridge request | Host subscription | Paired messages if implemented |

These are **examples**. A fetch endpoint streaming NDJSON can supply a feed too. If an SSE endpoint only emits a fixed ticker, expose `ticker.watch`. Don't claim it can filter arbitrary clip IDs. A physical link says little about the exposed service.

### Capabilities

A static manifest bundled with a known app is enough. A dynamic socket or bridge can return an allowlisted manifest during its existing bootstrap. Resolve it before publishing the session to components. There is no compulsory `GET /capabilities` endpoint.

```json
{
  "version": 1,
  "operations": {
    "library.get": "call",
    "library.rename": "call",
    "library.watch": "feed"
  }
}
```

Intersect local descriptors, configured routes and the peer's advertised operations when available. Reject an incompatible major or mismatched kind. Ignore unknown extra names. Keep backward compatibility within a major. The small manifest doesn't prove two schemas agree. Shared fixtures or lockstep builds still matter.

```ts
session.has(Library.rename) && session.has(Library.watch)  // write and receive updates
session.has(Library.scrub)                                 // open this particular channel
session.status(Library.watch)                              // unsupported | offline | ready
```

The first expression works across HTTP + SSE. The second can be false even on a perfectly good WebSocket. A debug inspector can list operation, kind, selected adapter and status. The app should not branch on `via === "ws"`.

Keep availability separate from liveness and permissions. A disconnected socket marks its operations offline. An independent HTTP route can keep working. If a reconnect changes the advertised set or the signed-in principal, replace the session. Authorization is per request and per resource on the server.

## What an adapter actually implements

Think of these as independent functions. An adapter can implement just one for just one route. The common runtime wraps each with validation, error normalization, local cancellation and cleanup.

```ts
type Context = { signal: AbortSignal }
type CallRoute<I, O> = (input: I, ctx: Context) => Promise<O>
type FeedRoute<I, O> = (input: I, ctx: Context) => AsyncIterable<O>
type OpenRoute<I, Up, Down> = (input: I, ctx: Context) => Promise<Pipe<Up, Down>>

interface Pipe<Up, Down> {
  send(value: Up): Promise<void>
  incoming: AsyncIterable<Down>
  close(): void
}
```

A route for a legacy endpoint translates its existing DTOs and error codes. A generic adapter derives the mapping from `op.name` and `op.kind`. A service method is just syntax over a descriptor plus its route. An app that wants channels directly can use a single standalone descriptor.

```ts
const preview = defineChannel("library.scrub", Key, Seek, Frame)
const pipe = await session.open(preview, { id }, { signal })
```

This defines the same identity as the service example. Pick one declaration. Arbitrary string dispatch into host APIs is outside the public surface.

## HTTP JSON · keep the URL

```ts
const libraryRest = routes(
  onCall(Library.get, async ({ id }, { signal }) => {
    const r = await fetch("/api/clips/" + encodeURIComponent(id), { signal })
    if (!r.ok) throw await mapApiError(r)
    return fromLegacyClip(await r.json()) // e.g. name → title, version → rev
  }),
  onCall(Library.rename, async ({ id, title, ifRev }, { signal }) => {
    const r = await fetch("/api/clips/" + encodeURIComponent(id), {
      method: "PATCH", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: title, version: ifRev }),
    })
    if (!r.ok) throw await mapApiError(r)
    return fromLegacyClip(await r.json())
  }),
)
```

Use the app's existing authenticated fetch helper and CSRF protection where required. The runtime checks the resulting clip. A new backend could instead map each call to `POST /rpc/library.rename` with the input as JSON. HTTP already correlates the response. No extra request ID or socket handshake needed.

## SSE · an HTTP response that stays open

An EventSource opens a request. The server leaves the response open and writes UTF-8 records separated by blank lines. The client gets events. To send a command back, make a separate request if that route exists. See [MDN's SSE guide](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events).

```http
GET /api/clips/a/watch HTTP/1.1
Accept: text/event-stream

```

```text
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache

id: 7
event: clip
data: {"id":"a","rev":7,"title":"Cut"}

id: 8
event: clip
data: {"id":"a","rev":8,"title":"Final"}

```

Flush records and check proxy buffering. The first event must satisfy the snapshot guarantee. If the server only sends invalidations, either expose an invalidation feed or build a higher-level route that registers first, waits for subscription readiness, fetches the initial state, and refetches on changes. Remember any invalidation that arrived during a read and run one more read. If there is no subscription barrier or replay cursor, document that gap.

```ts
const librarySse = onFeed(Library.watch, ({ id }, { signal }) =>
  eventSourceItems({
    url: "/api/clips/" + encodeURIComponent(id) + "/watch",
    event: "clip",
    decode: data => Clip.parse(JSON.parse(data)),
    buffer: "latest", // safe only because each item is a full snapshot
    signal,
  })
)
```

`eventSourceItems` is proposed adapter code. It owns the listener, at most one pending snapshot and a waiting reader. On abort, departure, decode failure or terminal error, unregister handlers, close the EventSource and settle the reader. Map an explicit server `end` event to clean completion for finite feeds.

**Pick one reconnect owner.** Native EventSource normally retries. For the simple contract here, close it on the first connection error and surface loss. A Retry action opens a new feed with current state. A more advanced adapter can own reconnect instead, provided it preserves the operation's semantics. The [HTML event stream spec](https://html.spec.whatwg.org/multipage/server-sent-events.html#the-last-event-id-header) supplies a last-event ID mechanism. Replay still needs a server log, retention policy and reset behavior. An ID alone can't recover a missing event.

Two reasons to depart from one EventSource per subscription are custom request headers and many simultaneous subscriptions. [The constructor](https://developer.mozilla.org/en-US/docs/Web/API/EventSource/EventSource) has a credentials option and no arbitrary headers option. Consider a fetch-based SSE parser when needed. Under HTTP/1.x [connection limits can span tabs](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events). Share a suitably authorized stream or use a socket when that becomes a real limit. Don't put long-lived credentials in URLs.

## WebSocket only · carry calls over the socket too

There's no JSON HTTP API in this example. The app opens one socket, authenticates it, agrees on the available operations, and uses it for everything below. A transport with an existing protocol only needs to produce the same promises and iterators.

For a new protocol I'd try the following trace. Arrows are annotations. Each JSON object is one message. IDs are unique per connection incarnation and never reused during it.

```text
→ {"t":"call","id":"1","op":"library.get","data":{"id":"a"}}
← {"t":"ok","id":"1","data":{"id":"a","title":"Cut","rev":7}}

→ {"t":"sub","id":"2","op":"library.watch","data":{"id":"a"}}
← {"t":"item","id":"2","data":{"id":"a","title":"Cut","rev":7}}

→ {"t":"call","id":"3","op":"library.rename","data":{"id":"a","title":"Final","ifRev":7}}
← {"t":"item","id":"2","data":{"id":"a","title":"Final","rev":8}}
← {"t":"ok","id":"3","data":{"id":"a","title":"Final","rev":8}}

→ {"t":"call","id":"4","op":"library.rename","data":{"id":"a","title":"Old","ifRev":7}}
← {"t":"error","id":"4","error":{"code":"CONFLICT","message":"Clip changed"}}
→ {"t":"cancel","id":"2"}
```

The update beat the reply. That's legal. A reply and a subscription are independent even on the same socket. Across HTTP and SSE either order is especially easy to observe.

- Insert the pending entry **before** sending. A call settles once on `ok` or `error`. A feed accepts ordered `item` frames and terminates on `end` or `error`.
- On local cancel, remove the entry, wake any waiter and send best-effort `cancel`. The server cancels the matching handler and releases its resources. A late terminal frame cannot settle a new operation.
- Bind IDs to the authenticated connection. Reject duplicate live IDs, invalid frame types, unknown operations and oversized messages. Ignore late frames for retired IDs. Bound active entries and buffer sizes.
- On disconnect, finish all pending work with an appropriate error, release producers and invalidate the connection's generation. A new socket never inherits the pending table.

### Conversations

For an adapter offering `channel`, add an explicit opening acknowledgement. `open` resolves on `ready` or rejects on `error`. The host can refuse a decoder before allocating a long-lived session.

```text
→ {"t":"open","id":"5","op":"library.scrub","data":{"id":"a"}}
← {"t":"ready","id":"5"}
→ {"t":"item","id":"5","data":{"seq":10,"atMs":500}}
→ {"t":"item","id":"5","data":{"seq":11,"atMs":900}}
← {"t":"item","id":"5","data":{"seq":11,"previewId":"p_B4"}}
→ {"t":"end","id":"5"}
```

Either end can close both halves. No half-close, automatic reopening, or durable delivery. The ID names the conversation, `seq` names a particular seek. Newer seeks can supersede older ones because this service says so. Other channels cannot silently discard messages.

The ordinary [browser WebSocket API lacks receive backpressure](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket). [bufferedAmount](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/bufferedAmount) helps limit outgoing data. An async iterator alone does nothing to slow a remote producer. In a first version, cap per-operation and aggregate queues by bytes and count, coalesce only where allowed, and terminate a slow loss-sensitive stream with `OVERFLOW`. At the producer, limit message size and rate. A malicious or uncontrolled producer can still overwhelm the browser's own buffers. Use explicit credits or pull-based byte reads when the receiver must set the pace.

## Bun, Node and native hosts

Keep the transport-specific binding thin. This is a mounting sketch for a new Bun service. `rpc` represents the proposed server adapter, including routing, validation and error mapping. `authenticate` returns a verified context or no result.

```ts
const rpc = router([libraryHandlers])
Bun.serve({
  async fetch(req, server) {
    const principal = await authenticate(req)
    if (!principal) return new Response(null, { status: 401 })
    if (new URL(req.url).pathname === "/live") {
      if (!allowedOrigin(req)) return new Response(null, { status: 403 })
      if (server.upgrade(req, { data: { principal } })) return
      return new Response(null, { status: 400 })
    }
    return rpc.http(req, principal) // omit in a socket-only deployment
  },
  websocket: {
    data: {} as { principal: Principal },
    open(ws) {
      rpc.attach(ws, { principal: ws.data.principal, caller: webCallerFor(ws) })
    },
    message(ws, data) { rpc.receive(ws, data) },
    close(ws) { rpc.detach(ws) },
  },
})
```

[Bun's WebSocket API](https://bun.sh/docs/runtime/http/websockets) allows attaching data at upgrade. Here `webCallerFor` assigns web-session identity independently of window identity. A Node adapter can use its HTTP request and socket library's lifecycle events for the same jobs. A webview host can dispatch validated messages straight to the router and skip a listening port entirely. Each creates a fresh operation signal, linked to connection or view lifetime as appropriate.

## Failure semantics worth deciding on day one

| Situation | What the caller should know |
| --- | --- |
| No route or method | `UNSUPPORTED`. Fail before dispatch. |
| Known offline before dispatch | `UNAVAILABLE`. The operation was never sent. |
| Caller abort or timeout | Reject promptly with `CANCELLED` or `TIMEOUT`. A sent write may have committed. |
| Lost connection after sending a write | `OUTCOME_UNKNOWN`. Reconcile using a read or application operation ID. |
| Host policy or stale edit | `FORBIDDEN` or `CONFLICT`. A normal domain failure. |
| Bad input, bad reply, slow consumer | `INVALID_INPUT`, `PROTOCOL_ERROR` or `OVERFLOW`. End the affected operation. |
| Interrupted feed or read | `DISCONNECTED`. The product decides how to recover. |

Use a small structured failure such as `{ code, message, details?, outcome? }`. Preserve the distinction between `"not-sent"` and `"unknown"` on cancellation, malformed replies and timeouts too. Without explicit idempotency information, handle any ambiguous call conservatively. Never serialize an arbitrary exception or send a server stack to a renderer.

For an expensive import or a long-running export, an application can pass an idempotency key and deduplicate atomically at the owner. A transport request ID isn't that key. **The default is zero automatic write retries.**
