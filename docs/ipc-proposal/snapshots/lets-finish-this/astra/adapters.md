# Adapters that do only the work they need

The reusable piece is a typed operation. **A browser with a perfectly good JSON API needs no new server route, session, bootstrap request, socket or event stream.** Start there.

## Keep an existing API intact

Here the server already implements `GET /profiles/:id` and `PATCH /profiles/:id/mods/:mod`. Its reply uses `version` and `active`. Only the binding knows that.

```ts
const existingProfilesApi = [
  onCall(Profiles.get, async ({ profileId }, { signal }) => {
    const url = "/profiles/" + encodeURIComponent(profileId)
    const dto = await jsonRequest("GET", url, undefined, signal)
    return { profileId, rev: dto.version, enabled: dto.active }
  }),
  onCall(Profiles.setEnabled, async (edit, { signal }) => {
    const { profileId, modId, enabled, ifRev } = edit
    const url = "/profiles/" + encodeURIComponent(profileId)
              + "/mods/" + encodeURIComponent(modId)
    const dto = await jsonRequest("PATCH", url, { active: enabled, version: ifRev }, signal)
    return { profileId, rev: dto.version, enabled: dto.active }
  }),
]
const ipc = createIpc(existingProfilesApi)
```

`jsonRequest` can be the project's existing authenticated XHR helper. It sets the headers that API expects, preserves the app's CSRF policy, maps known errors (e.g. stale version → `CONFLICT`) and wires the operation signal to [`xhr.abort()`](https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequest/abort). With an already-aborted signal it never sends. Check HTTP status on `load`, parse successful JSON, and reject on network error, timeout, abort or an invalid body. Clean up listeners on every terminal path. A fetch implementation has the same contract.

That's a whole deployment. For a legacy socket, reuse its connection and translate its replies and subscription messages in `onCall` and `onSignal`. A legacy `profileDirty` message containing just an ID can't satisfy `Profiles.changed` by itself. Bind a distinct invalidation signal or attach the listener, wait for the server's subscription barrier, then read and re-read as in [`current`](authoring.md). Without a barrier or replay, expose the weaker guarantee honestly.

## For a new project, share the routing table too

Use a small, data-only plan. These selectors describe routes. They don't open connections or import a browser, Bun or shell runtime. Each feature can export a plan fragment. The application concatenates the ones it uses.

```ts
// One service split across three paths to illustrate the freedom.
// Normally start with just xhr("/rpc").calls(Profiles).
export const webPlan = [
  xhr("/rpc").only(Profiles.get),
  ws("/live").only(Profiles.setEnabled),
  sse("/events").only(Profiles.changed),
]

// Browser bootstrap
const ipc = createIpc(webPlan)

// Bun process. The router holds the handlers from the authoring guide.
const app = mountWeb(router, webPlan, { authenticate, allowedOrigins })
Bun.serve({ fetch: app.fetch, websocket: app.websocket })
```

`mountWeb` groups the plan by endpoint, installs only declared members, validates the HTTP method and operation kind, and sends dispatches to the registered handlers. A missing advertised handler is a startup error. A socket-only plan installs only the upgrade path and socket callbacks. The app still serves its assets however it likes. A Node HTTP/WS host can use the same router with another mounting adapter.

The plan can also be `[ws("/live").all(Profiles)]` or `[sse("/events").signals(Profiles)]`. Each endpoint has a single shared adapter per client, so splitting a service doesn't open a socket per member. An SSE endpoint may need several HTTP responses for different topics.

### The adapter interface

```ts
type Options = { signal: AbortSignal }
type Sink<T> = {
  next(value: T): void
  end(): void
  fail(error: unknown): void
}
type CallRoute<I, O> = (input: I, opts: Options) => Promise<O>
type SignalRoute<K, V> = (key: K, out: Sink<V>, opts: Options) => () => void
```

`onCall` and `onSignal` check these types against the chosen descriptor. A generic binding factory gets the descriptor and the configured path and produces the same functions. A signal route installs its local entry synchronously, starts any asynchronous setup, and returns teardown immediately. If disposal wins the race, cancel setup or close the newly arrived resource. Never attach after disposal. No `send`, `onDrain` or shared connection lifecycle is required of an XHR binding.

The common client owns deadlines, input and output validation, one terminal outcome and scope disposal. A route owns transport framing, authentication plumbing, cancellation and error translation. The server has the matching tiny entry points `router.call(op, input, ctx)` and `router.subscribe(op, key, ctx, out)`. Reuse the same argument and result checks in a memory adapter.

## What `has` promises

1. Match `(service, major, member, kind)`. Reject duplicate route owners or a kind mismatch when composing. Refuse to mix two different data stores under one profile service. Use `local.use(Profiles)` and `cloud.use(Profiles)` if both are present.
2. A static plan is enough when both ends ship together. A host that knows less at build time may supply a list of enabled members when creating the client. Intersect with the plan **before** mounting the UI. Nothing requires an extra HTTP call. A static plan can be wrong about an old server, in which case a call still fails explicitly.
3. `ipc.has(Profiles.changed)` means this client has a binding for that member. It says nothing about a particular profile's permissions or network health. `ipc.status(op)` can be `unsupported`, `offline` or `ready`. Ready means dispatchable, including a stateless HTTP request that hasn't been tried. A dead socket doesn't disable an independent XHR route.
4. On account or authority change, dispose the old client, abort pending work and clear its state. Bind a fresh client. A host can replace a capability set at this boundary. Don't replay subscriptions under another user.

`has(setEnabled) && has(changed)` expresses the useful kind of bidirectionality for an editor. A close prompt needs the prompt **and** answer members. Neither test requires a global `supportsDuplex` flag.

## A small default wire for new adapters

Use `profiles/1/get` as the route key. There is no requirement for a legacy API, Electron invoke handler or Tauri command to speak this wire. The following exchanges are sufficient for a new Bun server.

### JSON

```http
POST /rpc/profiles/1/setEnabled HTTP/1.1
Content-Type: application/json

{"profileId":"skyrim","modId":"skyui","enabled":true,"ifRev":7}
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"profileId":"skyrim","rev":8,"enabled":["skyui"]}
```

An expected failure, for example HTTP 409, carries `{"code":"CONFLICT","message":"Profile changed"}`. A successful empty reply is JSON `null`. HTTP correlates its own reply. There's no application request ID, welcome frame, or session object representing a connection that doesn't exist.

### Server-sent events

```http
GET /events/profiles/1/changed?q=%7B%22profileId%22%3A%22skyrim%22%7D HTTP/1.1
Accept: text/event-stream
```

```text
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache

data: {"profileId":"skyrim","rev":7,"enabled":[]}

data: {"profileId":"skyrim","rev":8,"enabled":["skyui"]}

```

Flush each record including its blank line. The server calls the same subscription handler and disposes it on disconnect. An explicit `event: end` with `data: null` finishes a finite signal. `event: fault` with a JSON error ends it abnormally. [EventSource](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) normally retries. This adapter closes it on the first error and resolves `sub.closed` with a disconnect. The app can reattach for a fresh snapshot. No implicit replay.

- Standard [EventSource options](https://developer.mozilla.org/en-US/docs/Web/API/EventSource/EventSource) support credentials but don't accept arbitrary headers. Use same-origin cookies or a fetch-based SSE reader when headers or precise HTTP error handling matter. A native EventSource failure alone can't distinguish 403 from a dead network. Keep secrets and large topics out of URLs.
- SSE alone works for a read-only screen **if** the stream supplies an initial snapshot. An event-only ticker may still be useful by itself. There is no upstream command channel. Opening an SSE subscription must never issue a mutation.
- [HTTP/1 connection limits span tabs](https://developer.mozilla.org/en-US/docs/Web/API/EventSource). Share a current snapshot subscription inside a top document, with its latest value for late joiners and reference-counted teardown. If there are many distinct topics, use HTTP/2, one authorized server feed with local demultiplexing, or WS. Avoid a separate EventSource per child panel. Test through the actual proxy for buffering and idle timeouts.

### Socket only, or a raw WebView message bridge

The transport is ordered within a connection. Put calls and subscriptions in one small table per connection. Install the pending entry before sending. Arrows below are annotations. Each object is one JSON message.

```text
→ {"t":"sub","id":1,"op":"profiles/1/changed","input":{"profileId":"skyrim"}}
← {"t":"next","id":1,"value":{"profileId":"skyrim","rev":7,"enabled":[]}}
→ {"t":"call","id":2,"op":"profiles/1/setEnabled","input":{"profileId":"skyrim","modId":"skyui","enabled":true,"ifRev":7}}
← {"t":"next","id":1,"value":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}
← {"t":"result","id":2,"value":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}
→ {"t":"call","id":3,"op":"profiles/1/setEnabled","input":{"profileId":"skyrim","modId":"skyui","enabled":false,"ifRev":7}}
← {"t":"error","id":3,"error":{"code":"CONFLICT","message":"Profile changed"}}
→ {"t":"cancel","id":1}
```

- The initiator allocates increasing safe positive IDs within this connection. Only clients open operations. A `call` ends with `result` or `error`. A `sub` gets zero or more `next` messages, then `end` or `error`. `cancel` retires a local entry immediately, reaches the producer best-effort and needs no answer. Discard late deliveries for retired IDs. Reject duplicate opens and malformed or oversized frames.
- Close ends all pending work and releases the peer's handlers. A new connection has a new table. No pending work migrates. A partial outage affects just the routes on that connection. The UI can re-run a read or open a new signal. Heartbeats, where needed, belong to the connection adapter.
- The update beat the reply. That is legal in either order. Likewise two independent calls may finish in either order. Only the application revision orders committed data.
- Bound messages, active work and queues by count and bytes. Count a cancelled handler against the execution limit until it actually exits. Keep reading control traffic while a writer stalls. [Bun WS](https://bun.com/docs/runtime/http/websockets) returning `-1` means the message was queued. Pause until drain without resending. [Browser WS](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket) provides no receive backpressure. Rate-limit at the producer too. End a loss-sensitive feed on overflow. Collapse only state explicitly defined as replaceable.
- For a fire-and-forget bridge that cannot report drain, add a bound **inside that adapter**. A simple option is a fixed number of unacknowledged posts per destination with a byte limit per post. Return credit when the receiver removes a record, including replies. Keep cancellation and credit updates independent of data credit. This limits library-owned traffic. It doesn't prove an application consumed a message.

## The failure worth designing around

```text
UI sends setEnabled(ifRev=7) → storage commits rev 8 → reply disappears
```

`RpcError` has `code`, a safe `message`, optional checked `details` and, for a failed call, `outcome`. Only report `"not-sent"` when dispatch could not have happened. Use `"rejected"` for a service refusal known to have had no effect. After dispatch, connection loss, a malformed response, timeout, abort or an unclassified server failure can all mean `"unknown"`. Preserve the cause, e.g. `TIMEOUT`, alongside that outcome.

A fresh snapshot can settle this editor's uncertainty. Charging a card or starting a long import would need an application operation key and a result lookup at the owner. A socket ID can't provide that. No automatic retries, fall-through to another backend, or promise of rollback.
