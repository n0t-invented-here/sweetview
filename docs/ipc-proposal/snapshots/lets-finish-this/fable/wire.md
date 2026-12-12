# The wire

Everything a second implementation (Rust, C++, anything) has to match. It is
this page and nothing else: ten frames, five HTTP routes, nine rules.

There are two ways to carry the three operations (call, stream, event):

- **On a pipe**: anything that moves ordered text in both directions. One
  frame protocol covers WebSocket, a webview bridge, Electron IPC, a Tauri
  channel, an iframe `MessagePort` and an in-memory pair.
- **Without a pipe**: plain HTTP for calls and streams, Server-Sent Events for
  events. Each works alone.

Both use the same frame vocabulary, so a log line means the same thing
everywhere.

## Names and values

- An operation is named `<service>.<member>`: `todos.add`. The service name
  has no dot.
- A value is JSON. There is no binary on the wire; bytes travel by URL
  ([backend.md](backend.md#big-files-a-url-not-a-message)).
- An error is `{ "code": string, "message": string, "data"?: any }`.

## Frames on a pipe

One JSON object per message. `→` is page to backend.

| `t` | Dir | Other fields | Meaning |
|---|---|---|---|
| `hello` | → | `ipc: 1`, `client?`, `auth?` | First frame. `client` is an id the page chose and keeps for its lifetime; `auth` is whatever the page's `auth()` returned. |
| `hello` | ← | `ipc: 1`, `client`, `services` | The answer: how the backend sees this page (`{ id, transport, window?, frame? }`) and what it serves (`{ "todos": { "add": "call", "changed": "event" } }`). A refusal is `hello` with `error` instead. |
| `call` | → | `id`, `m`, `i?`, `f?` | Run call `m` with input `i`. `f` is the name of the iframe asking, when a parent page relays for one. |
| `stream` | → | `id`, `m`, `i?`, `f?` | Start stream `m`. |
| `cancel` | → | `id` | Stop caring about that call or stream. |
| `ok` | ← | `id`, `v?` | The call's result. |
| `err` | ← | `id`, `e` | The call or stream failed. |
| `item` | ← | `id`, `v` | One item of a stream. |
| `end` | ← | `id` | The stream finished. |
| `event` | ← | `e`, `p?` | Event `e` (`todos.changed`) with payload `p`. |

A whole session:

```text
→ {"t":"hello","ipc":1,"client":"k3f9a2c1"}
← {"t":"hello","ipc":1,"client":{"id":"k3f9a2c1","transport":"native","window":"main"},
   "services":{"todos":{"list":"call","add":"call","changed":"event","export":"stream"}}}

→ {"t":"call","id":1,"m":"todos.add","i":{"text":"milk"}}
← {"t":"event","e":"todos.changed","p":{"kind":"added","item":{"id":1,"text":"milk"}}}
← {"t":"ok","id":1,"v":{"id":1,"text":"milk"}}

→ {"t":"stream","id":2,"m":"todos.export","i":{"format":"csv"}}
← {"t":"item","id":2,"v":{"pct":0}}
← {"t":"item","id":2,"v":{"pct":50}}
→ {"t":"cancel","id":2}

→ {"t":"call","id":3,"m":"todos.add","i":{"text":" "}}
← {"t":"err","id":3,"e":{"code":"EMPTY_TEXT","message":"a todo needs text","data":{"field":"text"}}}
```

## The same operations over HTTP

`{base}` is where the backend is mounted, `/ipc` by default.

| Operation | Request | Answer |
|---|---|---|
| What do you serve? | `GET {base}` | `200` `{ "ipc": 1, "services": {…}, "sse"?: "/ipc/events", "ws"?: "/ipc/ws" }`. `sse` and `ws` are present only when mounted. |
| Call | `POST {base}/call/todos.add`, body = the input as JSON, or empty | `200` with the result as JSON, or `204` for no result. A failure is `4xx`/`5xx` with `{ "error": {…} }`. |
| Stream | the same `POST`, for a member that is a stream | `200`, `application/x-ndjson`, one frame per line: `{"t":"item","v":…}` then `{"t":"end"}` or `{"t":"err","e":{…}}`. Closing the request cancels it. |
| Events | `GET {base}/events?client=<id>` | `200`, `text/event-stream`. Every message is `data: <frame>`: one `hello` (with `client` and `services`, so a page that has only this route still knows which events exist), then `event` frames. |
| Pipe | `GET {base}/ws?client=<id>`, WebSocket upgrade | The frame protocol above. |
| A file | `GET {base}/r/<token>/<name>`, `Range` allowed | `200` or `206` with the bytes. The URL came from a call's result; the token is the only guard. |

Request headers on calls and streams:

| Header | Meaning |
|---|---|
| `x-sweetipc-client: <id>` | The same id the page uses on `/events`. This is how a call over HTTP and an event stream over SSE are known to be one client, so an event sent "to the caller" arrives. |
| `x-sweetipc-frame: <name>` | The relayed iframe that asked, as `f` above. |

Status codes: `400` by default; `401` `UNAUTHENTICATED`, `403` `FORBIDDEN`,
`404` `UNSUPPORTED` and `NOT_FOUND`, `409` `CONFLICT`, `500` `INTERNAL`. A
client reads only "ok or not" from the status and takes the code from the
body, so the table is for humans with `curl`.

```bash
curl -X POST localhost:3000/ipc/call/todos.add -d '{"text":"milk"}'
# {"id":1,"text":"milk"}
curl -N localhost:3000/ipc/events?client=me
# data: {"t":"hello","ipc":1,"client":{"id":"me","transport":"http"},"services":{"todos":{…}}}
# data: {"t":"event","e":"todos.changed","p":{"kind":"added","item":{"id":2,"text":"eggs"}}}
```

## Rules

1. **The page speaks first.** A pipe starts with the page's `hello`. A
   backend never sends before it.
2. **A second `hello` on the same pipe is a new document** (the page
   reloaded). The backend cancels everything the old document started and
   never delivers its answers: the new document's ids start over.
3. **`id` belongs to the page**: a number or string, unique among its
   unfinished operations on that pipe.
4. **One ending each.** A `call` gets exactly one `ok` or `err`. A `stream`
   gets `item`s and then exactly one `end` or `err`. After `cancel` the
   backend may still send the ending; the page ignores frames for ids it no
   longer tracks.
5. **Order exists only inside one pipe.** Over HTTP + SSE an event can arrive
   before the reply of the call that caused it, or after.
6. **Events are thrown, not delivered.** No acknowledgement, no replay, no
   queue for a client that is not connected. State that must not be missed is
   a call the page makes when it is told something changed.
7. **A drop fails what was in flight.** When a pipe closes the backend aborts
   that client's operations, and the page fails its unfinished ones with
   `DISCONNECTED`. A call that was sent is never sent again by the library:
   it may or may not have run.
8. **Unknown is ignored.** An unknown `t`, or an unknown field, is skipped.
   An unknown operation is `err` with `UNSUPPORTED`.
9. **Version.** `ipc: 1`. A backend that cannot speak the page's version
   answers `hello` with `error: { code: "VERSION" }` and the page stops.

## Error codes the library itself produces

| Code | When |
|---|---|
| `UNSUPPORTED` | The backend does not serve the operation, or the transport cannot carry its kind. Raised before sending when the page already knows. |
| `BAD_INPUT` | A declared input schema rejected the input. `data` holds the issues. |
| `UNAUTHENTICATED` | The backend's `context()` hook refused the client. |
| `CANCELLED` | The caller's `signal` aborted. |
| `TIMEOUT` | The caller's `timeout` passed. |
| `DISCONNECTED` | The transport failed before the answer arrived. |
| `INTERNAL` | A handler threw something that was not an `IpcError`. |

Every other code is the application's.

## What is deliberately not here

| Missing | Why it is fine |
|---|---|
| Flow control (credit, windows, high-water marks) | Tauri's and Electron's IPC have none. A carrier uses what it has: the HTTP stream is pulled by the socket, the Bun WebSocket carrier waits for `drain` before taking the next item. On a webview bridge a stream that outruns the page queues in memory, as a Tauri `Channel` does. |
| Binary frames | Bytes go by URL, where `Range`, streaming and `<video>` already work. |
| Subscribe and unsubscribe frames | Every connected client gets every event it is allowed; the page drops what nobody listens to. A feed that takes parameters is a stream. |
| Backend-to-page calls | Neither Tauri nor Electron has them. See [decisions.md](decisions.md#no-backend-to-page-calls). |
| Heartbeats, size limits, rate limits | The carrier's own (WebSocket ping, a server's body limit). The SSE route sends a `: ping` comment every 15 s so proxies keep it open. |
| Sessions, tokens, tenants | `auth` in `hello`, or request headers, handed to one hook. See [backend.md](backend.md#who-is-calling). |
