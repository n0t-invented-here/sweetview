# IPC Review Summary

Cross-branch and cross-repo comparison of IPC across Sweetview (`main`, `v1-drafting`, `v1-rust-rewrite` including Electron and Tauri 2 adapters) and `mrowrpurr/delightful-qt-web-shell` (`app/`).

Reports in this folder:
- `docs/ipc-review/ipc-review_main.md`: Sweetview `main` (`1246944a`)
- `docs/ipc-review/ipc-review_v1-drafting.md`: Sweetview `v1-drafting` (`b6213ce6`) vs `main`
- `docs/ipc-review/ipc-review_v1-rust-rewrite.md`: Sweetview `v1-rust-rewrite` (`14be5cda`) + Electron & Tauri 2 adapters
- `docs/ipc-review/ipc-review_qt-cpp.md`: `mrowrpurr/delightful-qt-web-shell` (`app/`)

---

## 1. Bottom Line

None of the reviewed branches or repos provides a consistent Webview + WebSocket (or multi-host) IPC surface.

| Variant | What works | What breaks parity |
|---|---|---|
| Sweetview `main` | Typed `Service`/`Bridge` contract; `wsHost` handles sessions and broadcast cleanly | `webview` and `ws` diverge on `null` vs `undefined`, `notify()` (full RPC vs `seq: null`), `endSession`/`dispose` (never called on desktop), 1 MiB ring limit + `Atomics.wait`, 1 worker per window, unguarded `eval("__sweetview_emit")`, worker crash hangs all RPCs, and `uiMethods` forces throwing `NotImplemented` stubs on `ws` |
| Sweetview `v1-drafting` | Hardened worker transport (crash propagation over ring, >1 MiB `ChunkFrame`, dispatch shutdown gate, `deferredUiMethods`, HTTP `onRequest` over ring) and `wsHost.dispose()` | Left `webview` vs `ws` parity broken (documented divergences instead of fixing them); added new one-sided breaks (`onRequest`, `signalReady`, tabbed vs non-tabbed `App<M, E>` throwing/no-oping opposite methods) |
| Sweetview `v1-rust-rewrite` | Rust wakeup on Windows; `@n1h/sweetview-ipc-electron` works well for Node-safe services (reload + destroy sessions, multi-window) | Same `webview` vs `ws` parity bugs (plus Windows-only fixes leaving macOS on the old path); Electron breaks `Bun.*` APIs and `uiMethods`; `@n1h/sweetview-ipc-tauri` is a 108-line client-only wrapper over undocumented `__TAURI_INTERNALS__` with no Rust backend crate (requires full Rust rewrite + demo copy-paste) and `dispose()` does not reject in-flight calls |
| Qt C++ (`delightful-qt-web-shell`) | Multi-window shared `BridgeRegistry` on desktop; uniform `void` -> `{"ok": true}`; QWebChannel/WS signal unsub | No sessions or targeted events; flat `{"error": "..."}` collides with DTOs and resolves on empty errors; null signals become `{}` on QWebChannel vs `undefined` on WS/WASM; QWebChannel guesses signals via `typeof args[0] === 'function'`; headless WS `dev-server` uses `QCoreApplication` (segfaults/aborts on `SystemBridge` GUI calls); zero WS `Origin` check; broken module-proxy reconnect; cross-thread `emit_signal` UAF race; WASM stubs missing bridges as `Promise.resolve({})` (breaking signal unsub) and leaks every Embind subscription |

---

## 2. Why None of Them Deliver the Same Experience

1. **Codec and error envelopes are duplicated per transport:** each host hand-rolls encoding, `null`/`undefined` handling, `notify()`, and error formatting instead of sitting beneath one shared codec over a raw `send(json)` / `onMessage(json)` / `onClose` pipe.
2. **OS-only capabilities live inside the portable RPC contract:** native dialogs, clipboard, notifications, and tray controls are mixed into the shared service surface, forcing non-desktop hosts into throwing `NotImplemented` stubs, fake `{}` stubs, or crashes.
3. **Threading workarounds leak into the IPC model:** Sweetview's blocking `webview_run()` forced 1 isolated worker per window behind a blocking 1 MiB ring (breaking multi-window sharing, backpressure, and graceful shutdown); Qt's headless WS server runs `QCoreApplication` against GUI bridges.
4. **Session and connection lifecycle is inconsistent:** every client exposes a different subset of `ready`, `onClose`, and `dispose()`, disagrees on rejecting in-flight calls on `dispose()`, and disagrees on ending sessions on reload or shutdown.
5. **No shared conformance test suite:** each transport is tested in isolation against mocks, so cross-host divergences pass CI undetected.

---

## 3. The Six IPC Lifecycle Events

Every transport (Webview IPC, WebSocket, Electron, Tauri, WASM) can support the same six events:

1. **Connect:** transport channel opens (`ready`).
2. **Page ready:** frontend has mounted and subscribed to events (`signalReady` / `appReady`).
3. **Session start:** host assigns a unique per-page-load session ID (`ctx.session`) so one shared backend tracks multiple tabs/windows independently.
4. **Reload / navigation:** old page unloads (ending its session) and the new page starts a fresh session.
5. **Disconnect / `dispose`:** connection closes or client disposes; in-flight calls reject, listeners clear, and host calls `endSession(id)`.
6. **Shutdown:** process exits; host stops accepting new sessions, ends open sessions, and runs `service.dispose()`.

### Current coverage across hosts

| Host | Connect | Ready | Session | Reload | Close | Shutdown |
|---|---|---|---|---|---|---|
| Sweetview Webview | ❌ | ⚠️ | ⚠️ | ❌ | ❌ | ❌ |
| Sweetview WS | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ |
| Sweetview Electron | ❌ | ❌ | ✅ | ✅ | ⚠️ | ✅ |
| Sweetview Tauri 2 | ✅ | ❌ | ✅ | ❌ | ⚠️ | ✅ |
| Qt QWebChannel | ✅ | ✅ | ❌ | ❌ | ⚠️ | ❌ |
| Qt WS | ✅ | ✅ | ❌ | ❌ | ⚠️ | ❌ |
| Qt WASM | ✅ | ❌ | ❌ | ✅ | ❌ | ❌ |

Notes on partial (`⚠️`) cells:
- Sweetview Webview: `signalReady` exists only on `v1-drafting`+; session is one hardcoded `"webview"` ID.
- Sweetview Electron: `dispose` + `endSession` work, no `onClose`.
- Sweetview Tauri 2: `dispose()` does not reject in-flight calls.
- Qt QWebChannel: adapter unsubscribes on destroy, no `onDisconnect`.
- Qt WS: `onDisconnect` fires, existing module-level proxies stay bound to the closed socket.

---

## 4. Concrete Fix for True Host Parity

1. **Put the seam at a raw message pipe:** every transport only implements `send(json)`, `onMessage(json)`, and `onClose`. One shared client owns framing, discriminated `{ ok: true, result } | { ok: false, error }` envelopes, `seq` correlation, `notify()`, `ready`, `onClose`, and `dispose()` (rejecting all in-flight calls).
2. **One shared host router:** manages per-page-load session IDs, ends sessions on close and reload (via a page-boot `hello` frame or native load-start hook), routes targeted and broadcast events, and runs `service.dispose()` on shutdown.
3. **Separate portable services from optional OS capabilities:** keep portable domain RPC free of `uiMethods` stubs; expose native OS capabilities through a separate explicitly queried capability interface.
4. **Run one conformance test suite against every transport:** verify identical behavior across Webview, WebSocket, Electron, Tauri, and in-memory transports on `void` returns, `null`/`undefined` payloads, `notify()`, reload, `dispose()` with in-flight calls, throwing listeners, oversized frames, and shutdown.
