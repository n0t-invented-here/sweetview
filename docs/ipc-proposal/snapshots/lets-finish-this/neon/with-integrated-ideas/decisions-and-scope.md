# Decisions, Scope & Honest Trade-Offs

## The Scope Test

Two constraints decide almost every boundary in this design:

1. **The Electron / Tauri 2 litmus test:** *If neither Electron nor Tauri 2 builds a feature into their IPC layer, it does not belong in ours.*
2. **Real web-to-desktop portability:** *Plain HTTP JSON only (zero WebSockets, zero SSE), SSE only, HTTP + SSE, WebSocket only, legacy REST, and native desktop shells must all work behind the exact same frontend contract, with honest synchronous capability checks.*

| Capability | Electron IPC | Tauri 2 IPC | SweetIPC |
|---|:---:|:---:|:---:|
| Page asks, host answers | `invoke` / `handle` | commands / `invoke` | `call` |
| Host pushes to pages | `webContents.send` | `emit` / `emit_to` | `signal` (optional topic + snapshot-first) |
| Ordered multi-item reply to 1 caller | `MessagePort` / `send` | `Channel<T>` | `stream` (NDJSON on HTTP + credit-paced on Pipe) |
| Backend calls page & awaits reply | ❌ | ❌ | **Cut** (`setCloseGuard`, long-lived `dialog`) |
| Raw duplex channel primitive | `MessagePort` | ❌ (`Channel` is 1-way) | **Cut** (`stream` down + `call` up) |
| Binary wire framing | Structured clone | Raw body | **Cut** (`ctx.fileUrl` `Range` URLs) |
| Multi-window + N×3 iframes identity | `senderFrame` / `BrowserWindow.id` | `WebviewWindow` label | `ctx.client.{ window, frame }` + `frame_close` |
| Large local files (40 GB) | `protocol.handle` | `asset:` / custom protocol | `ctx.fileUrl` (`206 Range` URL) |
| Single instance + CLI `argv`/`cwd` | `requestSingleInstanceLock` | single-instance plugin | Pure-Bun named pipe / Unix socket + `Shell` inbox |
| Same contract over HTTP JSON / SSE / WS | ❌ | ❌ | **Yes** |

---

## Finalized Specification Guarantees

Four explicit guarantees lock down the sharp edges without adding framework bloat:

| Area | Guarantee |
|---|---|
| **Transport ownership** | Explicit per-member ownership (`via(t).only(...)`, `.calls(...)`, `.signals(...)`, `.streams(...)`, `.all(...)`, and `customRoutes(...)`) with at most one wildcard fallback per kind. Conflicts and capability mismatches fail synchronously at `createIpc(...)` (`CONFIG_ERROR`). Reordering transports cannot change routing, and failed operations never silently migrate. |
| **Subscription recovery** | Active `signal` subscriptions stay logically active across unexpected disconnects and automatically restore once connectivity returns (stateful signals recover via snapshot-first `onSubscribe`/`current()`; transient signals do not maintain a durable event log). In-flight `call`s never replay (`DISCONNECTED`/`unknown`; `OFFLINE`/`not-sent` while reconnecting), and `stream`s never restart. |
| **Positional signatures** | Application payloads and IPC options are always separated by argument position (`service.method(input, options?)`, zero-input `service.refresh()` / `service.refresh(undefined, opts)`), and backend emits separate broadcast (`emit`) from targeting (`emitTo(target)`). Payload contents can never influence argument interpretation. |
| **Subscription readiness (`sub.ready`)** | Every signal subscription exposes an independently awaitable `sub.ready` promise alongside `sub.closed` and callable `sub()`. Resolves only on genuine backend `{ t: "ok" }` confirmation across WS, desktop pipes, multiplexed SSE, GET-only SSE, and iframe relays (including plain event signals with no snapshot), rejects on registration failure or early cancel (`CANCELLED`) without unhandled rejections when ignored, stays pending across pre-registration disconnects, and independently re-confirms on each reconnect. |

---

## Deliberate Cuts (and What Would Bring Each Back)

| Cut | Why it's out | Trigger to add it later |
|---|---|---|
| **Backend-to-page reverse calls (`clientCall`)** | Neither Electron nor Tauri has it; it introduces dead/reloading-renderer ambiguity, `single`-vs-`all` quorum rules, and delivery-barrier races. `setCloseGuard` + long-lived `dialog` calls cover real desktop needs cleanly. | Never needed as a core primitive; any bespoke prompt is 5 lines using a targeted signal + a reply call. |
| **Raw duplex `channel` primitive** | Tauri doesn't have one; `stream` down + `call` up handles PTYs, chat, and scrubbers on every transport (including HTTP-only!). | A measured workload where per-message calls upstream on a pipe are provably too slow. |
| **Binary `0x01` wire frames** | WebView bridges are text-only (binary becomes base64 anyway), 40 GB media/downloads belong on `Range` URLs, and JSON-only frames stay human-debuggable. | Many high-frequency small binary messages on WS/Electron where URLs or base64 show up in a profile. |
| **Multi-tenant SaaS sessions, tenants, roles, revocation fences** | IPC is transport + dispatch, not an identity provider. One `context({ auth, request, client })` hook handles auth cleanly; apps check ACLs in handlers and rebind on account switch. | Never in core IPC — keep in app/server middleware. |
| **Bespoke Zod AST compiler & Rust proc-macro IR** | Banned normal Zod methods (`min`, `int`, `refine`) and poisoned TypeScript DX for a rare secondary backend language. Pure TS + optional Standard Schema (`~standard`) / `{ parse }` + shared JSON fixtures wins overwhelmingly. | Independently released Rust & TS teams where manual fixture parity becomes the real bottleneck (even then, prefer `ts-rs` / `specta`). |
| **Zero-trust opaque-origin iframe CSP sandbox & plugin permit pools** | Overkill for first-party multi-iframe desktop apps. Parent `MessagePort` relay checking `event.origin` + optional `only: [...]` allowlist solves real apps cleanly. | Running genuinely hostile, untrusted third-party code inside iframes (which is a separate plugin-runtime design). |
| **340 MiB DoS accounting & complex multi-tier slot budgets** | Replaced by a simple 32-item `stream` credit window (`15 LOC`), Bun WebSocket `drain` pause, and standard reverse-proxy limits on public web deployments. | Exposing a public high-traffic multi-tenant broker directly without a reverse proxy. |
| **Automatic mutation replay, durable event logs & React sync engine** | Signals automatically restore active subscriptions on reconnect (with snapshot-first `current()` recovering state cleanly), but failed mutations are never replayed, streams are never restarted, and transient events missed while disconnected are not durably logged or replayed. App state belongs in app code (or TanStack Query / Zustand). | Feature-level helper package outside core IPC, if desired. |
| **Mandatory C++ rewrite before Day 1 on Sweetview** | Existing `webview_bind` / `webview_eval` / `webview_init` / `Ring` / `createMessageWindow` plus a lazy loopback file server ship multi-window + 3 iframes + 40 GB files with **zero C++ edits**. | Add `webview_set_asset_file` only when eliminating the local loopback media port matters. |

---

## Honest Weak Spots & Trade-Offs (Eyes Open)

| Trade-off | What it means in practice |
|---|---|
| **Discovery adds 1 RTT on web boot** | `createIpc({ url: "/ipc" })` makes one `GET /ipc` call before `ipc.ready` so server mount changes need zero frontend edits. If you want zero-RTT boot, pass explicit `transports: [...]` instead. |
| **HTTP/1.1 6-connection limit for long-lived HTTP `stream`s** | Multiplexed SSE solves the 6-connection cap for **all** signals across a tab and its 3 iframes (1 connection total), but each concurrent HTTP NDJSON `stream` holds its own HTTP request until finished. Mount WebSocket (default in `backend.web()`) or use HTTP/2 if an app keeps many long-lived streams open at once. |
| **No automatic write retries** | When a call fails with `outcome: "unknown"` (e.g. `DISCONNECTED` or `TIMEOUT`), the app reconciles state before retrying. Eliminates silent duplicate writes. |
| **Transient signal events missed while disconnected are not replayed** | Active subscriptions automatically restore after an outage, so stateful signals using snapshot-first `onSubscribe`/`current()` converge to current state immediately; pure fire-and-forget event signals (toasts, notifications) drop events emitted while offline rather than keeping a durable server event log. |
| **Types can drift on a non-TS backend** | Without a schema compiler, a Rust/C++ backend must keep field names in sync with TS contracts. Prevent drift with one shared JSON fixture per operation in CI. |
| **`clientId` is correlation, not auth** | `x-ipc-client` correlates a page's HTTP calls with its SSE stream so `emitTo(ctx.client.id)` works; never treat it as an authentication credential. On multi-user servers, authenticate via `context()` and scope emits by `ctx.user`. |
| **One client per native window document** | Inside a desktop shell or iframe, the page shares the single injected bridge. Talk to a second remote server by creating a second client with `{ url, skipHost: true }`. |
| **macOS loopback `<video>` ATS caveat** | On Sweetview macOS Day 1, serving `ctx.fileUrl` from `http://127.0.0.1:<port>` into a `webview://localhost` page relies on Apple's ATS IP-literal exemption (standard, needs a 1-minute smoke check on macOS — and goes away completely once `webview_set_asset_file` serves on the page's own origin). |
