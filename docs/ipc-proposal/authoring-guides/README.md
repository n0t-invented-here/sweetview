# `@mrowr/desktop-common-ipc` Authoring Guides

Design-driven developer guides for building full-stack applications against a **transport-invariant, bidirectional IPC architecture** whose frontend and backend code run unchanged across:

1. **Localhost development** (browser + local Bun or Rust server on `127.0.0.1` over WebSockets)
2. **Hosted SaaS** (public browser + multi-tenant, multi-replica server over `wss://`)
3. **Embedded desktop and mobile shells** (native webview / Chromium-style in-process bindings — **zero TCP ports**)
4. **In-memory tests** (real client + real backend router in one process over real CBOR frames, zero sockets)

> **Design-Driven Specification:** These guides document the target developer experience (for both humans and AI coding agents) of `@mrowr/desktop-common-ipc` prior to implementation. All code snippets define the intended public API contract, not an existing library.

---

## Guide Map

| Guide | Audience | Covers |
| :--- | :--- | :--- |
| **[Frontend Authoring Guide](./frontend-authoring.md)** | Web UI developers & agents (React, Svelte, Vue, Solid, vanilla TS) | Bootstrap (`createIpc`), synchronous domain proxies, RPC calls + protocol `idempotencyKey`, download/upload/duplex streams, parameterized single-feed snapshot+signal sync, reverse calls (`single`/`stack`/`all`), reactive `capabilities`/`session`/`endpoint`, at-least-once acknowledged deep links, safe iframe embedding, hybrid desktop+cloud mode, testing |
| **[Backend Authoring Guide — Bun / TypeScript](./backend-authoring-bun.md)** | TypeScript backend developers & agents (Bun primary; Node compatible) | Portable schema-first contracts, pure domain services (zero Bun-only core APIs), `Ctx`, stream backpressure & explicit commit/abort, `ClusterBroker`, protocol-level auth (`authEpoch` fencing & anonymous sessions), loopback + default-deny WS origins, localhost → SaaS → desktop shell, testing |
| **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)** | Rust backend developers & agents | Trait-first contracts (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`, `define_contract!`) with zero invisible macro magic, declarative validation matching Bun 100%, automatic TS + Contract IR export, `BytesMut` zero-copy streams + async abort, localhost → SaaS → desktop/mobile shell, testing |
| **[Protocol & Contract IR Spec](./protocol-and-ir-spec.md)** | Implementers & polyglot backends (Python, C++, Go, shell authors) | Normative 18-frame CDDL grammar over definite-length CBOR, schema-directed `int53`/`int64`/`uint64`/`float64`, `optional` vs `nullable`, symmetric byte credits, `SubSession` multiplexing, `Target` cardinality table, `authEpoch` fencing, platform-valid secure origins, resource URL origin isolation, and portable JSON Contract IR |

---

## Core Design Principles

### 1. Strict Transport Invariance
Every protocol feature works **identically** over every transport. There are **no** "desktop-only" or "WebSocket-only" protocol primitives.

| Layer | Responsibility | Knows About Transport? |
| :--- | :--- | :--- |
| **Contract & IR** | Service calls, streams, parameterized signals, reverse client calls, DTO schemas, validation constraints, error codes | No |
| **Frontend UI** | Calls domain proxies, consumes streams, subscribes to signals, handles reverse calls, observes reactive capabilities/session/endpoint | No |
| **Backend Services** | Pure domain logic receiving `(input, ctx)` | No |
| **Protocol Engine** | 18-frame CBOR mux/demux, byte credits, cancellation, subscribe-acks, `SubSession` isolation, `authEpoch` fencing | No |
| **Transport Pipe** | Dumb full-duplex 8-bit-clean `Uint8Array` frame pipe (`send`, `onFrame`, `onState`, `close`) | Yes (only layer) |

### 2. Package & Crate Layout

| Role | TypeScript / Bun (npm) | Rust (Cargo) | Imported By |
| :--- | :--- | :--- | :--- |
| **Core IPC + Contracts + Standard `hostContract` + Testing** | `@mrowr/desktop-common-ipc` | `desktop-common-ipc` | App frontend & backend |
| **WebSocket Transport** | `@mrowr/desktop-common-ipc-ws` | `desktop-common-ipc-ws` | App bootstrap (localhost / SaaS) |
| **Cluster Broker (Multi-Replica SaaS)** | `@mrowr/desktop-common-ipc-redis` *(or NATS)* | `desktop-common-ipc-redis` | Production SaaS entrypoint only |
| **Native Webview Binding** | `@mrowr/desktop-common-ipc-webview` | `desktop-common-ipc-webview` | **Desktop/mobile framework only** (never imported by app code) |

- **Zero TCP in desktop/mobile production:** Embedded shells inject the native in-process transport strictly into the top-level main frame for `shell.appOrigin` before page scripts execute. The app's WebSocket fallback never runs and no local TCP port is opened.
- **Zero framework sniffing in app code:** Application code never checks `window.__SOME_SHELL__` or `navigator.userAgent`. One bootstrap module (`createIpc(contract, { fallback })`) binds automatically to any host-injected transport and uses `@mrowr/desktop-common-ipc-ws` only when running standalone in a browser.
- **Framework-owned optional `hostService` / `hostContract`:** Common host interactions (`openView`, `closeView`, `awaitViewClosed`, `filesDropped`, `saveRequested`, `beforeClose`, `backRequested`) ship from `@mrowr/desktop-common-ipc` / `desktop-common-ipc` both as composable `hostService` (to embed inside your `appContract`) and as standalone `hostContract` (for two-peer hybrid desktop+cloud apps).
- **Hybrid desktop + cloud SaaS:** A desktop app connecting to local OS services AND a remote SaaS cloud creates two typed clients: `hostIpc = createIpc(hostContract)` (fail-closed native webview transport, zero local TCP) + `cloudIpc = createIpc(cloudContract, { transport: wsTransport({ url: 'wss://api.example.com/_ipc' }) })` (outbound remote cloud connection).

---

## The Four Bidirectional Primitives

Every service declares up to four orthogonal primitives over the same 8-bit-clean CBOR pipe:

| Primitive | Direction | Semantics | Typical Uses |
| :--- | :--- | :--- | :--- |
| **Call** | Client → Server | Named request DTO → typed response DTO (`AbortSignal`, protocol `idempotencyKey`, structured `RpcError`) | CRUD, queries, auth, opening/awaiting views |
| **Stream** | Server → Client, Client → Server, or **Duplex** | Ordered typed/binary streams (`Uint8Array` / `bytes::Bytes`) with `StreamOpenOk`, symmetric byte-based pull `Credit`, directional `StreamEnd` half-close + upload output, and cancellation | File read/write, AI token streaming, live logs, PTY/LSP duplex sessions |
| **Signal** | Server → Client | Parameterized, server-authorized pub/sub (`onSubscribe`), `SubscribeAck`, per-subscription `seq`, slow-consumer policy, tenant/topic-scoped routing | Live ordered change feeds across windows/tabs/devices, drag-drop handles |
| **Client Call (Reverse RPC)** | Server → Client | Typed async request to single endpoint (`callClient`) or multi-endpoint cohort (`callClients`) with mandatory timeout, `NO_HANDLER` error code, and handler composition (`single` / `stack` / `all` → `Output[]`) | Fail-closed close guards, context-aware Save, mobile Android back button |

---

## Multi-View Addressing: Windows, Tabs, Dialogs & Iframes

Every connected view receives an authoritative `EndpointId` separating durable view identity, document generation, and transport session (with `Control::endpointUpdate` updating `windowId`/`tabId` on tab tear-off):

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
  origin: string;            // engine-asserted (native), HTTP Origin (WS), or parent-asserted (SubSession)
}
```

### Routing, Multi-Tenant Safety & Iframes
- **Strict user vs. tenant scoping:** `ctx.emit(...)` scopes signals to `ctx.auth.tenantId` and delivers only to subscribers authorized by `onSubscribe` for that topic. All view-level `Target` constructors require a `userId` (`Target.active(userId)`, `Target.activePrimary(userId)`, `Target.view(userId, viewId)`, `Target.window(userId, windowId)` [top-level `frameId === 'main'` by default], `Target.frame(userId, frameId)`).
- **`ClusterBroker`:** In multi-replica SaaS, handles **both** cross-replica signal fanout and cross-replica reverse-call request/reply.
- **Iframes:** Child plugins declare `createIpc(pluginContract, { mode: 'iframe', parentOrigins })` with retryable `frame-ready` handshake. Parent validates distinct origin **during render**, stamps every child frame's `subSession` slot at the `MessagePort` relay, and opens a server-enforced `SubSession` with strict ID/quota isolation and monotonic grant intersection.

---

## Reserved System Bridges (`lifecycle`, `capabilities`, `session`, `endpoint`)

All local/reserved `.on.*` hooks consistently return `() => void` (directly compatible with React `useEffect` and `useSyncExternalStore`); all parameterized server signals consistently return a `Subscription` (`{ ready, onGap, onError, unsubscribe }`). Normative TypeScript interfaces live in [Protocol Spec §5](./protocol-and-ir-spec.md#reserved-client-bridges-normative-typescript-interfaces):

1. **`lifecycle`:** `ready()` (idempotent per `docId`), `reportBootFatal(err)` vs `reportError(err)`, unified at-least-once acknowledged deep links (`lifecycle.on.deepLink` + `ackDeepLink`), `on.appStateChange`, `on.stateChange`, and `on.reconnected` (guaranteed to fire **after** auto-resubscribe `SubscribeAck`s complete).
2. **`capabilities`:** Reactive `capabilities.ready` (boolean), `capabilities.whenReady()`, `capabilities.has(service, member?)`, and `capabilities.on.change(cb)` — enforced identically at dispatch time by both Bun and Rust servers (`CAPABILITY_UNAVAILABLE`).
3. **`session`:** Protocol-level auth in `Hello`/`Welcome` supporting anonymous sessions (`userId: null`), `session.ready` (boolean), `session.current`, in-place `session.reauthenticate({ token })` or cookie `session.reauthenticate({ reconnect: true })`, and `authEpoch`-fenced `session.on.revoked`.
4. **`endpoint`:** Reactive `endpoint.current` and `endpoint.on.change(cb)`.

---

## The Three-Stage Journey (Same App, Zero Rewrites)

| Stage | Frontend Transport | Backend Host | Auth & State | Changes to UI or Service Logic |
| :--- | :--- | :--- | :--- | :--- |
| **1. Localhost Dev** | `@mrowr/desktop-common-ipc-ws` via relative `/_ipc` (Vite proxy, default-deny origin) | `Bun.serve` (`127.0.0.1`) / Rust Axum WS (`127.0.0.1`) | Dev principal, local SQLite/FS | Baseline |
| **2. Hosted SaaS** | Same `/_ipc` (`wss://` auto-resolved) | Same router behind HTTPS/WSS + `ClusterBroker` (Redis/NATS) | Protocol auth (anonymous → cookie/token), `authEpoch` fencing, Postgres, S3 | **0 lines** |
| **3. Desktop / Mobile App** | Host-injected in-process webview transport (**zero TCP**, `shell.appOrigin` with path routing) | Same router mounted via `shell.mountIpc` *(Bun on desktop; Rust on desktop & mobile)* | Local principal (or hybrid `cloudIpc`), local SQLite/FS, optional `host` service | **0 lines** |

---

## Quick Decision Tree

- Building **UI components, multi-tab/dialog/iframe views, deep-link routing, or frontend tests** → **[Frontend Authoring Guide](./frontend-authoring.md)**.
- Building a **TypeScript backend (Bun primary, Node compatible)** → **[Backend Authoring Guide — Bun](./backend-authoring-bun.md)**.
- Building a **Rust backend** with trait-first contracts and generated TS + IR bindings → **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)**.
- Implementing **the CBOR wire protocol, a shell transport adapter, or a Python/C++ backend** → **[Protocol & Contract IR Spec](./protocol-and-ir-spec.md)**.
