# Frontend authoring guide

For a person or an agent writing a page. Read this and the contract of the
service you are using; nothing else is needed.

`sweetipc` is a working name. Snippets marked *sketch* run today in
[sketch.ts](sketch.ts); the rest describe the same API with the browser parts
added.

## The rules, first

1. **One file knows how the backend is reached**: `src/ipc.ts`. No other file
   imports a transport, opens a socket, calls `fetch` on the backend or looks
   at `window.__anything`.
2. **Feature code uses three shapes**: a method that returns a `Promise`, a
   method that returns an `AsyncIterable`, and `.on.<event>(listener)` that
   returns an unsubscribe function.
3. **Before using something a deployment may lack, ask `ipc.has(...)`** and
   decide what the feature does without it. Never ask which transport is in
   use.
4. **Inputs are one object** (`{ id, text }`), never positional arguments.
   That keeps a Rust handler a plain struct.
5. **A call that was sent is never retried for you.** After `DISCONNECTED`
   the write may have happened: read the state again before trying again.

## 1. Bootstrap: `src/ipc.ts`

```ts
import { createIpc } from "sweetipc";

export const ipc = createIpc({ url: "/ipc" });
```

`createIpc` takes the first of these that applies:

| # | Where the page is running | What it uses | Calls | Streams | Events |
|---|---|---|---|---|---|
| 1 | You passed `transport` | that | whatever it has | | |
| 2 | Inside a desktop shell (sweetview, Electron, Tauri): the shell put a pipe at `window.__sweetipc__` before your code ran | that pipe | yes | yes | yes |
| 3 | Inside an `<iframe>` whose parent page answers ([iframes](#9-iframes)) | the parent | what the parent has | | |
| 4 | A browser, and `url` was given: it asks `GET /ipc` what the server offers | a WebSocket when offered | yes | yes | yes |
| | | otherwise HTTP, plus SSE when offered | yes | yes | with SSE |
| 5 | None of the above | nothing: `ipc.ready` rejects | | | |

A desktop-only app leaves `url` out and fails in a plain browser instead of
guessing.

- **One client per document inside a shell or an iframe.** Calling
  `createIpc()` again there returns the client that already exists, so a
  second caller can never cut off the first and a hot module reload keeps
  its connection. Clients made from a `url` or a `transport` are independent.
- **In development** the page is served by Vite and the backend by Bun: proxy
  `/ipc` to the Bun server with WebSocket upgrades on (`ws: true`). A
  sweetview window pointed at the dev server still gets the shell's bridge.

Wait for the answer once, before the first render:

```ts
// main.ts
import { ipc } from "./ipc";

await ipc.ready; // the transport is chosen and the backend has said what it serves
render();
```

Calls made before `ready` simply wait for it. `ipc.has()` answers `false`
until then, which is why the first render waits.

## 2. Bind a service where you use it

The contract is a small value shared with the backend
([backend.md](backend.md#1-the-contract)):

```ts
// shared/todos.ts
export const Todos = service("todos", {
  list:    call<void, Todo[]>(),
  add:     call<{ text: string }, Todo>(),
  remove:  call<{ id: string }>(),
  changed: event<TodoChange>(),
  export:  stream<{ format: "csv" | "json" }, { pct: number }>(),
});
```

```ts
// src/features/todos/ipc.ts
import { Todos } from "../../../shared/todos";
import { ipc } from "../../ipc";

export const todos = ipc.use(Todos);
```

`ipc.use` is synchronous and cheap; call it per feature, per package, per
plugin. There is no app-wide contract object. A reusable UI package takes the
client as an argument: `export const bind = (ipc: Ipc) => ipc.use(Todos)`.

## 3. Calls

```ts
const all = await todos.list();
const item = await todos.add({ text: "milk" });
await todos.remove({ id: item.id }, { signal, timeout: 5_000 });
```

- `signal` cancels: the promise rejects with `CANCELLED` at once and the
  backend's `ctx.signal` aborts. A write that already committed stays
  committed.
- `timeout` is milliseconds; it rejects with `TIMEOUT`.
- There is no separate fire-and-forget: `void todos.remove({ id })`.
- A call may stay pending as long as it needs to. `await shell.dialog({ route })`
  resolves when the user closes the dialog. Over HTTP keep long calls rare:
  proxies cut idle requests.

## 4. Events

An event is a Qt signal: the backend emits, every page that listens hears it.

```ts
const off = todos.on.changed((change) => apply(change));
// later
off();
```

- Listening is local and free; it never fails. Where the deployment has no
  events the listener is simply never called. Ask `ipc.has(Todos.changed)`
  when the feature needs to know.
- An event is not a delivery. A page that was not connected when it was
  emitted never sees it, and nothing replays it. So an event should mean
  "look again", or carry a change you can afford to miss.

## 5. Streams

A stream is a call that answers many times, to you only: progress, a log
tail, tokens from a model, "follow this document".

```ts
for await (const p of todos.export({ format: "csv" }, { signal })) {
  bar.value = p.pct;
}
```

- Leaving the loop (`break`, `return`, a thrown error) or aborting `signal`
  stops the backend's generator and runs its `finally`.
- The stream ends when the backend's generator ends. A failure is thrown from
  the loop as an `IpcError`.
- A connection drop throws `DISCONNECTED`. Nothing restarts the stream for
  you ([live state](#7-live-state-without-a-sync-engine) shows the five lines
  that do).

## 6. Capabilities: build the feature for the deployment it lands in

```ts
ipc.has(Todos.changed)   // served by this backend AND this transport can carry events
ipc.has(Shell.pickFile)  // this host has a native file picker
ipc.has(Shell)           // any of it
ipc.caps                 // { calls, streams, events, transport: "http+sse" }  — for a debug panel
```

`has` is the only question feature code asks. It is `true` when a transport
that can carry that kind of member is connected and says its end serves it.

```ts
// Live where possible, a poll where not. Written once, next to the feature.
export function onTodosChanged(refresh: () => void, signal: AbortSignal) {
  if (ipc.has(Todos.changed)) {
    signal.addEventListener("abort", todos.on.changed(refresh));
  } else {
    const timer = setInterval(refresh, 5_000);
    signal.addEventListener("abort", () => clearInterval(timer));
  }
}
```

```ts
// Native where the host has it, the browser's own where not.
// Read has() before any await, so the browser still counts the click as a user gesture.
async function openFile() {
  if (ipc.has(Shell.pickFile)) {
    const picked = await shell.pickFile({ filters: [".md"] });
    return picked && readByPath(picked.path);
  }
  return readFromInput(await pickWithHtmlInput(".md"));
}
```

What each kind of deployment gives you:

| Deployment | `call` | `stream` | `event` | Typical use |
|---|---|---|---|---|
| HTTP JSON only | yes | yes | no | Poll or refresh by hand. |
| SSE only | no | no | yes | A read-only display. |
| HTTP + SSE | yes | yes | yes | A server that cannot do WebSocket. |
| WebSocket | yes | yes | yes | The normal web deployment. |
| Desktop shell | yes | yes | yes | The same, plus the shell's own services. |
| Your old REST API, wrapped by hand | the ones you mapped | no | no | The first step of a migration ([section 11](#11-an-existing-api-that-is-not-changing)). |

## 7. Live state without a sync engine

Two idioms cover almost everything. Pick per feature.

**Event, then ask again.** The simplest, and it works at every level of the
table above: the event only says "changed", the page calls `list()` again.

```ts
async function refresh() { render(await todos.list()); }
await refresh();
onTodosChanged(refresh, signal); // section 6: an event where there is one, a poll where not
```

**A stream whose first item is the whole state.** For state that is large or
changes many times a second. The backend sends everything once, then changes.
Because the first item is always complete, starting the stream again is the
resync, and this helper is the whole reconnect story:

```ts
/** Runs `open()` again after a drop. Stops for good on abort or on a real error. */
export async function follow<T>(open: () => AsyncIterable<T>, onItem: (item: T) => void, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      for await (const item of open()) onItem(item);
      return; // the backend ended it
    } catch (e) {
      if (!isIpcError(e, "DISCONNECTED")) throw e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
}

void follow(() => docs.watch({ id }, { signal }), applyToEditor, signal);
```

## 8. Errors and connection state

```ts
try {
  await todos.add({ text });
} catch (e) {
  if (isIpcError(e, "EMPTY_TEXT")) return showInline(e.message);   // the backend's own code, with e.data
  if (isIpcError(e, "DISCONNECTED")) return showOfflineBanner();   // it may or may not have run
  throw e;
}
```

The library's own codes are `UNSUPPORTED`, `BAD_INPUT`, `UNAUTHENTICATED`,
`CANCELLED`, `TIMEOUT`, `DISCONNECTED` and `INTERNAL`
([wire.md](wire.md#error-codes-the-library-itself-produces)). Everything else
is whatever the backend threw: `new IpcError("EMPTY_TEXT", "a todo needs text", { field: "text" })`.

```ts
ipc.state                       // "connecting" | "open" | "reconnecting" | "closed"
const off = ipc.onState((s) => banner.hidden = s === "open");
```

| Transport | What `state` does |
|---|---|
| WebSocket, SSE | Drops go to `reconnecting`; the client retries with backoff forever and returns to `open`. Calls made meanwhile wait (bound them with `timeout`). Calls and streams that were in flight fail with `DISCONNECTED`. Listeners stay attached. |
| HTTP only | `open` once the manifest arrived. Each call stands alone; a failed request is that call's `DISCONNECTED`. |
| Desktop shell | `open` for the life of the page. |

After a reconnect, events emitted during the gap are gone. A page that cares
refreshes when `state` returns to `open`.

## 9. Iframes

An iframe is a client like any other, reached through the page that embeds
it. That works the same in a browser, in sweetview, in Electron and in Tauri,
because it needs nothing from the host.

```ts
// The embedding page
const stop = ipc.relay(iframeElement, { name: "sidebar", only: [Todos] });
```

```ts
// The page inside the iframe: the same bootstrap as any page
export const ipc = createIpc({ url: "/ipc" });
```

- The child's calls, streams and events go through the parent's connection,
  so three iframes in a window cost no extra sockets.
- `name` reaches the backend as `ctx.client.frame`, next to the parent's
  `ctx.client.window`.
- `only` limits what the child can reach, by service or by member. Leave it
  out for your own iframes; pass it for someone else's. That is the whole
  sandbox.
- When the iframe reloads, it says hello again and the parent drops
  everything the old document had started.
- A parent that never calls `relay` leaves the child to step 4 of the
  [bootstrap table](#1-bootstrap-srcipcts): its own connection to `url`.

Underneath: the child posts a `MessagePort` to `window.parent`; the parent
accepts it only from that iframe's `contentWindow` and speaks the
[frame protocol](wire.md#frames-on-a-pipe) on it.

## 10. More than one backend

A client is one backend. A desktop app that also talks to a cloud server
makes two:

```ts
export const local = createIpc();                                              // the shell: windows, tray, files
export const cloud = createIpc({ transport: () => discover("https://api.example.com/ipc") });

export const shell = local.use(Shell);
export const todos = cloud.use(Todos);
```

Passing `transport` skips the shell detection, so `cloud` goes to the network
even inside a desktop window.

## 11. An existing API that is not changing

A transport is an object with whichever of `call`, `stream` and events it
has. Wrapping a REST API you already have is one of those, written by hand,
and it is the first step of moving an old app over: the server stays as it
is. *(sketch, row 8)*

```ts
const legacy: Transport = {
  label: "legacy-rest",
  connect: async () => ({ services: { todos: { list: "call", add: "call" } } }),
  async call(id, input) {
    if (id === "todos.list") return (await (await fetch("/api/todos")).json()).todos;
    if (id === "todos.add") return postJson("/api/todos", { title: (input as { text: string }).text });
    throw new IpcError("UNSUPPORTED", id);
  },
  close() {},
};

export const ipc = createIpc({ transport: [legacy, sse("/api")] }); // calls from one, events from the other
```

A list of transports composes by one rule: **the first one that can carry a
kind carries it.** `[http(url), ws(wsUrl)]` sends calls and streams over HTTP
and takes events from the socket. *(sketch, rows 5 and 9)*

## 12. Auth, briefly

```ts
export const ipc = createIpc({ url: "/ipc", auth: () => ({ authorization: `Bearer ${token()}` }) });
```

`auth()` runs for every HTTP request and at every (re)connect. Over HTTP and
SSE its entries are request headers; on a WebSocket, where a browser cannot
set headers, they ride in the `hello` frame. Cookies travel by themselves.
The backend sees both the same way ([backend.md](backend.md#who-is-calling)).
After signing in or out, call `ipc.reconnect()`.

## 13. Tests

```ts
import { createIpc, memory } from "sweetipc";
import { backend } from "../backend";

const ipc = createIpc({ transport: memory(backend) });                     // the real backend, no sockets
const offline = createIpc({ transport: memory(backend, { events: false }) }); // the page as plain HTTP would see it
```

The second line is how a degrade path gets a test: the same backend with a
capability switched off.

## 14. By name, for tools

```ts
await ipc.call("todos.add", { text: "milk" });
for await (const item of ipc.stream("todos.export", { format: "csv" })) { … }
const off = ipc.on("todos.changed", (payload) => { … });
```

The same three operations without types: a command palette, a devtools
panel, an adapter. `ipc.use(Todos)` is a typed wrapper around exactly these.

## Checklist for an agent adding a feature

1. Find or add the members in the shared contract. Smallest kind that works:
   `call` first, `event` for "something changed", `stream` only for many
   answers to one caller.
2. `ipc.use(Service)` in the feature's own file.
3. For each member a deployment may lack, write the `ipc.has(...)` branch and
   say what the feature does without it.
4. Unsubscribe and abort on unmount: keep the `off` functions and the
   `AbortController`.
5. Handle the backend's own error codes by `code`, and `DISCONNECTED` as
   "unknown outcome".
6. Test once against `memory(backend)` and once with the capability switched
   off.
