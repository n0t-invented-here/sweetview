# Backend authoring guide

For a person or an agent writing the backend of an app: the contract, the
handlers, and how the same handlers go behind HTTP, a WebSocket and a desktop
window.

`@n1h/ipc` is a working name. Every snippet here is the API of
[proof/ipc.ts](proof/ipc.ts), which runs; where something is described but
not in that file, it says so.

## The rules, first

1. **A handler knows nothing about how it was reached.** No request objects,
   no sockets, no window handles. It gets an input and a `ctx`.
2. **The contract is the only thing shared with the page.** One file, no
   imports from the backend.
3. **State lives in the backend.** A signal tells pages about it; a page that
   was not listening must still be able to ask.
4. **A signal that reports state starts with the state.** Give it a `first`.
5. **Bytes are a URL, not a message.**
6. **Throw `IpcError` with your own code** for anything the page should react
   to. Anything else that is thrown reaches the page as `INTERNAL`.

## 1. The contract

```ts
// shared/profiles.ts: imported by the page and by the backend
import { call, defineService, signal } from "@n1h/ipc";

export type Profile = { profileId: string; rev: number; enabled: string[] };
type Key = { profileId: string };
type Edit = { profileId: string; modId: string; enabled: boolean; ifRev: number };

export const Profiles = defineService("profiles", {
  /** The current committed profile. */
  get:        call<Key, Profile>(),
  /** Writes only if `ifRev` is still the current revision. Otherwise: CONFLICT, and nothing changed. */
  setEnabled: call<Edit, Profile>(),
  /** The current profile first, then every newer one. Revisions only go up. */
  changed:    signal<Key, Profile>(),
});
```

| Kind | What it is | Use it for |
|---|---|---|
| `call<In, Out>()` | The page asks, the backend answers once. | Almost everything. |
| `signal<Key, Value>()` | The backend tells the pages that subscribed with that key. `signal<void, Value>()` has no key. | State that changes, things that happen, progress of a job. |

- The types cost nothing at run time: `call<In, Out>()` is a marker object.
  No code generation, no schema library, no build step.
- An input and a key are one object, or `void`. A value is anything JSON can
  carry. Use strings for ids, plain numbers for revisions.
- A member cannot be named `on` or `watch`: the page side uses those.
- Services are independent. An app has as many as it has features, and a
  package can ship its own.
- **Write the sentence the types cannot say**, as the comments above do: what
  "current" means, what a refusal leaves behind, whether a signal starts with
  the state and whether values can be skipped. That sentence is what a second
  implementation, in any language, has to honour.

### Checking inputs at run time (optional)

Types do not check what a page actually sends. Where the backend faces a
network, give a member a schema and the backend validates the input (or the
key) before the handler runs, failing with `BAD_INPUT`:

```ts
import { z } from "zod";

const EditSchema = z.object({ profileId: z.string(), modId: z.string().min(1), enabled: z.boolean(), ifRev: z.number().int() });

export const Profiles = defineService("profiles", {
  setEnabled: call<z.infer<typeof EditSchema>, Profile>({ input: EditSchema }),
  changed:    signal<Key, Profile>({ key: KeySchema }),
});
```

Anything that implements [Standard Schema](https://standardschema.dev) fits:
Zod, Valibot, ArkType. The core depends on none of them. A desktop app whose
page ships in the same executable can skip this entirely.

## 2. Handlers

```ts
// backend/profiles.ts
import { IpcError, implement } from "@n1h/ipc";
import { Profiles } from "../shared/profiles";

export const profiles = implement(Profiles, ({ emit }) => ({
  get: ({ profileId }) => repo.read(profileId),

  setEnabled(edit, ctx) {
    const saved = repo.setEnabledIfCurrent(edit);            // throws new IpcError("CONFLICT", "the profile changed", { rev })
    emit.changed({ profileId: edit.profileId }, saved);      // everyone following that profile, on every transport
    return saved;
  },

  changed: { first: ({ profileId }) => repo.read(profileId) }, // a new follower starts from the current state
}));
```

- `implement` requires every call of the contract; forgetting one is a
  compile error.
- Handlers may be sync or async.

`ctx`:

| Field | What it is |
|---|---|
| `ctx.client.id` | Stable for the life of one page load. |
| `ctx.client.window` | The shell's id for the window that asked. Set by the host, never by the page. |
| `ctx.client.frame` | The name of the iframe that asked, when a page relays for one. |
| `ctx.client.transport` | `"http"`, `"ws"`, `"native"`, … For logs, not for branching. |
| `ctx.signal` | Aborts when the page cancels, unsubscribes, times out or goes away. Pass it to anything slow. |
| `ctx.request` | The HTTP request, when there is one. An escape hatch. |
| `ctx.fileUrl(path)` | A URL the calling page can load ([big files](#big-files-a-url-not-a-message)). |
| your own fields | Whatever your `context()` hook returned ([who is calling](#who-is-calling)). |

## 3. Signals: three ways to feed one

A signal is one kind on the wire and in the page. On the backend you pick how
its values are produced, per signal:

```ts
implement(Jobs, ({ emit, emitTo }) => ({
  // 1. Nothing at all: values come from `emit`, to whoever is subscribed with that key.
  //    (no entry needed)

  // 2. `first`: the same, and a new subscriber first gets the current state.
  //    Throwing here refuses the subscription: this is also where you authorize it.
  status: {
    first({ jobId }, ctx) {
      if (!canSee(ctx.user, jobId)) throw new IpcError("FORBIDDEN");
      return jobs.status(jobId);
    },
  },

  // 3. A generator: every subscriber gets its own run. It ends when the generator returns,
  //    and when the page stops listening the generator is closed and its `finally` runs.
  //    (`emit` does nothing for a signal fed this way: its values are the generator's.)
  async *tail({ jobId }, ctx) {
    const reader = jobs.openLog(jobId);
    try {
      for await (const line of reader.lines(ctx.signal)) yield line;
    } finally {
      reader.close();
    }
  },
}));
```

Emitting:

```ts
emit.status({ jobId }, status);                 // a keyed signal: (key, value)
emit.finishedSomething({ at: Date.now() });     // a signal without a key: (value)

emitTo(ctx.client).nudged(value);                               // exactly the page or iframe that called
emitTo(ctx.client.id).nudged(value);                            // that page and the iframes it relays for
emitTo((c) => c.window === "inspector").selected(key, value);   // one window
emitTo((c, extra) => extra.user === ownerId).status(key, status); // by what context() returned
```

From outside a handler (a tray click, a file watcher, a second launch):

```ts
backend.emit(Profiles.changed, { profileId }, profile);
backend.clients; // every page connected right now: [{ id, transport, window? }, …]
```

What the library guarantees:

- **Only subscribers hear a signal.** Nothing is broadcast to pages that did
  not ask, so an `emit` on a server with many users reaches the followers of
  that key and nobody else.
- **Subscribe, then read.** A subscriber is registered before `first` runs,
  and anything emitted while `first` is still reading is delivered right
  after it. There is no gap between "the state I read" and "the changes I
  hear".
- **Keys match by value**, whatever the property order.
- **Nothing is replayed.** A page that was away hears nothing from that time;
  when it subscribes again, `first` gives it the present.

### Work that outlives the page

A progress bar that disappears must not kill an export. Start the work with a
call, follow it with a signal keyed by the job:

```ts
start:    call<{ profileId: string }, { jobId: string }>(),
/** The job's current status first (including "done" if it already finished), then every change. */
status:   signal<{ jobId: string }, JobStatus>(),
cancel:   call<{ jobId: string }>(),
```

Unsubscribing from `status` stops the reporting. Only `cancel` stops the job.
Use a generator-fed signal when the work *should* stop with its listener: a
log tail, tokens from a model.

## 4. Put it behind something

One backend, any number of mounts at once.

```ts
// backend/index.ts
import { createBackend } from "@n1h/ipc";

export const backend = createBackend([profiles, jobs], {
  onConnect: (client) => console.log("joined", client),
  onDisconnect: (client) => releaseEverythingHeldFor(client.id),
});
```

### A web server (Bun)

```ts
const web = backend.web({ base: "/ipc" }); // the manifest, calls, the event stream, a WebSocket, files

Bun.serve({
  port: 3000,
  fetch: (req, server) => (web.match(req) ? web.fetch(req, server) : serveThePage(req)),
  websocket: web.websocket,
});
```

What is mounted decides what pages get. The page asks `GET /ipc` once and
takes the best on offer, so **this is the only place the choice is made**:

| Mount | Pages get | Calls | Signals |
|---|---|---|---|
| `backend.web()` | one WebSocket for everything | yes | yes |
| `backend.web({ ws: false })` | HTTP calls, one event stream for signals | yes | yes |
| `backend.web({ ws: false, events: false })` | HTTP calls | yes | no |

Other options: `only: [Profiles]` limits a mount to some services or members
(a desktop app that also serves a web UI on the LAN keeps `Shell` off it). A
real implementation adds `origins: [...]` for cross-origin pages; the default
is the page's own origin only, as sweetview's `wsHost` does today. *(Not in
the sketch.)*

`web.fetch` takes and returns the standard `Request` and `Response`, so the
HTTP routes run on Node, Deno and anything with a fetch-style handler. Only
the `websocket` object is shaped for Bun.

### A desktop window

```ts
backend.attach(pipe, { transport: "native", window: id, files: fileBase });
```

A pipe is `{ send(text), onMessage(cb), onClose?(cb) }`. Each window is one
pipe and one client with `ctx.client.window` set. For sweetview that is forty
lines over `webview_bind` and `webview_eval`, shown running in
[hosts.md](hosts.md#bun--the-c-webview-sweetview). Electron, Tauri, wry and
Qt are the same call with their own pipe.

### Tests

```ts
const ipc = createIpc({ transport: memory(backend) });
expect(await ipc.use(Profiles).get({ profileId: "a" })).toMatchObject({ rev: 1 });
```

## Who is calling

The whole auth story is one hook. It runs once per connection on a pipe and
once per request over HTTP, and what it returns lands on `ctx`.

```ts
export const backend = createBackend([profiles], {
  async context({ auth, request, client }) {
    const user = await verify(auth.authorization);
    if (!user) throw new IpcError("UNAUTHENTICATED");
    return { user };
  },
});
```

- `auth` is what the page's `auth()` returned: request headers over HTTP and
  the event stream, the `hello` frame on a pipe. It reads the same either
  way. Cookies are on `request`.
- A desktop window sends no `auth`; return whatever "the local user" means,
  or leave the hook out.
- `ctx.user` is then there in every handler and in the second argument of an
  `emitTo` test. Type it once:
  `declare module "@n1h/ipc" { interface Ctx { user: User } }`.
- What a user may do is the handler's job: check in the call, and check in a
  signal's `first`. There are no sessions, tenants, roles or revocation in
  this library.

## Big files: a URL, not a message

The page never receives a gigabyte through the IPC. A handler returns a URL,
and the page hands it to `<video>`, `<img>`, `fetch` or a download link,
where `Range` requests, streaming and seeking already work.

```ts
// contract
open: call<{ id: string }, { url: string; size: number; type: string }>(),

// handler
async open({ id }, ctx) {
  const clip = await library.find(id);
  return { url: ctx.fileUrl(clip.path, { type: clip.mime }), size: clip.size, type: clip.mime };
},
```

```ts
// page
const { url, size } = await clips.open({ id });
video.src = url;                                                                 // plays and seeks
const tail = await fetch(url, { headers: { range: `bytes=${size - 65536}-` } });  // or read just a part
```

- `ctx.fileUrl(path)` registers that one file under an unguessable token and
  returns a URL the calling page can load. It answers `Range`.
- On a web mount the URL is `/ipc/r/<token>/<name>`, on the API's own origin.
- In a desktop window the shell says where files are served from (`files`
  above); on day one that is a loopback port
  ([hosts.md](hosts.md#big-files-on-the-desktop)). The page cannot tell the
  difference.
- A URL lives until the backend process exits. Never store one; store the id
  and ask again.
- Work on a big file happens in the backend, next to the file: a call starts
  it, a signal reports it. The page does not hold the bytes.
- The other direction is rare on the desktop, where a picker or a drop gives
  the backend a path. On the web it is an ordinary upload to a route your
  server already has.

## Serving only part of a service

A host implements what it has. Pages find out with `ipc.has(...)`.

```ts
export const shell = implement.partial(Shell, () => ({
  windows: () => listWindows(),
  // no pickFiles on this host: ipc.has(Shell.pickFiles) is false in the page
  launches: { first: () => inbox.pending() }, // a signal is served only when listed
}));
```

A web deployment leaves `Shell` out of `createBackend` altogether.

## A backend that is not TypeScript

Nothing above is needed to implement the wire. A Rust backend serves the same
names with plain serde structs:

```rust
#[derive(Deserialize)] #[serde(rename_all = "camelCase")] struct Edit { profile_id: String, mod_id: String, enabled: bool, if_rev: u32 }
#[derive(Serialize, Clone)] #[serde(rename_all = "camelCase")] struct Profile { profile_id: String, rev: u32, enabled: Vec<String> }

let ipc = ipc::Backend::new()
    .call("profiles.get", |_ctx, key: Key| async move { Ok(repo.read(&key.profile_id)) })
    .call("profiles.setEnabled", |ctx, edit: Edit| async move {
        let saved = repo.set_enabled_if_current(&edit)?;                 // Err(IpcError::new("CONFLICT", …))
        ctx.emit("profiles.changed", &Key { profile_id: saved.profile_id.clone() }, &saved);
        Ok(saved)
    })
    .signal_first("profiles.changed", |_ctx, key: Key| async move { Ok(Some(repo.read(&key.profile_id))) });
```

That crate does not exist; the point is its size. It is the ten frames and
six routes of [wire.md](wire.md). Keep the TypeScript contract and the Rust
structs in step with one shared JSON fixture per member (a request, a
response, one failure), or generate the TypeScript types from the Rust ones
with an existing tool such as `ts-rs` or `specta`. Do not write a generator.

## Checklist for an agent adding a feature

1. Add members to the contract, each with the sentence the types cannot say.
2. A `call` for anything the page asks. A `signal` for anything the backend
   tells it later.
3. If the signal reports state, give it `first`, and check permission there.
4. After a write, `emit` the new state to its key.
5. Pass `ctx.signal` to anything slow. Give a generator a `finally`.
6. Throw `IpcError("YOUR_CODE", message, data)` for outcomes the page should
   handle.
7. Return a URL for anything bigger than a message.
8. Test through `memory(backend)`, not by calling the handler directly, so
   the test covers what the page will actually get.
