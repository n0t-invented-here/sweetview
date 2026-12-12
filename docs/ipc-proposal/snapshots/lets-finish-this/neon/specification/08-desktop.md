# 08 — Optional Desktop `Shell`, Single-Instance, and Host Adapters (`@mrowr/ipc.desktop`)

**Package:** `@mrowr/ipc.desktop`  
**Authoritative TypeScript declarations:** [`desktop.d.ts`](./desktop.d.ts)  
**Dependencies:** `@mrowr/ipc` (and optionally `@mrowr/ipc.resources` for `Shell.pickFiles` / `Shell.filesDropped`).

A plain web or headless deployment inherits **zero** obligations from this document. Desktop hosts expose desktop capabilities through the ordinary `Shell` service contract composed into core `createBackend([..., desktop.shellService])` — with no desktop-specific IPC mechanism.

---

## 1. Backend & Frontend Composition (With Imports)

```ts
// desktop/main.ts
import { createBackend } from "@mrowr/ipc";
import { acquireSingleInstance, createDesktopHost } from "@mrowr/ipc.desktop";
import { createResources } from "@mrowr/ipc.resources";
import { windows, webview } from "./native";
import { notesService } from "./services/notes";

const resources = createResources({
  provider: {
    fileUrl: (filePath) => webview.registerFile(filePath),
    revokeFileUrl: (url) => webview.unregisterFile(url),
  },
});

const desktop = createDesktopHost({
  windows,
  resources,
});

const backend = createBackend([
  notesService,
  desktop.shellService,
]);

windows.onConnect((window, pipe) => {
  backend.attach(pipe, {
    transport: "sweetview",
    window: window.id,
  });
});

export const singleInstance = await acquireSingleInstance({
  appId: "com.example.notes",
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  onSecondLaunch: (launch) => desktop.pushLaunch(launch),
});
```

```ts
// frontend/settings-button.ts
import { createIpc } from "@mrowr/ipc";
import { browserTransports } from "@mrowr/ipc.browser";
import { Shell } from "@mrowr/ipc.desktop";

export const ipc = createIpc({
  transports: browserTransports({ url: "/ipc" }),
});

export async function openSettingsIfSupported() {
  const shell = ipc.use(Shell);
  await ipc.ready;

  if (ipc.has(Shell.openWindow)) {
    await shell.openWindow({
      route: "/settings",
      key: "settings",
    });
  }
}
```

---

## 2. `createDesktopHost` & Automatic Partial `Shell` Mapping

`createDesktopHost({ windows, resources?, launchRecipientWindowId?, initialLaunch? })` builds `desktop.shellService` using core `implement.partial(Shell, ...)` so `ipc.has(Shell.<member>)` accurately reflects the exact subset of capabilities supplied by the native host adapter (`DesktopWindowsAdapter` in [`desktop.d.ts`](./desktop.d.ts)):

| `Shell` Member(s) | Advertised by `desktop.shellService` Iff |
|---|---|
| `windows`, `thisWindow`, `windowsChanged` | Always (`windows.listWindows` is required) |
| `openWindow` | `windows.openWindow` is supplied |
| `focusWindow` | `windows.focusWindow` is supplied |
| `closeWindow` | `windows.closeWindow` is supplied |
| `setCloseGuard` | BOTH `windows.closeWindow` AND `windows.confirmClose` are supplied |
| `dialog` AND `finishDialog` | `windows.openDialog` is supplied (ALWAYS both or neither — D5 invariant) |
| `takeLaunches` AND `launched` | Always (fed by `initialLaunch` and `desktop.pushLaunch(launch)`) |
| `pickFiles` | BOTH `windows.pickFiles` AND `resources` are supplied (so `FilePick.url` is always valid) |
| `filesDropped` | BOTH `windows.onFilesDropped` AND `resources` are supplied |
| `command` | Always (fed by `windows.onCommand` and/or `desktop.emitCommand(id, windowId?)`) |

When a web backend omits `desktop.shellService` from `createBackend([...])`, `ipc.has(Shell)` MUST be `false` (except on an undiscovered wildcard transport with `services === null`, which is optimistic per `02-client-api-and-routing.md` §4.3).

---

## 3. Optional Standard `Shell` Service Profile (`D1`–`D10`)

Any host advertising a `Shell` member (whether via `createDesktopHost` or an independent native implementation in Rust/C++/TypeScript) MUST implement its normative semantics below:

### 3.1 Windows (`D1`–`D4`)

- **`D1` — Window identity (`windows`, `thisWindow`):**
  - `windows()` returns a snapshot of all live application windows, including hidden ones. Two top-level windows with three iframes each contribute **two** window entries.
  - `thisWindow()` returns the `WindowInfo` of the window containing the calling document, including when invoked from a relayed iframe (or fails `NOT_FOUND` if the caller has no window).
  - `WindowInfo.id` is opaque, stable across document navigation/reloads, and distinct from `ClientInfo.id` and `ClientInfo.frame`.
- **`D2` — Creation (`openWindow`):**
  - Creates a window at `route` (treating `title`, `width`, `height` as initial preferences) and resolves once the host can address it.
  - When `key` is provided: concurrent and subsequent `openWindow` calls with the same `key` in the same app instance MUST return the existing live window and request its activation WITHOUT resetting its `route`. Closing that window releases `key`. Unkeyed calls create independent windows.
- **`D3` — Focus, close, and guards (`focusWindow`, `closeWindow`, `setCloseGuard`):**
  - `focusWindow({ id })` requests showing and activating window `id` (unknown ID fails `NOT_FOUND`; OS focus stealing rules may still decline foreground focus).
  - `closeWindow({})` (omitted `id`) targets the caller's window; explicit `id` targets that window (unknown ID fails `NOT_FOUND`).
  - `setCloseGuard({ message })` sets the caller's current window close prompt (`null` clears it). On an ordinary close request while non-null, the host MUST prompt for confirmation (`confirmClose`); if the user declines, the window stays open and `closeWindow` rejects with `CANCELLED` (`outcome: "rejected"`). Hosts MUST clear document-owned guards when that document retires/reloads.
- **`D4` — Window list changes (`windowsChanged`):**
  - State signal: MUST deliver the current `WindowInfo[]` snapshot first upon every confirmed registration (including reconnects), then subsequent snapshots when windows open, close, or change `title`/`route`/`focused`/`visible` (coalescing permitted).

### 3.2 Dialogs (`D5`)

- **`dialog` and `finishDialog`:**
  - A host advertising either `dialog` or `finishDialog` MUST advertise and support **both**.
  - `dialog({ route, title?, width?, height? })` opens a dialog window and keeps its call pending for one result.
  - ONLY the opened dialog window may settle it via `finishDialog({ result? })`; the first accepted result completes the opener's `dialog` call.
  - User dismissal without calling `finishDialog` MUST resolve `dialog` with `undefined`.
  - If the opening document/window retires, the host MUST retire the waiter; a late `finishDialog` MUST NEVER settle an unrelated dialog.

### 3.3 Launches and Commands (`D7`–`D8`)

- **`D7` — Launch inbox (`takeLaunches`, `launched`):**
  - Hosts offering launch handoff MUST enqueue the initial launch and every accepted second-instance `LaunchPayload` into the designated recipient window's FIFO inbox BEFORE emitting `launched`.
  - Pending entries MUST survive while that page loads or reloads.
  - `launched` is a void wake-up signal (`signal<void>()`). Upon confirmed registration of `launched`, if entries are already pending in the inbox, the host MUST also emit `launched` so the subscriber immediately drains.
  - `takeLaunches()` atomically drains and returns pending entries in arrival order (returning `[]` when empty). Other windows and relayed panels MUST NOT accidentally drain the designated recipient window's inbox.
  - Process singleton policy, keyed window reuse, and keep-alive-in-tray behavior are independent application choices.
- **`D8` — Commands (`command`):**
  - Occurrence signal delivering `{ id }` for tray/menu/accelerator actions to designated subscriber(s). MUST NOT be replayed on reconnect.

### 3.4 Native Files (`D9`–`D10`)

- **`D9` — File picker (`pickFiles`):**
  - User dismissal MUST resolve with `{ cancelled: true, files: [] }` (distinct from aborting the IPC call via `AbortSignal`, which rejects `CANCELLED`).
  - Selection resolves with `{ cancelled: false, files }`. Unless `multiple === true`, MUST return at most one entry. `title` and `accept` are picker preferences.
  - Every `FilePick` MUST carry `{ name, size, mimeType, url }` where `url` is minted through `@mrowr/ipc.resources` ([`07-resources.md`](./07-resources.md)).
- **`D10` — File drops (`filesDropped`):**
  - Window-targeted occurrence signal. `x` and `y` MUST be CSS pixels relative to the receiving document's viewport at drop time.
  - Closing a different window MUST NOT invalidate resource URLs delivered to a surviving window.

---

## 4. Single-Instance Lock & CLI Forwarding Protocol (`D6`)

Authoritative TypeScript declarations: [`desktop.d.ts`](./desktop.d.ts) (`SingleInstanceHandle`, `singleInstanceEndpoint`, `acquireSingleInstance`).

1. **Guarantees (`D6`):**
   - Selects at most one live primary process per `appId` within the same OS user session.
   - Preserves exact `argv` order, empty string arguments, Unicode characters, and the secondary process's `cwd` (primary resolves relative paths against `launch.cwd`).
   - Secondary returns `{ isPrimary: false, close() {} }` **only** after the primary acknowledges receipt (`"OK\n"`). If handoff fails and the secondary cannot claim primary either, MUST reject rather than falsely acknowledging a lost launch.
   - `handle.close()` MUST be idempotent; a secondary's `close()` MUST NEVER release the primary's claim.
2. **Interoperable OS wire protocol:**
   - `singleInstanceEndpoint(appId)`: replace every character outside `[a-zA-Z0-9._-]` with `_` (`safe`).
     - **Windows:** `\\.\pipe\<safe>`.
     - **POSIX (macOS / Linux):** `${XDG_RUNTIME_DIR || TMPDIR || "/tmp"}/${safe}.sock` (with trailing `/` stripped).
   - **Handoff attempt:** Connect to endpoint (`1500ms` timeout), write UTF-8 line `JSON.stringify({ argv, cwd }) + "\n"`, await `"OK\n"`, close socket, return `{ isPrimary: false, close() {} }`.
   - **Claim primary (only after connect attempt fails):** On POSIX, unlink any stale socket file at endpoint; listen on endpoint; for each secondary connection, buffer until `\n`, parse JSON `{ argv, cwd }`, invoke `onSecondLaunch`, write `"OK\n"`, close secondary socket. On `close()`, stop listener and (on POSIX) unlink endpoint.

---

## 5. Desktop Host Adapter Conventions

These integration requirements apply ONLY to desktop shells hosting WebViews:

- **Primary desktop targets:** Bun main process with custom C++ WebView bindings (Sweetview) or Bun main process with Rust WebView bindings. Both host the exact same `@mrowr/ipc` `Backend` + `@mrowr/ipc.desktop` `DesktopHost` in Bun — swapping C++ WebView bindings for Rust bindings leaves all service handlers and frontend code unchanged.
- **Secondary targets:** Node, Electron, Tauri 2, and Qt (`QWebChannel`).

### Normative Host Adapter Requirements

1. **Pre-script injection:** Inject `window.__sweetipc__` (`Pipe | Promise<Pipe>`, matching `DesktopHostGlobals` in [`desktop.d.ts`](./desktop.d.ts)) into top-level WebView documents BEFORE application scripts execute.
2. **Main-frame-only direct pipe:** Attach the direct host `Pipe` ONLY for each window's **main frame** (e.g., Electron verifies `event.senderFrame === event.sender.mainFrame`). Child iframes MUST traverse the parent's `MessageChannel` relay (`@mrowr/ipc.browser`, [`06-browser.md`](./06-browser.md)) so frame identity and `only` allowlists cannot be bypassed.
3. **Host-assigned `window`:** Attach each window via `backend.attach(pipe, { transport, window: windowId })` using a stable host-owned `windowId`.
4. **Window destroy & reload cleanup:** Fire the pipe's `onClose` (or invoke the detach function returned by `backend.attach`) when a window destroys. Top-level reloads are cleaned up automatically by the backend's second-`hello` teardown rule (`04-pipe-protocol.md` §2.3).
5. **Non-blocking `Range`-capable local files:** Supply a `Resources` instance (`@mrowr/ipc.resources`) backed either by a native custom protocol/asset handler answering `200`/`206 Range` directly from disk or by a `127.0.0.1:0` loopback HTTP Range server behind 128-bit random tokens.
6. **App-lifetime multi-window wakeup:** When a shared backend runs on a worker thread serving `N` native windows (e.g. Sweetview), UI thread wakeup MUST be bound to application lifetime (e.g. a dedicated hidden Win32 message window or main-queue dispatch), NEVER to Window 1's handle, so closing Window 1 never stalls IPC to surviving windows.
