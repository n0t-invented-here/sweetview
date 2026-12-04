# Sweetview IPC Review: `v1-rust-rewrite` (including Electron & Tauri 2 Adapters)

Audit of IPC on `v1-rust-rewrite` (`14be5cda`) relative to `v1-drafting` (`b6213ce6`) and `main` (`1246944a`), plus a full inspection of the Electron (`@n1h/sweetview-ipc-electron`) and Tauri 2 (`@n1h/sweetview-ipc-tauri`) adapter packages and demos.

---

## 1. Sweetview IPC changes on `v1-rust-rewrite` (vs `v1-drafting`)

Core files unchanged from `v1-drafting`:
- `packages/sweetview-ipc/src/{frame.ts,memory.ts,index.ts}` — **identical**.
- `packages/sweetview-ipc-ws/src/{server.ts,client.ts,index.ts}` — **identical**.
- `packages/sweetview/src/page.ts` — **identical**.
- `packages/sweetview-ipc/src/{service.ts,bridge.ts}` — only widened `SessionKind` and `TransportKind` from `"webview" | "web"` to `"webview" | "web" | "electron" | "tauri"`.

Actual changes in Sweetview's own webview IPC:
1. **Rust-backed worker wakeup on Windows (`worker-wake.ts`, `webview-host.ts`):**
   - `InitMessage` replaced raw `webviewHandle`/`drainCallbackPtr`/`drainToken`/`libPath` with `wake: WorkerWake`:
     - **Windows:** `{ kind: "native", token: number }` — worker loads the Rust N-API binding and calls `wakeNative(token)` to post to the UI thread's signal window (`packages/sweetview/src/worker-wake.ts:11-15`).
     - **macOS:** `{ kind: "library", ... }` — still uses `bun:ffi` `webview_dispatch` via `./darwin-worker-wake` (unported).
2. **Windows-only partial fixes gated behind `macosKeepsTagPath()` (`packages/sweetview/src/app.ts:313-344`):**
   - `callEventListeners()` wraps each `app.onEvent` listener in `try/catch` on **Windows** (collecting errors to throw after `drain()` finishes, so remaining ring frames are no longer stranded). On **macOS**, `macosKeepsTagPath()` keeps the old unguarded loop — a throwing listener still aborts `drain()` and strands queued ring frames.
   - `unrefWorker()` and `printsWorkerFailure()` likewise apply only on **Windows**, leaving macOS on the old behavior.
3. **Second reserved RPC `"__sweetview.drawn"`** (`packages/sweetview/src/app.ts:144-150, 921-940`): injected script calls `window.__sweetview_rpc("__sweetview.drawn", id)` for first-paint cloaked window reveal on Windows.

**Everything else broken on `v1-drafting` is still broken on `v1-rust-rewrite`:**
- Unguarded `raw.eval("__sweetview_emit(...)")` (`app.ts` still throws `ReferenceError` on early/reload events).
- `webviewTransport().notify()` is still a full RPC round-trip (`page.ts:42`).
- `hostService` still never calls `service.endSession()` or `service.dispose()` and still hardcodes one immortal `"webview"` session per isolated `Worker`.
- `Ring.write()` still blocks the worker in `Atomics.wait()` when the UI thread stalls in a modal dialog.
- `createBridge` still leaks its `transport.onEvent` subscription; `window.__sweetview_emit ??=` still breaks on duplicate bundle/HMR; throwing listeners still abort fan-out in `service.ts`, `bridge.ts`, `page.ts`, and `ipc-ws/client.ts`.
- `wsHost` still skips `method`/`seq` validation and ignores `Origin` scheme; `wsTransport` still has no reconnect, heartbeat, or timeouts.
- Tabbed vs non-tabbed `createApp()` still returns the same `App<M, E>` type while throwing on `openTab()` or no-oping `emit()`/`notify()`/`onEvent()` depending on `{ tabs: true }`.
- Unused 1 MiB `Ring` is still allocated when `worker` is omitted.

---

## 2. The Transition Adapter Packages (Electron & Tauri 2)

Both adapter packages exist on `v1-rust-rewrite` (and **only** on `v1-rust-rewrite` — neither exists on `main` or `v1-drafting`). Both are marked unpublished in `README.md:27`.

### A. `@n1h/sweetview-ipc-electron` (`packages/sweetview-ipc-electron`)

Files: `channel.ts`, `preload.ts`, `client.ts`, `server.ts`, `index.ts`, `electron.test.ts`; docs: `docs/ipc-electron.md`; demo: `demos/web-app-electron/`.

- **What it actually provides:**
  - Full TypeScript implementation for all three Electron processes with zero `"electron"` imports (structural `IpcMainLike`, `IpcRendererLike`, `ContextBridgeLike`, `WebContentsLike`) and zero Bun APIs:
    - `electronHost(service, ipcMain, options?)` (`server.ts:259-372`): runs a `Service` directly in Electron's Node main process.
    - `exposeSweetviewIpc({ contextBridge, ipcRenderer }, key?)` (`preload.ts:114-117`): exposes `window.sweetviewIpc = { send(text), onMessage(fn) }` and sends `sweetview-ipc:hello` on every page load.
    - `isElectron(key?)` + `electronTransport(api?)` (`client.ts:137-204`): JSON `Frame` transport over `window.sweetviewIpc`.
- **Where it is actually better than Sweetview's own webview host:**
  - Multi-window shared `Service` with broadcast + `to`-targeted events (`server.ts:341-349`).
  - Fresh session (`electron-<n>`) per page load; calls `service.endSession()` on **both** reload (via `hello`) and `webContents` `"destroyed"` (`server.ts:270-284`).
  - True `seq: null` fire-and-forget `notify()`, real JSON `Frame`s end-to-end, no 1 MiB ring limit, no `Atomics.wait()` blocking.
- **Bugs, traps & migration blockers:**
  1. **Any `Bun.*` API in your `Service` breaks in Electron's Node main process.** `demos/web-app/packages/web-app-backend/src/index.ts:53-61` had to be patched with `typeof Bun === "undefined"` guards just to run in Electron. Any service using `Bun.file`, `Bun.sqlite`, `Bun.spawn`, etc. cannot move to Electron without being rewritten.
  2. **All Sweetview `uiMethods` / `deferredUiMethods` break (throwing `NotImplemented` stubs):** `electronHost` has no UI-thread method override layer, and `demos/web-app/packages/web-app-frontend/src/bridge.ts:20` sets `inApp = bridge.kind === "webview"` (`false` in Electron). Folder picker, notifications, and tray theme sync are all dead/throwing stubs in `demos/web-app-electron`.
  3. **No `frame.method` / `frame.seq` type validation** (`server.ts:318`): same bug as `wsHost` — checks `frame.kind === "call"`, never validates `method` or `seq`.
  4. **No host-disconnect notification (`onClose`):** if the main process calls `electronHost.dispose()`, pending `electronTransport` calls on the page hang forever.
  5. **Throwing event listener aborts fan-out** (`client.ts:164`): unguarded `for (const fn of eventListeners)`.
  6. **Unauthenticated `hello` kills active session for that `webContents`** (`server.ts:270-275, 304-307`): `ELECTRON_HELLO_CHANNEL` immediately ends the current session for `event.sender.id` (even if triggered from a subframe on the same `webContents`).
  7. **Early broadcast events lost if `electronHost` is created after preload `hello`:** session is created lazily on the first call (`server.ts:321`).

### B. `@n1h/sweetview-ipc-tauri` (`packages/sweetview-ipc-tauri`)

Files: `client.ts`, `index.ts`, `tauri.test.ts`; docs: `docs/ipc-tauri.md`; demo: `demos/web-app-tauri/`.

- **What it actually provides — critical reality check:**
  - **It is a 108-line client-only wrapper (`client.ts`). There is NO server/backend adapter and NO Rust crate.**
  - Transitioning a Sweetview app to Tauri 2 does **NOT** let you reuse your TypeScript `Service` at all — you must **rewrite the entire backend in Rust** and **copy-paste `demos/web-app-tauri/src-tauri/src/sweetview_ipc.rs`** out of the demo folder into your app.
  - Even the repo's own `demos/web-app-tauri/src-tauri/src/backend.rs:483-489` did **not** implement the demo backend — it returns `Err(...)` (`NotImplemented` stubs) for `watch.start`, `pick.folder`, `notify.status`, `notify.onChanges`, and `notify.test`!
- **Bugs, traps & hazards in `@n1h/sweetview-ipc-tauri`:**
  1. **Depends on private, undocumented Tauri internals** (`client.ts:44-67`): accesses `window.__TAURI_INTERNALS__.invoke("plugin:event|listen" / "plugin:event|unlisten")`, `transformCallback`, `metadata.currentWebview.label`, and `window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener` directly instead of `@tauri-apps/api`. Any internal Tauri 2 event-plugin change breaks it silently.
  2. **`dispose()` does NOT reject in-flight `call()`s** (`client.ts:103-108`): unlike `electronTransport().dispose()` and `wsTransport().dispose()`, calls already past `await ready` continue waiting on `invoke()` and still resolve/reject after `dispose()`.
  3. **`notify()` is NOT fire-and-forget on the wire** (`client.ts:95-98`): awaits `ready` and calls `invoke("sweetview_ipc", { frame: { ..., seq: null } })`, performing a full Tauri command round-trip returning `null`. Errors split across two places: `invoke`/frame errors log `<method> not sent:` in the **page** console; method errors log `<method> failed:` to Rust **stderr** (`sweetview_ipc.rs:182`).
  4. **Does not verify `reply.seq === frame.seq`** (`client.ts:91-93`).
  5. **Throwing event listener aborts fan-out** (`client.ts:75`): unguarded `for (const fn of eventListeners)`.
  6. **Reload does NOT end the session:** `docs/ipc-tauri.md` admits a reloaded webview keeps the same label, and `demos/web-app-tauri/src-tauri/src/main.rs:279-284` only calls `end_session` on `WindowEvent::Destroyed` — leaking per-page state on reload (unlike Electron's `hello` and WebSocket's socket close).
  7. **Demo Rust command is synchronous** (`demos/web-app-tauri/src-tauri/src/main.rs:241`): runs on Tauri's main thread and calls `.lock().unwrap()` on a `Mutex` (panic on poison).

---

## 3. Five-Host Parity Matrix on `v1-rust-rewrite` (Every Row Is a Parity Bug)

With Electron and Tauri added on `v1-rust-rewrite`, Sweetview now has **five** transports (`webview`, `web`, `electron`, `tauri`, `memory`) — and **no two of them implement the same surface or semantics**:

| Behavior / Surface | `webview` | `web` (`ws`) | `electron` | `tauri` | `memory` |
|---|---|---|---|---|---|
| **Backend reusable?** | Yes (Bun Worker) | Yes (Bun main) | Only if zero `Bun.*` APIs (Node main) | **No — must rewrite backend in Rust & copy demo `.rs` file** | Yes (in-process) |
| **Client transport extra API** | *(none)* | `ready`, `onClose`, `dispose` | `dispose` | `ready`, `dispose` | `dispose` |
| **`dispose()` rejects in-flight `call()`?** | N/A (no `dispose`) | Yes (`"websocket closed"`) | Yes (`"transport disposed"`) | **No** (in-flight `invoke` still settles) | **No** (only future calls reject) |
| **`void` / `undefined` RPC result** | **`null`** | **`undefined`** | **`undefined`** | **`null`** | **`undefined`** |
| **`undefined` event payload** | **`null`** | **`undefined`** | **`undefined`** | **`null`** (JSON `Value::Null`) | **`undefined`** |
| **`notify()` wire behavior** | Full RPC with `seq` + reply; error logged on **page** | `seq: null`, no reply; error logged on **server** (dropped if closing while connecting) | `seq: null`, no reply; error logged on **server** | Full `invoke` round-trip (`seq: null` → returns `null`); transport error on **page**, handler error on **stderr** | Calls handler, **silently swallows all errors** |
| **Session end on close** | **Never called** | Yes (`close`) | Yes (`destroyed`) | Manual (`WindowEvent::Destroyed`) | Yes (`dispose`) |
| **Session end on page reload** | **Never called** (leaks) | Yes (new WS) | Yes (`hello` channel) | **No** (same label; leaks unless app hooks `on_page_load`) | N/A |
| **Multi-window shared `Service`** | **No** (1 Worker per window/tab) | Yes | Yes | Yes (in Rust) | Yes |
| **`uiMethods` / `deferredUiMethods` / `onRequest` / `signalReady`** | Supported (webview-only) | **None** — `Service` throws `NotImplemented` stubs; `signalReady` silent no-op | **None** — `Service` throws `NotImplemented` stubs; `signalReady` silent no-op | **None** — Rust demo returns `Err(...)` stubs (`watch.start` too!); `signalReady` silent no-op | **None** |
| **Unserializable RPC result error** | `sweetview worker: reply could not be sent: ...` | `<seq>: the result is not serialisable: ...` | `<seq>: the result is not serialisable: ...` | Rust `serde_json` / `Err` | Never serialized (passes by reference) |
| **Malformed frame handling** | N/A (internal) | Silently ignored (no `method`/`seq` validation) | Silently ignored (no `method`/`seq` validation) | Rejects `invoke` with `Err("sweetview_ipc: ...")` | N/A |
| **Wire format at page boundary** | `webview_bind` + `webview_return` + `eval("__sweetview_emit")` | JSON `Frame`s | JSON `Frame`s | `{ frame: CallFrame }` → `ReplyFrame` + Tauri `EventFrame` | Direct JS call |
| **Backpressure** | Worker blocks on `Atomics.wait()` (1 MiB ring + base64 chunking) | Non-blocking | Non-blocking | Async/sync Tauri invoke | Direct call |

---

## 4. Verdict on the "Easy Transition to Tauri 2 or Electron" Claim

- **Electron (`@n1h/sweetview-ipc-electron`):** Genuinely functional TypeScript transport (and cleaner than Sweetview's own webview host for sessions/reloads/multi-window), **but** transitioning a real Sweetview app still breaks on: (1) any `Bun.*` API in the backend, (2) every `uiMethods` / `deferredUiMethods` / `onRequest` / native feature (all become throwing stubs because `inApp` is `bridge.kind === "webview"`), and (3) `undefined` vs `null` + transport lifecycle API differences.
- **Tauri 2 (`@n1h/sweetview-ipc-tauri`):** Only keeps the **frontend `bridge.rpc` / `bridge.on` calls** working (via undocumented `__TAURI_INTERNALS__` hooks). There is **no** backend package, **no** Rust crate, and **zero** backend reuse — moving to Tauri 2 means throwing away the entire TypeScript `Service` and rewriting it in Rust while copy-pasting `sweetview_ipc.rs` from a demo.
- **Across all hosts:** Even the five client transport interfaces don't agree on `{ ready, onClose, dispose }`, `void` results flip between `null` and `undefined` depending on host, and every desktop-only capability still relies on one host implementing it while every other host throws `NotImplemented`-style errors or silently no-ops.
