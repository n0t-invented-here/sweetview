# `@mrowr/desktop-common-ipc` Authoring Guides

Design-driven developer guides for a **transport-invariant, bidirectional IPC** whose frontend and backend code run unchanged across:

1. **Localhost development** (browser + local Bun or Rust server over WebSockets)
2. **Hosted SaaS** (public browser + multi-tenant server over `wss://`)
3. **Embedded desktop & mobile shells** (native in-process webview bindings — **zero TCP ports**)
4. **In-memory tests** (real client + real backend router in one process, zero sockets)

> **Design-Driven Specification:** These guides specify the target developer experience (for humans and AI agents) prior to implementation. Everything below describes the public authoring surface, not an existing library.

---

## Guide Map

| Guide | Covers |
| :--- | :--- |
| **[Frontend Authoring Guide](./frontend-authoring.md)** | One-file `createIpc` bootstrap, synchronous domain proxies, RPCs, binary streams, parameterized signals + `useSyncedResource`, host→client reverse calls, reactive `capabilities`/`session`/`endpoint`, deep links (`my-app://...`), windows/tabs/dialogs/iframes, hybrid desktop+cloud mode, tests |
| **[Backend Authoring Guide — Bun / TypeScript](./backend-authoring-bun.md)** | Zero-codegen shared contracts (Bun primary; Node compatible), pure domain services, handle-based files & streams, `Ctx` & user-scoped `Target`, localhost → SaaS → desktop shell mounting, tests |
| **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)** | Explicit trait-first contracts (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`), automatic TS contract export, `BytesMut` streaming, localhost → SaaS → desktop/mobile shell mounting, tests |

*(Other backend languages — e.g. Python or C++ — can speak the same binary-safe wire protocol and emit/consume the same portable contract descriptor. Bun/TypeScript and Rust are the first-class guides.)*

---

## Core Design Principles

1. **Strict Transport Invariance:** Every IPC feature works **identically** over WebSockets and native webview bindings. No desktop-only or WebSocket-only protocol features.
2. **Zero Local TCP in Desktop / Mobile:** Embedded shells inject their native in-process binding strictly into the top-level main frame for `shell.appOrigin` before page JS executes. WebSockets (`@mrowr/desktop-common-ipc-ws`) are used **only** outside the desktop shell (localhost dev, hosted SaaS, or outbound remote cloud calls in hybrid apps).
3. **Zero Framework Sniffing:** App code never checks `window.__SHELL__` or `navigator.userAgent`. One 6-line `src/ipc.ts` binds automatically to any host-injected transport and uses WebSockets only when running standalone in a browser.
4. **YAGNI Complexity Belongs in the Library, Not App Code:** Backpressure, cancellation, reconnect re-subscription, iframe `MessagePort` handshakes, and snapshot-vs-signal buffering live inside `@mrowr/desktop-common-ipc` so app code stays tiny and readable.

---

## Packages & Crates

| Role | TypeScript / Bun (npm) | Rust (Cargo) | Imported By |
| :--- | :--- | :--- | :--- |
| **Core IPC + Contracts + `hostService` + Testing** | `@mrowr/desktop-common-ipc` | `desktop-common-ipc` | App frontend & backend |
| **WebSocket Transport** | `@mrowr/desktop-common-ipc-ws` | `desktop-common-ipc-ws` | App server & web fallback |
| **Multi-Replica Broker (optional, SaaS scale)** | `@mrowr/desktop-common-ipc-redis` | `desktop-common-ipc-redis` | Multi-replica SaaS only |
| **Native Webview Binding** | `@mrowr/desktop-common-ipc-webview` | `desktop-common-ipc-webview` | **Desktop/mobile shell only** (never imported by app code) |

---

## The Four Bidirectional Primitives

| Primitive | Direction | Authoring Surface | Use Cases |
| :--- | :--- | :--- | :--- |
| **Call** | Client → Server | `await todos.createList({ name }, { signal })` | CRUD, queries, auth, opening/awaiting views |
| **Stream** | Server→Client, Client→Server *(or Duplex)* | `for await (const bytes of files.readStream({ handle }))` / `await files.writeStream({ handle }, chunks)` | Binary file I/O (raw `Uint8Array` / `Bytes`, never base64), AI tokens, live logs, PTY |
| **Signal** | Server → Client | `todos.on.listChanged({ listId }, cb)` | Parameterized, server-authorized live updates across windows/tabs/devices |
| **Reverse Call** | Server / Host → Client | `host.handle.beforeClose(async () => ...)` | Close guards (*"unsaved changes?"*), menu Save, Android back button |

### Design Guarantees
- **Named request objects only** (no positional RPC args) — forward-compatible and maps cleanly to Rust/C++/Python structs.
- **Native binary & strict types:** Raw `Uint8Array`/`bytes::Bytes` (never base64), JS-safe `int53` + explicit `int64` (`bigint`), and strict distinction between optional (absent) and nullable (`null`).
- **Structured `RpcError`:** `{ code, message, retryable, details? }` with standard codes (`INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `NO_HANDLER`, `CONFLICT`, `CAPABILITY_UNAVAILABLE`, `VERSION_MISMATCH`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `CANCELLED`, `TIMEOUT`, `DISCONNECTED`, `INTERNAL`) plus typed domain error codes.

---

## Windows, Tabs, Dialogs & Iframes

Every connected view receives an `EndpointId` separating durable view identity (`viewId`), current document load (`docId`), OS window (`windowId`), native tab (`tabId?`), subframe (`frameId`), `viewKind` (`'window' | 'tab' | 'dialog' | 'iframe'`), and `origin`.

- **User & tenant-scoped targeting:** All view-level `Target` helpers scope to a `userId` (`'local'` on desktop): `Target.caller()`, `Target.active(userId)`, `Target.activePrimary(userId)`, `Target.view(userId, viewId)`, `Target.window(userId, windowId)` *(top-level views by default so hung iframes cannot veto window close)*, `Target.tab(userId, windowId, tabId)`, `Target.frame(userId, frameId)`, and `Target.user(userId)`. Inside handlers, `ctx.emit` and `ctx.emitTo` always intersect with `ctx.auth.tenantId` (multi-org users never receive cross-tenant events), topic signals deliver only to subscribers authorized by `onSubscribe`, and `router.revokeSubscriptions(...)` revokes live subscriptions when entity ACLs change mid-session.
- **Iframes:** Parent validates distinct origin during render, renders `<iframe sandbox="allow-scripts" />`, and calls `ipc.attachIframe(el, { allowOpaqueOrigin: true, frameLabel, allow })`. The child declares `createIpc(contract, { mode: 'iframe', parentOrigins })`. The library verifies `event.source === el.contentWindow`, handles the `MessagePort` handshake, revokes and reattaches on any iframe navigation/redirect, and enforces the allowlist server-side.

---

## Reserved Bridges (Consistent API Across Every Transport)

All local/reserved `.on.*` hooks return `() => void`; all parameterized server signals return a `Subscription` (`{ ready: Promise<void>, onError(cb), unsubscribe() }`):

```ts
interface LifecycleBridge {
  readonly state: 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'version_mismatch';
  ready(): Promise<void>;                                               // mount handshake (idempotent per docId)
  reportBootFatal(err: { message: string; stack?: string }): Promise<void>;
  reportError(err: { message: string; stack?: string }): Promise<void>;
  ackDeepLink(req: { deliveryId: string }): Promise<void>;
  readonly on: {
    deepLink(cb: (d: { deliveryId: string; route: AppRoute }) => void): () => void;
    appStateChange(cb: (s: 'active' | 'background' | 'suspended') => void): () => void;
    stateChange(cb: (s: LifecycleBridge['state']) => void): () => void;
    reconnected(cb: () => void): () => void; // fires after auto-resubscribe completes
  };
}
interface CapabilitiesBridge {
  readonly ready: boolean;
  has(service: string, member?: string): boolean;
  readonly on: { change(cb: () => void): () => void };
}
interface SessionBridge {
  readonly ready: boolean;
  readonly current: { userId: string | null; tenantId: string | null; roles: readonly string[] } | null;
  reauthenticate(opts: { token?: string; reconnect?: boolean }): Promise<void>;
  readonly on: { change(cb: () => void): () => void; revoked(cb: (reason: string) => void): () => void };
}
interface EndpointBridge {
  readonly current: EndpointId | null;
  readonly on: { change(cb: () => void): () => void };
}
```

---

## Three Stages, Zero App Rewrites

| Stage | Frontend | Backend Host | Auth & Storage | UI / Service Changes |
| :--- | :--- | :--- | :--- | :--- |
| **1. Localhost Dev** | `@mrowr/desktop-common-ipc-ws` via `/_ipc` (Vite proxy) | Bun / Rust WS on `127.0.0.1` (default-deny origin) | Dev principal, local SQLite/FS | Baseline |
| **2. Hosted SaaS** | Same `/_ipc` (`wss://` auto-resolved) | Same router behind HTTPS/WSS (+ optional Redis broker) | Anonymous → cookie/token auth, Postgres, S3 | **0 lines** |
| **3. Desktop / Mobile** | Host-injected native binding (**zero TCP**, `shell.appOrigin` with path routing) | Same router via `shell.mountIpc` *(Bun desktop; Rust desktop & mobile)* | Local principal (or hybrid `cloudIpc`), SQLite/FS, optional `hostService` | **0 lines** |
