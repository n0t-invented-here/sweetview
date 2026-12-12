# Desktop apps: windows, launches, tray, files

Everything a solid desktop application needs from the IPC turns out to be the
same two things, calls and signals. This page goes through the list, so it is
clear the IPC has no special feature for any of it.

The shell (sweetview) owns the windows, the tray and the process. It offers
pages a service, `Shell`, the same way an app offers its own. A web
deployment does not serve `Shell`, and pages ask `ipc.has(...)`.

## The `Shell` contract

A starting point, not a standard. Each shell serves the members it has.

```ts
export type WindowInfo = { id: string; title: string; route: string; focused: boolean };
export type Launch = { id: string; argv: string[]; cwd: string };
export type FileRef = { id: string; name: string; size: number; type: string; url: string };

export const Shell = defineService("shell", {
  // ── windows ──
  /** Every open window: the list first, then again whenever it changes. */
  windows:        signal<void, WindowInfo[]>(),
  thisWindow:     call<void, WindowInfo>(),
  /** Opens a window. With `key`, focuses the window already open under that key instead. */
  openWindow:     call<{ route: string; key?: string; title?: string; width?: number; height?: number }, WindowInfo>(),
  focusWindow:    call<{ id: string }>(),
  /** Without `id`: the window that asked. `force` skips its close guard. */
  closeWindow:    call<{ id?: string; force?: boolean }>(),

  // ── a window that returns a value ──
  /** Resolves when the dialog window closes, with what its page passed to `finish`, or `undefined`. */
  dialog:         call<{ route: string; title?: string; width?: number; height?: number }, unknown>(),
  finish:         call<{ result?: unknown }>(),

  // ── launches: the first one, and every later attempt to start the app ──
  /** Every launch this window has not accepted yet: the list first, then again whenever one arrives. */
  launches:       signal<void, Launch[]>(),
  acceptLaunch:   call<{ id: string }>(),

  // ── closing ──
  /** While guarded, closing the window sends `closeRequested` to its page instead of closing it. */
  guardClose:     call<{ guard: boolean }>(),
  closeRequested: signal<void, { because: "window" | "quit" }>(),

  // ── files ──
  pickFiles:      call<{ title?: string; accept?: string[]; multiple?: boolean }, { files: FileRef[] }>(),
  filesDropped:   signal<void, { files: FileRef[]; x: number; y: number }>(),

  // ── menus and shortcuts ──
  command:        signal<void, { id: string }>(),
});
```

## Which window is asking, and how many are there

```ts
// any handler
ctx.client.window   // "main", "inspector-42": assigned by the shell when it created the window
ctx.client.frame    // "load-order": set when an iframe in that window asked

// anywhere in the backend
backend.clients     // one entry per connected page: [{ id, transport: "native", window: "main" }, …]
```

- The id comes from the shell, never from the page: each window's bridge is a
  function bound to that window when it is created
  ([hosts.md](hosts.md#bun--the-c-webview-sweetview)).
- A window is one client however many iframes it embeds. The real-window
  proof held two clients for two windows and six iframes.
- "How many windows are open" is the shell's own registry, which also knows
  windows that are hidden or still loading. Pages follow it with
  `shell.on.windows(render)`.
- Tabs inside one page are that page's own state. Native tabs, where each tab
  is its own webview (as in `demos/native-tabs`), are simply windows: one
  client each.

## Several windows that work together

Windows never talk to each other. Each talks to the backend, and the backend
tells whoever follows.

```text
 editor window                     backend                      inspector window
      │  profiles.setEnabled(…)       │                               │
      │──────────────────────────────▶│  store, then emit to the key  │
      │◀───────────── ok ─────────────│                               │
      │◀──── profiles.changed ────────│──── profiles.changed ────────▶│
```

```ts
// the editor opens an inspector for the same profile
await shell.openWindow({ route: `/inspect/${profileId}`, key: `inspect:${profileId}` });

// both windows, and any iframe in either, unaware of each other
profiles.on.changed({ profileId }, render);
```

- `key` makes a window a singleton of its own: opening `inspect:skyrim` again
  focuses the one that exists.
- Shared transient state (a selection, a playhead) is the same pattern: a
  call that sets it, a signal that announces it, and a revision so the sender
  ignores its own echo.
- To tell one window something: `emitTo((c) => c.window === id)`.

This is most of what docking buys, with far less machinery: any panel can be
its own window or an iframe inside one, and all of them stay in step through
the backend. This exact arrangement (two windows, three iframes each, one
shared profile) is what the browser and real-window proofs run.

## A window that returns a value

A call may take as long as the user does, so a dialog is one call:

```ts
// the opener
const result = await shell.dialog({ route: "/quick-add", width: 480, height: 320 });

// the dialog's own page
await shell.finish({ result: { createdId } });
```

The shell's handler registers the waiter, opens the window, and resolves when
the window is destroyed, with what `finish` passed. There is no result store,
no race between "closed" and "listening", and no "did my last reply arrive"
question for a window that is going away.

## One instance, and what was on the command line

Three independent switches, all the shell's: one process or many; one window
or many; quit or stay in the tray when the last window closes.

How a second start reaches the first is pure Bun, with no C++ and no TCP
port: a named pipe on Windows, a Unix socket elsewhere. It runs in
[proof/single-instance.ts](proof/single-instance.ts): the second process
hands over its arguments *and its own working directory* and exits; the first
receives both.

```ts
// the app's entry point
const instance = await claimSingleInstance("dev.example.modmanager", (launch) => {
  // the first start and every later one come through here, in the one live process
  const target = windows.primary() ?? windows.open({ route: "/" });
  target.focus();
  inbox.add(target.id, launch);                                              // kept until that window accepts it
  backend.emit(Shell.launches, undefined, inbox.pending(target.id), { to: (c) => c.window === target.id });
});
if (!instance.primary) process.exit(0);
```

```ts
// the shell's side of the signal: a window that subscribes late still gets what is waiting
launches: { first: (_, ctx) => inbox.pending(ctx.client.window) },
acceptLaunch: ({ id }, ctx) => inbox.remove(ctx.client.window, id),
```

```ts
// the page
shell.on.launches(async (pending) => {
  for (const launch of pending) {
    await openFromCommandLine(launch.argv, launch.cwd);   // must be safe to do twice
    await shell.acceptLaunch({ id: launch.id });
  }
});
```

Why it is shaped like this: a launch can arrive while the window is still
loading, and a signal sent to a page that is not listening yet is gone. So a
launch is *state*, an inbox in the shell, and the signal starts with what is
in it. The first launch and the fiftieth take the same path. A page that
reloads before accepting sees the launch again, which is why opening must be
safe to repeat. Nothing here needed acknowledgements or replay in the IPC.

Relative paths resolve against the `cwd` that was handed over, not the
running process's.

## Tray and menus

The tray belongs to the process, not to a window. It lives on the backend
side and works with no window open:

```ts
tray.onClick(() => (windows.primary() ?? windows.open({ route: "/" })).focus());
tray.menu([{ label: "Pause sync", click: () => sync.pause() }]); // calls backend code directly
```

A menu item or shortcut that is the page's business reaches the focused
window as a signal:

```ts
shell.on.command(({ id }) => { if (id === "file.save") save(); });
```

## "You have unsaved changes"

No backend ever calls into a page and waits. The page says ahead of time that
it wants to be asked, and answers with an ordinary call:

```ts
useEffect(() => { void shell.guardClose({ guard: dirty }); }, [dirty]);

shell.on.closeRequested(async () => {
  if (await confirmSaveOrDiscard()) await shell.closeWindow({ force: true });
});
```

- A guarded window that the user closes stays open and its page hears
  `closeRequested`. The page shows whatever it likes (save, discard, cancel)
  and closes itself when done.
- A page that never answers cannot trap the user: a second close attempt on a
  guarded window gets the shell's own native "Close anyway?".
- On quit the shell asks each guarded window in turn and quits when none is
  left.
- Where `Shell.guardClose` is not served (a browser), the page uses
  `beforeunload`.

## Files

A file the user picked or dropped reaches the page as a `FileRef`: a name, a
size, a type and a URL. The same shape works in a browser build, where the
URL points at the server.

| Need | How |
|---|---|
| Let the user choose a file | `shell.pickFiles()`. In a browser, an `<input type="file">`. |
| Files dropped on the window | `shell.on.filesDropped(({ files }) => …)`. In a browser, the HTML drop event. |
| Show or play a large file | `video.src = file.url`. The URL answers `Range` ([backend.md](backend.md#big-files-a-url-not-a-message)). |
| Read part of a large file in the page | `fetch(file.url, { headers: { range: "bytes=0-65535" } })`. |
| Do work on a large file | In the backend, next to the file: a call starts it, a signal keyed by the job reports it. |
| Refer to the file later | Send `file.id` back in a call. Ids die with the process; keep your own durable id for anything longer. |

The page never sends a path to be read. Files enter through a picker, a drop
or the app's own folders, and the backend hands out ids and URLs for exactly
those.

## In a browser instead

| Desktop | Where `ipc.has(Shell.…)` is false |
|---|---|
| `shell.openWindow` | `window.open(route)`, or an in-page panel |
| `shell.dialog` | an in-page modal |
| `shell.pickFiles` | `<input type="file">` |
| `shell.guardClose` | `beforeunload` |
| `shell.on.launches` | the URL the page was opened with |
| tray | nothing |

Each of those is one `if (ipc.has(...))` in one helper, written once per app.
