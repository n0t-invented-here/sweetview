# `@mrowr/desktop-common-ipc` Authoring Guides

Design-driven developer guides for building full-stack applications against a **transport-invariant, bidirectional IPC architecture** whose frontend and backend code run unchanged across:

1. **Localhost development** (browser + local Bun or Rust server over WebSockets)
2. **Hosted SaaS** (public browser + multi-tenant, multi-replica server over `wss://`)
3. **Embedded desktop and mobile shells** (native webview / Chromium-style in-process bindings — **zero TCP ports**)
4. **In-memory tests** (real client + real backend router in one process, zero sockets, zero shell)

> **Design-Driven Specification:** These guides document the target developer experience (for both humans and AI coding agents) of `@mrowr/desktop-common-ipc` prior to implementation. All code snippets define the intended public API contract, not an existing library.

---

## Guide Map

| Guide | Audience | Covers |
| :--- | :--- | :--- |
| **[Frontend Authoring Guide](./frontend-authoring.md)** | Web UI developers & agents (React, Svelte, Vue, Solid, vanilla TS) | Bootstrap (`createIpc`), synchronous domain proxies, RPC calls, server/client/duplex streams, parameterized signals + revisioned snapshot sync, reverse calls with handler stacks, reactive `capabilities` & `session`, acknowledged deep links, multi-window/tab/dialog/iframe authoring, hybrid desktop+SaaS mode, testing |
| **[Backend Authoring Guide — Bun / TypeScript](./backend-authoring-bun.md)** | TypeScript backend developers & agents (Bun primary; Node compatible) | Portable schema-first contracts, pure domain services (portable Web Crypto, zero runtime lock-in), `Ctx`, stream backpressure & safe staging/commit, `ClusterBroker`, protocol-level auth & anonymous sessions, default-deny WS origins, localhost → SaaS → desktop shell, testing |
| **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)** | Rust backend developers & agents | Trait-first contracts (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signals]`, `#[ipc::client_calls]`, `define_contract!`) with zero invisible macro magic, declarative validation matching Bun 100%, automatic TS + Contract IR export, `BytesMut` zero-copy streams, localhost → SaaS → desktop/mobile shell, testing |
| **[Protocol & Contract IR Spec](./protocol-and-ir-spec.md)** | Implementers & polyglot backends (Python, C++, Go, shell authors) | Normative 16-frame deterministic CBOR wire protocol, `int53`/`int64`, `optional` vs `nullable`, byte-based bidirectional credits, `EndpointId` lifetimes, trust boundaries, iframe grants, custom resource origins, and portable JSON Contract IR |

---

## Core Design Principles

### 1. Strict Transport Invariance
Every protocol feature works **identically** over every transport. There are **no** "desktop-only" or "WebSocket-only" protocol primitives.

| Layer | Responsibility | Knows About Transport? |
| :--- | :--- | :--- |
| **Contract & IR** | Service calls, streams, parameterized signals, reverse client calls, DTO schemas, validation constraints, error codes | No |
| **Frontend UI** | Calls domain proxies, consumes streams, subscribes to signals, handles reverse calls, observes reactive capabilities/session | No |
| **Backend Services** | Pure domain logic receiving `(input, ctx)` | No |
| **Protocol Engine** | 16-frame CBOR mux/demux, byte credits, cancellation, subscribe-acks, sub-session multiplexing, auth/versioning | No |
| **Transport Pipe** | Dumb full-duplex 8-bit-clean `Uint8Array` frame pipe (`send`, `onFrame`, `onState`, `close`) | Yes (only layer) |

### 2. Package & Crate Layout

| Role | TypeScript / Bun (npm) | Rust (Cargo) | Imported By |
| :--- | :--- | :--- | :--- |
| **Core IPC + Contracts + Testing** | `@mrowr/desktop-common-ipc` | `desktop-common-ipc` | App frontend & backend |
| **WebSocket Transport** | `@mrowr/desktop-common-ipc-ws` | `desktop-common-ipc-ws` | App bootstrap (localhost / SaaS) |
| **Cluster Broker (Multi-Replica SaaS)** | `@mrowr/desktop-common-ipc-redis` *(or NATS)* | `desktop-common-ipc-redis` | Production SaaS entrypoint only |
| **Native Webview Binding** | `@mrowr/desktop-common-ipc-webview` | `desktop-common-ipc-webview` | **Desktop/mobile framework only** (never imported by app code) |

- **Zero TCP in desktop/mobile production:** When embedded in a desktop or mobile shell, the shell injects its native in-process transport strictly into the top-level main frame for allowlisted app origins before page scripts execute. The app's WebSocket fallback never runs and no local TCP port is opened.
- **Zero framework sniffing in app code:** Application code never checks `window.__SOME_SHELL__` or `navigator.userAgent`. One bootstrap module (`createIpc(contract, { fallback })`) binds automatically to any host-injected transport and uses `@mrowr/desktop-common-ipc-ws` only when running standalone in a browser.
- **Multi-peer hybrid apps supported natively:** A desktop app that talks to both local native services and a remote SaaS cloud simply creates two `createIpc` instances (`hostIpc` over native webview transport + `cloudIpc` over `wss://`).

---

## The Four Bidirectional Primitives

Every service declares up to four orthogonal primitives over the same deterministic CBOR binary pipe:

| Primitive | Direction | Semantics | Typical Uses |
| :--- | :--- | :--- | :--- |
| **Call** | Client → Server | Named request DTO → typed response DTO (`AbortSignal`, `idempotencyKey`, structured `RpcError`) | CRUD, queries, auth, opening views |
| **Stream** | Server → Client, Client → Server, or **Duplex** | Ordered typed/binary streams (`Uint8Array` / `bytes::Bytes`) with symmetric byte-based pull credits (`Credit`), explicit half-close (`StreamEnd`), and cancellation | File read/write, AI token streaming, live log tailing, PTY/LSP duplex sessions |
| **Signal** | Server → Client | Parameterized, server-authorized pub/sub (`onSubscribe`), `SubscribeAck`, per-topic sequence numbers (`seq`), declared slow-consumer policy, principal-scoped routing | Live state sync across windows/tabs/devices, drag-drop handles, dialog close events |
| **Client Call (Reverse RPC)** | Server → Client | Typed async request to single endpoint (`callClient`) or scatter-gather (`callClients`) with mandatory timeout and frontend handler composition (`single` / `stack` / `all` veto) | Close guards (*"unsaved changes?"*), context-aware menu Save, mobile Android back button |

---

## Multi-View Addressing: Windows, Tabs, Dialogs & Iframes

Every connected view receives an authoritative `EndpointId` separating durable view identity, document generation, and transport session:

```ts
interface EndpointId {
  viewId: string;            // durable across reloads/reconnects (returned by host.openView)
  docId: string;             // fresh per document load/navigation (prevents stale replies)
  sessionId: string;         // ephemeral per transport connection
  windowId: string;          // OS window ID (mutable on tab tear-off)
  tabId?: string;            // native multi-webview tab ID, if applicable
  frameId: 'main' | string;  // framework-generated unique subframe ID
  frameLabel?: string;       // optional human label (e.g. 'plugin-preview')
  parentViewId?: string;     // opener or parent viewId (dialogs & iframes)
  viewKind: 'window' | 'tab' | 'dialog' | 'iframe';
  origin: string;            // engine-asserted or HTTP Origin
}
```

### Routing, Multi-Tenant Safety & Iframes
- **Strict user vs. tenant scoping:** `ctx.emit(...)` scopes signals to `ctx.auth.tenantId` and delivers only to subscribers authorized by `onSubscribe` for that topic (preventing intra-tenant leaks). Every view-level `Target` constructor (`Target.active(userId)`, `Target.activePrimary(userId)`, `Target.view(userId, viewId)`, `Target.window(userId, windowId)`, `Target.tab(userId, winId, tabId)`, `Target.frame(userId, frameId)`) requires a `userId` (`'local'` on desktop; implicit inside `ctx.*`, explicit on `router.*`).
- **`ClusterBroker`:** In multi-replica SaaS, the pluggable broker handles **both** cross-replica signal fanout and cross-replica reverse-call request/reply.
- **Iframes:** Child iframes opt into `createIpc(pluginContract, { mode: 'iframe', parentOrigin })`. The parent requests a **server-minted attenuated grant token** and runs `ipc.attachIframe(...)` over a child-initiated `MessagePort` handshake with automatic reattach on navigation, heartbeat liveness, cascading teardown, and default-deny on `lifecycle`/`handle.*`.

---

## Reserved System Bridges (`lifecycle`, `capabilities`, `session`, `endpoint`)

Every router mounts four reserved protocol interfaces identically across all transports:

1. **`lifecycle`**
   - `lifecycle.ready()` — Idempotent per `docId`; notifies the host/server that the view mounted (reveals hidden window, dismisses splash, cancels boot watchdog, satisfies E2E ready barriers).
   - `lifecycle.reportBootFatal(err)` & `lifecycle.reportError(err)` — Strictly separates pre-ready fatal boot crashes (captured before module evaluation) from post-ready non-fatal runtime telemetry.
   - `lifecycle.on.deepLink(cb)` + `lifecycle.ackDeepLink({ deliveryId })` — Unified, ordered, consume-once delivery for both cold-start and warm-start deep links (`my-app://...` and Universal/App Links), pre-normalized to a validated `AppRoute`.
   - `lifecycle.on.appStateChange(cb)` (`'active' | 'background' | 'suspended'`), `lifecycle.on.stateChange(cb)`, and `lifecycle.on.reconnected(cb)`.
2. **`capabilities`**
   - Reactive capability snapshot: `capabilities.ready`, `capabilities.has(service, member?)`, and `capabilities.on.change(cb)` (compatible with `useSyncExternalStore`). Derived uniformly from mounted + per-session permitted operations in both Bun and Rust.
3. **`session`**
   - Protocol-level auth in `Hello`/`Welcome` supporting **anonymous sessions** (`userId: null`), in-place `session.reauthenticate(...)`, reactive `session.current`, and server-pushed `session.on.revoked(cb)` — eliminating HTTP 401 reconnect loops and stale long-lived WebSocket permissions.
4. **`endpoint`**
   - Reactive read-only `ipc.endpoint` exposing `viewKind`, `viewId`, `windowId`, `tabId`, and `frameId` (updating automatically on tab tear-off).

---

## The Three-Stage Journey (Same App, Zero Rewrites)

| Stage | Frontend Transport | Backend Host | Auth & State | Changes to UI or Service Logic |
| :--- | :--- | :--- | :--- | :--- |
| **1. Localhost Dev** | `@mrowr/desktop-common-ipc-ws` via relative `/_ipc` (Vite proxy, default-deny origin check) | `Bun.serve` / Rust Axum WS server | Dev principal, local SQLite/FS | Baseline |
| **2. Hosted SaaS** | Same `/_ipc` (`wss://` auto-resolved) | Same router behind HTTPS/WSS + `ClusterBroker` (Redis/NATS) | Protocol auth (anonymous → session/JWT), Postgres, S3, tenant/topic-scoped signals | **0 lines** |
| **3. Desktop / Mobile App** | Host-injected in-process webview transport (**zero TCP**, standard secure `app://main/` origin with path routing) | Same router mounted in shell entrypoint (`shell.mountIpc`) *(Bun on desktop; Rust on desktop & mobile)* | Local principal (or hybrid `cloudIpc` for cloud accounts), local SQLite/FS, optional host services | **0 lines** |

---

## Quick Decision Tree: Which Guide First?

- Building **UI components, multi-tab/dialog/iframe views, deep-link routing, or frontend tests** → **[Frontend Authoring Guide](./frontend-authoring.md)**.
- Building a **TypeScript backend (Bun primary, Node compatible)** with zero-codegen shared contracts → **[Backend Authoring Guide — Bun](./backend-authoring-bun.md)**.
- Building a **Rust backend** with trait-first contracts and generated TypeScript bindings → **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)**.
- Implementing **the wire protocol, a shell transport adapter, or a Python/C++ backend** → **[Protocol & Contract IR Spec](./protocol-and-ir-spec.md)**.
