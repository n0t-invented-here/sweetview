# Frontend authoring guide

For a person or an agent writing a page. Read this and the contract of the
service you are using; nothing else is needed.

`@n1h/ipc` is a working name. Every snippet here is the API of
[proof/ipc.ts](proof/ipc.ts), which runs; where something is described but
not in that file, it says so.

## The rules, first

1. **One file knows how the backend is reached**: `src/ipc.ts`. No other file
   imports a transport, opens a socket, calls `fetch` on the backend or looks
   at `window.__anything`.
2. **Feature code uses three things**, and the contract says which each
   member is:

   | In the contract | In the page | When you leave |
   |---|---|---|
   | `call` | `await service.member(input)` | You stop waiting. It may already have happened. |
   | `signal` | `service.on.member(key, listener)` | You stop listening. The thing goes on. |
   | `stream` | `for await (… of service.member(input))` | The work stops. |

3. **Before relying on something a deployment may lack, ask `ipc.has(...)`**
   and decide what the feature does without it. Never ask which transport is
   in use.
4. **Inputs and keys are one object** (`{ profileId, modId }`), never
   positional arguments.
5. **A call that left the page is never sent again for you.** After
   `DISCONNECTED` it may have run: look at the state before trying again.

## 1. Bootstrap: `src/ipc.ts`

```ts
import { createIpc } from "@n1h/ipc";

export const ipc = createIpc({ url: "/ipc" });
```

`createIpc` takes the first of these that works:

| # | Where the page is running | What it uses |
|---|---|---|
| 1 | You passed `transport` | exactly that |
| 2 | A desktop shell (sweetview, Electron, Tauri) put a bridge on the page before your code ran | the bridge |
| 3 | An `<iframe>` whose parent page relays for it ([section 9](#9-iframes)) | the parent's connection |
| 4 | A browser, and `url` was given: it asks `GET /ipc` what the server has mounted | a WebSocket when there is one; otherwise HTTP, plus an event stream when there is one |
| 5 | None of the above | nothing: `ipc.ready` rejects |

A desktop-only app leaves `url` out, and fails in a plain browser instead of
guessing.

Wait once, before the first render:

```ts
// main.ts
import { ipc } from "./ipc";

await ipc.ready; // a transport is connected and the backend has said what it serves
render();
```

- Calls made before `ready` wait for it. `ipc.has()` answers `false` until
  then, which is why the first render waits.
- In development the page is served by Vite and the backend by Bun: proxy
  `/ipc` to the Bun server with WebSocket upgrades on (`ws: true`).
- Inside a shell or an iframe there should be one client per document. A real
  implementation returns the existing client when `createIpc()` is called
  again there, so a hot module reload keeps its connection. *(Not in the
  sketch.)*

## 2. Bind a service where you use it

The contract is a small value shared with the backend
([backend.md](backend.md#1-the-contract)):

```ts
// shared/profiles.ts
export const Profiles = defineService("profiles", {
  /** The current committed profile. */
  get:        call<{ profileId: string }, Profile>(),
  /** Writes only if `ifRev` is still current; otherwise CONFLICT and nothing changed. */
  setEnabled: call<Edit, Profile>(),
  /** The current profile first, then every newer one. */
  changed:    signal<{ profileId: string }, Profile>(),
  /** Checks every mod of the profile, reporting as it goes. For the caller only. */
  scan:       stream<{ profileId: string }, { pct: number }>(),
});
```

```ts
// src/features/profiles/ipc.ts
import { Profiles } from "../../../shared/profiles";
import { ipc } from "../../ipc";

export const profiles = ipc.use(Profiles);
```

`ipc.use` is synchronous and does no I/O. Call it per feature, per package,
per plugin. There is no app-wide contract object. A reusable UI package takes
the client as an argument: `export const bind = (ipc: Ipc) => ipc.use(Profiles)`.

## 3. Calls

```ts
const profile = await profiles.get({ profileId });
const saved = await profiles.setEnabled({ profileId, modId, enabled: true, ifRev: profile.rev }, { signal, timeout: 5_000 });
await shell.focusWindow(undefined, { timeout: 1_000 }); // a call with no input and options
```

- `signal` cancels: the promise rejects with `CANCELLED` at once and the
  backend's `ctx.signal` aborts. A write that already committed stays
  committed.
- `timeout` is milliseconds and rejects with `TIMEOUT`.
- There is no separate fire-and-forget: `void profiles.touch({ profileId })`.
- A call may stay open as long as it needs: `await shell.dialog({ route })`
  resolves when the user closes the dialog. Keep long calls off plain HTTP,
  where proxies cut idle requests.

## 4. Signals: `on`

A signal is a Qt signal: the backend emits, the pages that are listening hear
it. A signal may have a key, and then you hear only what is emitted for the
key you listen with.

```ts
const sub = profiles.on.changed({ profileId }, (profile) => render(profile));   // with a key
const commands = shell.on.command(({ id }) => run(id));                         // without one

sub.unsubscribe();
```

`on` means *keep me connected*:

- After a dropped connection it listens again by itself, with backoff, for as
  long as you have not unsubscribed.
- If the signal starts with the current state (the contract says so, as
  `changed` does above), every time it listens again it starts with the
  current state again. **That first value is the resync.** There is nothing
  else to write.
- It ends for good only when you unsubscribe or the backend refuses it.

What you get back:

| | |
|---|---|
| `sub.unsubscribe()` | Stop. |
| `sub.ready` | Resolves once the backend has the listener. Rejects if it was refused. Safe to ignore. |
| `sub.closed` | Resolves when it is over for good: `undefined` after `unsubscribe()`, the `IpcError` otherwise. Never rejects. |
| `{ signal }` as the last argument | Unsubscribes when the `AbortSignal` aborts. |

Listening never throws. Where the deployment has no signals, `closed`
resolves with `UNSUPPORTED` and the listener is never called. Ask
`ipc.has(Profiles.changed)` when the feature needs to know.

## 5. Streams: `for await`

A stream is one piece of work done for you, answering as it goes: a scan, an
export you watch from start to end, a log tail, tokens from a model.

```ts
for await (const p of profiles.scan({ profileId }, { signal })) {
  bar.value = p.pct;
}
// here the backend finished it
```

- Leaving the loop (`break`, `return`, a thrown error) or aborting `signal`
  stops the work on the backend.
- A failure is thrown from the loop as an `IpcError`. A dropped connection
  throws `DISCONNECTED`. **Nothing starts it again**: a stream is one run.
- A slow loop holds the backend back. It never produces more than a window
  ahead of what you have read (64 items on a pipe; over HTTP the socket does
  the same job), so reading slowly costs time, not memory.

Why a stream is not just a signal:

| | signal | stream |
|---|---|---|
| Shape | `on`, a listener and a `Subscription` | `for await` |
| Who hears it | everyone listening with that key | the caller only |
| When you leave | you stop listening; it goes on for others | the work stops |
| After a dropped connection | listens again by itself | throws `DISCONNECTED` |
| Use it for | state you follow: a document, a list, a selection, a job's status | a run: a scan, a tail, generated tokens |

A stream cannot be listened to with `on`, and that is a compile error on
purpose: `on` reconnects, and reconnecting to a stream would start the work
again.

## 6. Capabilities: build the feature for the deployment it lands in

```ts
ipc.has(Profiles.changed)   // a connected transport carries signals, and its end serves this one
ipc.has(Profiles.scan)      // …carries streams, and serves this one
ipc.has(Shell.pickFiles)    // this host has a native file picker
ipc.has(Shell)              // any of it
ipc.caps                    // { calls, streams, signals, transport: "http+sse" }: for a debug panel
```

`has` is the only question feature code asks.

```ts
// One function per feature decides what "follow" means here. Every component uses it.
export function followProfile(profileId: string, render: (p: Profile) => void, signal: AbortSignal) {
  if (ipc.has(Profiles.changed)) {
    profiles.on.changed({ profileId }, render, { signal });      // live: the first value is the current profile
  } else {
    void profiles.get({ profileId }, { signal }).then(render);   // plain HTTP: read once; a Refresh button calls this again
  }
}
```

```ts
// Native where the host has it, the browser's own where it has not.
// Read has() before any await, so the browser still counts the click as a user gesture.
async function openFile() {
  if (ipc.has(Shell.pickFiles)) return (await shell.pickFiles({ accept: [".esp"] })).files[0];
  return fromHtmlInput(await pickWithHtmlInput(".esp"));
}
```

What each kind of deployment gives the page:

| The backend offers | `call` | `stream` | `signal` | The same editor is then… |
|---|---|---|---|---|
| HTTP only | yes | yes | no | load, save, scan, refresh on demand |
| An event stream only | no | no | yes | a live viewer: the first value is the current state |
| HTTP + an event stream | yes | yes | yes | a live editor |
| A WebSocket | yes | yes | yes | a live editor, on one connection |
| A desktop window | yes | yes | yes | a live editor, plus the shell's own services |
| Your old REST API, wrapped by hand | what you mapped | no | no | the first step of a migration ([section 11](#11-an-existing-api-that-is-not-changing)) |

All six rows were run with one frontend function; see
[proof/README.md](proof/README.md).

## 7. Live state without a sync engine

The pattern that covers nearly everything: **listen to a signal whose first
value is the current state, and accept only newer revisions.**

```ts
let latest = -1;
function accept(profile: Profile) {
  if (profile.rev <= latest) return;      // a save's reply and the signal can arrive in either order
  latest = profile.rev;
  render(profile);
}

followProfile(profileId, accept, signal);

async function toggle(modId: string, enabled: boolean) {
  try {
    accept(await profiles.setEnabled({ profileId, modId, enabled, ifRev: latest }));
  } catch (e) {
    if (isIpcError(e, "CONFLICT")) return keepDraftAndShowTheirs();
    throw e;
  }
}
```

- The signal and the reply of your own save are not ordered against each
  other. The revision orders them.
- After a reconnect the signal's first value is the current state, so a
  missed change repairs itself.
- Work that should survive the page (an export that keeps going when the
  progress bar is closed) is a call that starts it and a signal, keyed by the
  job, that reports its status. A stream would stop with its reader.

## 8. Errors and connection state

```ts
try {
  await profiles.setEnabled(edit);
} catch (e) {
  if (isIpcError(e, "CONFLICT")) return showConflict(e.data);        // the backend's own code and data
  if (isIpcError(e, "OFFLINE")) return showOffline();                // it never left this page: safe to retry
  if (isIpcError(e, "DISCONNECTED")) return checkThenMaybeRetry();   // it left: it may have run
  throw e;
}
```

The library's own codes are `UNSUPPORTED`, `OFFLINE`, `DISCONNECTED`,
`CANCELLED`, `TIMEOUT`, `BAD_INPUT`, `UNAUTHENTICATED` and `INTERNAL`
([wire.md](wire.md#error-codes-the-library-itself-produces)). Every other
code is whatever the backend threw:
`new IpcError("CONFLICT", "the profile changed", { rev })`.

```ts
ipc.state                       // "connecting" | "open" | "reconnecting" | "closed"
const off = ipc.onState((s) => (banner.hidden = s === "open"));
```

| Transport | What happens on a drop |
|---|---|
| WebSocket, event stream | `state` goes to `reconnecting`; the client retries with backoff and returns to `open`. Calls and streams that were in flight fail with `DISCONNECTED`. Calls made during the gap fail at once with `OFFLINE`. Every `on` listens again. |
| HTTP only | Each call and stream stands alone; a failed request is its own `DISCONNECTED`. |
| Desktop window | Does not drop while the page lives. |

## 9. Iframes

An iframe is a client like any other, reached through the page that embeds
it. It works the same in a browser, in sweetview, in Electron and in Tauri,
because it needs nothing from the host.

```ts
// The embedding page. Call it before the iframe loads.
const el = document.createElement("iframe");
const stop = ipc.relay(el, { name: "load-order", only: [Profiles] });
el.src = "/panels/load-order.html";
container.append(el);
```

```ts
// The page inside the iframe: the same bootstrap as any page.
export const ipc = createIpc({ url: "/ipc" });
```

- The child's calls, streams and signals go through the parent's connection.
  Three iframes in a window cost no extra sockets and no extra event streams.
- `name` reaches the backend as `ctx.client.frame`, next to the window's
  `ctx.client.window`.
- `only` limits what the child can reach, by service or by member, and the
  child's `ipc.has()` reflects it. Leave it out for your own iframes; pass it
  for someone else's. That is the whole sandbox.
- When the iframe reloads, it says hello again and the parent drops
  everything its old document had started.
- An iframe whose parent does not relay falls through to `url` and makes its
  own connection.

Underneath: the child posts a `MessagePort` to `window.parent`; the parent
accepts it only from that iframe's `contentWindow` and answers the
[frame protocol](wire.md#frames-on-a-pipe) on it, re-issuing each operation
through its own client.

## 10. More than one backend

A client is one backend. A desktop app that also talks to a cloud server
makes two:

```ts
export const local = createIpc();                                            // the shell: windows, tray, files
export const cloud = createIpc({ transport: () => discover("https://api.example.com/ipc") });

export const shell = local.use(Shell);
export const profiles = cloud.use(Profiles);
```

Passing `transport` skips the detection, so `cloud` goes to the network even
inside a desktop window. Two backends never share one service: a failed write
is never replayed somewhere else.

## 11. An existing API that is not changing

A transport is an object with whichever of `call`, `stream` and `subscribe`
it has. A REST API you already have is one of those, written by hand, and it
is the first step of moving an old app over: **the server stays as it is.**

```ts
const oldApi: Transport = {
  label: "old-rest",
  connect: async () => ({ services: { profiles: { get: "call", setEnabled: "call" } } }),
  async call(id, input) {
    const { profileId, modId, enabled, ifRev } = input as Edit;
    const res = id === "profiles.get"
      ? await fetch(`/api/profiles/${profileId}`)
      : await fetch(`/api/profiles/${profileId}/mods/${modId}`, { method: "PATCH", body: JSON.stringify({ active: enabled, version: ifRev }) });
    if (res.status === 409) throw new IpcError("CONFLICT", "the profile changed");
    const dto = await res.json();
    return { profileId, rev: dto.version, enabled: dto.active };   // its field names stay its own
  },
  close() {},
};

export const ipc = createIpc({ transport: oldApi });
// Later, without touching the old API: calls still go to it, signals come from a new event stream.
// export const ipc = createIpc({ transport: [oldApi, sse("/ipc")] });
```

A list of transports composes by one rule: **the first one that can carry a
kind carries it**, and `ipc.has()` is true only for what that transport says
its end serves. `[http(url), ws(socketUrl)]` sends calls and streams over
HTTP and takes signals from the socket.

## 12. Auth, briefly

```ts
export const ipc = createIpc({ url: "/ipc", auth: () => ({ authorization: `Bearer ${token()}` }) });
```

`auth()` runs for every HTTP request and at every connect. Over HTTP and the
event stream its entries are request headers; on a WebSocket, where a browser
cannot set headers, they ride in `hello`. Cookies travel by themselves. The
backend reads both the same way ([backend.md](backend.md#who-is-calling)).
After signing in or out, make a new client (a real implementation adds
`ipc.reconnect()` for this).

## 13. Tests

```ts
import { createIpc, memory } from "@n1h/ipc";
import { backend } from "../backend";

const ipc = createIpc({ transport: memory(backend) });                       // the real backend, no sockets
const plain = createIpc({ transport: memory(backend, { signals: false }) });  // the page as plain HTTP would see it
```

The second line is how a degrade path gets a test: the same backend with a
capability switched off.

## 14. By name, for tools

```ts
await ipc.call("profiles.get", { profileId });
const sub = ipc.on("profiles.changed", { profileId }, (profile) => { … });
for await (const p of ipc.stream("profiles.scan", { profileId })) { … }
```

The same operations without types: a command palette, a devtools panel, an
adapter. `ipc.use(Profiles)` is a typed wrapper around exactly these.

## Checklist for an agent adding a feature

1. Find or add the members in the shared contract, and pick each kind by what
   happens when the page leaves: nothing more to wait for (`call`), it goes
   on (`signal`), it stops (`stream`).
2. `ipc.use(Service)` in the feature's own file.
3. For each member a deployment may lack, write the `ipc.has(...)` branch and
   say what the feature does without it.
4. Unsubscribe and abort on unmount: pass one `AbortSignal` to everything.
5. Handle the backend's own codes by `code`; treat `OFFLINE` as "retry
   freely" and `DISCONNECTED` as "look first".
6. Test once against `memory(backend)` and once with signals switched off.
