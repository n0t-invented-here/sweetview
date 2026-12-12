# Backend authoring guide

For a person or an agent writing the backend of an app: the contract, the
handlers, and how the same handlers are put behind HTTP, a WebSocket and a
desktop window.

`sweetipc` is a working name. Snippets marked *sketch* run today in
[sketch.ts](sketch.ts).

## The rules, first

1. **A handler knows nothing about how it was reached.** No request objects,
   no sockets, no window handles. It gets an input and a `ctx`.
2. **The contract is the only thing shared with the page.** One file, no
   imports from the backend.
3. **State lives in the backend; an event only says it changed.** Never make
   correctness depend on a page having received an event.
4. **Bytes are a URL, not a message.**
5. **Throw `IpcError` with your own code** for anything the page should react
   to. Anything else that is thrown reaches the page as `INTERNAL`.

## 1. The contract

*(sketch)*

```ts
// shared/todos.ts — imported by the page and by the backend
import { call, event, service, stream } from "sweetipc";

export type Todo = { id: string; text: string; done: boolean };
export type TodoChange = { kind: "added" | "updated"; item: Todo } | { kind: "removed"; id: string };

export const Todos = service("todos", {
  list:    call<void, Todo[]>(),
  add:     call<{ text: string }, Todo>(),
  remove:  call<{ id: string }>(),
  changed: event<TodoChange>(),
  export:  stream<{ format: "csv" | "json" }, { pct: number }>(),
});
```

| Kind | Direction | Use it for |
|---|---|---|
| `call<In, Out>()` | page asks, backend answers once | Almost everything. |
| `event<Payload>()` | backend tells every page | "Something changed." A Qt signal. |
| `stream<In, Item>()` | page asks, backend answers many times, to that page only | Progress, a log tail, model tokens, following one document. |

- The types cost nothing at run time: `call<In, Out>()` is a marker object.
  There is no code generation and no schema library.
- An input is one object, or `void`. A value is anything JSON can carry.
- A member cannot be named `on` (the page side uses `todos.on.changed`).
- Services are independent. An app has as many as it has features; a package
  can ship its own.

### Checking inputs at run time (optional)

Types do not check what a page actually sends. Where the backend faces a
network, give a member a schema instead of type parameters and the backend
validates the input before the handler runs, failing with `BAD_INPUT`:

```ts
import { z } from "zod";

const AddInput = z.object({ text: z.string().min(1).max(500) });

export const Todos = service("todos", {
  add: call(AddInput, Todo), // types are inferred from the schemas
  // …
});
```

Any library that implements [Standard Schema](https://standardschema.dev)
works (Zod, Valibot, ArkType); the core depends on none of them. A desktop
app whose page ships inside the same executable can skip this entirely.

## 2. Handlers

*(sketch)*

```ts
// backend/todos.ts
import { implement, IpcError } from "sweetipc/server";
import { Todos, type Todo } from "../shared/todos";

export const todos = implement(Todos, ({ emit }) => {
  const items = new Map<string, Todo>();

  return {
    list: () => [...items.values()],

    add({ text }, ctx) {
      if (!text.trim()) throw new IpcError("EMPTY_TEXT", "a todo needs text", { field: "text" });
      const item = { id: crypto.randomUUID(), text, done: false };
      items.set(item.id, item);
      emit.changed({ kind: "added", item });          // every connected page, on every transport
      return item;
    },

    remove({ id }) {
      if (!items.delete(id)) throw new IpcError("NOT_FOUND", `no todo ${id}`);
      emit.changed({ kind: "removed", id });
    },

    async *export({ format }, ctx) {
      const job = startExport(items, format);
      try {
        for await (const pct of job.progress(ctx.signal)) yield { pct };
      } finally {
        job.dispose();                                // runs when the page leaves the loop, aborts, or disconnects
      }
    },
  };
});
```

- `implement` requires every call and stream of the contract; forgetting one
  is a compile error.
- A stream is an async generator. It ends when the generator returns. When
  the page stops listening, the generator is closed and its `finally` runs.
- Handlers may be sync or async.

`ctx`:

| Field | What it is |
|---|---|
| `ctx.client.id` | Stable for the life of one page load. |
| `ctx.client.transport` | `"http"`, `"ws"`, `"native"`, `"electron"`, `"tauri"`, `"memory"`. For logs, not for branching. |
| `ctx.client.window` | The shell's id for the window that asked. Set in a desktop shell. |
| `ctx.client.frame` | The name of the iframe that asked, when a page relays for one. |
| `ctx.signal` | Aborts when the page cancels, times out or goes away. Pass it to anything slow. |
| `ctx.request` | The HTTP request, when there is one. An escape hatch. |
| your own fields | Whatever your `context()` hook returned ([who is calling](#who-is-calling)). |

## 3. Events

```ts
emit.changed(change);                                        // everyone
emit.changed(change, { to: ctx.client.id });                 // the page that asked
emit.changed(change, { to: (c) => c.window === "inspector" }); // one window
emit.changed(change, { to: (c) => c.id !== ctx.client.id });   // everyone else
```

From outside a handler (a tray click, a file watcher, a second launch of the
app), use the backend:

```ts
backend.emit(Todos.changed, change);
backend.clients; // every client that has a live push channel: [{ id, transport, window? }, …]
```

- "Everyone" means every client that is connected with a way to push to it:
  each WebSocket, each SSE stream, each desktop window. A page on plain HTTP
  is never in that list.
- `{ to: ctx.client.id }` works over HTTP + SSE as well: the page sends the
  same id on its calls and on its event stream.
- On a server with many users, an unscoped `emit` reaches all of them. Scope
  it with `to`, or use a stream, which only ever answers its caller. The
  predicate also gets what your `context()` hook returned for that
  connection: `{ to: (client, ctx) => ctx.user.id === ownerId }`.
- A client id is a handle for matching a page's calls to its event stream,
  not a credential. It is a full random UUID, so it cannot be guessed, but a
  server with users addresses people by `ctx.user`, as above.

## 4. Put it behind something

One backend, any number of mounts at once.

```ts
// backend/index.ts
import { createBackend } from "sweetipc/server";
import { todos } from "./todos";

export const backend = createBackend([todos], {
  onConnect: (client) => console.log("joined", client),
  onDisconnect: (client) => releaseEverythingHeldFor(client.id),
});
```

### A web server (Bun)

*(sketch)*

```ts
const web = backend.web({ base: "/ipc" });        // manifest, calls, streams, SSE and WebSocket

Bun.serve({
  port: 3000,
  fetch: (req, server) => (web.match(req) ? web.fetch(req, server) : serveThePage(req)),
  websocket: web.websocket,
});
```

What is mounted decides what pages get. The page asks `GET /ipc` and takes
the best on offer, so **this is the only place the choice is made**:

| Mount | Pages get |
|---|---|
| `backend.web()` | A WebSocket for everything. |
| `backend.web({ ws: false })` | HTTP calls and streams, SSE events. |
| `backend.web({ ws: false, sse: false })` | HTTP calls and streams. No events. |

Other options: `only: [Todos]` limits a mount to some services or members
(a desktop app that also serves a web UI on the LAN keeps `Shell` off it);
`origins: ["https://app.example.com"]` allows other origins (the default is
the page's own origin only, as sweetview's `wsHost` does today).

`web.fetch` takes and returns the standard `Request` and `Response`, so the
HTTP and SSE routes run unchanged on Node, Deno and anything with a
fetch-style handler. Only the `websocket` object is shaped for Bun.

### A desktop window (sweetview)

```ts
// worker.ts — the same backend, no port
import { hostBackend } from "@n1h/sweetview/worker";
import { backend } from "./backend";

hostBackend(backend);
```

Each window becomes one client with `ctx.client.window` set.
[hosts.md](hosts.md#bun--the-c-webview-sweetview) says what this does
underneath.

### Electron, Tauri, anything with a two-way channel

```ts
backend.attach(pipe, { transport: "electron", window: String(win.id) });
```

A pipe is `{ send(text), onMessage(cb), onClose?(cb) }`. Every host that can
move text both ways is this one call; [hosts.md](hosts.md) has each of them.

### Tests

```ts
const ipc = createIpc({ transport: memory(backend) });
expect(await ipc.use(Todos).add({ text: "milk" })).toMatchObject({ text: "milk" });
```

## Who is calling

The whole auth story is one hook. It runs once per connection on a pipe and
once per request over HTTP, and what it returns is merged into `ctx`.

```ts
export const backend = createBackend([todos], {
  async context({ auth, request, client }) {
    const user = await verify(auth.authorization ?? cookie(request, "session"));
    if (!user) throw new IpcError("UNAUTHENTICATED");
    return { user };
  },
});
```

- `auth` is what the page's `auth()` returned: request headers over HTTP and
  SSE, the `hello` frame on a pipe. It reads the same either way.
- A desktop window has no `auth` and no `request`; return whatever "the local
  user" means, or leave the hook out.
- `ctx.user` is then available in every handler. Type it once:
  `declare module "sweetipc/server" { interface Ctx { user: User } }`.
- Deciding what a user may do is the handler's job (`if (item.owner !== ctx.user.id) throw new IpcError("FORBIDDEN")`).
  There are no sessions, tenants, roles or revocation in this library.

## Big files: a URL, not a message

The page never receives a gigabyte through the IPC. A handler returns a URL,
and the page hands it to `<video>`, `<img>`, `fetch` or a download link, where
`Range` requests, streaming and seeking already work.

```ts
// contract
open: call<{ id: string }, { url: string; size: number; type: string }>(),

// handler
async open({ id }, ctx) {
  const file = await library.find(id);
  return { url: ctx.fileUrl(file.path, { type: file.mime }), size: file.size, type: file.mime };
},
```

```tsx
// page
const { url } = await clips.open({ id });
return <video src={url} controls />;
```

- `ctx.fileUrl(path, options?)` registers that one file under an unguessable
  token and returns a URL that the calling page can load. It serves `Range`.
- On a web mount the URL is `{base}/r/<token>/<name>`, same origin as the API.
- In a desktop shell it is served by the shell
  ([hosts.md](hosts.md#big-files-on-the-desktop)).
- A URL lives until the backend process exits or `backend.revoke(url)`.
  Never store one; store the id and ask again.
- Bytes that are not a file: `ctx.dataUrl(() => new Response(bytes, { headers }))`.
- The other direction (page to backend) is rare on the desktop, where a
  picker or a drop gives the backend a path to read. On the web it is an
  ordinary upload: `fetch(uploadUrl, { method: "PUT", body: file })` to a
  route your server already knows how to write.

## Serving only part of a service

A host implements what it has. Pages find out with `ipc.has(...)`. *(sketch)*

```ts
export const shell = implement.partial(Shell, () => ({
  windows: () => listWindows(),
  // no pickFile on this host: ipc.has(Shell.pickFile) is false in the page
  launched: true, // an event is served only when listed
}));
```

A web deployment leaves `Shell` out of `createBackend` altogether.

## A backend that is not TypeScript

Nothing above is needed to implement the wire. A Rust backend serves the same
names with plain serde structs:

```rust
#[derive(Deserialize)] struct AddTodo { text: String }
#[derive(Serialize)]   struct Todo { id: String, text: String, done: bool }

let ipc = sweetipc::Backend::new()
    .call("todos.list", |_ctx, _: ()| async move { Ok(store.all()) })
    .call("todos.add", |ctx, input: AddTodo| async move {
        let todo = store.add(input.text)?;
        ctx.emit("todos.changed", &Change::Added { item: todo.clone() });
        Ok(todo)
    })
    .stream("todos.export", |ctx, input: ExportReq, out| async move {
        for pct in export(input.format, ctx.cancelled()) { out.send(&Progress { pct }).await?; }
        Ok(())
    });
```

That crate does not exist; the point is its size. It is the ten frames and
five routes of [wire.md](wire.md), which is small enough to write by hand.
Keep the TypeScript contract and the Rust structs in step with one shared
JSON fixture per member (a request, a response, one failure), or generate the
TypeScript types from the Rust ones with an existing tool such as `ts-rs` or
`specta`. Do not write a generator.

## Checklist for an agent adding a feature

1. Add members to the contract: `call` unless it truly is "tell everyone"
   (`event`) or "many answers to one caller" (`stream`).
2. Write the handler. Pass `ctx.signal` to anything slow. Give a stream a
   `finally`.
3. After a write, `emit` the change. Scope it with `to` when not everyone may
   see it.
4. Throw `IpcError("YOUR_CODE", message, data)` for outcomes the page should
   handle.
5. Return a URL for anything bigger than a message.
6. Test through `memory(backend)`, not by calling the handler directly, so
   the test covers what the page will actually get.
