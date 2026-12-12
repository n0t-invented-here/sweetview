# The wire

Everything a second implementation (Rust, C++, anything) has to match: twelve
frames, seven HTTP routes, twelve rules. Nothing else in this folder is
normative.

There are three operations:

| Operation | Frames |
|---|---|
| **call**: the page asks, the backend answers once | `call` → `ok` or `err` |
| **stream**: the page asks, the backend answers many times, then it is over | `stream` → `item`…, then `end` or `err`; `pull` for more; `cancel` to stop |
| **signal**: the page listens, the backend sends values for as long as it does | `sub` → `ready`, `item`…; `cancel` to stop; `err` if refused |

And two ways to carry them:

- **On a pipe**: anything that moves ordered text in both directions. One
  frame protocol covers a WebSocket, a webview bridge, Electron IPC, a Tauri
  channel, an iframe `MessagePort`, Qt WebChannel and an in-memory pair.
- **Without a pipe**: a call is one HTTP `POST`; a stream is a `POST` whose
  answer arrives line by line; signals ride one event stream (SSE) per page,
  with a `POST` to start listening. Each of those works alone.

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
| `hello` | ← | `ipc: 1`, `client`, `services` | How the backend sees this page (`{ id, transport, window?, frame? }`) and what it serves (`{ "profiles": { "get": "call", "changed": "signal", "scan": "stream" } }`). A refusal carries `error` instead. |
| `call` | → | `id`, `m`, `i?`, `f?` | Run call `m` with input `i`. `f` names the iframe that asked, when its parent page relays for it. |
| `stream` | → | `id`, `m`, `i?`, `f?` | Start stream `m` with input `i`. |
| `sub` | → | `id`, `m`, `i?`, `f?` | Listen to signal `m` with key `i`. |
| `pull` | → | `id`, `n` | The reader of that stream has room for `n` more items. |
| `cancel` | → | `id` | Stop that call, stream or listener. Nothing more is owed for it. |
| `ok` | ← | `id`, `v?` | The call's result. |
| `err` | ← | `id`, `e` | The call or stream failed, or the listener was refused. |
| `ready` | ← | `id` | The listener is registered: anything emitted from now on is delivered. |
| `item` | ← | `id`, `v` | One value of a stream or a signal. |
| `end` | ← | `id` | The stream is finished. |

A whole session:

```text
→ {"t":"hello","ipc":1,"client":"8c1f…"}
← {"t":"hello","ipc":1,"client":{"id":"8c1f…","transport":"native","window":"main"},
   "services":{"profiles":{"get":"call","setEnabled":"call","changed":"signal","scan":"stream"}}}

→ {"t":"sub","id":1,"m":"profiles.changed","i":{"profileId":"skyrim"}}
← {"t":"ready","id":1}
← {"t":"item","id":1,"v":{"profileId":"skyrim","rev":7,"enabled":[]}}                 the current state, first

→ {"t":"call","id":2,"m":"profiles.setEnabled","i":{"profileId":"skyrim","modId":"skyui","enabled":true,"ifRev":7}}
← {"t":"item","id":1,"v":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}          the change, to every listener of that key
← {"t":"ok","id":2,"v":{"profileId":"skyrim","rev":8,"enabled":["skyui"]}}

→ {"t":"call","id":3,"m":"profiles.setEnabled","i":{"profileId":"skyrim","modId":"old","enabled":true,"ifRev":7}}
← {"t":"err","id":3,"e":{"code":"CONFLICT","message":"the profile changed","data":{"rev":8}}}

→ {"t":"stream","id":4,"m":"profiles.scan","i":{"profileId":"skyrim"}}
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
| A stream | `POST {base}/stream/profiles.scan`, body = the input | `200`, `application/x-ndjson`, one frame per line: `{"t":"item","v":…}`…, then `{"t":"end"}` or `{"t":"err","e":{…}}`. Closing the request stops it. |
| The page's event stream | `GET {base}/events?client=<id>` | `text/event-stream`. Every message is `data: <frame>`: one `hello` (with `client` and `services`), then the `ready`, `item` and `err` frames of every signal this page listens to. |
| Listen or stop | `POST {base}/events?client=<id>`, body = one `sub` or `cancel` frame | `204`. `409` with `OFFLINE` when that page has no event stream open. |
| A pipe | `GET {base}/ws`, WebSocket upgrade | The frame protocol above. |
| A file | `GET {base}/r/<token>/<name>`, `Range` allowed | `200` or `206` with the bytes. The URL came from a call's result; the token is the only guard. |

Request headers on calls and streams:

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

curl -N -X POST localhost:3000/ipc/stream/profiles.scan -d '{"profileId":"skyrim"}'
# {"t":"item","v":{"pct":0}}
# {"t":"item","v":{"pct":50}}
# {"t":"item","v":{"pct":100}}
# {"t":"end"}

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
   or navigated). The backend drops everything the old document had, and
   never delivers its answers: the new document's ids start over. A host
   therefore needs no "page navigated" hook.
3. **`id` belongs to the page**: a number or string, unique among that page's
   unfinished calls, streams and listeners together.
4. **One ending each.** A `call` gets exactly one `ok` or `err`. A `stream`
   gets any number of `item`s and then exactly one `end` or `err`. A `sub`
   gets `ready` and then `item`s until the page cancels; a refused one gets
   `err` and no `ready`. After `cancel` nothing more is sent for that id, and
   the page ignores frames for ids it no longer tracks.
5. **A stream never runs more than a window ahead of its reader.** On a pipe
   the backend may send 64 items before it must wait; each `pull` with `n`
   lets it send `n` more. The page sends `pull` with 32 every time it has
   read 32. The backend does not ask its generator for the next item while
   it waits. Over HTTP there is no `pull`: the socket does this.
6. **Listen, then read.** The backend registers a listener before it reads
   the signal's first value. A value emitted while the first one is being
   read is held and sent right after it, so nothing falls in between.
7. **Order exists only inside one pipe or one HTTP response.** Over HTTP +
   SSE a signal can arrive before the reply of the call that caused it, or
   after. Data that needs an order carries its own (a revision).
8. **Signals are not replayed.** A page hears what is emitted while it is
   listening. What must not be missed is state: the first value of a signal,
   or a call.
9. **A drop ends what was in flight.** The backend aborts that page's
   operations. The page fails its calls and streams with `DISCONNECTED`: a
   call may or may not have run. A call made while not connected fails with
   `OFFLINE` and is not sent. The library never sends a call twice, and never
   starts a stream again by itself.
10. **Keys match by value.** `{"a":1,"b":2}` and `{"b":2,"a":1}` are one key.
11. **Unknown is ignored.** An unknown `t` or field is skipped. An unknown
    operation is `err` with `UNSUPPORTED`.
12. **Version.** `ipc: 1`. A backend that cannot speak the page's version
    answers `hello` with `error: { code: "VERSION" }` and the page stops.

## Error codes the library itself produces

| Code | When | Was anything sent? |
|---|---|---|
| `UNSUPPORTED` | The backend does not serve the operation, or no connected transport carries its kind. | No. |
| `OFFLINE` | The transport is not connected right now. | No: safe to try again. |
| `DISCONNECTED` | The transport dropped before the answer arrived, or cut a stream. | Yes: it may have run. |
| `CANCELLED`, `TIMEOUT` | The caller's `signal` aborted, or its `timeout` passed. | Usually yes. |
| `BAD_INPUT` | A declared schema rejected the input or the key. `data` holds the issues. | It reached the backend and was refused. |
| `UNAUTHENTICATED` | The backend's `context()` hook refused the client. | Refused. |
| `INTERNAL` | A handler threw something that was not an `IpcError`. | |

Every other code is the application's.

## What is deliberately not here

| Missing | Why it is fine |
|---|---|
| Backend-to-page calls | Neither Tauri nor Electron has them. The patterns that replace them are in [decisions.md](decisions.md#no-backend-to-page-calls). |
| Binary frames | Bytes go by URL, where `Range`, streaming and `<video>` already work. |
| Flow control beyond rule 5 | One window per stream is the whole of it: no credit accounting per connection, no byte budgets, no concurrency caps. Signals are not paced. |
| A two-way channel | A stream down and calls up. |
| Heartbeats, size limits, rate limits | The carrier's own. The event stream sends a `: ping` comment every 15 s so proxies keep it open. |
| Sessions, tokens, tenants | `auth` in `hello`, or request headers, handed to one hook ([backend.md](backend.md#who-is-calling)). |
| Service versions | Frontend and backend ship together. A member that an older backend lacks is simply not there, and `ipc.has()` says so. |
