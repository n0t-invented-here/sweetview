# Decisions: what is in, what is out, and why

This page is the argument. It says what test decided the scope, what the
earlier rounds built that this drops, and for each choice the alternative
that stays open.

## The test

Two sentences from the brief decide almost everything:

> If neither Electron nor Tauri 2 support it with their IPC, then I'd
> consider it not in scope.

> I need you to make it work with XHR JSON and only that, and if it means
> there's capabilities which aren't available, that's fine.

So: **take what Tauri's and Electron's IPC do, drop what neither does, and add
exactly one thing they lack: the same contract over plain HTTP, SSE and
WebSocket, with a way for the page to ask what it has.**

What the two frameworks' IPC actually offers:

| Capability | Tauri 2 | Electron | Here |
|---|---|---|---|
| Page asks, host answers | commands, `invoke` | `ipcRenderer.invoke`, `ipcMain.handle` | `call` |
| Host tells pages | `emit`, `emit_to` | `webContents.send` | `event` |
| Ordered answers to one request | `Channel<T>` | by hand over `send`, or a `MessagePort` | `stream` |
| Page tells host, no answer | `emit` from the page | `ipcRenderer.send` | a `call` nobody awaits |
| Host asks a page and awaits the answer | no | no | **no** |
| Two-way channel | no, `Channel` is one-way | `MessagePort` | no: a stream down, calls up |
| Binary payloads | raw request and response bodies | structured clone | no: a URL |
| Which window asked | inject the `WebviewWindow` | `event.sender` | `ctx.client.window` |
| Large local files | asset protocol | `protocol.handle` | `ctx.fileUrl` |
| One instance, forwarded argv | a plugin | `requestSingleInstanceLock` | the shell's job, surfaced as `Shell` |
| The same code over HTTP, SSE, WS | no | no | **yes** |

## What the earlier rounds built that this drops

The last consensus (`docs/ipc-proposal/snapshots/bun-cpp-webview`) is
internally consistent, and it is about 700 KB of specification for a problem
whose working answer in this repository (`src/ipc`, `src/ipc-ws`,
`src/page.ts`, `src/worker.ts`) is about 20 KB of code. The review rounds kept
finding real defects, and almost every one of them lived in something below.
Remove the feature and the defect has nowhere to be.

| Earlier design | What the reviews fought over | Here |
|---|---|---|
| **Strict transport invariance**: every feature identical on every transport; an HTTP fallback explicitly ruled out | Each feature had to be specified four times and plain HTTP could not exist | Levels. A transport carries what it can, and the page asks `ipc.has()`. |
| **Byte streams with credit**: a 1 MiB window, minimum chunk charge, high-water marks, a 16 MiB slow-consumer cap, 128/16/256 concurrency caps | Slot accounting, orphaned tasks, a cross-tenant denial-of-service lever, liveness inside Axum's `select!` | No bytes on the wire. A URL, where `Range` and streaming already exist. No caps. |
| **Reverse calls** (backend calls a page) with `single`, `stack` and `all` modes | The round-11 blocker all three reviewers shared: `afterReply` needed a per-frame delivery signal no transport has. Also a `unit` + `all` shape that could not be encoded | None. Neither Tauri nor Electron has them. [Below](#no-backend-to-page-calls). |
| **Sessions in the protocol**: principals, tenants, roles, `reauthenticate`, `signOut`, a revocation fence | Revocation racing publication, tenant boundaries on targeting, account-switch semantics for every queued call | One `context()` hook that turns headers into `ctx` fields. |
| **Iframe sandbox proxy**: opaque origins, grants, plugin pools, a navigation handshake | Round 11: the `iframe-hello` retry race, load ping and pong, an unbounded downlink | A relay through the parent with an optional `only` list. |
| **Media router**: an isolated media origin, signed expiring URLs, a second scheme handler | The `WKURLSchemeTask` backpressure probe; the signer that never reached the code minting URLs | An unguessable token URL. A loopback server on day one. |
| **A portable schema subset**: a Zod walker, `t.*` helpers, Rust macros, a TypeScript exporter, golden vectors | Macro contracts, Cargo features that did not resolve, codec parity between serde and JavaScript numbers | Types only. A schema is optional and is any Standard Schema. Rust matches by name. |
| **Deep links, boot-ready, app-state bridges** inside the client | Acknowledgement boundaries, replay, cold-start buffering | A `Shell` call that drains an inbox, and an event that says "look". |
| **Dialog results** kept by a host-side store | Result retention, lost wake-ups, `CONFLICT` on a second waiter | A call that resolves when the dialog closes. |
| **A Rust track** specified to the same depth | Never signed off | The wire is one page. A Rust backend is that page. |

## What is kept, and from where

From the earlier consensus guides:

- `ipc.use(service)` per feature; no app-wide contract object.
- One bootstrap file; feature code imports no transport.
- A shell that injects its transport before page code, with a URL as the
  fallback outside a shell.
- One named input object per call.
- Errors as `{ code, message, data }` with typed handling by code.
- `has(service member)` as the capability question.
- A parent-side proxy for iframes, so the backend never sees them.
- The real backend in memory for tests.

From the astra-6-3 exercise (`docs/ipc-proposal/snapshots/astra-6-3`):

- **The transport boundary is the operation, not the frame.** A transport
  that can only do calls is a complete transport. This is what lets plain
  HTTP and a hand-wrapped REST API fit at all.
- Ask about a specific operation, not "is it bidirectional".
- A feed whose first item is the current state, so that starting it again is
  the resync.
- Never resend a write automatically.
- "Keep the server you have" as a first-class starting point.

From sweetview as it is today: three frames (call, reply, event), `emit` with
an optional target, a transport as a small object with `call` and `onEvent`,
and the UI thread, worker and ring exactly as they are.

## The choices, each with its alternative

### Three kinds, not four or five

`call`, `event`, `stream`.

- *Why:* they are the three things both frameworks have, and each has an
  obvious shape in TypeScript (a Promise, a listener, an async iterable) and
  an obvious carrier on the web (a `POST`, SSE, a streamed response).
- *Alternative:* fold events into streams (`changed` becomes a stream with no
  input). One kind fewer, but every signal then needs a generator per
  subscriber on the backend, in place of `emit.changed(x)` from anywhere.

### Capabilities are decided by what the server mounts

The page asks `GET /ipc`; the answer lists the services and whether SSE and a
WebSocket exist. `ipc.has(Member)` combines that with what the chosen
transport can carry.

- *Why:* the frontend never names a transport, so moving a deployment from
  HTTP to WebSocket is a one-line change on the server and none in the page.
- *Alternative:* a routing table in the page that binds each operation to a
  transport (astra's `rest.bind(...)`, `sse.bind(...)`). More flexible, more
  wiring. The transport list (`[http(url), ws(url)]`, first that can carry a
  kind carries it) covers the mixed cases without it.

### Events are broadcast; there are no subscriptions on the wire

Every connected client receives every event its mount allows. The page drops
what nobody listens to. The backend narrows with `{ to }`.

- *Why:* it is what a Qt signal is, it is what sweetview does today, and it
  removes subscribe, unsubscribe, acknowledgement and replay-after-reconnect
  from the protocol. A feed with parameters is a `stream`.
- *Cost:* on a busy multi-user server the default reaches everyone. That is
  the one default here that a public deployment has to think about.
- *Alternative:* subscribe frames with topics, as the earlier consensus had.
  Worth adding only when event fan-out shows up in a profile.

### A stream over HTTP is the response body

`POST …/call/todos.export` answers with NDJSON.

- *Why:* no client id to correlate, cancel is closing the request, the socket
  provides the backpressure, and it works on a server with no SSE.
- *Cost:* each open stream holds a connection, which matters on HTTP/1.1 for
  streams that stay open a long time.
- *Alternative:* send stream items over the SSE connection, tagged by id.
  One connection, at the price of a cancel route and correlation.

### No backend-to-page calls

The earlier guides had `host.handle.beforeClose(async () => …)`: the backend
asks a page a question and awaits the answer.

- *Why not:* neither framework has it, and it is the feature that drags in
  the hard problems: which page answers when there are several, what happens
  when the page reloads halfway, how long to wait, how to know the answer was
  delivered. The round-11 blocker was exactly this.
- *What replaces it,* in order of preference:
  1. **The page tells the backend its state ahead of time.**
     `shell.setCloseGuard({ message })`, then the shell does the asking.
  2. **A call that stays open.** `await shell.dialog({ route })`.
  3. **An event plus a call**, when the backend really must ask:
     `emit.question({ id, … })`, and the page answers with
     `answer({ id, … })`. Ordinary code, ten lines, and the app decides the
     timeout.

### No two-way channel kind

- *Why not:* Tauri has none, and "a stream down plus calls up" does the same
  job: a terminal is `term.output({ id })` as a stream and
  `term.write({ id, data })` as calls.
- *When to add it:* a feature that sends upstream so often that one call per
  message is measurably too slow on a pipe.

### No binary on the wire

- *Why not:* a webview bridge is text, so binary there is base64 anyway;
  every case that needs real bytes (media, big files, range reads, downloads)
  is better served by a URL; and it keeps every frame readable in a log.
- *When to add it:* a measured need for many small binary messages, where a
  URL per message is silly. Then one binary frame on WebSocket and structured
  clone on Electron, behind the same `stream`.

### The contract is types; a schema is optional

- *Why:* frontend and backend usually ship together, so a compile-time
  contract is enough, and it adds no dependency and no build step.
- *Cost:* nothing checks what a page actually sends unless a schema is given,
  and a Rust backend can drift from the TypeScript types.
- *Alternative:* make schemas mandatory (astra) or define a portable subset
  (the earlier consensus). Both are right for a public API with independent
  clients, which this is not.

### Iframes go through their parent

- *Why:* it needs nothing from any host, so it is identical in a browser,
  sweetview, Electron and Tauri, and three iframes in a window cost no extra
  connections.
- *Cost:* the parent page must call `ipc.relay(iframe)`, and an event
  addressed to a window reaches all of its frames.
- *Alternative:* inject the bridge into every frame natively. Possible since
  the bindings are yours, different on every engine, and not needed.

### One client, one backend

- *Why:* "the shell locally, my API in the cloud" is two `createIpc` calls
  and no routing rules.
- *Alternative:* one client that routes services to different backends.

### Auth is one hook

- *Why:* the IPC cannot know what a user is. It can hand the hook the same
  record whether it arrived as headers or in `hello`.
- *Not included:* sessions, sign-out, revocation, tenants. An app that needs
  them owns them.

### A loopback file server on day one

- *Why:* it is forty lines of Bun, it gives `Range` and streaming at once,
  and it needs no C++.
- *Alternative:* serve file ranges from the native asset handler. Cleaner,
  no port, and it can replace the server later without the page noticing,
  because the page only ever sees a URL.

## Where this is weak

Stated plainly so nobody finds them later as a surprise.

| Weak spot | What it means in practice |
|---|---|
| Broadcast by default | A multi-user server must scope its `emit`s. |
| No flow control on a webview bridge | A stream that produces faster than the page consumes grows a queue, as a Tauri channel does. Throttle in the handler. |
| `DISCONNECTED` is ambiguous | The call may have run. The page reads state again. There is no idempotency key in the library. |
| Events are lost while disconnected | By design. Anything that must arrive is state the page asks for. |
| Six connections per origin on HTTP/1.1 | SSE and long HTTP streams compete for them across tabs. Mount the WebSocket. |
| Types can drift from a non-TypeScript backend | One JSON fixture per member, or generate the types from Rust. |
| Frame-level targeting does not exist | `{ to }` selects windows; frames inside one all hear it. |
| A client id is not a credential | It only ties a page's HTTP calls to its event stream. A server with users addresses them by what `context()` returned. |
| One bridge per window means one client per document | `createIpc()` returns the existing client inside a shell. Two independent connections from one page to the same shell do not exist. |

## What would bring a dropped thing back

| Dropped | Bring it back when |
|---|---|
| Two-way channel | Per-message calls upstream are measurably too slow. |
| Binary frames | Many small binary messages, where a URL each is absurd. |
| Subscriptions with topics | Event fan-out shows up in a profile. |
| Replay of missed events | A feature truly needs every event, and cannot be state plus "look". |
| Flow-control credit | A real stream overruns a real page and throttling in the handler is not enough. |
| A schema subset shared with Rust | Independently released Rust and TypeScript clients become most of the work. |
| Native per-frame bridges | A third-party iframe must not depend on its parent page. |
