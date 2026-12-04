# IPC Review: C++ Qt Variant (`delightful-qt-web-shell`)

Audit of the C++ / Qt / WebSocket / WASM IPC stack in `D:\Repos\GitHub\mrowrpurr\delightful-qt-web-shell\app`, covering architecture, doc-vs-code discrepancies, three-host parity bugs, runtime/memory bugs, and comparison against Sweetview.

---

## 1. Architecture Overview

### C++ core (`framework/bridge/`)
- **`app_shell::Bridge`** (`framework/bridge/bridge.hpp`): pure C++ base class with zero Qt or Emscripten dependencies.
  - Methods registered with `method("name", &MyBridge::fn)`; template deduction decodes incoming `nlohmann::json` via `def_type::from_json<Request>` (PFR reflection) and encodes return values via `detail::serialize_response`: `nlohmann::json` passthrough, `bool` → `{"ok": value}`, `std::vector<T>` → array, `void` → `{"ok": true}`, struct → `def_type::to_json`.
  - Exceptions (`const std::exception&`) become `{"error": e.what()}`; unknown method becomes `{"error": "Unknown method: <name>"}`.
  - Signals declared with `signal("name")`, broadcast via `emit_signal("name", data?)`, subscribed via `on_signal(name, cb)` returning an unsubscribe closure (mutex-protected; snapshots callback vector before invoking).
  - **No session concept:** handlers receive no caller/session context (`ctx.session`), and `emit_signal` is broadcast-only (no targeted `emit_to`).
- **`app_shell::BridgeRegistry`** (`framework/bridge/bridge_registry.hpp`): `std::map<std::string, Bridge*>` shared across all views and transports.

### Three transports behind one `BridgeConnection` (`web/packages/bridge/lib/transport/`)
Auto-detection in `bridge.ts:14-34`: `VITE_TRANSPORT === 'wasm'` → WASM; `window.qt?.webChannelTransport && window.QWebChannel` → QWebChannel; otherwise → WebSocket (`VITE_BRIDGE_WS_URL || 'ws://localhost:9876'`).

| Transport | C++ Adapter | Wire Mechanism | JS Client |
|---|---|---|---|
| **QWebChannel (desktop)** | `BridgeChannelAdapter` (`framework/transport/qt/bridge_channel_adapter.hpp`) + `ReadySignal` (`ready_signal.hpp`) | Per-`WebShellWidget` `QWebChannel` + `qwebchannel.js` injected at `DocumentCreation` (`web_shell_widget.cpp:94-116`). One `Q_INVOKABLE QString dispatch(QString, QJsonObject)` and one Qt signal `bridgeSignal(QString, QString)`. | `createQtConnection()` (`bridge-transport.ts:128-214`) |
| **WebSocket (dev/test)** | `expose_as_ws()` (`framework/transport/qt/expose_as_ws.hpp`), run by headless `tests/helpers/dev-server/src/test_server.cpp` | `QWebSocketServer` on `127.0.0.1:<port>`. JSON-RPC `{ bridge, method, args, id }`, `{ method: "__meta__" }`, `{ method: "appReady" }`, and `{ bridge, event, args }`. | `createWsConnection()` (`bridge-transport.ts:25-124`) |
| **WASM / Embind (browser)** | `WasmBridgeWrapper` (`framework/transport/wasm/wasm_bridge_wrapper.hpp`) + `wasm/src/wasm_bindings.cpp` | Direct Embind calls (`JSON.stringify` / `JSON.parse` boundary) loaded via blob `<script type="module">`. | `createWasmConnection()` (`wasm-transport.ts:45-102`) |

### Where this design beats Sweetview
- **True multi-window / multi-tab shared bridges on desktop:** every `WebShellWidget` creates its own `QWebChannel` + `BridgeChannelAdapter` pointing at the same `BridgeRegistry` instances (`web_shell_widget.cpp:105-116`), so `emit_signal` fans out to every desktop tab and window automatically (no per-window isolated worker split).
- **Consistent `void` return value:** C++ `void` methods uniformly return `{"ok": true}` inside `Bridge::method` (`bridge.hpp:169, 179`), avoiding Sweetview's `null` vs `undefined` drift on `void` RPCs.
- **Explicit subscriber teardown on QWebChannel & WebSocket:** `~BridgeChannelAdapter()` (`bridge_channel_adapter.hpp:54-60`) and `QWebSocket::disconnected` (`expose_as_ws.hpp:175-180`) unsubscribe from `Bridge::on_signal`.
- **No 1 MiB ring ceiling or `Atomics.wait()` worker-freeze hazard** (Qt runs bridges on its event loop; `BridgeChannelAdapter` posts signals via `Qt::QueuedConnection`).

---

## 2. Where the docs contradict reality

| Doc claim | Actual behavior in code |
|---|---|
| **`02-architecture.md:142`** — *"WebSocket: nlohmann::json passes through directly."* | **False.** `expose_as_ws.hpp:69, 143, 147, 150` converts every request, reply, and event between Qt JSON and `nlohmann::json` via `json_adapter.hpp`, which serializes and re-parses JSON text (`QJsonDocument::toJson` → `nlohmann::json::parse` → `j.dump()` → `QJsonDocument::fromJson` → `QJsonDocument::toJson`) on every single call. |
| **`02-architecture.md:106`** — *"`getBridge<TodoBridge>('todos')` queries the C++ backend for all methods and signals via the `__meta__` protocol..."* | **WebSocket only.** QWebChannel has **no** `__meta__` protocol (`bridge-transport.ts:160-176` uses a heuristic: `args.length === 1 && typeof args[0] === 'function'`), and WASM uses `wrapper.signals()` (or a stub proxy). |
| **`02-architecture.md:139`** — *"Your React components don't know or care which transport is active."* | **False.** In WASM mode, `system` and `theme` bridges do not exist and are replaced by fake stubs returning `Promise.resolve({})` for every method **and** signal (`wasm-transport.ts:52-60`), signal unsubscription is a no-op leak (`wasm-transport.ts:74`), and null signals arrive as `{}` on QWebChannel vs `undefined` on WS/WASM. |
| **`02-architecture.md:163`** — *"All transports use the same serialization... No wrapping surprises, no special cases per transport."* | **False.** Null signal payloads arrive as `{}` on QWebChannel (`bridge_channel_adapter.hpp:42`) vs `undefined` on WebSocket (`expose_as_ws.hpp:68-69`) and WASM (`wasm_bridge_wrapper.hpp:62-63`); `signalReady` returns `{}` on QWebChannel vs `{"ok": true}` on WS vs `undefined` on WASM. |
| **`README.md:57-63` vs `02-architecture.md:135-137`** | Stale xmake target names in `README.md` (`desktop`, `wasm-app`, `dev-wasm`) vs `02-architecture.md` (`app.demo`, `app.dev.server`, `app.dev.wasm`). |
| **`06-gotchas.md:14`** — warns *"Bridge method opens modal dialog synchronously → Dialog's QWebChannel can't init — loading overlay forever."* | `SystemBridge::openFileChooser` and `openFolderChooser` (`bridges/system/include/system_bridge.hpp:65-88`) call blocking `QFileDialog::getOpenFileName` / `getExistingDirectory` synchronously inside bridge dispatch anyway. |

---

## 3. Broken Host Parity — QWebChannel vs WebSocket vs WASM (Bugs)

Every row where one host implements a feature and another throws, crashes, stubs, or silently diverges:

| Feature / Behavior | QWebChannel (Desktop) | WebSocket (`expose_as_ws` + `dev-server`) | WASM (`WasmBridgeWrapper`) |
|---|---|---|---|
| **Missing / desktop-only bridges (`system`, `theme`, unknown)** | `conn.bridge("unknown")` throws **synchronously** (`bridge-transport.ts:139`). `system` and `theme` exist. | `conn.bridge("unknown")` succeeds silently and rejects on first method call (`expose_as_ws.hpp:138`). `test_server.cpp` registers `system`, **but under `QCoreApplication` (no GUI!)** — calling clipboard/file-dialog methods **crashes/segfaults** (`QGuiApplication::clipboard()` is `nullptr` in `system_bridge.hpp:53, 59`; `QFileDialog` aborts without `QApplication` in `system_bridge.hpp:66, 78`). `openDialog()` is unwired (silent no-op). | `wasm_bindings.cpp:20-23` only registers `"todos"`. Missing bridges (`system`, `theme`, any typo) silently become a **fake stub proxy** where every property returns `Promise.resolve({})` (`wasm-transport.ts:52-60`) — **breaking signal subscriptions** (returns a `Promise` instead of `() => void`, breaking React `useEffect` cleanup!) and returning `{}` with `undefined` fields for typed methods. |
| **Null / empty signal payloads** (e.g. `emit_signal("saveRequested")`) | `bridge_channel_adapter.hpp:42` converts `null` → `"{}"` → callback receives **`{}`**. | `expose_as_ws.hpp:68-69` omits `args` → callback receives **`undefined`**. | `wasm_bridge_wrapper.hpp:62-63` calls `callback()` → callback receives **`undefined`**. |
| **Signal vs method dispatch** | **Heuristic hack** (`args.length === 1 && typeof args[0] === 'function'`, `bridge-transport.ts:168`). Subscribing to a nonexistent/typo'd signal silently succeeds and never fires. | Uses `__meta__` signal list (`bridge-transport.ts:72-97`). Calling a typo'd signal sends an RPC that rejects with `Unknown method`. | Uses `wrapper.signals()` (`wasm-transport.ts:63, 71`). On stubbed bridges, returns `Promise.resolve({})`. |
| **Signal unsubscribe** | Works (removes JS listener; `~BridgeChannelAdapter` unsubscribes C++). | Works (removes JS listener; `disconnected` unsubscribes C++). | **Unimplemented / permanent leak:** `WasmBridgeWrapper::subscribe()` discards the C++ unsubscribe handle (`wasm_bridge_wrapper.hpp:61`) and `wasm-transport.ts:74` returns `() => {}`. |
| **Non-object / multi-arg calls** | `adapter.dispatch(QString, QJsonObject)` (`bridge_channel_adapter.hpp:62`) only accepts a `QJsonObject`; non-object args are coerced/lost. | Wraps args in array; 1 object → object, empty → `{}`, else → `QJsonArray` (`expose_as_ws.hpp:141-147`). | `undefined`/`null` → `{}`, else `JSON.stringify(args[0])` (`wasm-transport.ts:82`, `wasm_bridge_wrapper.hpp:50-53`). |
| **`signalReady()`** | Calls `ReadySignal::appReady()` → returns `{}` (`ready_signal.hpp:24`), dismisses loading overlay. | Calls `invoke_lifecycle_method` → returns `{"ok": true}` (`expose_as_ws.hpp:35`). | Silent `Promise.resolve()` no-op (`wasm-transport.ts:99`). |
| **Connection disconnect / lifecycle** | No `onDisconnect` callback. | Exposes `onDisconnect` (`bridge-transport.ts:20, 68`), though broken for module-level proxies (see §4). | No `onDisconnect` callback. |

---

## 4. Runtime, Concurrency, Security & Type Bugs

1. **Error envelope collides with valid domain data AND silently swallows empty error messages** (`bridge.hpp:62, 66`, `expose_as_ws.hpp:156`, `bridge-transport.ts:48, 184`, `wasm-transport.ts:84`):
   - `Bridge::dispatch()` returns `{"error": "..."}` with no outer `{ ok, result / error }` discriminant. Any valid response DTO containing a truthy `"error"` field is mistakenly rejected as an IPC error.
   - Conversely, `throw std::runtime_error("")` produces `{"error": ""}`. Because `""` is falsy in JS, `if (data?.error)` / `if (msg.error)` evaluates to `false`: QWebChannel and WASM **resolve** with `{ error: "" }`, while WebSocket puts `response["error"] = ""` (omitting `result`, `expose_as_ws.hpp:156`) and JS then **resolves with `undefined`** (`bridge-transport.ts:48-49`)!
2. **WebSocket "reconnect on disconnect" is broken for module-level proxies** (`bridge.ts:24`, `bridge-transport.ts:99-104`, `02-architecture.md:108-116`):
   - Docs mandate calling `getBridge()` once at module scope. `bridge.ts:24` resets `_connection = null` on disconnect, but every existing proxy closed over the dead `ws` object inside `makeBridgeProxy` and never calls `getConnection()` again. Calling a method after disconnect sends on a closed socket (leaving `id` stuck in `pending` forever if `ws.send` doesn't throw).
3. **Cross-thread use-after-free in `BridgeChannelAdapter` and `expose_as_ws.hpp`** (`bridge.hpp:186-196`, `bridge_channel_adapter.hpp:40-60`, `expose_as_ws.hpp:64-75, 175-180`):
   - `Bridge::emit_signal()` snapshots `callbacks` under `signal_mutex_`, releases the lock, and runs them outside the lock. If a background thread emits a signal while `~BridgeChannelAdapter()` or `QWebSocket::disconnected` + `deleteLater()` runs on the Qt thread, the already-copied lambda invokes `QMetaObject::invokeMethod(this/socket, ...)` on a destroyed `QObject` / `QWebSocket`.
   - In `expose_as_ws.hpp:166`, `unsubscribers` is raw-heap-allocated (`new std::vector<...>`) and only freed on `QWebSocket::disconnected`; tearing down `QWebSocketServer` with live sockets leaks it and leaves dangling signal callbacks pointing at freed sockets.
4. **Zero `Origin` / CSRF check on WebSocket server (`expose_as_ws.hpp:87-98`):**
   - `expose_as_ws` listens on `127.0.0.1:9876` and accepts any browser origin. Any open webpage can connect to `ws://localhost:9876` and invoke `SystemBridge.readTextFile`, `writeTextFile`, `listFolder`, `globFolder`, or `readClipboard`.
5. **Headless `dev-server` crashes on `SystemBridge` GUI methods** (`tests/helpers/dev-server/src/test_server.cpp:17, 29`):
   - Uses `QCoreApplication`, not `QApplication`, while registering `SystemBridge` (which dereferences `QGuiApplication::clipboard()` = `nullptr` and invokes `QFileDialog`).
6. **`json_adapter.hpp` loses 64-bit integer precision and double-serializes everything** (`framework/transport/qt/json_adapter.hpp:20-59`):
   - `QJsonValue` stores numbers as `double` (corrupts `int64_t` > 2^53), `from_qt_json(QJsonValue)` converts all numbers to `double`, and every object/array round-trips through full string serialization + re-parsing.
7. **Repeated `getBridge(name)` calls on QWebChannel leak duplicate `bridgeSignal` connections** (`bridge-transport.ts:137-153`):
   - `makeBridgeProxy` is not memoized; each call registers another permanent `adapter.bridgeSignal.connect(...)` handler.
8. **Uncaught listener / parse exceptions break delivery:**
   - `Bridge::emit_signal` (`bridge.hpp:195-196`), `bridge-transport.ts:54, 151` (`forEach`), and `bridge-transport.ts:44` (`JSON.parse(e.data)`) have no `try/catch`; one throwing listener aborts delivery to all other windows/listeners.
   - `Bridge::dispatch` (`bridge.hpp:65`) only catches `const std::exception&`, not `...`.
9. **TypeScript / C++ DTO mismatch in `system-bridge.ts:83`:**
   - `SystemBridge::getDroppedFiles()` (`system_bridge.hpp:204`) returns `StringListResponse` (`{ items: string[] }`), while `web/packages/bridge/lib/bridges/system-bridge.ts:83` declares `Promise<string[]>`.
10. **`SystemBridge` leaks open `QFile*` handles on destruction** (`system_bridge.hpp:24, 163-192`): no destructor closes/deletes entries in `openFiles_`, and `openFiles_` has no mutex or per-client ownership.
11. **No RPC call timeouts** on QWebChannel or in-flight WebSocket calls (only a 5s WebSocket connect timeout).

---

## 5. Comparison Summary: `delightful-qt-web-shell` vs Sweetview

| Axis | Sweetview (`main` / `v1-drafting` / `v1-rust-rewrite`) | `delightful-qt-web-shell` (C++ / Qt) |
|---|---|---|
| **Multi-window desktop state sharing** | Broken: 1 isolated Bun Worker per window/tab (`webview`); only `ws`/`electron`/`tauri` share one backend. | **Works cleanly:** all desktop `WebShellWidget` tabs/windows share one `BridgeRegistry` and receive `emit_signal` broadcasts. |
| **Per-client sessions & targeted events** | Modeled in `Service` (`ctx.session`, `emit(..., to)`, `endSession`) — but never actually implemented by desktop `webview` host. | **Missing completely:** no session IDs, no `endSession`, broadcast-only signals. |
| **`void` return parity** | Broken (`null` on `webview`/`tauri` vs `undefined` on `ws`/`electron`). | **Consistent** (`{"ok": true}` everywhere — except WASM stubbed bridges returning `{}`). |
| **Error envelope safety** | Safe discriminated `ReplyFrame` (`{ ok: true, result } \| { ok: false, error }`). | **Broken:** flat `{"error": "..."}` collides with DTOs containing an `error` key and fails on empty error strings. |
| **Null signal payload parity** | Broken (`null` on `webview`/`tauri` vs `undefined` on `ws`/`electron`). | **Broken** (`{}` on QWebChannel vs `undefined` on WS/WASM). |
| **Desktop-only features on other hosts** | Forced throwing `NotImplemented` stubs in shared `Service` (`uiMethods`). | **Worse:** segfaults/aborts on headless WS `dev-server` (`QCoreApplication`), and silently returns `Promise.resolve({})` (breaking signal unsubscribe) on WASM. |
| **WebSocket security** | Default `Origin` host check (ignores scheme). | **None** (any browser origin can hit `ws://localhost:9876` and read/write local files). |
| **WS vs Webview parity overall** | **Not consistent** on any branch. | **Closer between QWebChannel and WS for pure domain bridges (`TodoBridge`), still inconsistent on signals (`null`→`{}` vs `undefined`, `__meta__` vs function-arg heuristic), `SystemBridge` (crashes headless WS), and broken on WASM (stubbed bridges + leaked subscriptions).** |
