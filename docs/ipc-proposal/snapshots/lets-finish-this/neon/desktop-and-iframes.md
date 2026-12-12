# Desktop Architecture: N Windows × 3 Iframes, Huge Files & Shell Adapters

This document covers everything specific to turning web apps into solid, multi-window desktop applications — grounded in `@n1h/sweetview` (Bun + custom C++ webview bindings) and cleanly mappable to **Electron**, **Tauri 2**, **Rust (`wry`)**, and **C++ Qt (`QWebChannel`)**.

---

## 1. N Windows × 3 Iframes Talking to ONE Shared Backend

Having 4 native windows open at once, each containing 3 iframes (16 live views total), all talking to the **same** backend is completely normal for a real desktop app (split panes, inspectors, preview frames, embedded tools). Here is how it works with **zero security-theater bloat**.

```text
                    ┌──────────────────────────────────────────┐
                    │       ONE Shared Backend Router          │
                    │  (1 Bun Worker on Sweetview, or Server)  │
                    │                                          │
                    │  Tracks every view by (windowId, frameId)│
                    │   • win-1:main, win-1:iframe-1..3        │
                    │   • win-2:main, win-2:iframe-1..3        │
                    │   • win-3:main, win-3:iframe-1..3        │
                    └────────────▲────────────────▲────────────┘
                                 │                │
          ┌──────────────────────┘                └──────────────────────┐
          │ Native Window 1 (WebView)                                    │ Native Window 2 (WebView)
          │  Top frame (win-1:main) — owns native channel                │  Top frame (win-2:main)
          │   ├─ iframe-1 ──(MessagePort)──┐                             │   ├─ iframe-1 ──(MessagePort)──┐
          │   ├─ iframe-2 ──(MessagePort)──┼─► stamps frameId ─► host    │   ├─ iframe-2 ──(MessagePort)──┼─► host
          │   └─ iframe-3 ──(MessagePort)──┘                             │   └─ iframe-3 ──(MessagePort)──┘
          └──────────────────────────────────────────────────────────────┘
```

### How it works in ~60 lines of code

1. **Top-level window** calls `ipc.enableIframeBridge()` once in `src/ipc.ts` (when `window === window.top`).
2. **Every iframe** runs the **exact same** `createIpc({ transports: [autoHost(), ...] })`. Inside `autoHost()`:
   - Sees `window !== window.top`.
   - Creates a `MessageChannel`, posts `{ t: "ipc:iframe-attach" }` + `port2` to `window.parent` (targeting `location.origin` by default, or explicit `parentOrigins` if cross-origin).
   - Runs the standard `createMuxTransport(port1)` over that port!
3. **Parent page** receives the `MessagePort`:
   - Checks `event.origin === location.origin` (or an explicitly configured allowed origin) and verifies `event.source` belongs to a live `<iframe>`.
   - Assigns a `frameId` (`iframe.dataset.ipcFrame || iframe.name || "iframe-" + n`).
   - Relays frames straight onto the parent's host pipe stamped with `frameId` — **zero parent-side server emulation, zero re-encoding of payloads, zero 32/4/64 permit pools**.
4. **Backend router** (`router.attachPipe`) automatically maintains a lightweight `ConnectedEndpoint` per `(windowId, frameId)`:
   - Handlers see the real, host-assigned `ctx.caller`:
     ```ts
     type Caller = {
       readonly clientId: string;  // e.g. "win-2:iframe-3"
       readonly windowId: string;  // e.g. "win-2" (assigned by host, NEVER from payload)
       readonly frameId: string;   // "main" | "iframe-1" | ...
       readonly kind: "desktop" | "web" | "host";
       readonly auth?: unknown;
     };
     ```
   - Backend can query `router.windowIds()` and `router.clients()` at any time (and the desktop shell owns the authoritative native window list, including hidden or loading windows).
   - Backend can target emits and reverse calls cleanly:
     - `ctx.emit("changed", { noteId }, note)` → **all** subscribed views across all N windows and all 3N iframes.
     - `ctx.emitTo(Target.window(ctx.caller.windowId), ...)` → **only** the calling window (main + its 3 iframes, or `{ includeIframes: false }` for main only).
     - `ctx.emitTo(Target.client(ctx.caller.clientId), ...)` → **only** that exact iframe.
     - `ctx.emitTo(Target.mainFrames, ...)` → **only** top-level window frames.
5. **Teardown isolation:** When `iframe-2` navigates or unmounts (`pagehide` / port close / `detach()`), the parent sends `{ t: "frame_close", frameId: "iframe-2" }`. The backend aborts **only** `iframe-2`'s in-flight calls and removes **only** `iframe-2`'s subscriptions. Sibling iframes and the parent window are untouched.
6. **Optional allowlist (only when you embed a semi-trusted/third-party iframe):**
   - Pass `allow: new Set(["notes.get", "notes.changed"])` when attaching that specific iframe (`ipc.attachIframe(iframeEl, { origin: "https://plugin.example", allow })`).
   - The parent filters `welcome.ops` (so `ipc.can` inside the iframe is accurate) and rejects any disallowed `call`/`sub`/`stream`/`ch_open` with `FORBIDDEN` before it reaches the host. **~15 lines of code, opt-in, zero ceremony for your own same-origin iframes.**
7. **Bonus in plain browsers:** Calling `enableIframeBridge()` in a browser tab with HTTP+SSE or WebSocket ALSO shares the tab's single SSE/WS connection across all 3 iframes — avoiding HTTP/1.1's 6-connection limit automatically!

---

## 2. Optional `shellService` (Desktop Features That Degrade Cleanly on Web)

Keep desktop-only capabilities in their own optional service contract (`@n1h/ipc/shell`). Plain web servers don't register it, so `ipc.can(shellService, ...)` is simply `false`:

```ts
export interface WindowInfo {
  id: string;
  title: string;
  route: string;
  focused: boolean;
  visible: boolean;
}

export interface FileRef {
  id: string;      // opaque host-minted handle (never accept raw paths from frontend!)
  name: string;
  size: number;
  mime: string;
  url?: string;    // Range-capable URL for <video>, <audio>, <img>, PDFs, or fetch(Range)
}

export const shellService = defineService("shell", {
  calls: {
    listWindows:  call<void, WindowInfo[]>(),
    openWindow:   call<{ route: string; title?: string; width?: number; height?: number }, { windowId: string }>(),
    focusWindow:  call<{ windowId: string }, void>(),
    closeWindow:  call<{ windowId?: string }, void>(), // defaults to caller's window
    pickFiles:    call<{ accept?: string[]; multiple?: boolean; directory?: boolean }, { cancelled: boolean; files: FileRef[] }>(),
    pickSaveFile: call<{ suggestedName?: string }, { cancelled: boolean; file?: FileRef }>(),
    setTray:      call<{ tooltip?: string; menu?: TrayMenuItem[] }, void>(),
  },
  signals: {
    windowsChanged: signal<void, WindowInfo[]>(),
    // Cold-start & warm CLI/deep-link launches (buffered in host until first subscriber attaches!)
    launch:         signal<void, { argv: string[]; cwd: string; urls: string[] }>(),
    trayAction:     signal<void, { id: string }>(),
    filesDropped:   signal<void, { files: FileRef[]; x: number; y: number }>(),
  },
  clientCalls: {
    beforeClose: clientCall<void, { allow: boolean; reason?: string }>({ mode: "all" }),
    menuCommand: clientCall<{ id: string }, { handled: boolean }>({ mode: "single" }),
  },
});
```

### Multi-window cooperation (lightweight alternative to Qt docking)
Window A calls `shell.openWindow({ route: "/inspector/clip-42" })`. Both Window A and the new Inspector window subscribe to `notes.on.changed({ noteId: "clip-42" })` (or `workspace.on.selectionChanged`). Edits in either window go to the shared backend once and update every open window & iframe immediately. Neither window knows the other's address or transport.

---

## 3. Single-Instance + CLI `argv`/`cwd` Forwarding (Zero C++ Needed in Bun!)

Remember the three independent knobs of a real desktop app:
- `singleInstance: true | false` — do second launches forward to the running process?
- `windows: "multiple" | "single"` — can one process own multiple windows?
- `keepAliveInTray: true | false` — does closing the last window quit or stay alive in the system tray?

Instead of writing 150 lines of Win32 `WM_COPYDATA` + hidden `WS_EX_TOOLWINDOW` + UIPI `ChangeWindowMessageFilterEx` C++ code, **Bun already supports Windows named pipes (`\\.\pipe\<appId>`) and Unix domain sockets (`${tmpdir}/<appId>.sock`) natively via `Bun.listen({ unix })` / `Bun.connect({ unix })`!**

```ts
// ~40 lines of pure Bun TypeScript — works on Windows, macOS, and Linux with ZERO TCP ports!
const pipePath =
  process.platform === "win32"
    ? `\\\\.\\pipe\\${appId}-instance`
    : `${os.tmpdir()}/${appId}-${process.getuid?.() ?? 0}.sock`;

export async function claimSingleInstance(
  onSecondLaunch: (launch: { argv: string[]; cwd: string }) => void,
): Promise<{ isPrimary: boolean; close(): void }> {
  // 1. Try forwarding to an existing primary instance
  try {
    const payload = JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\n";
    const acked = await sendToExistingPipe(pipePath, payload, 1500);
    if (acked) return { isPrimary: false, close() {} };
  } catch {
    // No live primary (remove stale Unix socket file if present)
    if (process.platform !== "win32") await unlink(pipePath).catch(() => {});
  }

  // 2. We are the primary: bind the named pipe / Unix socket
  const server = Bun.listen({
    unix: pipePath,
    socket: {
      data(socket, chunk) {
        const msg = JSON.parse(new TextDecoder().decode(chunk).trim());
        onSecondLaunch({ argv: msg.argv, cwd: msg.cwd });
        socket.write("ok\n");
        socket.end();
      },
    },
  });
  return { isPrimary: true, close: () => server.stop(true) };
}
```

**Handling the cold-start race:**
- Keep a small in-memory `launchBuffer` in the host (`max 32` items).
- Both the initial `process.argv` launch AND any forwarded second-instance launch go through `dispatchLaunch({ argv, cwd, urls })`.
- If a primary window is already subscribed to `shell.on.launch`, deliver immediately (and restore/focus the window).
- If the window is still booting (or the app is sitting in the tray with 0 windows), open/show the primary window and flush `launchBuffer` inside `onSubscribe.launch` via `emitInitial` as soon as the UI subscribes!

---

## 4. The 40 GB Video Problem (Giant Files Without Blowing Up RAM)

Match how Electron and Tauri 2 actually solve giant files — **two tools, both behind opaque `FileRef` handles**:

| Need | Tool | Why |
|---|---|---|
| `<video>`, `<audio>`, `<img>`, PDFs, random-access byte slices (`Range`) | **`FileRef.url`** served via custom protocol / HTTP `206 Partial Content` | Browser engine streams & seeks natively; **0 IPC frames**, **0 base64**, **0 JS RAM buffering** for a 40 GB file. |
| Streaming uploads, generated exports, NDJSON/LLM tokens, reading bytes into JS | **`streamOut` / `streamIn`** (`Uint8Array` chunks, 64 KiB + 16-chunk credit window) | O(1 MiB) bounded memory; cancels cleanly on `AbortSignal`. |
| Copy / transcode / hash / thumbnail a 40 GB local file | **Normal RPC `call`** that runs host-side near the file and emits progress via `signal` | Don't move 40 GB into the renderer just to hash or resize it! |

**Security rule (simple, effective, zero ceremony):** The frontend never sends arbitrary file paths to read. Files enter via `shell.pickFiles`, `shell.on.filesDropped`, or backend-managed workspace directories; the host mints an opaque random `FileRef.id` in a `Map<id, { path, mime, size }>` and serves bytes only for minted IDs.

---

## 5. Concrete Adapter Plans for Every Target Shell

### A. Refactored `@n1h/sweetview` (Bun + Custom C++ WebView — Primary Target)

Today `@n1h/sweetview` already has `Webview`, `webview_set_asset`, `webview_set_background_color`, `Ring` (`SharedArrayBuffer`), `src/native` (tray, notifications, overlays, folder picker, menus, `runEventLoop`), and multi-webview tabs (`demos/native-tabs`).

To run this IPC with **N windows × 3 iframes talking to ONE shared backend**:

1. **Architecture:**
   - **UI thread (main Bun thread):** Owns the OS event loop, `Map<windowId, ManagedWindow>`, native tray/menus/pickers, and drains the `SharedArrayBuffer` ring.
   - **ONE shared Backend Worker** (instead of 1 Worker per window!): Runs `createRouter()` and all your Bun backend services (`bun:sqlite`, `Bun.file`, etc.) on a live Bun event loop. *(Lightweight single-window/tray apps can also run the router on the UI thread with `runEventLoop` and zero Worker.)*
   - **UI → Worker:** `worker.postMessage({ kind: "ipc", windowId, frame })` (synchronous enqueue even while blocked in OS loop).
   - **Worker → UI:** Non-blocking `Ring.tryWrite` (with an in-memory overflow queue instead of `Atomics.wait`, so a modal dialog never stalls the Worker!) + one coalesced `webview_app_dispatch` wakeup.
2. **Only 3 small, pragmatic C++ additions to `sweetview-webview`** *(down from the 8-part C1–C8 monster!)*:
   1. **App-level dispatch + multi-window lifetime (`webview_app_dispatch`, non-terminating window close):** Closing window #1 removes it from the registry without calling `webview_terminate` while window #2 or the tray is alive; Worker wakes the UI thread through an app-level target rather than a specific `webview_t` that might close.
   2. **Raw ordered string channel (`webview_set_ipc_handler` / `webview_post_ipc`) + navigation-commit hook:** Uses WebView2 `WebMessageReceived`/`PostWebMessageAsString` and WKWebView `WKScriptMessageHandler`/`evaluateJavaScript` so each message arrives tagged with `windowId`, and reloading/navigating a window cleanly tears down old subscriptions. *(Note: you can prototype Day 1 on top of existing `webview_bind` + `webview_eval` before touching C++!)*
   3. **Async file-slice media responder (`webview_set_media_handler`):** Serves `https://media.sweetview.localhost/<id>` (WebView2 `WebResourceRequested` deferral + file `IStream`) and `sweetview-media://localhost/<id>` (WKWebView `WKURLSchemeHandler` reading 256 KiB chunks off-thread) with HTTP `206` Range support. *(Note: Day 1 before touching C++, `FileRef.url` can point at a loopback-only `Bun.serve` media route with random per-session token — swapping to zero-TCP C++ later changes **zero** frontend or service code!)*

### B. Electron (~80 LOC adapter)

- **Main process:** Runs the exact same `createRouter()` (works identically under Node!). On window creation, either:
  - **Simplest (MessagePort Mux):** Transfer a `MessageChannelMain` port to the preload script via `webContents.postMessage("ipc-port", null, [port2])` and call `router.attachPipe(electronPortPipe(port1), { windowId, kind: "desktop" })`. Supports raw binary `Uint8Array` natively with zero base64!
  - **Alternative (native invoke/send):** Wrap `ipcMain.handle("ipc:call", ...)` + `webContents.send("ipc:event", ...)` — validate `event.senderFrame` against the window registry.
- **Preload:** Exposes `globalThis.__n1hIpcConnect` (a single function returning the `DuplexPipe`) via `contextBridge.exposeInMainWorld`.
- **Giant files:** `protocol.handle("app-media", (req) => mediaResponse(req))` returning a Range-sliced `Response` backed by `fs.createReadStream`.
- **Single-instance:** `app.requestSingleInstanceLock({ argv, cwd })` + `second-instance` event fed into the same `dispatchLaunch`.

### C. Tauri 2 (~100 LOC adapter)

Two clean options depending on whether your backend is Rust:
- **Option 1 (Idiomatic Tauri 2 — calls via `invoke`, signals/streams via `tauri::ipc::Channel`):**
  - Frontend `tauriTransport()` implements `TransportAdapter` directly:
    - `call(op, input)` → `invoke("ipc_call", { op, input })` (Rust command receives invoking `WebviewWindow` automatically for trusted `windowId`!).
    - `subscribe(op, topic, onEvent)` → creates a `new Channel()`, passes it to `invoke("ipc_sub", { op, topic, channel })`; Tauri delivers ordered items straight to `channel.onmessage`!
    - `streamOut(op, input)` → `Channel<InvokeResponseBody::Raw>` (binary, zero base64!) or bounded range reads via `tauri::ipc::Response`.
    - Reverse calls (`beforeClose`) → `window.on_window_event(CloseRequested)` emits a targeted event with a `reqId` and awaits `invoke("ipc_reverse_reply", { reqId, result })`.
  - Giant files: Tauri's built-in `asset:` protocol (`convertFileSrc`) or `register_asynchronous_uri_scheme_protocol`.
  - Single-instance: `tauri-plugin-single-instance` feeding `(argv, cwd)` into the same `launch` buffer.
- **Option 2 (Rust `wry` custom shell):**
  - Attach the exact same 12-frame JSON Mux over `with_ipc_handler` + `evaluate_script`, and serve giant media via `with_asynchronous_custom_protocol`.
  - Define Rust payloads as ordinary `#[derive(Serialize, Deserialize)] #[serde(rename_all = "camelCase")]` structs — **no proc-macro compiler war**; verify TS↔Rust wire shapes with a handful of shared JSON fixtures!

### D. C++ Qt (`QWebChannel` — ~70 LOC adapter)

This IPC's `call` + `signal` vocabulary was literally shaped by Qt:
- Expose a thin `QObject` bridge (`IpcBridge`) over `QWebChannel` with:
  - `Q_INVOKABLE QVariant call(QString op, QJsonValue input)` (or async `callId` + `callReply(int id, bool ok, QJsonValue payload)` signal so long calls never block the Qt GUI thread!)
  - `Q_INVOKABLE void subscribe(int id, QString op, QJsonValue topic)` + `Q_INVOKABLE void unsubscribe(int id)`
  - `signals: void eventEmitted(int id, QJsonValue data);`
- Frontend `qtTransport(qWebChannelObj)` implements `TransportAdapter` in ~50 lines and registers `globalThis.__n1hIpcConnect` — **exact same frontend bundle runs inside Qt WebEngine!**
- Giant files: `QWebEngineUrlSchemeHandler` streaming `QFile` slices with `206` Range support.
