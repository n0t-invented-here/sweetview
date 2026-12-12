# The wire

Everything a second implementation (Rust, C++, anything) has to match: ten
frames, six HTTP routes, eleven rules. Nothing else in this folder is
normative.

There are two operations:

| Operation | Frames |
|---|---|
| **call**: the page asks, the backend answers once | `call` → `ok` or `err` |
| **signal**: the page subscribes, the backend sends values until one side stops | `sub` → `ready`, `item`…, then `end` or `err`; `cancel` to stop |

And two ways to carry them:

- **On a pipe**: anything that moves ordered text in both directions. One
  frame protocol covers a WebSocket, a webview bridge, Electron IPC, a Tauri
  channel, an iframe `MessagePort`, Qt WebChannel and an in-memory pair.
- **Without a pipe**: a call is one HTTP `POST`; signals ride one event
  stream (SSE) per page, with a `POST` to subscribe. Either half works alone.

The frames are the same in both, so a log line means the same thing
everywhere.

## Names and values

- An operation is `<service>.<member>`: `profiles.get`. A service name has no
  dot.
- A value is JSON. There is no binary on the wire; bytes travel by URL
  ([backend.md](backend.md#big-files-a-url-not-a-message)).
- A signal's key is JSON too. Two keys are the same key when they are the
  same value, whatever the order of their properties.
- An error is `{ "code": string, "message": string, "data"?: any }`.

## Frames on a pipe

One JSON object per message. `→` is page to backend.

| `t` | Dir | Other fields | Meaning |
|---|---|---|---|
| `hello` | → | `ipc: 1`, `client?`, `auth?` | First frame. `client` is an id the page chose and keeps for its lifetime. `auth` is what the page's `auth()` returned. |
| `hello` | ← | `ipc: 1`, `client`, `services` | How the backend sees this page (`{ id, transport, window?, frame? }`) and what it serves (`{ "profiles": { "get": "call", "changed": "signal" } }`). A refusal carries `error` instead. |
| `call` | → | `id`, `m`, `i?`, `f?` | Run call `m` with input `i`. `f` names the iframe that asked, when its parent page relays for it. |
| `sub` | → | `id`, `m`, `i?`, `f?` | Subscribe to signal `m` with key `i`. |
| `cancel` | → | `id` | Stop that call or subscription. Nothing more is owed for it. |
| `ok` | ← | `id`, `v?` | The call's result. |
| `err` | ← | `id`, `e` | The call failed, or the subscription was refused or broke. |
| `ready` | ← | `id` | The subscription is registered: anything emitted from now on is delivered. |
| `item` | ← | `id`, `v` | One value of the subscription. |
| `end` | ← | `id` | The backend finished the subscription. |

A whole session:

```text
→ {"t":"hello","ipc":1,"client":"8c1f…"}
← {"t":"hello","ipc":1,"client":{"id":"8c1f…","transport":"native","window":"main"},
   "services":{"profiles":{"get":"call","setEnabled":"call","changed":"signal","progress":"signal"}}}

→ {"t":"sub","id":1,"m":"profiles.changed","i":{"profileId":"skyrim"}}
← {"t":"ready","id":1}
← {"t":"item","id":1,"v":{"profileId":"skyrim","rev":7,"enabled":[]}}                 the current state, first

→ {"t":"call","id":2,"m":"profiles.setEnabled","i":{"profileId":"skyrim","modId":"skyui","enabled":true,"ifRev":7}}
← {"t":"item","id":1,"v":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}          the change, to every follower
← {"t":"ok","id":2,"v":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}

→ {"t":"call","id":3,"m":"profiles.setEnabled","i":{"profileId":"skyrim","modId":"old","enabled":true,"ifRev":7}}
← {"t":"err","id":3,"e":{"code":"CONFLICT","message":"the profile changed","data":{"rev":8}}}

→ {"t":"sub","id":4,"m":"profiles.progress","i":{"steps":2}}
← {"t":"ready","id":4}
← {"t":"item","id":4,"v":{"pct":0}}
← {"t":"item","id":4,"v":{"pct":50}}
← {"t":"item","id":4,"v":{"pct":100}}
← {"t":"end","id":4}

→ {"t":"cancel","id":1}
```

## The same operations over HTTP

`{base}` is where the backend is mounted, `/ipc` by default.

| Route | Request | Answer |
|---|---|---|
| What do you serve? | `GET {base}` | `{ "ipc": 1, "services": {…}, "events"?: "/ipc/events", "ws"?: "/ipc/ws" }`. `events` and `ws` are present only when mounted. |
| A call | `POST {base}/call/profiles.get`, body = the input as JSON, or empty | `200` with the result as JSON, or `204` for no result. A failure is `4xx` or `5xx` with `{ "error": {…} }`. |
| The page's event stream | `GET {base}/events?client=<id>` | `text/event-stream`. Every message is `data: <frame>`: one `hello` (with `client` and `services`), then the `ready`, `item`, `end` and `err` frames of every subscription this page has. |
| Subscribe or cancel | `POST {base}/events?client=<id>`, body = one `sub` or `cancel` frame | `204`. `409` with `OFFLINE` when that page has no stream open. |
| A pipe | `GET {base}/ws`, WebSocket upgrade | The frame protocol above. |
| A file | `GET {base}/r/<token>/<name>`, `Range` allowed | `200` or `206` with the bytes. The URL came from a call's result; the token is the only guard. |

Request headers on calls:

| Header | Meaning |
|---|---|
| `x-ipc-client: <id>` | The same id the page uses on its event stream. This is how a call over HTTP and a signal over SSE are known to be one page, so "send it to the caller" works. |
| `x-ipc-frame: <name>` | The relayed iframe that asked, as `f` above. |

Status codes: `400` by default; `401` `UNAUTHENTICATED`, `403` `FORBIDDEN`,
`404` `UNSUPPORTED` and `NOT_FOUND`, `409` `CONFLICT` and `OFFLINE`, `500`
`INTERNAL`. A client reads "ok or not" from the status and the code from the
body; the table is for people with `curl`.

```bash
curl -X POST localhost:3000/ipc/call/profiles.get -d '{"profileId":"skyrim"}'
# {"profileId":"skyrim","rev":8,"enabled":["skyui"]}

curl -N 'localhost:3000/ipc/events?client=me' &
# data: {"t":"hello","ipc":1,"client":{"id":"me","transport":"http"},"services":{…}}
curl -X POST 'localhost:3000/ipc/events?client=me' -d '{"t":"sub","id":1,"m":"profiles.changed","i":{"profileId":"skyrim"}}'
# data: {"t":"ready","id":1}
# data: {"t":"item","id":1,"v":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}
```

## Rules

1. **The page speaks first.** A pipe starts with the page's `hello`. A
   backend never sends before it.
2. **A second `hello` on the same pipe is a new document** (the page reloaded
   or navigated). The backend drops everything the old document had, calls
   and subscriptions, and never delivers its answers: the new document's ids
   start over. A host therefore needs no "page navigated" hook.
3. **`id` belongs to the page**: a number or string, unique among that page's
   unfinished operations, calls and subscriptions together.
4. **One ending each.** A `call` gets exactly one `ok` or `err`. A `sub` gets
   `ready`, then any number of `item`s, then at most one `end` or `err`; a
   refused one gets `err` and no `ready`. After `cancel` nothing more is sent
   for that id, and the page ignores frames for ids it no longer tracks.
5. **Subscribe, then read.** The backend registers the subscriber before it
   reads the signal's first value. A value emitted while the first one is
   being read is held and sent right after it, so nothing falls in between.
6. **Order exists only inside one pipe or one event stream.** Over HTTP + SSE
   a signal can arrive before the reply of the call that caused it, or
   after. Data that needs an order carries its own (a revision).
7. **Signals are not replayed.** A page hears what is emitted while it is
   subscribed. What must not be missed is state: the first value of a
   signal, or a call.
8. **A drop ends what was in flight.** The backend aborts that page's
   operations. The page fails its calls and ends its subscriptions with
   `DISCONNECTED`: the call may or may not have run. A call made while not
   connected fails with `OFFLINE` and is not sent. The library never sends a
   call twice.
9. **Keys match by value.** `{"a":1,"b":2}` and `{"b":2,"a":1}` are one key.
10. **Unknown is ignored.** An unknown `t` or field is skipped. An unknown
    operation is `err` with `UNSUPPORTED`.
11. **Version.** `ipc: 1`. A backend that cannot speak the page's version
    answers `hello` with `error: { code: "VERSION" }` and the page stops.

## Error codes the library itself produces

| Code | When | Was anything sent? |
|---|---|---|
| `UNSUPPORTED` | The backend does not serve the operation, or no connected transport carries its kind. | No. |
| `OFFLINE` | The transport is not connected right now. | No: safe to try again. |
| `DISCONNECTED` | The transport dropped before the answer arrived. | Yes: it may have run. |
| `CANCELLED`, `TIMEOUT` | The caller's `signal` aborted, or its `timeout` passed. | Usually yes. |
| `BAD_INPUT` | A declared schema rejected the input or the key. `data` holds the issues. | It reached the backend and was refused. |
| `UNAUTHENTICATED` | The backend's `context()` hook refused the client. | Refused. |
| `OVERFLOW` | A `watch` loop fell too far behind its signal. | |
| `INTERNAL` | A handler threw something that was not an `IpcError`. | |

Every other code is the application's.

## What is deliberately not here

| Missing | Why it is fine |
|---|---|
| Backend-to-page calls | Neither Tauri nor Electron has them. The patterns that replace them are in [decisions.md](decisions.md#no-backend-to-page-calls). |
| Binary frames | Bytes go by URL, where `Range`, streaming and `<video>` already work. |
| Flow control (credit, windows) | Tauri's and Electron's IPC have none. The HTTP stream and a WebSocket have their own; a `watch` loop that falls behind ends with `OVERFLOW`. |
| A two-way channel | A signal down and calls up. |
| Heartbeats, size limits, rate limits | The carrier's own. The event stream sends a `: ping` comment every 15 s so proxies keep it open. |
| Sessions, tokens, tenants | `auth` in `hello`, or request headers, handed to one hook ([backend.md](backend.md#who-is-calling)). |
| Service versions | Frontend and backend ship together. A member that an older backend lacks is simply not there, and `ipc.has()` says so. |
