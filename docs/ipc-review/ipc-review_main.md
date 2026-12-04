# Sweetview IPC Review (`main`)

Audit of the IPC architecture, dual-target (web + webview) app pattern, doc-vs-code discrepancies, host-vs-host inconsistencies, and runtime bugs on branch `main` (commit `1246944a`).

---

## 1. How IPC works on `main`

### The shared contract (`@n1h/sweetview/ipc`)

Files: `src/ipc/frame.ts`, `src/ipc/service.ts`, `src/ipc/bridge.ts`, `src/ipc/memory.ts` (docs: `docs/ipc.md`). Zero runtime dependencies.

- **Contract types:**
  - `MethodMap = Record<string, [params: unknown, result: unknown]>` (at most one argument; `void`/`undefined` means no argument — `createBridge` passes `params[0] ?? null`).
  - `EventMap = Record<string, unknown>` (event name → payload).
- **Wire frames (`Frame`):**
  - `CallFrame`: `{ kind: "call"; seq: string | null; method: string; params: unknown }` (`seq: null` = fire-and-forget, no reply).
  - `ReplyFrame`: `{ kind: "reply"; seq: string; ok: true; result: unknown } | { kind: "reply"; seq: string; ok: false; error: string }`.
  - `EventFrame`: `{ kind: "event"; name: string; payload: unknown }`.
- **Backend (`defineService<M, E>(setup)`):**
  - `setup(emit)` runs once synchronously and returns `{ methods, endSession?, dispose? }`.
  - Handlers receive `(params, ctx)` where `ctx = { session: { id: string; kind: "webview" | "web" } }`.
  - Methods are resolved via `Object.hasOwn(def.methods, method)`; unknown methods reject with `Error("unknown method <name>")`.
  - `emit(name, payload, to?)` invokes `onEvent` listeners synchronously. Omitting `to` broadcasts to all sessions; specifying `to` targets that session id.
- **Page (`createBridge<M, E>(transport)`):**
  - Wraps a `Transport` (`kind`, `call`, `notify`, `onEvent`) into a typed `Bridge<M, E>` exposing `kind`, `rpc(method, ...params)`, `notify(method, ...params)`, and `on(name, fn)`.
- **In-process test transport (`memoryTransport(service, session?)`):**
  - Calls `service.call` directly with no JSON serialization (passes values by reference), defaults session to `{ id: "memory-<n>", kind: "web" }`, delivers events synchronously inside `emit`, and exposes `close()`.

### Webview desktop transport (`createWebviewApp` + `hostService` + `webviewTransport`)

Files: `src/app.ts`, `src/worker.ts`, `src/page.ts`, `src/ring.ts`, `src/messages.ts`, `src/webview-lib.ts` (docs: `docs/app.md`, `docs/worker.md`, `docs/page.md`).

Because `app.run()` calls `webview_run` (blocking OS event loop: `[NSApp run]` on macOS, `GetMessage` on Windows), Bun's event loop on the UI thread is frozen while `run()` is active. The async `Service` therefore runs in a Bun `Worker` via `hostService(service)`, while the UI thread owns the window, native OS APIs, and synchronous `uiMethods`.

*(Alternative: an app may omit `app.run()` and drive OS events with `runEventLoop()` on a Bun timer, keeping Bun's event loop alive on the UI thread without a worker.)*

Communication crosses five legs:

| Leg | Mechanism | Implementation |
|---|---|---|
| **1. Page → UI thread** | `webview_bind` (`window.__sweetview_rpc`) | `createWebviewApp` calls `webview.bindRaw("__sweetview_rpc", (seq, req) => ...)` (`src/app.ts:310-327`), where `req` is JSON `[method, params]`. `webviewTransport()` (`src/page.ts:22-48`) invokes `window.__sweetview_rpc(method, params)`. |
| **2. UI thread → Worker** | `worker.postMessage` | Synchronous enqueue (works while blocked in OS loop). Sends one `InitMessage` (`{ kind: "init", ring, webviewHandle, drainCallbackPtr, libPath }`, `src/app.ts:291-292`, `src/messages.ts:6-12`), then `CallFrame`s. |
| **3. Worker → UI thread** | `SharedArrayBuffer` SPSC `Ring` + `webview_dispatch` | Frames are UTF-8 JSON-encoded and written length-prefixed (4-byte little-endian uint32 + bytes) into `Ring` (default 1 MiB, `src/ring.ts`). The worker `dlopen`s `libPath` for `webview_dispatch` (`src/worker.ts:53-58`) and uses `ring.claimWakeup()` (`Atomics.compareExchange` on a pending flag) to coalesce wakeups of the UI thread's `JSCallback` drain callback (`src/app.ts:258-274`). If full, `Ring.write()` blocks the worker via `Atomics.wait`. |
| **4. UI thread → Page (replies)** | `webview.return(seq, status, json)` | Status `0` resolves the page's Promise with `JSON.stringify(result ?? null)`; status `1` rejects with `JSON.stringify({ message })`, which `webviewTransport` wraps into `new Error(message)`. |
| **5. UI thread → Page (events)** | `webview.eval` (`window.__sweetview_emit`) | Evaluates `__sweetview_emit(name, payload)` with U+2028/U+2029 escaped and `undefined` payload converted to `null` (`src/app.ts:255-256`). The first `webviewTransport()` call installs `window.__sweetview_emit` (unless already defined) backed by a page-wide listener set (`src/page.ts:20-27`). |

Dispatch priority on the UI thread (`src/app.ts:312-327`):
1. `uiMethods` (own property, truthy): runs synchronously on UI thread; returning a Promise/thenable rejects with `<method>: a UI-thread method must return synchronously; this one returned a Promise`. Never reaches the worker.
2. `worker`: forwarded as `{ kind: "call", seq, method, params }` to `hostService`, which runs every call under the fixed session `{ id: "webview", kind: "webview" }` (`src/messages.ts:16`).
3. Neither: rejects with `<method>: this window has no worker and no UI-thread method of that name`.

UI-thread helpers on `WebviewApp`:
- `app.onEvent(fn)`: taps worker events before forwarding to the page (`src/app.ts:268-269`).
- `app.emit(name, payload)`: pushes an event directly from UI thread to page (does not fire `app.onEvent`).
- `app.call(method, ...params)`: posts `{ kind: "call", seq: null, method, params: params[0] ?? null }` directly to the worker (bypasses `uiMethods`).

### Dual-target app structure (realtime web app + Sweetview desktop app)

Reference demo: `demos/web-app/`.

1. **Shared types-only contract** (`demos/web-app/packages/web-app-backend/src/protocol.ts`): exports `Methods` and `Events` types only.
2. **Transport-agnostic backend** (`demos/web-app/packages/web-app-backend/src/index.ts`): uses `defineService<Methods, Events>` from `@n1h/sweetview/ipc`. Broadcasts shared state with `emit(name, payload)` and scopes per-client state/events by `ctx.session.id` (`emit(name, payload, ctx.session.id)` + `endSession`). Must include stub/throwing handlers for desktop-only methods that `uiMethods` intercepts on desktop.
3. **Single frontend with transport detection** (`demos/web-app/packages/web-app-frontend/src/bridge.ts`): picks `isWebview() ? webviewTransport() : wsTransport()`, wraps in `createBridge<Methods, Events>(transport)`, and exposes `inApp = bridge.kind === "webview"` (plus duck-typed `onClose` for WebSocket disconnect UI). Only `@n1h/sweetview` loads the optional `@n1h/sweetview-webview-bun` peer dependency; browser-side modules (`ipc`, `page`, `ipc-ws/client`) pull in no Bun or FFI code.
4. **Two thin entry points:**
   - **Web server** (`demos/web-app/web.ts`): wraps `createService()` with `wsHost(service)` from `@n1h/sweetview/ipc-ws/server`, serves static assets + upgrades `/ws` in `Bun.serve`.
   - **Desktop app** (`demos/web-app/app.ts` + `demos/web-app/app-worker.ts`): worker calls `hostService(createService())`; UI thread calls `createWebviewApp({ ..., worker, uiMethods })`, wires tray/notifications/native dialogs, and calls `app.run()`.

---

## 2. Where the docs contradict reality

| Doc location & claim | Actual behavior in code |
|---|---|
| **`docs/ipc.md:69`** — *"Every frame a transport carries, as JSON... The page's transport matches each `ReplyFrame` to its call by `seq`."* | **False for webview and memory.** No `CallFrame`, `ReplyFrame`, or `EventFrame` crosses between UI thread and page. The page sends `[method, params]` via `webview_bind` (`src/page.ts:30`, `src/app.ts:310-311`), gets raw result or `{ message }` via `webview_return` (`src/app.ts:265-266`), and gets events via `webview.eval("__sweetview_emit(...)")` (`src/app.ts:255-256`). Only UI↔worker and WebSocket use `Frame`. |
| **`docs/ipc.md:273, 293`** — `notify` sends *"no reply"* and *"failures are not reported to the caller."* | **False for `webviewTransport`.** `src/page.ts:42` calls `call(method, params)` over `__sweetview_rpc` with a real `seq` — the worker sends a `ReplyFrame` through the ring, `webview.return` runs, and failures are logged on the page. |
| **`docs/ipc.md:145`** — *"Nothing is buffered"* for `emit`. | **False for `hostService`.** `src/worker.ts:20-28` buffers frames emitted before `InitMessage` into `beforeInit[]` and flushes them on `init` (`src/worker.ts:59-67`). |
| **`docs/ipc.md:196`** — *"A host calls [`endSession`] when a client goes away."* | **False for `hostService`.** It never calls `service.endSession()` (or `dispose()`) on quit, window close, or page reload. |
| **`docs/page.md:42`** — Events emitted before the first `webviewTransport()` call *"find no `__sweetview_emit` and are lost."* | **Inaccurate / understated.** `src/app.ts:256` calls `webview.eval("__sweetview_emit(...)")` with no guard (`window.__sweetview_emit?.(...)`), throwing an uncaught `ReferenceError` in the webview. |
| **`docs/worker.md:35`** — *"When `dlopen` fails, the worker throws and the UI thread logs `sweetview: the worker failed: <message>`."* | **False once `app.run()` starts.** `run()` blocks Bun's event loop on the UI thread, so `worker.onerror` (`src/app.ts:303`) cannot fire while the app is running. |
| **`docs/worker.md:56`** — `RangeError` / `TypeError` on a call with `seq` *"becomes an error reply."* | **False when the error reply itself fails in `send()`.** `src/worker.ts:44` does not guard `send()` inside `catch`, so an oversized error message becomes an unhandled rejection and hangs the caller forever. |
| **`README.md:141-143`** — *"A page that also runs in a browser picks `wsTransport()` when `isWebview()` is false, and that is the only place it knows the difference."* | **False even in `demos/web-app`.** The demo branches on `inApp` across `App.tsx`, `WatchCard.tsx`, and `NotificationsCard.tsx`, duck-types `"onClose" in transport` in `bridge.ts:18`, and maintains 5 throwing/no-op stubs in `web-app-backend/src/index.ts:81-93` for desktop `uiMethods`. |
| **`docs/app.md:54` vs `docs/app.md:79`** | **Self-contradiction 25 lines apart:** line 54 says `runEventLoop` is *"verified on macOS, and on Windows by `demos/native-tabs`"*, while line 79 says *"macOS; Windows not yet"*. |
| **`docs/app.md:9`** | Omits `pumpEvents`, `quitEventLoop`, `runEventLoop`, `setActivationPolicy`, `ActivationPolicy`, and `EventLoopOptions` from the root `@n1h/sweetview` export list even though `src/index.ts:8` exports them. |
| **`docs/app.md:218`** | Claims `webview_create` failure without `window` throws `sweetview: webview_create failed (is the WebView2 runtime installed?)`; `src/app.ts:214-216` only appends the WebView2 hint on `win32` (macOS throws `sweetview: webview_create failed`). |

---

## 3. Broken host parity — one host implements it, the other throws / no-ops / drops it (bugs)

The contract promises a single `Service` and `Bridge` across hosts, but the **Webview host** (`createWebviewApp` + `hostService` + `webviewTransport`) and **WebSocket host** (`wsHost` + `wsTransport`) repeatedly violate each other's surface with one-sided features, throwing `NotImplemented`-style stubs, silent no-ops, and incompatible semantics. **Every row below is a bug in the dual-host abstraction, not an acceptable "difference":**

| Feature / Contract behavior | Host that implements it | Host that breaks / throws / no-ops / drops it |
|---|---|---|
| **UI-thread / native methods (`uiMethods`)** | **Webview host** intercepts `uiMethods` synchronously on the UI thread before the worker sees them (`src/app.ts:312-327`). | **WebSocket host has no equivalent.** Forces the shared `Service` to carry fake `NotImplemented`-style throwing stubs (e.g. `throw new Error("no native folder picker outside the app...")` and `throw new Error("system notifications come from the desktop app, not the web")` in `demos/web-app/packages/web-app-backend/src/index.ts:81-93`). Worse, `uiMethods` is optional (`Partial`-like), so omitting one on desktop silently falls through to the throwing stub at runtime. |
| **Session teardown (`service.endSession`) & shutdown (`service.dispose`)** | **WebSocket host** calls `service.endSession(id)` on every disconnect (`src/ipc-ws/server.ts:98`) and lets the app run `service.dispose()` on shutdown. | **Webview host never calls either.** `hostService` (`src/worker.ts`) never invokes `endSession` (not on quit, close, or page reload) and never invokes `dispose` — `shutdown()` hard-kills the worker via `worker.terminate()` (`src/app.ts:299`). Any cleanup in `Service` is silently dead code on desktop. |
| **Multi-client sessions, broadcast `emit()`, and `to` targeting** | **WebSocket host** gives each tab a distinct session (`ws-<n>`) sharing one `Service` with broadcast and targeted `emit(name, payload, to)`. | **Webview host hardcodes a single `{ id: "webview", kind: "webview" }` session per isolated `Worker`** (`src/messages.ts:16`). Multiple desktop windows cannot share one `Service` or receive its broadcasts (forcing manual UI-thread broadcast hacks like `demos/desktop-pet/app.ts:100-171`), and any `emit(..., to)` with `to !== "webview"` is silently dropped (`src/worker.ts:34`). |
| **Transport lifecycle (`ready`, `onClose`, `close`)** | **WebSocket client (`WsTransport`)** implements `ready`, `onClose`, and `close` (`src/ipc-ws/client.ts:7-13`). | **Webview client (`webviewTransport`) omits all three** (`src/page.ts:39-47`), forcing callers to duck-type `"onClose" in transport` (`demos/web-app/packages/web-app-frontend/src/bridge.ts:18`). |
| **Fire-and-forget `notify()` (`seq: null`)** | **WebSocket host** sends `seq: null` with no reply and logs handler errors on the **server** (`src/ipc-ws/client.ts:90`, `src/ipc-ws/server.ts:108-111`). | **Webview client does not implement fire-and-forget:** `webviewTransport().notify` calls `__sweetview_rpc` with a real `seq`, generates a full `ReplyFrame` round-trip through the ring, and logs errors on the **page** (`src/page.ts:42`). |
| **`void` / `undefined` RPC results & event payloads** | **WebSocket host** preserves `undefined` (`JSON.stringify` omits `undefined` keys; `src/ipc-ws/server.ts:105`, `client.ts:59`). | **Webview host mutates `undefined` into `null`** (`result ?? null`, `payload ?? null`; `src/app.ts:256, 265, 323`). |
| **Unserializable / oversized `emit()`** | **WebSocket host** catches, logs, and drops unserializable events without throwing out of `emit()` (`src/ipc-ws/server.ts:58-64`). | **Webview worker throws synchronously out of `service.emit()`** after `init` (`src/worker.ts:29-36`), crashing the backend caller and aborting later `onEvent` listeners. |
| **Unserializable RPC result error format** | **WebSocket host** replies with `` `${seq}: the result is not serialisable: ${err.message}` `` (`src/ipc-ws/server.ts:60`). | **Webview worker** replies with raw `JSON.stringify` `TypeError` message (`src/worker.ts:29, 43`). |
| **Payload size ceiling (> 1 MiB)** | **WebSocket host** accepts payloads up to Bun's WebSocket limit (no 1 MiB cap). | **Webview worker throws `RangeError`** for any worker→UI frame > `ringBytes - 4` (default 1 MiB, `src/ring.ts:47`), while UI→worker (`postMessage`) has no 1 MiB cap. |
| **Backpressure under consumer stall** | **WebSocket host** uses non-blocking `ws.send()`. | **Webview worker blocks synchronously in `Atomics.wait()`** when the ring fills (`src/ring.ts:52`), freezing the backend event loop. |
| **Early events (before client is connected/ready)** | **WebSocket host** drops them immediately with no error (`src/ipc-ws/server.ts:69-77`). | **Webview worker** buffers them in `beforeInit[]` until `init` (`src/worker.ts:20-28`), then UI thread runs unguarded `webview.eval("__sweetview_emit(...)")` (`src/app.ts:256`) which throws an uncaught `ReferenceError` if the page hasn't booted yet. |
| **Window without `worker`** | **WebSocket host** always routes every method to `Service`. | **Webview host** rejects any non-`uiMethods` RPC with `... has no worker and no UI-thread method of that name` (`src/app.ts:315`) and turns `app.call()` into a `console.error` no-op (`src/app.ts:351`). |
| **Wire format at page boundary** | **WebSocket host** carries `CallFrame` / `ReplyFrame` / `EventFrame` JSON. | **Webview host** uses `webview_bind` args, `webview_return`, and `webview.eval("__sweetview_emit(...)")` — not `Frame` JSON. |

*(Note: `memoryTransport` is a **third** incompatible implementation — no JSON serialization, passes by reference, delivers events synchronously inside `emit`, rejects with raw thrown values instead of `new Error(message)`, and `notify` silently swallows all errors in `src/ipc/memory.ts:23`.)*

---

## 4. Runtime bugs & hazards in the IPC implementation

1. **Worker crash hangs all RPCs permanently** (`src/app.ts:303, 314`): `createWebviewApp` tracks no pending `seq` map, and `worker.onerror` cannot fire while `app.run()` blocks Bun's event loop. Any worker crash leaves every pending and future `bridge.rpc()` hanging forever.
2. **Unhandled rejection on oversized error reply hangs the RPC** (`src/worker.ts:44`): `send()` in `handle`'s `catch` block is unguarded.
3. **Throwing `app.onEvent` listener strands remaining ring frames** (`src/app.ts:258-272`): `acknowledgeWakeup()` clears `PENDING = 0` before draining; an exception in `taps` aborts the drain loop, skips `emit()` for that event, and leaves subsequent already-written frames stranded until another worker write wakes the UI thread.
4. **Blocking UI-thread dialog/menu + full ring freezes the worker** (`src/ring.ts:45-53`): While the UI thread blocks in a modal dialog (e.g. `pickFolder`), `drain` cannot run; filling the ring blocks the worker indefinitely in `Atomics.wait()`.
5. **Unguarded `webview.eval("__sweetview_emit(...)")`** (`src/app.ts:255-256`): Throws uncaught `ReferenceError` in the page if an event arrives before `webviewTransport()` runs or during page reload.
6. **Duplicate `@n1h/sweetview/page` bundle / HMR silently breaks events** (`src/page.ts:20-27`): `window.__sweetview_emit ??= ...` keeps the first module instance's closure over its private `listeners` `Set`; a second instance silently receives no events.
7. **`createBridge` leaks its transport subscription** (`src/ipc/bridge.ts:27`): Discards the unsubscribe handle from `transport.onEvent` and offers no `dispose`/`close`.
8. **Uncaught event/close listener breaks fan-out everywhere**: One throwing listener aborts delivery to all remaining listeners in `defineService` (`src/ipc/service.ts:48`), `createBridge` (`src/ipc/bridge.ts:27`), `webviewTransport` (`src/page.ts:26`), `wsTransport` (`src/ipc-ws/client.ts:62`), and `wsTransport.onClose` (`src/ipc-ws/client.ts:40-41`, which also skips `closeListeners.clear()`).
9. **`wsHost.close()` leaves `upgrade()` open** (`src/ipc-ws/server.ts:117-130`): After `close()`, new WebSockets still upgrade, get added to `sockets`, and run RPCs against `service`, while silently receiving no events because `off()` already unsubscribed.
10. **`wsHost` default `Origin` check ignores scheme** (`src/ipc-ws/server.ts:48`): Compares `new URL(origin).host === req.headers.get("host")` only, allowing an `http://` origin to match an `https://` host.
11. **`wsHost` does not validate `CallFrame` field types** (`src/ipc-ws/server.ts:91-114`): Checks `frame.kind === "call"` but never validates `typeof frame.method === "string"` or `frame.seq === null || typeof frame.seq === "string"`.
12. **`wsTransport` has no reconnection, heartbeat, or call timeouts** (`src/ipc-ws/client.ts`): Any disconnect permanently kills the transport.
13. **Unused ring + `JSCallback` allocated when `worker` is omitted** (`src/app.ts:251-274`): Even a `uiMethods`-only window allocates a 1 MiB `SharedArrayBuffer` and a `JSCallback` drain callback that will never be used.
14. **Leaky `uiMethods` typing**: `uiMethods` is optional (`Partial`-like, `src/app.ts:37`), so forgetting to register a desktop-only method on the UI thread compiles cleanly and silently falls through to the worker's throwing web stub at runtime.
