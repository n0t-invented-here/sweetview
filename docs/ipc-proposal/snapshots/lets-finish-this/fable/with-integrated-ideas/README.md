# One IPC for the web app and the desktop app

This folder stands alone. It is one proposal, with the ideas of three
independent proposals integrated into it, and it was run: in Bun, in a real
browser, and in real desktop windows.

**The recommendation.** Write the frontend against three things and nothing
else, picked by what happens when the page leaves:

| | What it is | In the page | When the page leaves |
|---|---|---|---|
| **call** | The page asks, the backend answers once. | `await` | It stops waiting. |
| **signal** | The backend tells the pages that are listening, Qt-style. | `on` | It stops listening. The thing goes on. |
| **stream** | The backend answers one page many times. | `for await` | The work stops. |

Declare them once per service, as plain TypeScript. Let each deployment carry
what it can, and let the page ask `ipc.has(...)` before it relies on one.
Plain HTTP carries calls and streams. Add an event stream and signals arrive.
A WebSocket, or a desktop window, carries all three.

The scope is what Tauri's and Electron's IPC do, minus what neither does,
plus that one thing they lack.

`@n1h/ipc` is a working name.

## The whole thing on one screen

```ts
// shared/profiles.ts: the contract. Types only: no schema library, no code generation.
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
// src/ipc.ts: the only file in the frontend that knows how the backend is reached
export const ipc = createIpc({ url: "/ipc" });

// any feature
const profiles = ipc.use(Profiles);

const saved = await profiles.setEnabled({ profileId, modId, enabled: true, ifRev });

profiles.on.changed({ profileId }, render);        // stays connected; the first value is the current profile

for await (const p of profiles.scan({ profileId })) bar.value = p.pct;   // one run; leaving the loop stops it

if (ipc.has(Profiles.changed)) followLive(); else readOnceAndOfferRefresh();   // the capability question
```

```ts
// backend/profiles.ts: written once, knows nothing about how it is reached
export const profiles = implement(Profiles, ({ emit }) => ({
  get: ({ profileId }) => repo.read(profileId),
  setEnabled(edit, ctx) {                                   // ctx.client.window: which window asked
    const saved = repo.setEnabledIfCurrent(edit);           // throws IpcError("CONFLICT")
    emit.changed({ profileId: edit.profileId }, saved);     // everyone listening to that profile, on every transport
    return saved;
  },
  changed: { first: ({ profileId }) => repo.read(profileId) },   // a new listener starts from the current state
  async *scan({ profileId }, ctx) {
    for await (const pct of mods.scan(profileId, ctx.signal)) yield { pct };   // only as fast as it is read
  },
}));

export const backend = createBackend([profiles]);
```

```ts
// …and the same backend behind whatever the deployment is
Bun.serve({ fetch: (req, s) => web.fetch(req, s), websocket: web.websocket });   // web = backend.web()
backend.attach(pipe, { transport: "native", window: id });                       // a desktop window, no port
```

The frontend file does not change between those two lines. That is the point
of the whole exercise.

## What the page gets, by deployment

| The backend offers | `call` | `stream` | `signal` | The same editor is then… |
|---|---|---|---|---|
| HTTP only | yes | yes | no | load, save, scan, refresh on demand |
| An event stream only | no | no | yes | a live viewer |
| HTTP + an event stream | yes | yes | yes | a live editor |
| A WebSocket | yes | yes | yes | a live editor, on one connection |
| A desktop window (sweetview, Electron, Tauri) | yes | yes | yes | a live editor, plus the shell's own services |
| An old REST API you wrap by hand | what you map | no | no | the first step of a migration |

The page never picks. It asks `GET /ipc` once, the server says what it has
mounted, and the client takes the best. Inside a desktop shell the bridge is
already on the page and nothing is asked.

## How it is built

```text
 feature code   await profiles.get(…)    profiles.on.changed(key, cb)    for await (… of profiles.scan(…))
                └────────────────────────── ipc.use(Profiles) ──────────────────────────┘
 services       typed contract  ·  ipc.has(member)  ·  IpcError { code, message, data }

 operations     call                     signal                          stream

 carried by     ┌ no pipe (plain web) ─────────────────────────────────────────────────┐
                │ HTTP POST → JSON       one event stream per page       POST → lines   │
                ├ a pipe: ordered text, both ways ─────────────────────────────────────┤
                │ twelve JSON frames over: WebSocket · webview bridge · Electron IPC ·  │
                │ Tauri channel · iframe MessagePort · Qt WebChannel · memory           │
                └───────────────────────────────────────────────────────────────────────┘
```

A new host is one small adapter: give the library `send(text)` and
`onMessage(cb)`. The lower layers are public: a tool can call by name
(`ipc.call("profiles.get", key)`), and an adapter can speak frames.

## It was run

One library file, one demo app, one frontend function that never names a
transport ([proof/](proof/README.md)):

| Where | What ran | Result |
|---|---|---|
| **Bun**, real sockets | Plain HTTP; an event stream alone; HTTP + an event stream; a WebSocket; HTTP calls with WebSocket signals; a desktop window's pipe; an iframe relayed through it; an old REST API wrapped by hand, with and without an event stream. Then a WebSocket dropped mid-run, the auth hook, a file read by URL, and a million-item stream read slowly. | All as documented. |
| **Headless Edge** | The five web transports with the browser's own `fetch`, event stream and `WebSocket`. Two windows, one on HTTP + an event stream and one on a WebSocket, each relaying for three real iframes, all eight documents following one profile on one backend. | All as documented. |
| **Real WebView2 windows** | Two windows, three real iframes each, one backend in the same process, through `webview_bind`, `webview_eval` and `webview_init`. One window navigated to a new document; one window closed; a ranged read of a file by URL. | All as documented, **with no change to the C++ library**. |
| **Two Bun processes** | A second start handing its command line and working directory to the first over a named pipe. | As documented. |
| **The type checker** | Eighteen mistakes the contract must reject, among them listening to a stream with `on`. | All rejected. |

Not run: macOS; the backend in a Worker; Electron, Tauri, wry and Qt
adapters; a backend in a second language. [proof/README.md](proof/README.md)
ends with that list and why each matters.

## Where each requirement is answered

| You asked for | Answer | Where |
|---|---|---|
| Frontend code with no `fetch` and no socket in it | One bootstrap file; calls, signals and streams | [frontend.md](frontend.md) |
| Works with HTTP JSON and only that | Calls and streams; `ipc.has(signal)` is false | proof row 1 |
| SSE, WebSocket, any combination | Each carries what it can; a list composes them | proof rows 2 to 5 |
| A capabilities API | `ipc.has(Profiles.changed)` | [frontend.md](frontend.md#6-capabilities-build-the-feature-for-the-deployment-it-lands-in) |
| Services with RPC methods and Qt-like signals | `defineService`, `call`, `signal`, `on` | [backend.md](backend.md#1-the-contract) |
| A lower layer, and using the channels directly | `Pipe`, twelve frames, calls by name | [wire.md](wire.md) |
| Must work on Bun with your own C++ webview bindings | Ran in real windows, library unchanged | [hosts.md](hosts.md#bun--the-c-webview-sweetview) |
| N windows on one backend, each with three iframes | Ran: two windows, six iframes, one backend | [hosts.md](hosts.md#an-iframe) |
| The backend knows which window asked and how many exist | `ctx.client.window`, `ctx.client.frame`, `backend.clients` | [desktop.md](desktop.md#which-window-is-asking-and-how-many-are-there) |
| Gigantic files to the frontend | A URL with `Range`, never a message | [backend.md](backend.md#big-files-a-url-not-a-message) |
| Multiple windows, single instance, argv handed over, tray, tabs | Calls and signals on a `Shell` service | [desktop.md](desktop.md) |
| Adapters for Electron and Tauri 2; maybe Rust with wry, maybe Qt | One pipe each | [hosts.md](hosts.md#electron) |
| A backend that could be Rust | The wire is one page | [backend.md](backend.md#a-backend-that-is-not-typescript) |
| Not over-engineered; not better than Tauri and Electron | The scope test and what it removed | [decisions.md](decisions.md) |

## What is deliberately not in it

Each of these was in an earlier round or in one of the three proposals. Each
is out, with its reason and what would bring it back, in
[decisions.md](decisions.md).

- Backend-to-page calls. Neither Tauri nor Electron has them; three ordinary
  patterns replace them.
- Binary frames and a two-way channel. Bytes go by URL; a terminal is a
  stream down and calls up.
- Flow control beyond one window per stream. No byte budgets, no credit per
  connection, no caps.
- Sessions, tenants, roles, revocation. One hook maps headers to `ctx`.
- A sandbox for iframes. A relay with an allow-list.
- A schema language, code generation, Rust macros. Types, and an optional
  schema from whatever library you like.
- Framework hooks. A Promise, a listener and an async iterable fit every
  framework as they are.

## Building it, in order

Each step is usable by itself, and the test of each is the next port.

1. **The core**: the contract, the client, the backend, the pipe protocol, the
   in-memory transport, tests. `proof/ipc.ts` is this, as a sketch.
2. **The web carriers**: `backend.web()` on Bun and the page's discovery of
   it. Move one existing web app's `fetch` and WebSocket code behind it.
3. **The sweetview host**: one backend for all windows, the bridge per
   window, window ids. Open that same app as a desktop window. *The frontend
   diff for this step should be empty.* If it is not, the boundary is wrong,
   and that is the thing to fix.
4. **Desktop extras** as apps need them: the `Shell` service, single
   instance, file URLs, the iframe relay.
5. **Electron and Tauri adapters** when an app needs one.
6. **A Rust backend** when an app needs one.

## Pages

| Page | For |
|---|---|
| [frontend.md](frontend.md) | Writing a page: the rules, calls, signals, streams, capabilities, live state, iframes, tests. |
| [backend.md](backend.md) | Writing a backend: the contract, handlers, signals and streams, mounting, who is calling, big files. |
| [wire.md](wire.md) | The protocol in full: twelve frames, seven routes, twelve rules. |
| [hosts.md](hosts.md) | What carries it where: sweetview as it ran, web, iframes, Electron, Tauri, wry, Qt. |
| [desktop.md](desktop.md) | Windows, launches, tray, close guards, files, as calls and signals. |
| [decisions.md](decisions.md) | The scope test, where each idea came from, each fork with the road not taken, where this is weak. |
| [proof/](proof/README.md) | The runnable version, and what it showed. |

## Choices you may want to overturn

| Choice | Why | The alternative |
|---|---|---|
| The name `@n1h/ipc`, the global `__ipc__`, the headers `x-ipc-client` and `x-ipc-frame` | A working name in your existing npm scope | Any name. It appears in one global, two headers and the package. |
| Three kinds, with streams apart from signals | The contract then says what happens when the page leaves, and `on` can never restart a run | Two kinds, with a stream as a signal fed by a generator: one concept fewer, and that hazard back. |
| `on` listens again after a drop; a stream does not restart | A live view repairs itself with no code in the feature | Leave reconnecting to each feature. |
| A stream runs at most 64 items ahead of its reader | A slow reader costs time, not memory | No pacing, as in Tauri's `Channel`. |
| The server decides the transport, with one manifest request | The frontend never names a transport | A routing plan written in the page: no request, and the page knows its deployment. |
| The contract is types, with a schema optional per member | Frontend and backend ship together | Schemas required everywhere. |
| A call made while offline fails at once | It never fires a stale write later | Queue calls until the connection returns. |
| Big files on the desktop start as a loopback server with token URLs | It ran in a real window and needs no C++ | A native file-backed asset, no port. The page cannot tell the difference. |
| On sweetview, start with the backend on the UI thread under `runEventLoop` | It is what ran, and it is the smallest change | The backend in a Worker: it keeps running while a native dialog is open. |
