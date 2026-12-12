# Decisions: what is in, what is out, and why

This page is the argument: the test that set the scope, where each idea came
from, each fork with the road not taken, and where the result is weak.

## The test

Two sentences from the brief decide almost everything:

> If neither Electron nor Tauri 2 support it with their IPC, then I'd
> consider it not in scope.

> I need you to make it work with XHR JSON and only that, and if it means
> there's capabilities which aren't available, that's fine.

So: **take what Tauri's and Electron's IPC do, drop what neither does, and
add the one thing they lack: the same contract over plain HTTP, an event
stream and a WebSocket, with a way for the page to ask what it has.**

| Capability | Tauri 2 | Electron | Here |
|---|---|---|---|
| Page asks, host answers | commands, `invoke` | `invoke`, `handle` | `call` |
| Host tells pages | `emit`, `emit_to` | `webContents.send` | `signal` |
| Ordered answers to one request | `Channel<T>` | by hand, or a `MessagePort` | `stream` |
| Page tells host, no answer | `emit` from the page | `ipcRenderer.send` | a `call` nobody awaits |
| Host asks a page and awaits the answer | no | no | **no** |
| Two-way channel | no | `MessagePort` | no: a stream down, calls up |
| Binary payloads | raw bodies | structured clone | no: a URL |
| Which window asked | inject the window | `event.sender` | `ctx.client.window` |
| Large local files | asset protocol | `protocol.handle` | `ctx.fileUrl` |
| One instance, forwarded argv | a plugin | `requestSingleInstanceLock` | the shell's job, surfaced as `Shell` |
| The same code over HTTP, SSE, WS | no | no | **yes** |

## Where each idea came from

Three proposals were written for this exercise, by three models. This one
takes from all three and from the guides that came before them.

| From | Kept here |
|---|---|
| **The astra proposals** | Three operations chosen by lifetime: a call, a signal, a stream. A signal whose first value is the current state, so listening again is the resync. A stream that goes only as fast as its reader. A transport defined by the operations it can do, so plain HTTP is a complete transport and an old REST API can be wrapped. Asking about a specific member instead of "is it bidirectional". Telling "never sent" from "sent, outcome unknown". Launches kept until the page accepts them. A dialog that resolves when its window is destroyed. Writing down the sentence the types cannot say. Never resending a write. A proof in a real browser with real iframes. |
| **The neon proposals** | Signals with a key, fanned out by `emit(key, value)`. One hook on listen that both authorizes and supplies the first value. One event stream per page with a `POST` to listen, in place of one stream per subscription. Streams over HTTP as a line-by-line response, and a window of credit on a pipe. File references that carry a URL. Single instance over a named pipe or Unix socket in plain Bun. One backend for all windows. |
| **The first fable proposal** | The server decides the transport: the page makes one manifest request and takes the best. A member counts as available only when the transport that would carry it says its end serves it. A second `hello` on a pipe meaning "new document". An iframe relay that re-issues through the parent's own client, so the backend and the wire never hear of iframes. Serving part of a service. One `context()` hook for identity. Types as the contract, with any Standard Schema optional. A loopback file server on day one. |
| **The earlier consensus guides** | `ipc.use(service)` per feature. `service.on.<signal>(key, listener)` returning a subscription with `ready`, `closed` and `unsubscribe`. One named input object. Errors as `{ code, message, data }`. One bootstrap file. The real backend in memory for tests. |
| **sweetview as it is today** | Three frames (call, reply, event) grown to twelve. `emit` with an optional target. The UI thread, the worker and the ring unchanged. |

New in this version:

- **`on` keeps itself connected.** After a drop it listens again, and a
  signal that starts with the current state repairs the page with no code in
  the feature.
- **The type system keeps the two lifetimes apart.** A stream cannot be
  listened to with `on`, and a signal cannot be a generator.
- **Proof in real desktop windows**, with the C++ library as shipped.

## The forks, each with the road not taken

### Three kinds, chosen by lifetime

`call`, `signal`, `stream`. The question that picks one is what happens when
the page leaves: nothing more to wait for, it goes on, or it stops.

- *Why:* they are what both frameworks have, each has an obvious shape in
  TypeScript (a Promise, a listener, `for await`) and an obvious carrier on
  the web (a `POST`, an event stream, a streamed response).
- *Not taken:* **folding streams into signals**, for one kind fewer. It
  reads well until a connection drops. `on` reconnects, which is right for a
  signal and wrong for a run: it would start an export or a model's answer
  again. With the kinds apart, the contract says the lifetime and the wrong
  combination does not compile.
- *Not taken:* upload streams, two-way channels and backend-to-page calls as
  further kinds. Each has a recipe below.

### Signals are keyed and listened to on the wire

`profiles.on.changed({ profileId }, listener)`. The backend knows who listens
with which key and sends only to them.

- *Why:* it is the shape of the guide described as closest to the Qt
  patterns; it removes "an emit reaches every connected client" as a hazard
  on a multi-user server; and it is what makes a first value possible.
- *Cost:* listening and stopping are frames, and the event stream needs a
  `POST` to listen.
- *Not taken:* broadcast every event to every client and filter in the page
  (sweetview today). Simpler wire; wrong default the moment a backend has
  more than one user.

### `on` stays connected; a stream is one run

- *Why:* following state and running through something finite want opposite
  things from a dropped connection. Giving each kind one answer takes the
  reconnect code out of feature code.
- *Not taken:* leaving both to the app. Every feature then writes its own
  loop, and the snapshot-first signal's whole benefit goes unused by default.

### The server decides the transport

The page asks `GET /ipc` once; the answer says what is mounted.

- *Why:* moving a deployment from HTTP to a WebSocket is one flag on the
  server and no change in the page. The frontend never names a transport.
- *Cost:* one request at startup, and none inside a desktop shell.
- *Not taken:* a per-operation routing plan written in the page and mirrored
  on the server. No startup request and finer control, at the price of the
  page knowing its deployment. A list of transports (`[oldApi, sse(url)]`)
  covers the mixed cases when they are wanted.

### One event stream per page; a stream over HTTP is its own response

- *Why, for signals:* a browser allows about six HTTP/1.1 connections per
  origin. One event stream per subscription runs out on the first busy
  screen; one per page does not, and a page's iframes share it.
- *Why, for streams:* a response body needs no correlation, stops when the
  request closes, is paced by the socket, and works on a server that has no
  event stream at all.
- *Cost:* each stream that is open over HTTP holds a connection while it
  runs. Many long streams at once want the WebSocket.

### One window per stream, and no other flow control

On a pipe a stream may run 64 items ahead of its reader; `pull` tops it up.

- *Why:* a `for await` loop awaits inside its body, so the reader is slower
  than the producer by construction, and something has to give. The choices
  are an unbounded queue, an error, or holding the producer back. Holding it
  back is one frame and a counter, and the generator simply is not asked for
  more.
- *What stays out:* everything else the earlier rounds built here. No byte
  budgets, no credit per connection, no caps on concurrent operations, no
  slow-consumer disconnects. Signals are not paced: they are not produced on
  demand, so there is nothing to hold back.
- *Not taken:* no pacing at all, as in Tauri's `Channel`. Fine for a callback;
  not for a loop.

### A call made while offline fails; it does not wait

`OFFLINE` when it never left the page, `DISCONNECTED` when it did.

- *Why:* a queue hides an outage and fires stale writes later. Failing at
  once, with a code that says "nothing was sent", lets the UI retry freely
  and honestly.
- *Not taken:* queue calls until the connection returns.

### No backend-to-page calls

The earlier guides had `host.handle.beforeClose(async () => …)`: the backend
asks a page a question and awaits the answer.

- *Why not:* neither framework has it, and it is the feature that drags in
  the hard questions: which page answers when there are several, what if it
  reloads halfway, how long to wait, was the answer delivered. The earlier
  rounds' reviews found a shape of it that could not be encoded, and a
  missing tenant boundary in choosing who is asked.
- *What replaces it,* in order of preference:
  1. **The page says ahead of time what it wants.** `shell.guardClose({ guard })`,
     then the shell sends `closeRequested` and the page answers with
     `closeWindow({ force })`.
  2. **A call that stays open.** `await shell.dialog({ route })`.
  3. **A signal plus a call**, when the backend really must ask:
     `emitTo(ctx.client).question({ id, … })`, answered by `answer({ id, … })`.
     Ten lines of ordinary code, and the app owns the timeout.

### No binary frames and no two-way channel

- *Why not:* a webview bridge is text, so binary there is base64 anyway;
  every case that needs real bytes is better served by a URL; and Tauri has
  no two-way channel.
- *What is there instead:* `ctx.fileUrl` with `Range`; a terminal is a stream
  down and calls up.
- *When to add one:* a measured need, not an anticipated one.

### The contract is types; a schema is optional

- *Why:* frontend and backend ship together, and it adds no dependency and no
  build step.
- *Cost:* nothing checks what a page sends unless a schema is given, and a
  non-TypeScript backend can drift.
- *Not taken:* schemas required on every member, checked on both ends. Right
  for a public API with independent clients.

### Iframes go through their parent

- *Why:* it needs nothing from any host, so it is identical in a browser,
  sweetview, Electron and Tauri, and it ran in two of those.
- *Cost:* the parent has to call `ipc.relay(iframe)` before the iframe loads.
- *Not taken:* stamping a frame id on the wire so the backend tracks iframes
  itself. It gives the backend a per-iframe client, and makes every host and
  the wire iframe-aware. Here the frame name still reaches
  `ctx.client.frame`, an emit can still target one frame, and a stream's
  pacing still holds through the relay.

### One client, one backend

- *Why:* "the shell locally, my API in the cloud" is two `createIpc` calls
  and no routing rules, and a write can never be replayed against the wrong
  one.

### Auth is one hook

- *Why:* the IPC cannot know what a user is. It can hand the hook the same
  record whether it arrived as headers or in `hello`.
- *Not included:* sessions, sign-out, revocation, tenants.

### Big files start as a loopback server

- *Why:* it is two lines of Bun, it ran in a real window, and it needs no
  C++.
- *Not taken yet:* serving ranges from the native asset handler. Cleaner, no
  port, and it can replace the server later without a page noticing.

## What the earlier rounds built that this leaves out

The last consensus specification before this exercise was about 700 KB, for a
problem whose working answer in this repository (`src/ipc`, `src/ipc-ws`,
`src/page.ts`, `src/worker.ts`) is about 20 KB of code. Its reviews kept
finding real defects, and almost every one lived in a feature below.

| Earlier design | What the reviews argued about | Here |
|---|---|---|
| Every feature identical on every transport; an HTTP fallback ruled out | Each feature specified four times; plain HTTP could not exist | Levels, and `ipc.has()`. |
| Byte streams with credit windows, high-water marks and concurrency caps | Slot accounting, orphaned tasks, a denial-of-service lever | Bytes by URL. One item window per stream and nothing else. |
| Backend-to-page calls with three aggregation modes | A shape that could not be encoded; who is asked when a user has two tenants | None. |
| Dialog results kept in a host-side store, with the window closed only after its last reply was delivered | A per-frame delivery signal that no transport has: the one blocker all three reviewers shared | A call that resolves when the window is destroyed. |
| Sessions in the protocol: principals, tenants, revocation | Revocation racing publication; tenant boundaries | One hook. |
| An iframe sandbox with grants and a navigation handshake | Retry races; an unbounded downlink | A relay and an allow-list. |
| A media router with signed, expiring URLs | Scheme-handler backpressure; the missing signer | A token URL. |
| A portable schema subset, Rust macros, an exporter, golden vectors | Macro contracts; Cargo features; number parity | Types; an optional schema. |
| A Rust track specified to the same depth | Never signed off | The wire is one page. |

## Where this is weak

Stated plainly so nobody finds them later as a surprise.

| Weak spot | What it means in practice |
|---|---|
| Signals are not paced | An `emit` in a tight loop to a page that cannot keep up grows a queue. Emit state, not a firehose; a firehose for one reader is a stream. |
| `DISCONNECTED` is ambiguous | The call may have run. The page looks at the state first. There is no idempotency key in the library. |
| Nothing is replayed | By design. Anything that must arrive is state: a first value, or a call. |
| A stream is not resumed | After a drop it is over. Work that must survive a drop is a job: a call to start it, a signal for its status. |
| One backend process | `emit` fans out inside one process. Two server processes need a shared bus, which is not here. |
| Keys must be small plain JSON | They are compared as text. |
| Types can drift from a non-TypeScript backend | One JSON fixture per member, or generate the types from Rust. |
| Only Windows was run | The real-window proof ran on WebView2. macOS should behave the same and has not been tried. |
| The relay has to be attached before the iframe loads | An iframe that asks before its parent listens falls through to its own connection. |
| Streams over HTTP hold a connection each | A browser allows about six per origin on HTTP/1.1. Mount the WebSocket for an app that keeps several streams open. |

## What would bring a dropped thing back

| Dropped | Bring it back when |
|---|---|
| A two-way channel | Per-message calls upstream are measurably too slow. |
| Binary frames | Many small binary messages, where a URL each is absurd. |
| Pacing for signals | A real signal overruns a real page and cannot be made a stream or coarser. |
| Replay of missed values | A feature needs every value and cannot be state plus a first value. |
| A schema subset shared with Rust | Independently released Rust and TypeScript clients become most of the work. |
| A frame id on the wire | A third-party iframe must not depend on its parent page. |
| A per-operation routing plan | One page has to split one service across transports that the server cannot choose. |
