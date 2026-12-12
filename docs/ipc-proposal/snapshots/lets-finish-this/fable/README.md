# One IPC for the web app and the desktop app

**Recommendation.** Write the frontend against three shapes and nothing else:
a *call* (a Promise), an *event* (a Qt-style signal) and a *stream* (many
answers to one caller). Declare them once, per service, as plain TypeScript.
Let each deployment carry whichever of the three it can, and let the page ask
`ipc.has(...)` before it relies on one. Plain HTTP JSON carries calls. Add SSE
and events arrive. A WebSocket, or a desktop window, carries all three.

The scope is what Tauri's and Electron's IPC do, minus what neither does,
plus that one thing they lack. Nothing else is in it.

`sweetipc` is a working name taken from comments already in `src/ipc-ws`.

## The whole thing on one screen

```ts
// shared/todos.ts — the contract. Types only: no schema library, no code generation.
export const Todos = service("todos", {
  list:    call<void, Todo[]>(),
  add:     call<{ text: string }, Todo>(),
  changed: event<TodoChange>(),                                   // a signal: the backend tells every page
  export:  stream<{ format: "csv" | "json" }, { pct: number }>(), // many answers, to the caller only
});
```

```ts
// src/ipc.ts — the only file in the frontend that knows how the backend is reached
export const ipc = createIpc({ url: "/ipc" });

// any feature
const todos = ipc.use(Todos);

await todos.add({ text: "milk" });
todos.on.changed((change) => apply(change));
for await (const p of todos.export({ format: "csv" }, { signal })) bar.value = p.pct;

if (ipc.has(Todos.changed)) liveUpdates(); else pollEveryFiveSeconds();   // the capability question
```

```ts
// backend/todos.ts — written once, knows nothing about how it is reached
export const todos = implement(Todos, ({ emit }) => ({
  list: () => store.all(),
  add({ text }, ctx) {                         // ctx.client.window says which window asked
    const item = store.add(text);
    emit.changed({ kind: "added", item });     // every connected page, on every transport
    return item;
  },
  async *export({ format }, ctx) { for await (const pct of run(format, ctx.signal)) yield { pct }; },
}));

export const backend = createBackend([todos]);
```

```ts
// …and the same backend behind whatever the deployment is
Bun.serve({ fetch: (req, s) => web.fetch(req, s), websocket: web.websocket }); // web = backend.web()
hostBackend(backend);                                                          // a sweetview desktop app, no port
backend.attach(pipe, { transport: "electron", window: id });                   // anything with a two-way channel
```

The frontend file does not change between those three lines. That is the
point of the whole exercise.

## What the page gets, by deployment

| The backend offers | `call` | `stream` | `event` | The page uses |
|---|---|---|---|---|
| HTTP JSON only | yes | yes | no | `POST /ipc/call/todos.add` |
| SSE only | no | no | yes | `GET /ipc/events` |
| HTTP + SSE | yes | yes | yes | both |
| WebSocket | yes | yes | yes | one socket |
| A desktop window (sweetview, Electron, Tauri) | yes | yes | yes | the shell's bridge, plus the shell's own services |
| An old REST API you wrap by hand | what you map | no | no | your existing endpoints, unchanged |

The page never picks. It asks `GET /ipc`, the server says what it has
mounted, and the client takes the best. Inside a desktop shell the bridge is
already there and nothing is asked.

## How it is built

```text
 feature code   todos.add({text})      todos.on.changed(cb)      for await (… of todos.export())
                └──────────────────────── ipc.use(Todos) ─────────────────────────┘
 services       typed contract  ·  ipc.has(member)  ·  IpcError { code, message, data }

 operations     call                    event                     stream

 carried by     ┌ no pipe (plain web) ─────────────────────────────────────────────┐
                │ HTTP POST → JSON      SSE                       POST → NDJSON     │
                ├ a pipe: ordered text, both ways ─────────────────────────────────┤
                │ ten JSON frames over: WebSocket · webview bridge · Electron IPC · │
                │ Tauri channel · iframe MessagePort · Qt WebChannel · memory       │
                └───────────────────────────────────────────────────────────────────┘
```

A new host is one small adapter: give the library `send(text)` and
`onMessage(cb)`. The lower layers are public, so a tool can call by name
(`ipc.call("todos.add", input)`) and an adapter can speak frames directly.

## Where each requirement is answered

| You asked for | Answer | Where |
|---|---|---|
| Frontend code with no `fetch` and no socket in it | One bootstrap file, three shapes | [frontend.md](frontend.md) |
| Works with HTTP JSON and only that | Calls and streams; `ipc.has(event)` is false | [wire.md](wire.md#the-same-operations-over-http), sketch row 1 |
| SSE, WebSocket, any combination | Each carries what it can; a list composes them | [frontend.md](frontend.md#6-capabilities-build-the-feature-for-the-deployment-it-lands-in), sketch rows 2 to 5 |
| A capabilities API | `ipc.has(Todos.changed)`, `ipc.caps` | [frontend.md](frontend.md#6-capabilities-build-the-feature-for-the-deployment-it-lands-in) |
| Services with RPC methods and Qt-like signals | `service`, `call`, `event`, `stream` | [backend.md](backend.md#1-the-contract) |
| A lower layer, and using the channels directly | `Pipe`, the frames, calls by name | [wire.md](wire.md), [frontend.md](frontend.md#14-by-name-for-tools) |
| Must work on Bun with your own C++ webview bindings | `webview_bind`, `webview_eval`, `webview_init`: **no change to the C++ library** | [hosts.md](hosts.md#bun--the-c-webview-sweetview) |
| N windows on one backend, each with iframes | One client per window; iframes go through their page | [hosts.md](hosts.md#an-iframe), sketch rows 6 and 7 |
| The backend knows which window asked and how many exist | `ctx.client.window`, `backend.clients` | [desktop.md](desktop.md#which-window-is-asking-and-how-many-are-there) |
| Gigantic files to the frontend | A URL with `Range`, never a message | [backend.md](backend.md#big-files-a-url-not-a-message), [hosts.md](hosts.md#big-files-on-the-desktop) |
| Multiple windows, single instance, argv handed over, tray, tabs | All of it is calls and events on a `Shell` service | [desktop.md](desktop.md) |
| Adapters for Electron and Tauri 2 | About thirty lines each | [hosts.md](hosts.md#electron) |
| Maybe Rust with wry, maybe Qt | The same pipe; the wire is one page | [hosts.md](hosts.md#rust--wry), [backend.md](backend.md#a-backend-that-is-not-typescript) |
| Not over-engineered, not better than Tauri and Electron | The scope test and everything it removed | [decisions.md](decisions.md) |

## It runs

[sketch.ts](sketch.ts) is the design as one file with no dependencies: the
library in about 800 lines, then one frontend function run unchanged against
nine ways of reaching one backend, over real sockets on a loopback port.

```bash
bun docs/ipc-proposal/snapshots/lets-finish-this/fable/sketch.ts
```

| Row | Transport | call / stream / event | Events seen | Sent to the caller only | Early exit cancelled the stream | Backend saw |
|---|---|---|---|---|---|---|
| 1 | plain HTTP | yes / yes / no | 0 | 0 | yes | `http` |
| 2 | SSE only | no / no / yes | 1 | 0 | | `http` |
| 3 | HTTP + SSE | yes / yes / yes | 2 | 1 | yes | `http` |
| 4 | WebSocket | yes / yes / yes | 2 | 1 | yes | `ws` |
| 5 | HTTP calls, WebSocket events | yes / yes / yes | 2 | 1 | yes | `http` |
| 6 | a native window | yes / yes / yes | 2 | 1 | yes | `native`, window `main` |
| 7 | an iframe in that window | yes / yes / yes | 2 | 1 | yes | `native`, window `main`, frame `sidebar` |
| 8 | an existing REST API | yes / no / no | 0 | 0 | | |
| 9 | that API, plus SSE | yes / no / yes | 1 | 0 | | `http`, for the SSE half |

"Events seen" counts the page's own write and one made by another window
during the run. Row 3 is the one worth a second look: a call over HTTP and an
event stream over SSE are recognised as the same client, so an event sent
"to the caller" arrives. Wherever a call reached the backend (rows 1 and 3
to 7) its custom error code crossed intact, and in every row
`shell.pickFile`, which no backend in the demo serves, failed with
`UNSUPPORTED` before anything was sent.

The sketch type-checks under this repository's strict settings, and wrong
uses (a wrong input type, a wrong payload type, a missing handler) fail to
compile.

What the sketch leaves out, all described in the pages: the reconnect loop,
`createIpc({ url })`'s detection of a shell or a parent frame, the DOM half
of the iframe relay, `auth` and `context`, input schemas, and `ctx.fileUrl`.
Row 6 uses an in-memory pipe where the real shell has `webview_bind` and
`webview_eval`; no webview was opened.

## What is deliberately not in it

Each of these was in the earlier rounds or is commonly asked for. Each is
out, with its reason and what would bring it back, in
[decisions.md](decisions.md).

- Backend-to-page calls. Neither Tauri nor Electron has them.
- Binary frames and flow-control windows. Bytes go by URL.
- Sessions, tenants, roles, revocation. One hook maps headers to `ctx`.
- Subscriptions with topics, acknowledgements, replay. Events are signals; a
  feed with parameters is a stream.
- A sandbox for iframes. A relay with an allow-list.
- A schema language, code generation, Rust macros. Types, and an optional
  schema from whatever library you like.
- A two-way channel kind. A stream down and calls up.
- Framework hooks. A Promise, a listener and an async iterable fit every
  framework as they are.

## Building it, in order

Each step is usable by itself, and the test of each is the next port.

1. **The core**: contract, client, backend, the pipe protocol, the in-memory
   transport, tests. This is the sketch with a reconnect loop and timeouts.
2. **The web carriers**: `backend.web()` on Bun and the page's discovery of
   it. Move one existing web app's `fetch` and WebSocket code behind it.
3. **The sweetview host**: the bridge per window, `hostBackend` in the
   worker, window ids. Open that same app as a desktop window. *The frontend
   diff for this step should be empty.* If it is not, the boundary is wrong
   and that is the thing to fix.
4. **Desktop extras** as apps need them: the `Shell` service, file URLs, the
   iframe relay.
5. **Electron and Tauri adapters** when an app needs one.
6. **A Rust backend** when an app needs one.

## Pages

| Page | For |
|---|---|
| [frontend.md](frontend.md) | Writing a page. Rules, the three shapes, capabilities, live state, iframes, tests. |
| [backend.md](backend.md) | Writing a backend. Contract, handlers, events, mounting, who is calling, big files. |
| [wire.md](wire.md) | The protocol in full: ten frames, five routes, nine rules. |
| [hosts.md](hosts.md) | What carries it where: sweetview in detail, web, Electron, Tauri, wry, Qt, iframes. Ends with what was not verified. |
| [desktop.md](desktop.md) | Windows, launches, tray, close guards, files, as calls and events. |
| [decisions.md](decisions.md) | The scope test, what the earlier rounds built that this drops, each choice with its alternative, where this is weak. |
| [sketch.ts](sketch.ts) | The runnable version. |

## Choices you may want to overturn

| Choice | Why | The alternative |
|---|---|---|
| The name `sweetipc`, the global `__sweetipc__`, the header `x-sweetipc-client` | A working name; the code already uses it informally | Any name. It appears in one global, two headers and the package. |
| `todos.on.changed(cb)` for events | It is what the earlier guides used and you said was close to your Qt patterns | `todos.changed.connect(cb)`, the Qt spelling. |
| Events go to every connected client unless `{ to }` narrows them | A signal, and what sweetview does today | Subscriptions with topics on the wire. |
| The contract is types, with a schema optional per member | Frontend and backend ship together | Schemas required everywhere. |
| A WebSocket is preferred when the server offers one | One connection, and no six-per-origin limit | Prefer HTTP + SSE; it is one flag on the mount. |
| Big files on the desktop start as a loopback server with token URLs | No C++ work on day one | A native file-backed asset, no port. The page cannot tell the difference. |
| Iframes relay through their parent page | Identical on every host | Bridges injected into each frame natively. |
