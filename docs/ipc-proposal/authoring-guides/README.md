# `@mrowr/desktop-common-ipc` Authoring Guides

Design-driven developer guides for building full-stack applications against a **transport-invariant, bidirectional IPC architecture** whose frontend and backend code run unchanged across:

1. **Localhost development** (browser + local Bun or Rust server over WebSockets)
2. **Hosted SaaS** (public browser + multi-tenant server over `wss://`)
3. **Embedded desktop and mobile shells** (native webview / Chromium-style in-process bindings — **zero TCP ports**)
4. **In-memory tests** (real client + real backend router in one process, zero sockets, zero shell)

> **Design-Driven Specification:** These guides document the target developer experience (for both humans and AI coding agents) of `@mrowr/desktop-common-ipc` prior to implementation. All code snippets define the intended public API contract, not an existing library.

---

## Guide Map

| Guide | Audience | Covers |
| :--- | :--- | :--- |
| **[Frontend Authoring Guide](./frontend-authoring.md)** | Web UI developers & agents (React, Svelte, Vue, Solid, vanilla TS) | Bootstrap (`createIpc`), synchronous domain proxies, RPC calls, bidirectional streams, typed signals, host→client reverse calls, lifecycle (`ready`, fatal reporting, deep links), capabilities, multi-window/tab/iframe authoring, testing |
| **[Backend Authoring Guide — Bun / TypeScript](./backend-authoring-bun.md)** | TypeScript backend developers & agents (Bun primary; Node compatible) | Schema-first contracts (Standard Schema / Zod), pure domain services, `Ctx` (endpoint, auth, cancel, scoped signals, reverse calls), streaming + backpressure, mounting on `@mrowr/desktop-common-ipc-ws` (localhost & multi-replica SaaS) vs. desktop shell, testing |
| **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)** | Rust backend developers & agents | Trait-first contracts (`#[ipc::service]`, `#[ipc::contract]`), automatic TypeScript contract export, `Ctx` & `CancellationToken`, zero-copy `Bytes` streams, mounting on `desktop-common-ipc-ws` (Axum) vs. desktop shell, testing |

*(Other backend languages — e.g. Python or C++ — can implement the same wire protocol and emit/consume the same JSON/Schema contract descriptor. Bun/TypeScript and Rust are the first-class targets documented here.)*

---

## Core Design Principles

### 1. Strict Transport Invariance
Every protocol feature works **identically** over every transport. There are **no** "desktop-only" or "WebSocket-only" protocol primitives.

| Layer | Responsibility | Knows About Transport? |
| :--- | :--- | :--- |
| **Contract** | Service methods, streams, signals, client handlers, DTO schemas, error codes | No |
| **Frontend UI** | Calls domain proxies, consumes streams, subscribes to signals, handles reverse calls | No |
| **Backend Services** | Pure domain logic receiving `(input, ctx)` | No |
| **Protocol Engine** | Framed mux/demux, request IDs, backpressure credits, cancellation, subscriptions, handshake | No |
| **Transport Pipe** | Dumb full-duplex `Uint8Array` frame pipe (`send`, `onFrame`, `onState`, `close`) | Yes (only layer) |

### 2. Package & Crate Layout

| Role | TypeScript / Bun (npm) | Rust (Cargo) | Imported By |
| :--- | :--- | :--- | :--- |
| **Core IPC + Contracts + Testing** | `@mrowr/desktop-common-ipc` | `desktop-common-ipc` | App frontend & backend |
| **WebSocket Transport** | `@mrowr/desktop-common-ipc-ws` | `desktop-common-ipc-ws` | App bootstrap (localhost / SaaS) |
| **Native Webview Binding** | `@mrowr/desktop-common-ipc-webview` | `desktop-common-ipc-webview` | **Desktop/mobile framework only** (never imported by app code) |

- **Zero TCP in desktop/mobile production:** When embedded in a desktop or mobile shell, the shell injects its native in-process transport before page scripts execute. The app's WebSocket fallback never runs and no local TCP port is opened.
- **Zero framework sniffing in app code:** Application code never checks `window.__SOME_SHELL__` or `navigator.userAgent`. One bootstrap call (`createIpc(contract, { fallback })`) binds automatically to any host-injected transport (desktop webview, mobile webview, or parent iframe `MessagePort`) and uses the WebSocket fallback only when running standalone in a browser.

---

## The Four Bidirectional Primitives

Every service in a contract can declare four orthogonal primitives over the same binary-capable framed pipe:

| Primitive | Direction | Semantics | Typical Uses |
| :--- | :--- | :--- | :--- |
| **Call** | Client → Server | Async request object → typed response object (with `AbortSignal` & structured `RpcError`) | CRUD, queries, auth, triggering actions |
| **Stream** | Server → Client **or** Client → Server | Ordered `AsyncIterable<T>` / `RpcStream<T>` with pull-based backpressure (`Credit` frames) and cancellation | File read/write (`Uint8Array`/`Bytes`), AI tokens, live log tailing, large exports |
| **Signal** | Server → Client | Typed pub/sub push with explicit subscribe/unsubscribe and scoped routing (`ctx.emit` / `ctx.emitTo`) | Live state sync across windows/tabs/devices, OS drag-drop, theme updates |
| **Client Call (Reverse RPC)** | Server → Client | Typed async request from host/server to a specific connected view expecting a structured reply | Close confirmation (*"unsaved changes?"*), context-aware menu Save interception, focus/selection queries |

### Wire & Data Guarantees
- **Named request objects, never positional arguments:** Every call takes a single DTO object (or `void`), enabling forward-compatible optional fields and 1:1 mapping to Rust/C++ structs.
- **Native binary (`Uint8Array` / `bytes::Bytes`):** Binary fields and binary streams travel as raw bytes over binary frames — never base64-encoded inside JSON.
- **Structured errors:** Every failure carries `{ code, message, retryable, details? }` using standard codes (`INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `CAPABILITY_UNAVAILABLE`, `CANCELLED`, `TIMEOUT`, `DISCONNECTED`, `INTERNAL`) plus typed service-specific codes.
- **Non-blocking host dispatch:** Backend handlers never block the host UI thread; spawning a modal dialog or child window schedules asynchronously so nested views initialize without deadlocking.

---

## Multi-View Addressing: Windows, Tabs, Dialogs & Iframes

Every connected view — OS window, native multi-webview tab, webview dialog, browser tab, or nested iframe — gets a structured `EndpointId` on handshake:

```ts
interface EndpointId {
  clientId: string;           // unique transport session ID
  windowId: string;           // OS window ID (or top-level browser tab ID)
  tabId?: string;             // native multi-webview tab ID, if applicable
  frameId: 'main' | string;   // 'main' for top-level document; unique ID per subframe
  parentClientId?: string;    // opener or parent frame's clientId (dialogs & iframes)
  origin: string;             // e.g. 'app://main', 'https://app.example.com'
}
```

### Routing & Multi-Tenant Safety
- **`ctx.emit(signal, payload)`** defaults to the caller's **principal scope** (`ctx.auth.scope`, e.g. `tenantId` / `userId`). In local desktop mode, all of the user's windows, tabs, and dialogs share the local principal and stay live-synced. In multi-tenant SaaS, Alice's updates never leak to Bob.
- **`ctx.emitTo(target, signal, payload)`** routes precisely to `Target.caller()`, `Target.active()` (the currently focused window+tab), `Target.window(id)`, `Target.tab(winId, tabId)`, `Target.frame(clientId)`, or `Target.principal(scope)`.
- **Iframes:** Parent pages call `ipc.attachIframe(iframeEl, { allow, targetOrigin })` to transfer a `MessagePort` with an explicit capability subset. Inside the iframe, identical frontend code binds transparently to that port with its own `frameId`. Works identically in desktop webviews, mobile webviews, and regular browsers.

---

## Reserved System Bridges (`lifecycle` & `capabilities`)

Every router automatically mounts two reserved bridges over the exact same wire protocol (never transport-specific hacks):

1. **`lifecycle`**
   - `lifecycle.ready()` — Sent by every view after mount. The host/server decides how to act (dismiss loading overlay, reveal a `show: false` desktop window, cancel a boot watchdog, satisfy an E2E readiness barrier, or log telemetry).
   - `lifecycle.reportFatal(error)` — Reports pre-mount or uncaught fatal errors immediately instead of hanging until a watchdog timeout.
   - `lifecycle.getLaunchContext()` & `lifecycle.on.deepLink(cb)` — Delivers cold-start and warm-start deep links (e.g. `my-app://workspace/42/doc/9#section-3`) and launch parameters cleanly without mount race conditions.
   - `lifecycle.on.stateChange(cb)` & `lifecycle.on.reconnected(cb)` — Exposes transport state (`'connecting' | 'open' | 'reconnecting' | 'closed'`); active signal subscriptions automatically re-attach on reconnect.
2. **`capabilities`**
   - `capabilities.has(service, feature?)` — Synchronous query populated from the `Welcome` handshake reflecting exactly what the connected server mounted and permitted for this `EndpointId`. Allows desktop/mobile host services (native file picker, tray, clipboard, OS theme sync) or restricted iframes to degrade gracefully without `.catch(() => {})` scatter or transport sniffing.

---

## The Three-Stage Journey (Same App, Zero Rewrites)

| Stage | Frontend Transport | Backend Host | Auth & State | Changes to UI or Service Logic |
| :--- | :--- | :--- | :--- | :--- |
| **1. Localhost Dev** | `@mrowr/desktop-common-ipc-ws` via relative `/_ipc` (Vite proxy) | `Bun.serve` / Rust Axum WS server | Dev principal, local DB/FS | Baseline |
| **2. Hosted SaaS** | Same `/_ipc` (`wss://` auto-resolved) | Same router behind HTTPS/WSS + `SignalBroker` (Redis/NATS) | Session/JWT auth, Postgres, tenant-scoped `ctx.emit` | **0 lines** |
| **3. Desktop / Mobile App** | Host-injected in-process webview transport (**zero TCP**) | Same router mounted in shell entrypoint (`shell.mountIpc`) | Local principal, local SQLite/FS, optional host services | **0 lines** |

---

## Quick Decision Tree: Which Guide First?

- Building **UI components, multi-tab/iframe views, deep-link routing, or frontend tests** → read **[Frontend Authoring Guide](./frontend-authoring.md)**.
- Building a **TypeScript backend (Bun primary, Node compatible)** with shared zero-codegen contracts → read **[Backend Authoring Guide — Bun](./backend-authoring-bun.md)**.
- Building a **Rust backend** with trait-first contracts and generated TypeScript bindings → read **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)**.
