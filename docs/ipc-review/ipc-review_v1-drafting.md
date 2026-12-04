# Sweetview IPC Review: `v1-drafting` vs `main`

Comparison of the IPC architecture, fixes, doc accuracy, remaining host-vs-host inconsistencies, and runtime bugs on `v1-drafting` (`b6213ce6`) relative to `main` (`1246944a`).

---

## 1. Summary

`v1-drafting` keeps the **same core IPC contract and dual-host split** as `main` — `service.ts` and `bridge.ts` are byte-for-byte identical, `wsTransport` only renames `close()` → `dispose()`, and `webviewTransport` only adds `signalReady()`.

What `v1-drafting` actually changed is **webview worker transport hardening** (crash propagation over the ring, > 1 MiB chunking, dispatch-during-shutdown synchronization, `deferredUiMethods`, and HTTP `onRequest` multiplexed over the same ring) plus fixing `wsHost.dispose()` and documenting some of the host divergences in `docs/ipc.md` rather than unifying them.

---

## 2. Structural & API changes (`main` → `v1-drafting`)

- **Package split:**
  - `src/ipc/*` → `@n1h/sweetview-ipc` (`packages/sweetview-ipc/src/*`), re-exported by `@n1h/sweetview/ipc`.
  - `src/ipc-ws/*` → `@n1h/sweetview-ipc-ws` (`packages/sweetview-ipc-ws/src/*`), re-exported by `@n1h/sweetview/ipc-ws`.
- **API renames:**
  - `createWebviewApp` → `createApp` / `WebView.attach(window, options)` (`packages/sweetview/src/app.ts`).
  - `app.call(...)` → `app.notify(...)` (`packages/sweetview/src/app.ts:943`) for UI→worker fire-and-forget (`seq: null`).
  - `close()` → `dispose()` on `memoryTransport`, `wsHost`, and `wsTransport` (`packages/sweetview-ipc/src/memory.ts:111`, `packages/sweetview-ipc-ws/src/server.ts:143`, `packages/sweetview-ipc-ws/src/client.ts:107`).
  - `memoryTransport().dispose()` is now idempotent, clears listeners, rejects subsequent `call()`s with `Error("<method>: transport disposed")`, and makes `notify()` a no-op (`packages/sweetview-ipc/src/memory.ts:93-117`).
- **`deferredUiMethods`** (`packages/sweetview/src/app.ts:55, 292-297, 699-727, 824-828`): synchronous UI-thread handlers queued via `webview_dispatch` onto the next native tick so modal dialogs (e.g. `pickFolder` in `demos/web-app/app.ts:66-68`) do not run re-entrantly inside `webview_bind`. Defining the same method in both `uiMethods` and `deferredUiMethods` throws.
- **`signalReady()`** (`packages/sweetview/src/page.ts:57-60`, `packages/sweetview/src/app.ts:812-822`): sends reserved RPC `"__sweetview.ready"` over `__sweetview_rpc` to cancel `readyTimeoutMs`, run `onReady`, and reveal `showOnReady` windows.
- **Conditional `__sweetview_rpc` binding** (`packages/sweetview/src/app.ts:800-808`): direct-URL webviews with no `uiMethods`, `deferredUiMethods`, `worker`, or ready hooks do not bind `__sweetview_rpc`.
- **Dynamic HTTP `onRequest` multiplexed over the same `Ring`** (`packages/sweetview/src/request-response.ts`, `packages/sweetview/src/worker.ts:490-525, 589-591`, `packages/sweetview/src/app.ts:427-481, 759-797`):
  - `onRequest: "worker"` forwards native requests via `worker.postMessage({ kind: "http-request", ... })` to `hostService(service, { onRequest })` or `hostRequestHandler(handler)`.
  - Worker returns binary response frames prefixed with `0x00` (complete, multi-part, or `ReadableStream` streaming) over the same `Ring` as JSON IPC frames.

---

## 3. `main` IPC bugs fixed on `v1-drafting`

1. **Worker crashes no longer hang RPCs forever** (`packages/sweetview/src/worker.ts:362-377, 531-545`, `packages/sweetview/src/app.ts:432-434, 483-504, 654-684`):
   - After `init`, the worker listens for `error` and `unhandledrejection` and writes a `{ kind: "workerError", message }` (`WorkerCrashFrame`) into the ring so it reaches the UI thread via `webview_dispatch` even while `webview_run()` blocks Bun's event loop.
   - The UI thread tracks `pendingWorkerCalls` and `pendingWorkerRequests`, drains completed replies, terminates the worker, rejects every pending and future RPC with `worker crashed: ...`, and fails/ends pending HTTP requests.
2. **Oversized (> 1 MiB) worker→UI frames no longer fail with `RangeError`** (`packages/sweetview-ipc/src/frame.ts:18-64`, `packages/sweetview/src/worker.ts:392-437`, `packages/sweetview/src/app.ts:426, 489-490`):
   - `writeWorkerFrame()` splits JSON frames larger than `ring.capacity - 4` into base64 `ChunkFrame`s (`{ kind: "chunk", id, index, total, data }`); the UI thread reassembles them via `createFrameAssembler()`. Minimum `ringBytes` raised from `16` to `128` (`packages/sweetview/src/app.ts:351`).
3. **Unserializable events in the worker no longer throw out of `service.emit()`** (`packages/sweetview/src/worker.ts:438-443`):
   - `writeWorkerFrame()` catches serialization/ring errors on non-reply frames, logs `sweetview worker: event <name> could not be sent: ...`, and returns without throwing — matching `wsHost`.
4. **Oversized/unserializable error replies no longer hang callers** (`packages/sweetview/src/worker.ts:313-354, 444-456`):
   - Fallback error replies use `encodeClampedErrorReply()` (binary search over exact UTF-8 JSON byte length) to guarantee the error frame fits `ring.capacity - 4`.
5. **Teardown `webview_dispatch` use-after-free race fixed** (`packages/sweetview/src/ring.ts:16-18, 79-94`, `packages/sweetview/src/app.ts:226-248, 594-595, 628-629`):
   - Added a 4th ring header word `DISPATCH_STATE` (`DISPATCHING` / `CLOSED`) with `ring.dispatch()` / `ring.stopDispatch()`, plus a single permanent `nativeDispatch` `JSCallback` trampoline keyed by per-view tokens.
6. **`wsHost.dispose()` now rejects subsequent upgrades and frames** (`packages/sweetview-ipc-ws/src/server.ts:82, 90-94, 108, 134, 143-145`):
   - Sets `disposed = true`: `upgrade()` returns `false`, `open()` immediately closes an in-flight upgrade, and `message()` drops frames.
7. **Async `uiMethods` rejection no longer causes an unhandled Promise rejection** (`packages/sweetview/src/app.ts:691`: attaches `void Promise.resolve(result).catch(() => {})`).

---

## 4. Docs vs reality on `v1-drafting`

`v1-drafting` rewrote `docs/ipc.md` to **document** (rather than eliminate) several divergences that `main`'s docs previously hid:
- `docs/ipc.md` now explicitly admits that `notify` behaves differently across `webviewTransport()`, `wsTransport()`, and `memoryTransport()`.
- `docs/ipc.md` now explicitly admits that an `undefined` RPC result resolves to `null` on the window host vs `undefined` on WebSocket (*"return `null` for the same value everywhere"*).
- `packages/sweetview-ipc-ws/src/server.ts:25-27` now explicitly documents that the default `Origin` check ignores scheme (`http://` vs `https://`).

Remaining doc-vs-code contradictions on `v1-drafting`:
- **`docs/ipc.md` (`Emit`):** still claims *"Nothing is buffered"*, while `hostService` buffers pre-`init` frames in `beforeInit[]` (`packages/sweetview/src/worker.ts:465-478`).
- **`docs/ipc.md` (`Service`):** still states *"A host calls `endSession` when a client goes away"*, while `docs/worker.md` admits `hostService` never calls `endSession` or `dispose`.
- **`docs/page.md`:** still states early events before `webviewTransport()` are silently lost, while `packages/sweetview/src/app.ts:423` still runs unguarded `raw.eval("__sweetview_emit(...)")`, throwing an uncaught `ReferenceError` in the page.

---

## 5. Host-vs-host inconsistencies STILL present on `v1-drafting`

Because `packages/sweetview-ipc/src/service.ts` and `bridge.ts` are unchanged from `main`, `packages/sweetview-ipc-ws/src/client.ts` only renamed `close()` → `dispose()`, and `packages/sweetview/src/page.ts` only added `signalReady()`, almost every cross-host inconsistency survives unchanged:

| Dimension | Webview host (`v1-drafting`) | WebSocket host (`v1-drafting`) |
|---|---|---|
| **`void` / `undefined` RPC results** | Resolves to **`null`** (`app.ts:494, 647`). | Resolves to **`undefined`** (`ipc-ws/server.ts:121`, `ipc-ws/client.ts:59`). |
| **`undefined` event payloads** | Arrives as **`null`** (`app.ts:423`). | Arrives as **`undefined`**. |
| **`notify()`** | Full round-trip RPC with a `seq` + `ReplyFrame`; errors logged on the **page** (`page.ts:42`). | True `seq: null` fire-and-forget, no reply; errors logged on the **server** (`ipc-ws/server.ts:124-127`); silently dropped if socket closes while connecting (`ipc-ws/client.ts:37`). |
| **Unserializable RPC result error string** | `sweetview worker: reply could not be sent: <reason>` (`worker.ts:445`). | `<seq>: the result is not serialisable: <reason>` (`ipc-ws/server.ts:71`). |
| **Backpressure** | Worker **blocks synchronously** in `Atomics.wait()` when ring fills (`ring.ts:55`) — now triggered by multi-chunk `ChunkFrame`s and streaming HTTP responses too. | Non-blocking `ws.send()`. |
| **Early events (before client ready)** | Buffered in `beforeInit` until `init`, then `eval`'d into the page (throws `ReferenceError` if page hasn't booted `webviewTransport`). | Dropped immediately when no socket is open. |
| **Session teardown (`endSession` / `dispose`)** | **Never called** on quit, close, or page reload (worker is hard-killed via `worker.terminate()`, `app.ts:630`). | `endSession` called on every disconnect; `dispose` called by app on shutdown. |
| **Multi-client / multi-window** | 1 static session (`"webview"`) per isolated `Worker`; multiple windows or tabs cannot share one `Service`. | 1 session (`"ws-<n>"`) per tab sharing one `Service` with broadcast. |
| **Transport lifecycle API** | Plain `Transport` only (no `ready`, `onClose`, `dispose`). | `WsTransport` adds `ready`, `onClose`, `dispose`. |
| **UI-thread interception** | `uiMethods` + `deferredUiMethods` shadow `Service` methods on desktop; shared `Service` still carries dead/throwing web stubs. | Does not exist; all calls hit `Service`. |
| **Wire format at page boundary** | `webview_bind` args, `webview_return`, and `webview.eval("__sweetview_emit(...)")` — not `Frame` JSON. | Carries actual `CallFrame` / `ReplyFrame` / `EventFrame` JSON. |

---

## 6. Runtime bugs & hazards STILL present on `v1-drafting`

1. **Unguarded `raw.eval("__sweetview_emit(...)")`** (`packages/sweetview/src/app.ts:423`): still throws uncaught `ReferenceError` if an event fires before `webviewTransport()` runs or during page reload.
2. **Throwing `app.onEvent` listener still strands remaining ring frames** (`packages/sweetview/src/app.ts:470-499`): `drain()` clears `PENDING = 0` before draining and runs `for (const fn of taps) fn(...)` with no `try/catch`; although the global `nativeDispatch` trampoline catches the error (`app.ts:238-242`), the `for (const bytes of ring.drain())` loop aborts, skipping `emit()` and stranding remaining queued frames until a later worker write.
3. **Modal UI dialog + full ring still freezes the worker** (`packages/sweetview/src/ring.ts:55`): `deferredUiMethods` keeps dialogs off `webview_bind`, but while a modal loop stalls `drain()`, `Ring.write()` still blocks the worker in `Atomics.wait()` (now also reachable via chunked IPC replies and `onRequest` streaming).
4. **Duplicate `@n1h/sweetview/page` bundle / HMR still breaks events** (`packages/sweetview/src/page.ts:20-27`): `window.__sweetview_emit ??= ...` keeps the first instance's closure over its private `listeners` `Set`.
5. **`createBridge` still leaks its transport subscription** (`packages/sweetview-ipc/src/bridge.ts:27`): discards `transport.onEvent`'s unsubscribe handle and has no `dispose()`.
6. **One throwing event/close listener still aborts fan-out everywhere**: `defineService` (`service.ts:48`), `createBridge` (`bridge.ts:27`), `webviewTransport` (`page.ts:26`), `wsTransport` (`client.ts:62`), and `wsTransport.onClose` (`client.ts:40-41`, which also skips `closeListeners.clear()`).
7. **`wsHost` still skips `method`/`seq` type validation** (`packages/sweetview-ipc-ws/src/server.ts:107-130`) and **default `Origin` check still ignores scheme** (`server.ts:59`).
8. **`wsTransport` still has no reconnection, heartbeat, or call timeouts** (`packages/sweetview-ipc-ws/src/client.ts`).
9. **Unused 1 MiB `Ring` is still allocated when `worker` is omitted** (`packages/sweetview/src/app.ts:417`).
10. **Leaky `uiMethods` / `deferredUiMethods` typing**: optional tables still do not enforce at compile time that desktop-only methods are wired instead of falling through to web stubs, and `demos/web-app/packages/web-app-frontend/src/bridge.ts` + `web-app-backend/src/index.ts` are unchanged from `main`.
11. **`ChunkFrame` / `createFrameAssembler` leaked into transport-agnostic `@n1h/sweetview-ipc`** (`packages/sweetview-ipc/src/frame.ts:18-64`) even though only the webview ring uses base64 chunking (adding ~33% overhead on top of JSON) and WebSocket never sends or handles `ChunkFrame`.
