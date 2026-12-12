# Desktop apps: windows, launches, tray, files

Everything a "really solid desktop application" needs from the IPC turns out
to be the same three operations. This page goes through the list and shows
each one as calls and events, so it is clear the IPC needs no special
feature for any of them.

The shell (sweetview) owns the windows, the tray and the process. It offers
pages a small service, `Shell`, the same way an app offers its own services.
A web deployment does not serve `Shell`, and pages ask `ipc.has(...)`.

## The `Shell` contract

A starting point, not a standard. Each shell serves the members it has.

```ts
export type WindowInfo = { id: string; title: string; route: string; focused: boolean };
export type Launch = { argv: string[]; cwd: string };

export const Shell = service("shell", {
  // windows
  windows:        call<void, WindowInfo[]>(),
  thisWindow:     call<void, WindowInfo>(),
  openWindow:     call<{ route: string; key?: string; title?: string; width?: number; height?: number }, WindowInfo>(),
  focusWindow:    call<{ id: string }>(),
  closeWindow:    call<{ id?: string }>(),               // no id: the window that asked
  windowsChanged: event<WindowInfo[]>(),

  // a window that returns a value
  dialog:         call<{ route: string; title?: string; width?: number; height?: number }, unknown>(),
  finish:         call<{ result?: unknown }>(),          // called by the dialog's own page

  // launches: the first one, and every later attempt to start the app again
  takeLaunches:   call<void, Launch[]>(),
  launched:       event<void>(),

  // closing
  setCloseGuard:  call<{ message: string | null }>(),    // null clears it

  // files
  pickFile:       call<{ title?: string; filters?: string[]; multiple?: boolean }, { paths: string[] } | null>(),
  pickSavePath:   call<{ suggestedName?: string }, { path: string } | null>(),
  filesDropped:   event<{ paths: string[]; x: number; y: number }>(),

  // menus and shortcuts
  command:        event<{ id: string }>(),
});
```

## Which window is asking, and how many are there

```ts
// any handler
ctx.client.window   // "main", "inspector-42": assigned by the shell when it created the window
ctx.client.frame    // "sidebar": set when an iframe in that window asked

// anywhere in the backend
backend.clients     // one entry per connected page: [{ id, transport: "native", window: "main" }, …]
```

- The id comes from the shell, never from the page: each window's bridge is
  bound to that window when it is created ([hosts.md](hosts.md#bun--the-c-webview-sweetview)).
- "How many windows are open" is the shell's own registry
  (`shell.windows.list()` on the backend side). `backend.clients` counts
  pages that are connected, which is the same number once every window has
  loaded.
- Tabs inside one page are that page's own state. Native tabs, where each
  tab is its own webview (as in `demos/native-tabs`), are simply windows:
  one client each.

## Several windows that work together

Windows never talk to each other. Each talks to the backend, and the backend
tells the others.

```text
 editor window                    backend                      inspector window
      │  clips.rename({id,title})    │                               │
      │─────────────────────────────▶│  store.rename(…)              │
      │◀──────────── ok ─────────────│  emit.changed(clip)           │
      │◀──── event clips.changed ────│──── event clips.changed ─────▶│
```

```ts
// editor
const inspector = await shell.openWindow({ route: `/inspect/${clipId}`, key: `inspect:${clipId}` });

// both windows, unaware of each other
clips.on.changed((clip) => { if (clip.id === clipId) render(clip); });
```

- `key` makes a window a singleton of its own: opening `inspect:42` again
  focuses the one that exists.
- Shared transient state (a selection, a playhead) is the same pattern: a
  call that sets it, an event that announces it, and
  `{ to: (c) => c.id !== ctx.client.id }` when the sender should not hear its
  own echo.
- To address one window from the backend: `{ to: (c) => c.window === id }`.

This is most of what docking buys, with far less machinery: any panel can be
its own window, or an iframe inside one, and all of them stay in step through
the backend.

## A window that returns a value

A call may take as long as the user does, so a dialog is one call:

```ts
// opener
const result = await shell.dialog({ route: "/quick-add", width: 480, height: 320 });

// the dialog's page
await shell.finish({ result: { createdId } });
```

The handler opens the window and resolves when it closes, with what `finish`
passed (or `undefined` when the user closed it). There is no result store, no
race between "closed" and "listening", and nothing to clean up.

## One instance, and what was on the command line

Two separate switches, both the shell's:

```ts
// the app's entry point
createShell({
  instance: "single",     // a second start hands over its argv and cwd, then exits. "multiple": independent processes
  onLastWindowClosed: "tray", // or "quit"
  onLaunch({ argv, cwd, first }) {            // runs in the one live process, for every start
    const target = shell.windows.primary() ?? shell.windows.open({ route: "/" });
    target.focus();
    inbox.push(target.id, { argv, cwd });     // kept by the shell until that window's page asks
    backend.emit(Shell.launched, undefined, { to: (c) => c.window === target.id });
  },
});
```

```ts
// the page: on startup, and whenever told
async function drainLaunches() {
  for (const { argv, cwd } of await shell.takeLaunches()) openFromCommandLine(argv, cwd);
}
if (ipc.has(Shell.takeLaunches)) {
  shell.on.launched(drainLaunches);
  await drainLaunches();
}
```

Why a call plus an event, and not just an event: a launch can arrive while
the window is still loading, and an event sent to a page that is not
listening yet is gone. So the launch is *state* (an inbox in the shell) and
the event only says "look". The first launch and the fiftieth take the same
path, a reload loses nothing, and there are no acknowledgements or replays to
specify.

How the second process reaches the first (a named pipe, a lock file and a
socket) is inside the shell. `onLaunch` gets `argv` as the array it was and
`cwd` of the process that was started, so relative paths resolve correctly.

## Tray and menus

The tray belongs to the process, not to a window, so it lives on the backend
side and works with no window open:

```ts
tray.onClick(() => (shell.windows.primary() ?? shell.windows.open({ route: "/" })).focus());
tray.menu([{ label: "Pause sync", click: () => sync.pause() }]);   // calls backend code directly
```

A menu item or shortcut that is the page's business reaches it as an event
addressed to the focused window:

```ts
shell.on.command(({ id }) => { if (id === "file.save") save(); });
```

## "You have unsaved changes"

The page tells the shell its state; the shell does the asking. No backend
ever calls into a page.

```ts
useEffect(() => { void shell.setCloseGuard({ message: dirty ? "Discard unsaved changes?" : null }); }, [dirty]);
```

When a guarded window is closed, the shell shows the native confirmation and
closes only on "yes". Where `Shell.setCloseGuard` is not served (a browser),
the page falls back to `beforeunload`.

## Files

| Need | How |
|---|---|
| Let the user choose a file | `shell.pickFile()` returns paths. In a browser, an `<input type="file">`. |
| Files dropped on the window | `shell.on.filesDropped(({ paths }) => …)`. In a browser, the HTML drop event. |
| Show or play a large file | A handler returns `ctx.fileUrl(path)`; the page uses it as `src` ([backend.md](backend.md#big-files-a-url-not-a-message)). |
| Read part of a large file in the page | `fetch(url, { headers: { range: "bytes=0-65535" } })` on that same URL. |
| Do work on a large file | In the backend, next to the file. A stream reports progress; the page never holds the bytes. |
| Save something the page produced | Small: a call with the text. Large: `shell.pickSavePath()`, then the backend writes. |

A path is a fine thing to hand to a page in a desktop app: it is the user's
own machine, and the path gives the page nothing by itself, because only the
backend can read it.

## What a web deployment does instead

| Desktop | Browser, where `ipc.has(Shell.…)` is false |
|---|---|
| `shell.openWindow` | `window.open(route)` or an in-page panel |
| `shell.dialog` | an in-page modal |
| `shell.pickFile` | `<input type="file">` |
| `shell.setCloseGuard` | `beforeunload` |
| `shell.takeLaunches` | the URL the page was opened with |
| tray | nothing |

Each of those is one `if (ipc.has(...))` in one helper, written once per app.
