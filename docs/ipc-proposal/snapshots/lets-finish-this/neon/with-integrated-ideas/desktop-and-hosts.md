# Desktop Architecture: N Windows × 3 Iframes, Huge Files & Host Adapters

This blueprint covers everything needed to turn web apps into real multi-window desktop apps — grounded directly in `@n1h/sweetview`'s actual `src/` architecture (**zero C++ changes on day one**) and cleanly mapped to **Electron**, **Tauri 2**, **Rust (`wry`)**, and **C++ Qt (`QWebChannel`)**.

---

## 1. N Windows × 3 Iframes on ONE Shared Backend

Multiple open native windows, each embedding several iframes (inspectors, preview panels, split views), all talking to **one shared backend**, with zero security-theater bloat:

```text
                      ┌─────────────────────────────────────────────┐
                      │         ONE Shared Backend Instance         │
                      │  (1 Bun Worker on Sweetview, or Web Server) │
                      │                                             │
                      │  Tracks every view by (window, frame):      │
                      │   • win-1, win-1:iframe-1..3                │
                      │   • win-2, win-2:iframe-1..3                │
                      │   • win-3, win-3:iframe-1..3                │
                      └─────────────▲────────────────▲──────────────┘
                                    │                │
            ┌───────────────────────┘                └───────────────────────┐
            │ Native Window 1 (WebView)                                      │ Native Window 2 (WebView)
            │  Top frame (win-1) — owns native Pipe / WS / SSE               │  Top frame (win-2)
            │   ├─ iframe-1 ──(MessagePort)──┐                               │   ├─ iframe-1 ──┐
            │   ├─ iframe-2 ──(MessagePort)──┼─► stamps f + checks `only`    │   ├─ iframe-2 ──┼─► stamps f
            │   └─ iframe-3 ──(MessagePort)──┘                               │   └─ iframe-3 ──┘
            └────────────────────────────────────────────────────────────────┘
```

### Two parent modes (same-origin zero-ceremony, or explicit + allowlisted)

```ts
// Mode A — Zero-ceremony for your own same-origin iframes (in src/ipc.ts):
if (window === window.top) ipc.enableIframeBridge();

// Mode B — Explicit iframe with optional cross-origin + member allowlist:
const detach = ipc.relayIframe(iframeEl, {
  name: "inspector",
  origin: "https://panels.local",          // defaults to location.origin
  only: [Notes.get, Notes.changed],        // omit for trusted same-origin iframes!
});
```

Inside every iframe, the page uses the **exact same `createIpc({ url: "/ipc" })`** bootstrap:
1. Detects `window.parent !== window`, opens a `MessageChannel`, and posts `{ sweetipc: "connect" }` + `port2` to `window.parent` (targeting `location.origin` by default).
2. Parent checks `event.origin` and `event.source === iframe.contentWindow`, tears down any previous attachment if the iframe reloaded, stamps `f: frameName` onto every outbound op, filters the manifest by `only` (so `ipc.has` inside the iframe is exact), and rejects disallowed ops with `FORBIDDEN` before they reach the backend.
3. Backend registers a lightweight `ClientInfo` (`{ id: "<parentId>:<frame>", transport, window, frame }`) — giving you:
   - **Colliding local IDs never cross-talk** across any number of windows and iframes.
   - **True frame-level targeting:** `emitTo((c) => c.window === "win-1" && c.frame === "iframe-2")`, `emitTo((c) => c.window === "win-2")`, `emitTo((c) => !c.frame)` (main frames only), or `emitTo(ctx.client.id)`.
   - **End-to-end `sub.ready` confirmation & reconnect recovery:** parent never synthesizes `{ t: "ok" }` on receipt of an iframe's `sub`; it forwards `{ t: "ok" }` only after the upstream backend confirms registration. When the parent's WS or SSE connection drops and reconnects, active relayed iframe signal subscriptions are restored and independently re-confirmed automatically while in-flight calls and streams fail cleanly without replay.
   - **Isolated single-iframe teardown:** when one iframe reloads, detaches, or unmounts, parent sends `{ t: "frame_close", f }` (or `POST /ipc/frame-close` on HTTP+SSE) — aborting ONLY that iframe's in-flight calls, streams, and subscriptions while siblings and the parent keep running.
   - **Shared connections in browsers too:** 3 iframes in a browser tab share the parent's **1** WebSocket or **1** multiplexed SSE stream (avoiding HTTP/1.1's 6-connection cap automatically).

*Proven live in both [`verify.ts`](./verify.ts) (15 scenarios including 3 windows × 3 iframes = 12 views, HTTP+SSE iframe sharing, reconnect recovery, and end-to-end iframe `sub.ready`) and real headless Chrome in [`browser-verify.ts`](./browser-verify.ts) (2 isolated Chrome windows × 3 real DOM `<iframe>`s = 8 views over 2 WebSockets).*

---

## 2. Optional `Shell` Service (Desktop Features That Degrade Cleanly)

Desktop-only features live in an ordinary optional service (`Shell` in [`sweetipc.ts`](./sweetipc.ts)). Web servers don't register it, so `ipc.has(Shell.*)` is cleanly `false`:

```ts
export const Shell = defineService("shell", {
  // Multi-window (key = singleton window: reopening focuses the existing one)
  windows:        call<void, WindowInfo[]>(),
  thisWindow:     call<void, WindowInfo>(),
  openWindow:     call<{ route: string; key?: string; title?: string; width?: number; height?: number }, WindowInfo>(),
  focusWindow:    call<{ id: string }>(),
  closeWindow:    call<{ id?: string }>(), // defaults to caller's window
  windowsChanged: signal<WindowInfo[]>(),

  // Modal dialog that returns a value (one long-lived call, zero result-store races!)
  dialog:         call<{ route: string; title?: string; width?: number; height?: number }, unknown>(),
  finishDialog:   call<{ result?: unknown }>(),

  // Cold-start + warm second-instance CLI handoff (inbox pattern: zero missed launches!)
  takeLaunches:   call<void, { argv: string[]; cwd: string }[]>(),
  launched:       signal<void>(),

  // Unsaved-changes guard (push state ahead of time — no reverse-call RPC needed!)
  setCloseGuard:  call<{ message: string | null }>(),

  // Native file pickers, drag-drop, menus/tray
  pickFiles:      call<{ title?: string; accept?: string[]; multiple?: boolean }, { cancelled: boolean; files: FilePick[] }>(),
  filesDropped:   signal<{ files: FilePick[]; x: number; y: number }>(),
  command:        signal<{ id: string }>(),
});
```

### Why these three desktop patterns beat heavy IPC primitives
- **Multi-window cooperation (lightweight Qt docking):** Window A calls `shell.openWindow({ route: "/inspect/clip-42", key: "inspect:clip-42" })`. Both windows subscribe to `notes.on.changed({ noteId: "clip-42" })`. Windows never know each other's handles — everything converges through the shared backend.
- **Close guard without backend-to-page RPC:** the page calls `shell.setCloseGuard({ message: dirty ? "Discard unsaved changes?" : null })`. The shell intercepts OS close synchronously and shows the native prompt (and maps 1:1 to `beforeunload` in browsers). If an app ever wants a custom HTML modal on close, it's 5 lines on top of a targeted signal + a reply call — no 4th wire primitive required.
- **Race-free cold/warm CLI launch inbox:** the shell stores incoming `{ argv, cwd }` payloads in an inbox and emits `Shell.launched`. On startup and whenever notified, the page drains `await shell.takeLaunches()`. Works identically for the 1st launch while loading and the 50th warm launch, and survives reloads.

---

## 3. Pure-Bun Single-Instance + `{ argv, cwd }` Forwarding (Zero C++!)

Instance policy (`single` vs `multiple`), window count (`single` vs `multiple`), and last-window behavior (`quit` vs `tray`) are three independent app options.

Single-instance lock + `{ argv, cwd }` forwarding takes **~45 lines of pure Bun** (`acquireSingleInstance` in [`sweetipc.ts`](./sweetipc.ts)) — **zero Win32 `WM_COPYDATA` C++**:
- **Windows:** `\\.\pipe\<appId>` via `Bun.listen({ unix })` / `Bun.connect({ unix })`.
- **macOS / Linux:** `$XDG_RUNTIME_DIR/<appId>.sock` (or `$TMPDIR/<appId>.sock`), removing stale socket files only after a connect attempt fails.
- Second process connects, writes `{ argv, cwd }\n`, waits for `OK\n`, and exits cleanly; primary restores/focuses its window, pushes `{ argv, cwd }` into the launch inbox, and emits `Shell.launched`.
- *Proven live on Windows in Scenario 11 of [`verify.ts`](./verify.ts).*

---

## 4. Giant Files (40 GB Video, Archives, Downloads)

**Never push megabytes or gigabytes through JSON IPC.** Return a `Range`-capable URL via `ctx.fileUrl(path)` and let the browser engine's native media pipeline and `fetch` handle seeking, streaming, and cancellation:

```ts
// Backend handler
openVideo({ id }, ctx) {
  const clip = library.get(id);
  return { url: ctx.fileUrl(clip.path, { type: "video/mp4" }), size: clip.size };
}

// Frontend: <video src={url} controls /> seeks a 40 GB file immediately!
// Need the last 64 KiB index of a 40 GB archive in JS? One round trip:
const tail = await fetch(url, { headers: { range: "bytes=-65536" } }).then((r) => r.arrayBuffer());
```

- **Web mount (`backend.web()`):** serves `/ipc/file/<128-bit-token>/<name>` with full `200`/`206 Partial Content` (slice & suffix ranges) and `backend.revokeFileUrl(url)`.
- **Sweetview Day 1 (zero C++):** lazy `Bun.serve({ hostname: "127.0.0.1", port: 0 })` in the Worker, started only if a handler calls `ctx.fileUrl(...)`, serving `Bun.file(path).slice(start, end)` behind a 128-bit random token.
- **Sweetview later (zero listening ports):** one optional C++ function `webview_set_asset_file(w, url_path, mime, file_path)` answering `Range` requests straight from disk on the page's own origin. Zero frontend or backend code changes — `ctx.fileUrl` simply swaps its returned URL.
- **Uploads:** on desktop, `shell.pickFiles()` / drag-drop hands the backend the file directly (zero bytes cross IPC); on web, use a normal HTTP `PUT`/`POST` upload URL.

---

## 5. Concrete Host Adapters (~25–60 LOC Each)

Every desktop shell only implements the 3-method `Pipe` (`send`, `onMessage`, `onClose`) plus a `fileUrlProvider`.

### A. Sweetview (`Bun + C++ WebView`) — ZERO C++ Changes on Day 1!

Grounded in Sweetview's actual `src/app.ts`, `src/worker.ts`, `src/ring.ts`, and `src/native/win32/message-window.ts`:

```text
 Window "main"       ─┐  bindRaw("__sweetipc_post")  ┌──────────────────────────┐  worker.postMessage   ┌───────────────────────┐
 Window "inspector"  ─┼─────────────────────────────▶│ UI Thread (OS event loop)│──────────────────────▶│ ONE Shared Bun Worker │
 Window "w3"         ─┘  webview.eval("__sweetipc_   │  • owns N webviews       │  1 shared Ring + wake │  createBackend([...]) │
                         recv(text)")  ◀─────────────│  • app-lifetime wakeup   │◀──────────────────────│  pipe per window id   │
                                                     └──────────────────────────┘                       └───────────────────────┘
```

- **Page init script (`webview_init`, runs before app scripts on every load):**
  ```js
  (() => {
    let deliver = () => {};
    window.__sweetipc_recv = (text) => deliver(text);
    window.__sweetipc__ = {
      send: (text) => void window.__sweetipc_post(text),
      onMessage: (cb) => { deliver = cb; },
    };
  })();
  ```
- **UI thread (`src/app.ts` refactor to multi-window host):**
  - Starts **one** shared Worker and **one** `Ring` (`src/ring.ts` untouched!).
  - Each window registers `webview.bindRaw("__sweetipc_post", (seq, req) => { webview.return(seq, 0, "null"); const [text] = JSON.parse(req); worker.postMessage({ kind: "frame", window: winId, text }); })`.
  - **App-lifetime UI wakeup (survives Window 1 closing with zero C++!):**
    - **Windows:** Sweetview *already* has `createMessageWindow()` in `src/native/win32/message-window.ts`! Create one hidden message window at app start; the Worker wakes it via `PostMessageW(hwnd, WM_APP + 1, 0, 0)` (survives every webview window closing!).
    - **macOS:** under `runEventLoop()` (Bun's timer loop), no Worker is even required; under blocking `NSApp run`, dispatch via `dispatch_async_f(dispatch_get_main_queue(), ...)` or wake through any live webview handle.
  - On drain, read `{ window, text }` records from the `Ring` and call `webview.eval("__sweetipc_recv(" + asJsLiteral(JSON.stringify(text)) + ")")` on the target window (silently skipping already-closed windows).
  - On window destroy, post `{ kind: "closed", window: winId }` to the Worker (and call `discardQuit()` on Windows so closing one window doesn't exit the loop!).
- **Worker (`src/worker.ts`, ~20 lines):**
  ```ts
  export function hostBackend(backend: Backend) {
    const pipes = new Map<string, { deliver(t: string): void; close(): void }>();
    self.onmessage = ({ data }) => {
      if (data.kind === "closed") return void pipes.get(data.window)?.close();
      let entry = pipes.get(data.window);
      if (!entry) {
        let deliver = (_: string) => {};
        const closers: (() => void)[] = [];
        backend.attach(
          { send: (text) => writeToRing({ window: data.window, text }), onMessage: (cb) => (deliver = cb), onClose: (cb) => closers.push(cb) },
          { transport: "native", window: data.window },
        );
        entry = { deliver: (t) => deliver(t), close: () => (pipes.delete(data.window), closers.forEach((c) => c())) };
        pipes.set(data.window, entry);
      }
      entry.deliver(data.text);
    };
  }
  ```
- **Optional later C++ upgrades (only when measurements justify them):**
  1. `webview_set_asset_file(w, url_path, mime, file_path)` — eliminates the Day-1 loopback file server port for 40 GB media.
  2. Native postMessage channel (`chrome.webview.postMessage` / `WKScriptMessageHandler`) — avoids `webview_bind` Promise overhead per frame if profiling ever shows a bottleneck.

### B. Electron (~30 lines)

```ts
// preload.ts
import { contextBridge, ipcRenderer } from "electron";
contextBridge.exposeInMainWorld("__sweetipc__", {
  send: (text: string) => ipcRenderer.send("sweetipc", text),
  onMessage: (cb: (text: string) => void) => {
    const fn = (_ev: unknown, text: string) => cb(text);
    ipcRenderer.on("sweetipc", fn);
    return () => ipcRenderer.removeListener("sweetipc", fn);
  },
});

// main.ts
const peers = new Map<number, (t: string) => void>();
ipcMain.on("sweetipc", (event, text: string) => {
  if (event.senderFrame !== event.sender.mainFrame) return; // iframes relay through parent
  const wc = event.sender;
  let deliver = peers.get(wc.id);
  if (!deliver) {
    let onMsg = (_: string) => {};
    const closers: (() => void)[] = [];
    backend.attach(
      { send: (t) => void (!wc.isDestroyed() && wc.send("sweetipc", t)), onMessage: (cb) => (onMsg = cb), onClose: (cb) => closers.push(cb) },
      { transport: "electron", window: String(BrowserWindow.fromWebContents(wc)?.id) },
    );
    deliver = (t) => onMsg(t);
    peers.set(wc.id, deliver);
    wc.once("destroyed", () => (peers.delete(wc.id), closers.forEach((c) => c())));
  }
  deliver(text);
});
```
Big files: register a custom scheme via `protocol.handle("app-file", ...)` backed by `net.fetch(pathToFileURL(path))` and plug it into `fileUrlProvider`.

### C. Tauri 2 (~30 lines)

```ts
// Tauri init script (bundled into a tiny plugin or imported before createIpc):
import { Channel, invoke } from "@tauri-apps/api/core";
let deliver = (_: string) => {};
const down = new Channel<string>();
down.onmessage = (text) => deliver(text);
window.__sweetipc__ = invoke("plugin:sweetipc|open", { down }).then(() => ({
  send: (text: string) => void invoke("plugin:sweetipc|post", { text }),
  onMessage: (cb: (text: string) => void) => { deliver = cb; },
}));
```
Rust plugin exposes two commands (`open(webview, down)` and `post(webview, text)`) dispatching the 11 JSON frames with `webview.label()` as `window`. Big files use Tauri's `convertFileSrc` / custom protocol. If your Tauri app runs a Bun sidecar backend instead of Rust, you don't even need the plugin — point `createIpc({ url })` at the sidecar.

### D. Rust (`wry`) (~35 lines)

- `WebViewBuilder::with_initialization_script(...)` installs `window.__sweetipc__` calling `window.ipc.postMessage(text)`.
- `with_ipc_handler` feeds inbound JSON frames into the Rust dispatcher tagged with your window ID.
- Outbound frames call `webview.evaluate_script("__sweetipc_recv(<json-string>)")` on the UI thread.
- Big files use `with_asynchronous_custom_protocol` answering `Range` requests directly from disk.

### E. C++ Qt (`QWebChannel`) (~30 lines)

```cpp
class IpcBridge : public QObject {
  Q_OBJECT
public slots:
  void post(const QString &text);      // page -> host
signals:
  void message(const QString &text);   // host -> page
};
```
```js
window.__sweetipc__ = new Promise((resolve) =>
  new QWebChannel(qt.webChannelTransport, ({ objects }) =>
    resolve({ send: (t) => objects.ipc.post(t), onMessage: (cb) => objects.ipc.message.connect(cb) }),
  ),
);
```
Big files use `QWebEngineUrlSchemeHandler` answering `Range` requests. Qt's own native `QObject`s can sit right beside it whenever you want to dip into Qt widgets.
