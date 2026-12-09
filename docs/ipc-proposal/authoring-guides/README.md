# `@mrowr/desktop-common-ipc` Authoring Guides

Design-driven developer guides for a **transport-invariant, bidirectional IPC** whose frontend and backend code run unchanged across:

1. **Localhost development** (browser + local Bun or Rust server)
2. **Hosted SaaS** (public browser + multi-tenant server)
3. **Embedded desktop & mobile shells** (native in-process webview bindings — **zero TCP ports**)
4. **In-memory tests** (real client + real backend router in one process, zero sockets)

> **Design-Driven Specification:** These guides specify the target developer experience (for humans and AI agents) prior to implementation. Everything below describes the public authoring surface, not an existing library.

---

## Guide Map

| Guide | Covers |
| :--- | :--- |
| **[Frontend Authoring Guide](./frontend-authoring.md)** | One-file `createIpc` bootstrap (zero transport imports), composable `ipc.use(service)` bindings, RPCs, binary streams, parameterized signals + `useSyncedResource`, host→client reverse calls, React hooks (`useCapability`/`useSession`/`useLifecycleState`/`useEndpoint`), buffered deep links (`my-app://...`), windows/dialogs/iframes, hybrid desktop+cloud mode, tests |
| **[Backend Authoring Guide — Bun / TypeScript](./backend-authoring-bun.md)** | Zero-codegen independent service contracts (Bun everywhere: dev server, SaaS, and the desktop shell's backend Worker), pure domain services, composable `router.register(...)`, handle-based files & streams, `Ctx` & user-scoped `Target`, localhost → SaaS → desktop shell mounting, tests |
| **[Backend Authoring Guide — Rust](./backend-authoring-rust.md)** | Explicit trait-first independent service contracts (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`), non-generic `Router`, per-service TS contract export, `RpcStream::from_reader`, localhost → SaaS → desktop/mobile shell mounting, tests |

---

## Core Design Principles

1. **Strict Transport Invariance:** Every IPC feature (calls, streams, signals, reverse calls, sessions) has the same API and semantics over WebSockets and native webview bindings, and app code never branches on the transport. Only network plumbing differs: on WebSockets the library adds liveness pings (`heartbeat`) and disconnects a client that stops reading while unsolicited messages pile up past 16 MiB (it reconnects and resyncs on its own), neither of which an in-process shell needs.
2. **Zero Local TCP in Desktop / Mobile:** Embedded shells inject their native in-process binding strictly into the top-level main frame for `shell.appOrigin` before page JS executes. WebSockets are used **only** outside the desktop shell (standalone browsers in dev/SaaS, or explicit outbound remote cloud peers in hybrid apps) — and frontend code never installs or imports a transport package.
3. **Composable Per-Service Contracts (No Monolithic `AppContract`):** Connections (`createIpc`) and backend routers (`createRouter` / `Router`) are completely decoupled from any single central app manifest. Feature packages, UI libraries, and plugins define, version, register (`router.register(...)`), and bind (`ipc.use(service)`) their own service contracts independently.
4. **Zero Framework Sniffing:** App code never checks `window.__SHELL__` or `navigator.userAgent`. `createIpc()` binds automatically to any host-injected native transport (and falls back to `fallbackUrl` only when running standalone in a browser).
5. **YAGNI Complexity Belongs in the Library, Not App Code:** Backpressure, cancellation, reconnect re-subscription, shell view-lifecycle/deep-link wiring, cold-start deep-link buffering, iframe `MessagePort` handshakes, and snapshot-vs-signal buffering live inside `@mrowr/desktop-common-ipc` so app code stays tiny and readable.

---

## Packages & Crates

| Role | TypeScript / Bun (npm) | Rust (Cargo) | Imported By |
| :--- | :--- | :--- | :--- |
| **Core IPC + Contracts + `hostService` + Browser Client + Testing** | `@mrowr/desktop-common-ipc` | `desktop-common-ipc` | App frontend & backend |
| **Host Utilities** (media origin `createMediaRouter` / `MediaOrigin.signUrl`, `createFileGrants`, `mediaContentTypeForPath`) | `@mrowr/desktop-common-ipc/host` (subpath, uses `node:fs`) | *(see the Rust guide)* | **Server-side storage drivers & shells only** (e.g. `@my-app/local-storage`; never frontend code) |
| **WebSocket Server Adapter** | `@mrowr/desktop-common-ipc-ws` | `desktop-common-ipc-ws` | **HTTP/WS app server only** (`apps/server`) |
| **Native Webview Binding** (the Bun desktop shell, on `@n1h/sweetview` + `sweetview-webview`) | `@mrowr/desktop-common-ipc-webview` (`/main` on the UI thread, `/backend` in the Worker, `/build` for macOS packaging) | `desktop-common-ipc-webview` | **Desktop/mobile shell entrypoints only** (`apps/desktop`; never imported by frontend, contract or core code) |

*(v0.1 ships single-replica in-memory routing: run one server replica, or sticky routing plus your own cross-replica fan-out, because `emit`, `revokeSessions`, `revokeSubscriptions` and `callClient` reach only the connections on the replica that runs them. Multi-replica pub/sub brokers are deferred past v0.1.)*

---

## The Four Bidirectional Primitives

| Primitive | Direction | Authoring Surface | Use Cases |
| :--- | :--- | :--- | :--- |
| **Call** | Client → Server | `await todos.createList({ name }, { signal })` | CRUD, queries, auth, opening/awaiting views |
| **Stream** | Server→Client, Client→Server | `for await (const bytes of files.readStream({ handle }))` / `await files.writeStream({ handle }, chunks)` | Binary file I/O (raw `Uint8Array` / `Bytes`, never base64), live logs, chunked transfers, one request's typed progress or LLM tokens as NDJSON lines |
| **Signal** | Server → Client | `todos.on.listChanged({ listId }, cb)` | Parameterized, server-authorized live updates across windows/tabs/devices |
| **Reverse Call** | Server / Host → Client | `host.handle.beforeClose(async () => ...)` | Close guards (*"unsaved changes?"*), menu Save, Android back button |

### Design Guarantees
- **Named request objects only** (no positional RPC args) — maps 1:1 to Rust structs; strict request decode rejects unknown fields.
- **Per-service integer versioning:** Each service contract owns its name and major version (`defineService('todos', { version: 1, ... })` / `#[ipc::service(name = "todos", version = 1)]`). Incompatible wire protocols surface as `lifecycle.state === 'version_mismatch'`; an incompatible individual service rejects calls to that service with `VERSION_MISMATCH` without breaking unrelated services or plugins.
- **Native binary & strict types:** Raw `Uint8Array`/`bytes::Bytes` (never base64), JS-safe `int53` + explicit `int64` (`bigint`), and strict distinction between optional (absent) and nullable (`null`).
- **Structured `RpcError`:** `{ code, message, retryable, details? }` with standard codes (`INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `NO_HANDLER`, `CONFLICT`, `CAPABILITY_UNAVAILABLE`, `VERSION_MISMATCH`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `CANCELLED`, `TIMEOUT`, `DISCONNECTED`, `INTERNAL`) plus typed domain error codes. Type guards support `isRpcError(err)`, `isRpcError(err, 'NO_HANDLER')`, and service-scoped `isRpcError(err, todosService)`.

---

## Windows, Dialogs & Iframes

Every connected view receives an `EndpointId` (`viewId`, `docId`, `windowId`, `frameId`, `viewKind`: `'window' | 'tab' | 'dialog' | 'iframe'`, `origin`).

- **User & tenant-scoped targeting:** All view-level `Target` helpers scope to a `userId` (`'local'` on desktop): `Target.caller()`, `Target.activePrimary(userId)`, `Target.view(userId, viewId)`, `Target.window(userId, windowId)` *(every top-level view in the window, excluding iframes; a view with no live connection — loading, disconnected or crashed — reports `NO_HANDLER`, i.e. unguarded, as in Tauri)*, and `Target.user(userId)`. Inside handlers, `ctx.emit` and `ctx.emitTo` always intersect with `ctx.auth.tenantId` (multi-org users never receive cross-tenant events), topic signals deliver only to subscribers authorized by `onSubscribe`, and `ctx.revokeSubscriptions('listChanged', { listId }, { userId })` / `router.revokeSubscriptions(...)` drops matching live subscriptions and cancels in-flight subscribe grants before resolving (invoke immediately after committing an ACL revocation so zero newly enqueued private events are emitted to the revoked subscriber).
- **Dialogs:** `host.openView({ route, target, width?, height?, title? })` opens a view, and `host.awaitViewClosed({ viewId })` returns the dialog's terminal result retained by the host for its authorized opener, preventing lost-wakeup races if the dialog closes immediately after `openView`. On the desktop, closing an opener closes its open dialogs first: each dialog's `beforeClose` guard is asked before the opener's, and a dialog closed this way ends as `closedBy: 'dismissed'`.
- **File handles:** picked and dropped files arrive as `ResourceHandle`s bound to the user and valid only for the host process's lifetime; never persist them.
- **Iframes:** The parent renders `<IpcIframe ipc={ipc} src={src} origin={pluginOrigin} allow={[allowService(todosService, ...)]} />` from `@mrowr/desktop-common-ipc/react`, which checks during render that `origin` is a concrete `https:` origin (or `http:` on a plain-`http:` page or a loopback host, for development) distinct from the page's, that `src` resolves to it and that the `sandbox` tokens are valid, waits for `session.ready`, keys the plugin by URL and current principal, mounts `<iframe sandbox="allow-scripts">`, calls `ipc.attachIframe(el, { allow, onDetached })` (the low-level primitive), and shows a stopped state with a reload button on `'stopped'` (`allow-scripts` is required; `allow-same-origin` and `allow-top-navigation*` are rejected; other sandbox tokens are the app's choice; `hostService` is never grantable). **The parent page's CSP `frame-src` must list exactly the approved plugin origins**, on the web as in the desktop shell (add them there with `ui.csp.frameSrc`): it is what enforces the plugin origin, since a sandboxed child's messages always come from origin `'null'`. The child declares `createIpc({ mode: 'iframe', parentOrigins })` and binds only the services it uses via `pluginIpc.use(todosService)`; as an opaque origin it has no `localStorage`, `sessionStorage`, IndexedDB, cookies or service workers. The library accepts a one-time `MessagePort` only from that `<iframe>`'s own live window (`event.source === el.contentWindow`, never a `null` one), re-attaches a plugin that reloads or navigates itself in place with a fresh session (as VS Code webviews do), detaches on a principal change (`'sessionChanged'`) or when the plugin cannot continue (`'stopped'`), and enforces the allowlist in the parent: it validates every frame the plugin sends as a server would (a broken plugin only ever ends its own session) and re-issues allowed calls, streams and signals through the parent's own `ipc.use(...)` bindings, so the plugin never holds its own server session. All plugins of one client share one pool of 32 calls, 4 streams and 64 subscriptions (excess waits in the parent's queue), so busy plugins never starve the app. Grants are member-level, not per-topic: an allowed signal accepts any topic the server's `onSubscribe` allows for the parent's user.

---

## Reserved Bridges (Consistent API Across Every Transport)

All local/reserved `.on.*` hooks return `() => void`; all parameterized server signals return a `Subscription` (`{ ready: Promise<void>, closed: Promise<RpcError | undefined>, isClosed: boolean, closeError: RpcError | undefined, unsubscribe(): void }` — `ready` and `closed` are pre-handled internally so ignoring them never causes unhandled promise rejections, and `isClosed` / `closeError` are their synchronous mirror, like `AbortSignal.aborted` / `reason`):

```ts
interface AppRoute { path: string; query: string; hash: string } // `query` starts with `?`, `hash` with `#` when non-empty

interface LifecycleBridge {
  readonly state: 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'version_mismatch';
  ready(): Promise<void>; // mount handshake (idempotent per client; waits across reconnects; rejects, pre-handled, only on closed/version_mismatch; a reauthenticate() or signOut() out of closed starts a fresh one)
  readonly on: {
    deepLink(cb: (route: AppRoute) => void | Promise<void>): () => void; // holds cold-start links until the first listener; listeners run one at a time
    appStateChange(cb: (s: 'active' | 'background' | 'suspended') => void): () => void;
    stateChange(cb: (s: LifecycleBridge['state']) => void): () => void;
    reconnected(cb: () => void): () => void; // fires after auto-resubscribe completes (failed replays already report isClosed)
  };
}
interface CapabilitiesBridge {
  readonly ready: boolean; // false until the first welcome; keeps the last-known services across transient reconnects
  has<S extends AnyServiceContract>(service: S, member?: ServiceMemberName<S>): boolean;
  readonly on: { change(cb: () => void): () => void }; // fires when `ready` or the advertised services change
}
interface SessionBridge {
  readonly ready: boolean;
  readonly current: { userId: string | null; tenantId: string | null; roles: readonly string[] } | null;
  reauthenticate(): Promise<void>; // opens fresh connection reading `authProvider` / current browser cookies (app HTTP endpoints issue/clear `HttpOnly` cookies); a later call restarts an attempt still in progress
  signOut(): void; // signed out at once (even offline): current → null, queued work fails UNAUTHENTICATED, then reconnects anonymous (`ready` keeps its value)
  readonly on: { change(cb: () => void): () => void; revoked(cb: (reason: string) => void): () => void }; // revoked runs before the reconnect starts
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
| **1. Localhost Dev** | `@mrowr/desktop-common-ipc` (`fallbackUrl: '/_ipc'`, Vite proxy) | Bun / Rust WS server on `127.0.0.1` (default-deny origin) | Dev principal, local SQLite/FS | Baseline |
| **2. Hosted SaaS** | Same `fallbackUrl: '/_ipc'` (`wss://` auto-resolved) | Same router behind HTTPS/WSS | Anonymous → cookie/token auth, Postgres, S3 | **0 lines** |
| **3. Desktop / Mobile** | Host-injected native binding (**zero TCP**, `fallbackUrl` ignored, `shell.appOrigin` with path routing) | Same router via `shell.mountIpc` *(Bun desktop: in the shell's Bun `Worker`; Rust desktop & mobile)* | Local principal (or hybrid `cloudIpc`), SQLite/FS, optional `hostService` | **0 lines** |

*(The Bun desktop shell has two entry files: `apps/desktop/src/main.ts` runs the native windows and the OS event loop on the main thread, and `apps/desktop/src/backend.ts` runs your router in a Bun `Worker`, where `bun:sqlite`, `Bun.file` and every other Bun API work as in Stages 1–2. Packaged UI origins are deterministic per OS: `https://<appId>.app.localhost` on Windows and `app://<appId>` on macOS. The app follows each OS's lifetime (closing the last window quits on Windows; a macOS app keeps running with no window until Cmd+Q), every quit asks your close guards first (closing nothing until all agree) and then runs `shell.onBeforeQuit`, native dialogs open one at a time across the app, and a backend that fails to start or dies shows an error screen instead of leaving a hidden process behind. See the Bun backend guide, Stage 3.)*
