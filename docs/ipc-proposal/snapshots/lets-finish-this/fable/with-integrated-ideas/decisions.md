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
| Host tells pages | `emit`, `emit_to` | `webContents.send` | `signal`, fed by `emit` |
| Ordered answers to one request | `Channel<T>` | by hand, or a `MessagePort` | `signal`, fed by a generator |
| Page tells host, no answer | `emit` from the page | `ipcRenderer.send` | a `call` nobody awaits |
| Host asks a page and awaits the answer | no | no | **no** |
| Two-way channel | no | `MessagePort` | no: a signal down, calls up |
| Binary payloads | raw bodies | structured clone | no: a URL |
| Which window asked | inject the window | `event.sender` | `ctx.client.window` |
| Large local files | asset protocol | `protocol.handle` | `ctx.fileUrl` |
| One instance, forwarded argv | a plugin | `requestSingleInstanceLock` | the shell's job, surfaced as `Shell` |
| The same code over HTTP, SSE, WS | no | no | **yes** |

## Where each idea came from

Three proposals were written for this exercise, by three models, without
seeing each other. This one takes from all three and from the guides that
came before them.

| From | Kept here |
|---|---|
| **The astra proposal** | Two primitives, not more. A signal whose first value is the current state, so re-subscribing is the resync. A transport is defined by the operations it can do, so plain HTTP is a complete transport and an old REST API can be wrapped. Asking about a specific member instead of "is it bidirectional". Telling "never sent" from "sent, outcome unknown". Launches kept until the page accepts them. A dialog that resolves when its window is destroyed. Writing down the sentence the types cannot say. Never resending a write. A proof in a real browser with real iframes. |
| **The neon proposal** | Signals with a key, fanned out by `emit(key, value)`. One hook on subscribe that both authorizes and supplies the first value. Both a Qt-style listener and an async iterable over the same signal. One event stream per page with a `POST` to subscribe, in place of one stream per subscription. Subscribing again by itself after a reconnect. File references that carry a URL. Single instance over a named pipe or Unix socket in plain Bun. One backend for all windows. |
| **The first fable proposal** | The server decides the transport: the page asks one manifest request and takes the best. A member counts as available only when the transport that would carry it says its end serves it. Feeding a signal from an async generator. A second `hello` on a pipe meaning "new document". An iframe relay that re-issues through the parent's own client, so the backend and the wire never hear of iframes. Serving part of a service. One `context()` hook for identity. Types as the contract, with any Standard Schema optional. A loopback file server on day one. |
| **The earlier consensus guides** | `ipc.use(service)` per feature. `service.on.<signal>(key, listener)` returning a subscription with `ready`, `closed` and `unsubscribe`. One named input object. Errors as `{ code, message, data }`. One bootstrap file. The real backend in memory for tests. |
| **sweetview as it is today** | Three frames (call, reply, event) grown to ten. `emit` with an optional target. The UI thread, the worker and the ring unchanged. |

New in this version:

- **`on` and `watch` mean different lifetimes.** `on` stays subscribed across
  drops; `watch` is one run that throws when it is cut.
- **One signal kind, three ways to feed it** (emit alone, a first value, a
  generator), where the first fable proposal had two kinds (event and
  stream).
- **Proof in real desktop windows**, with the C++ library as shipped.

## The forks, each with the road not taken

### Two kinds: `call` and `signal`

- *Why:* they are what both frameworks have, each has an obvious shape in
  TypeScript and an obvious carrier on the web, and every feature in the
  brief is one or the other.
- *Not taken:* a third kind for request-scoped streams (the first fable
  proposal). It is a signal fed by a generator, so it does not need its own
  name on the wire or in the page.
- *Not taken:* upload streams, two-way channels and backend-to-page calls as
  kinds (neon). Each has a recipe below.

### Signals are keyed and subscribed on the wire

`profiles.on.changed({ profileId }, listener)`. The backend knows who follows
which key and sends only to them.

- *Why:* it is the shape of the guide described as closest to the Qt
  patterns; it removes "an emit reaches every connected client" as a hazard
  on a multi-user server; and it is what makes a first value possible.
- *Cost:* subscribe and cancel are frames, and the event stream needs a
  `POST` to subscribe.
- *Not taken:* broadcast every event to every client and filter in the page
  (the first fable proposal, and sweetview today). Simpler wire; wrong
  default the moment a backend has more than one user.

### `on` stays subscribed; `watch` is one run

- *Why:* following state and running through something finite want opposite
  things from a dropped connection. Giving each form one meaning removes the
  reconnect code from feature code: `on` plus a first value is a live view
  that repairs itself.
- *Not taken:* one form with a `resubscribe` option.

### The server decides the transport

The page asks `GET /ipc` once; the answer says what is mounted.

- *Why:* moving a deployment from HTTP to a WebSocket is one flag on the
  server and no change in the page. The frontend never names a transport.
- *Cost:* one request at startup, and none inside a desktop shell.
- *Not taken:* a per-operation routing plan written in the page and mirrored
  on the server (astra). No startup request and finer control, at the price
  of the page knowing its deployment. A list of transports
  (`[oldApi, sse(url)]`) covers the mixed cases when they are wanted.

### One event stream per page

- *Why:* a browser allows about six HTTP/1.1 connections per origin. A stream
  per subscription runs out on the first busy screen; a stream per page does
  not, and a page's iframes share it.
- *Not taken:* one stream per subscription (astra's default). Stateless and
  `curl`-friendly, and still available as a hand-written transport for an old
  endpoint that works that way.

### A call made while offline fails; it does not wait

`OFFLINE` when it never left the page, `DISCONNECTED` when it did.

- *Why:* a queue hides an outage and fires stale writes later. Failing at
  once, with a code that says "nothing was sent", lets the UI retry freely
  and honestly.
- *Not taken:* queue calls until the connection returns (the earlier
  consensus).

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

### No binary frames, no flow-control windows, no two-way channel

- *Why not:* a webview bridge is text, so binary there is base64 anyway;
  every case that needs real bytes is better served by a URL; and neither
  framework's IPC has flow control.
- *What is there instead:* `ctx.fileUrl` with `Range`; the HTTP stream and a
  WebSocket bring their own backpressure; a `watch` loop that falls behind
  ends with `OVERFLOW`; a terminal is a signal down and calls up.
- *When to add one:* a measured need, not an anticipated one.

### The contract is types; a schema is optional

- *Why:* frontend and backend ship together, and it adds no dependency and no
  build step.
- *Cost:* nothing checks what a page sends unless a schema is given, and a
  non-TypeScript backend can drift.
- *Not taken:* schemas required on every member, checked on both ends
  (astra). Right for a public API with independent clients.

### Iframes go through their parent

- *Why:* it needs nothing from any host, so it is identical in a browser,
  sweetview, Electron and Tauri, and it ran in two of those.
- *Cost:* the parent has to call `ipc.relay(iframe)` before the iframe loads.
- *Not taken:* stamping a frame id on the wire so the backend tracks iframes
  itself (neon). It gives the backend a per-iframe client, and makes every
  host and the wire iframe-aware. Here the frame name still reaches
  `ctx.client.frame` and an emit can still target one frame.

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
| Byte streams with credit windows, high-water marks and concurrency caps | Slot accounting, orphaned tasks, a denial-of-service lever | A URL. No caps. |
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
| No flow control on a webview bridge | A generator that outruns the page grows a queue, as a Tauri channel does. Throttle in the handler. |
| `DISCONNECTED` is ambiguous | The call may have run. The page looks at the state first. There is no idempotency key in the library. |
| Nothing is replayed | By design. Anything that must arrive is state: a first value, or a call. |
| A signal that carries changes, not state, cannot repair itself | Text deltas and log lines need `watch` and a restart, or their own sequence numbers. |
| One backend process | `emit` fans out inside one process. Two server processes need a shared bus, which is not here. |
| Keys must be small plain JSON | They are compared as text. |
| Types can drift from a non-TypeScript backend | One JSON fixture per member, or generate the types from Rust. |
| Only Windows was run | The real-window proof ran on WebView2. macOS should behave the same and has not been tried. |
| The relay has to be attached before the iframe loads | An iframe that asks before its parent listens falls through to its own connection. |

## What would bring a dropped thing back

| Dropped | Bring it back when |
|---|---|
| A two-way channel | Per-message calls upstream are measurably too slow. |
| Binary frames | Many small binary messages, where a URL each is absurd. |
| Flow-control credit | A real feed overruns a real page and throttling in the handler is not enough. |
| Replay of missed values | A feature needs every value and cannot be state plus a first value. |
| A schema subset shared with Rust | Independently released Rust and TypeScript clients become most of the work. |
| A frame id on the wire | A third-party iframe must not depend on its parent page. |
| A per-operation routing plan | One page has to split one service across transports that the server cannot choose. |
