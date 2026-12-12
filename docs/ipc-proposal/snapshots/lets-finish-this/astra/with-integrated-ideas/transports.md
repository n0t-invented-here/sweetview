# Routing and the default wire

A client is a set of bindings. It can exist without a server connection. An adapter implements only what it can actually do. A generic adapter knows operation IDs. A legacy adapter also knows how to translate the existing protocol.

```text
                     ipc.use(Profiles)
                            │
              one route per service.member
                 ┌──────────┼───────────────┐
              rename      changed          scan
                 │          │               │
              XHR POST    SSE GET        ordered pipe
                                            │
                              WS, native bridge, MessagePort
```

## Composition rules

1. `via(adapter).only(Profiles.get, Profiles.rename)` explicitly selects members. `.calls`, `.signals`, `.streams` and `.all` take services and expand to the same table. Reject an unsupported kind or duplicate owner at construction. Array order has no effect.
2. `ipc.has(member)` checks a binding for the **specific name and kind**. Attaching an HTTP adapter alone never enables a native file picker. No network operation is triggered by checking capabilities.
3. When client and server ship together, share a route list or use a known static plan. The server independently restricts each publicly mounted endpoint. For independent releases, intersect the plan with a server-supplied member list before binding. A static client can be wrong about an old server, so still handle `UNSUPPORTED`. There is no mandatory discovery endpoint or welcome frame.
4. Presence, connectivity and authorization are separate. An offline WS affects its own routes. A user with no write access to one record can still have a rename route. Never replay a write on a second adapter after a timeout. If two backends own different copies of the same data, create two clients and name them `local` and `cloud`.
5. The same rule handles bidirectionality. An editor needs `has(Profiles.rename) && has(Profiles.changed)`. A read-only socket may fail that test while XHR plus SSE passes it.

## Keeping an existing API

Suppose the server already accepts `GET /profiles/:id`. One adapter maps that endpoint, one generic adapter carries new commands and subscriptions. Components share `ipc.use(Profiles)`.

```ts
const legacy: Adapter = {
  async call(_, input, { signal }) {
    const { profileId } = input as Key
    const r = await fetch("/profiles/" + encodeURIComponent(profileId), { signal })
    if (!r.ok) throw mapExistingError(r)
    const dto = await r.json()
    return { profileId, rev: dto.version, title: dto.name }
  },
}
const live = await socket("/live")
const ipc = createIpc([
  via(legacy).only(Profiles.get),
  via(live.adapter).only(Profiles.rename, Profiles.changed, Profiles.scan),
])
```

Here `mapExistingError` belongs to the app. The adapter can call an existing XHR client instead. When the old API disappears, switch the binding for `get`. A server that exposes only this REST endpoint needs neither a new route nor a discovery mechanism.

## Adapter contract

```ts
type Scope = { signal: AbortSignal, panel?: string }
type Sink<T> = { next(item: T): void, fail(error: unknown): void, end(): void }

interface Adapter {
  call?(id: string, input: unknown, scope: Scope): Promise<unknown>
  signal?(id: string, topic: unknown, scope: Scope, out: Sink<unknown>): () => void
  stream?(id: string, input: unknown, scope: Scope): AsyncIterable<unknown>
}
```

The contract provides types on each side of this erased boundary. [The core](example/core.ts) implements both `createIpc` and `router`. A server authenticates the request or connection, builds an endpoint with `bind(caller, principal)` and then dispatches to these same three methods. A Bun HTTP handler can use `req.signal`. A Node adapter can link the abort controller to response closure. A host supplies its own document lifetime.

A signal returns a disposer immediately. Start any asynchronous setup behind that handle. If cancellation wins during setup, abort it or release the late resource. Store callback state before sending a message so a synchronous local adapter cannot beat registration.

## Three independent HTTP mappings

| Operation | Request | Success |
| --- | --- | --- |
| Call | `POST /rpc/profiles.rename` with the input as JSON | 200 with the result as JSON |
| Signal | `GET /events/profiles.changed?q=<encoded topic JSON>` | `text/event-stream` |
| Stream, explicitly enabled | `POST /lines/profiles.scan` with the input as JSON | `application/x-ndjson` |

**XHR only** requires just the first row. A browser can use actual [XMLHttpRequest](https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequest/abort). Check status and parse the result. A service refusal can be HTTP 409 with `{"code":"CONFLICT","message":"Profile changed","outcome":"rejected"}`. Use `null` for empty success. Let HTTP correlate each reply. The [browser adapters](example/web.ts) need no extra session API.

**SSE** is a GET whose response stays open. The profile topic `{"profileId":"demo"}` is URI encoded. Flush these UTF-8 records including the blank lines.

```text
event: message
data: {"profileId":"demo","title":"Original","rev":7}

event: message
data: {"profileId":"demo","title":"Sky","rev":8}

```

`event: end` with `data: null` finishes a finite source. `event: fault` carries a safe fault. A disconnected client releases the server listener. No POST is needed for a read-only SSE display. Avoid credentials or sensitive parameters in URLs. Use an authenticated fetch reader if the server requires custom headers.

[EventSource normally reconnects](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events). The example closes it on error and surfaces the interruption. Let one layer own recovery. When many panels watch the same profile, share one subscription and the latest snapshot per parent. For many topics, [HTTP/1 connection limits span tabs](https://developer.mozilla.org/en-US/docs/Web/API/EventSource). Use HTTP/2, an authorized multiplexed feed or WS where needed. Test proxy buffering and idle timeouts.

**HTTP streams** require a server endpoint capable of streaming. A response contains one JSON object per line. Decode incrementally, retain incomplete lines, abort on oversize and require a terminal record. A truncated response is an error.

```ndjson
{"t":"next","value":{"pct":0}}
{"t":"next","value":{"pct":50}}
{"t":"next","value":{"pct":100}}
{"t":"end"}
```

A streaming log is its own response. An event source can serve multiple viewers. The distinction is who owns the work when the UI leaves.

## One text protocol when the carrier only moves messages

The [message adapter](example/pipe.ts) needs an ordered text sender and listeners for messages and closure. Use it for a new socket, a native WebView or a child port. A Tauri command, HTTP request or existing socket protocol can implement `Adapter` directly without translating to this format.

Each line below is one message. Arrows show direction.

```text
→ {"t":"sub","id":1,"op":"profiles.changed","input":{"profileId":"demo"}}
← {"t":"next","id":1,"value":{"profileId":"demo","title":"Original","rev":7}}
→ {"t":"call","id":2,"op":"profiles.rename","input":{"profileId":"demo","title":"Sky","ifRev":7}}
← {"t":"next","id":1,"value":{"profileId":"demo","title":"Sky","rev":8}}
← {"t":"result","id":2,"value":{"profileId":"demo","title":"Sky","rev":8}}
→ {"t":"stream","id":3,"op":"profiles.scan","input":{"profileId":"demo"}}
← {"t":"next","id":3,"value":{"pct":0}}
→ {"t":"pull","id":3}
← {"t":"next","id":3,"value":{"pct":50}}
→ {"t":"cancel","id":3}
→ {"t":"cancel","id":1}
```

- The caller allocates increasing positive safe IDs for this connection. A fresh connection starts a fresh table. Open frames can carry an optional `panel` stamped by the parent. IDs, panel labels and profile IDs are different things.
- A call ends with `result` or `error`. A subscription pushes `next` until `end`, `error` or cancellation. A stream grants one item on open and one per subsequent `pull`. When the iterator finishes, answer with `end`. `break` sends `cancel`, aborts the producer and invokes iterator cleanup. An ordered pipe needn't guarantee any ordering between independent calls.
- The failure frame is `{"t":"error","id":2,"code":"CONFLICT","message":"Profile changed","outcome":"rejected"}`. Reject malformed opens, duplicate IDs, oversized messages and invalid kinds. Ignore late results for retired IDs. Don't serialize arbitrary exceptions or stacks.
- On local cancel retire the entry and settle the caller immediately. A cancel needs no reply. Close retires all entries and all associated resources. A reconnect never inherits the old table.
- One-at-a-time pull is deliberate for structured progress. Batch small items if latency matters. Signals are push. Coalesce only replaceable snapshots. Limit active work and queued bytes per destination, including replies. End an overloaded loss-sensitive subscription explicitly. [Browser WS has no receive backpressure](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket), so cap at the producer too. [Bun WS](https://bun.com/docs/runtime/http/websockets) returning `-1` means queued, so pause for drain without resending.
- `not-sent` means dispatch couldn't have occurred. `rejected` is a confirmed refusal without effect. Once a write may have reached the peer, missing or unclassified replies mean `unknown`. This includes abort, invalid output and timeout. Use a fresh read to reconcile. A transport ID is never an application idempotency key.

The executable slice tests normal operations, cancellation and connection retirement. The [limits section](example/README.md#limits) distinguishes the production checks above from what the fixture implements.
