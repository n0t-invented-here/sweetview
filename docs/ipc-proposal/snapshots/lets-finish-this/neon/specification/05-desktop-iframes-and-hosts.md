# 05 — Multi-Window Identity, Iframe Relays, Optional Desktop `Shell`, Single-Instance, and Host Adapters

**Conformance Scope:** This document defines **Layer 4 (Optional Desktop & Iframe Profiles)**. A plain web deployment (e.g., HTTP JSON-only, SSE, or WebSocket without iframes or desktop shell features) inherits **zero** obligations from this document. Browser deployments using iframes inherit §1–§2. Desktop hosts exposing `Shell` or native WebView bridges inherit §1 and §3–§5 as applicable.

Normative TypeScript declarations for the optional desktop profile live in [`shell.d.ts`](./shell.d.ts).

---

## 1. Multi-Window and Multi-Iframe Identity (`I1`–`I7`)

Every view talking to a backend is identified by a host/backend-assigned `ClientInfo` (`{ id, transport, window?, frame? }` in [`api.d.ts`](./api.d.ts) §5):

1. **One logical caller (`I1`):**
   - One `IpcClient` instance represents one page or one relayed frame at one backend authority.
   - `context.client.id` is its stable, opaque correlation ID for that document lifetime — identical across HTTP, SSE, and WebSocket transports bound to the same `IpcClient` (`02` §3).
   - Each operation reports the actual `transport` label that carried it (`"http"`, `"websocket"`, `"native"`, `"electron"`, `"tauri"`, `"wry"`, `"qt"`, `"memory"`, etc.).
   - Client IDs are correlation handles only and NEVER grant permissions.
2. **Independent physical connection lifetimes (`I2`):**
   - Each live connection (Pipe, WebSocket, Multiplexed SSE, Pure-GET SSE) and each subscription attempt has a distinct internal lifetime (`attachmentId`).
   - Closing or replacing one connection retires ONLY its own work (`04` §3): closing a WebSocket leaves an independently connected SSE listener for the same page intact.
   - Late messages, closes, acknowledgements, `context()` results, or HTTP control responses from a retired connection MUST NOT remove a replacement, revive a departed client, or settle an operation on a newer connection.
3. **Host/parent provenance & frame vs document identity (`I4`):**
   - Desktop hosts assign `window` via `backend.attach(pipe, { transport, window })`. Backends MUST NEVER accept `window` from client messages.
   - Parent relays distinguish two separate values for every relayed iframe:
     - **Stable human-readable frame name (`frame`, HTTP header `x-ipc-frame`):** assigned by the parent (e.g. `"inspector"`), preserved across reloads of that iframe slot for predicate targeting like `emitTo((client) => client.window === "win-1" && client.frame === "inspector")`.
     - **Unique per-document identity (`frameDocumentId`, HTTP header `x-ipc-frame-document-id`):** minted fresh by the parent on EVERY attachment (including every iframe reload — never reused within the parent and never accepted from untrusted child input).
   - Backends form the relayed logical client ID as `${rootId}:${frame}:${frameDocumentId}` (with `client.frame = frame`, inheriting the parent's `window` and `transport`).
   - Because `frameDocumentId` changes on every reload, reloading an iframe while the parent stays open gives the replacement document a **genuinely fresh `client.id`** while retaining its stable `client.frame`:
     - `emitTo(originalClientId)` captured by an async operation from the pre-reload document will **NEVER** mistakenly reach the replacement document.
     - `emitTo(context.client.id)` from a live document reaches ONLY that exact document across split HTTP, SSE, and WebSocket transports.
     - `emitTo((client) => client.window === "win-1" && client.frame === "inspector")` reaches whichever live document currently occupies the `"inspector"` frame.
   - A parent retains its own logical identity (`id = rootId`, `frame = undefined`) regardless of relayed child traffic.
4. **Distinct live siblings (`I5`):**
   - Simultaneously attached sibling iframes on the same parent MUST have distinct frame names.
   - Calling `relayPipe` with a `name` already held by another live sibling MUST throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`. Auto-generated names MUST be unique across live siblings.
5. **Document & window lifetime (`I7`):**
   - A new document loaded on an existing bridge (second `hello` on Pipe, or iframe reload) replaces its predecessor: retire all old calls, streams, listeners, relays, and document-owned close guards BEFORE accepting work for the replacement, and assign the new document a fresh logical `clientId`.
   - Closing any native window — including the first window opened — MUST leave all surviving windows and the shared backend completely operational.

---

## 2. Iframe Relay Protocol (`relayPipe`, `relayIframe`, `enableIframeBridge`)

Iframes share their parent window's single backend connection (1 Pipe, 1 WebSocket, or 1 multiplexed SSE stream per window/tab) instead of opening separate connections.

### 2.1 Child ↔ Parent `MessageChannel` Handshake

When `createIpc` runs in a child frame (`window.parent && window.parent !== window`, `!options.skipHost`, `window.__sweetipc__` absent):

1. Child creates a `MessageChannel` (`port1`, `port2`), wraps `port1` as a `Pipe`, listens on `port1` for the exact string `"__sweetipc_ready__"`, and posts:
   ```ts
   const targetOrigin =
     options.parentOrigin ??
     (window.location.origin !== "null" ? window.location.origin : "*");
   window.parent.postMessage({ sweetipc: "connect" }, targetOrigin, [port2]);
   ```
2. Child waits up to `400ms` (default) for `"__sweetipc_ready__"`:
   - On receipt: removes the ready listener and begins the standard `pipeTransport` `hello` handshake over `port1`.
   - On timeout: closes `port1` and falls through to `options.url` discovery (if configured).
3. **Parent acceptance:**
   - **`relayIframe(iframe, { name?, origin?, only? })`:**
     - MUST verify `event.source === iframe.contentWindow`, `event.origin === (options.origin ?? location.origin)` (when non-empty), `event.data?.sweetipc === "connect"`, and `event.ports[0]` is a `MessagePort`.
     - Frame name defaults to `options.name ?? iframe.dataset?.ipcFrame ?? (iframe.name || uniqueGeneratedName)`.
   - **`enableIframeBridge({ allowedOrigins? })`:**
     - `allowedOrigins` defaults to `[location.origin]`.
     - MUST verify `event.origin` is in `allowedOrigins` (when non-empty) and `event.source` matches an existing child `<iframe>` element's `contentWindow`.
   - **Iframe reload:** If a previous relay attachment exists for that same `iframe` / `contentWindow`, parent MUST invoke the previous attachment's cleanup (aborting old operations/subscriptions and sending `closeFrame` / `POST /frame-close` with the retiring `(frame, frameDocumentId)`) BEFORE attaching the new port and posting `"__sweetipc_ready__"`.

### 2.2 Parent `relayPipe(childPipe, { name, only? })` Normative Rules

1. **Handshake gating, fresh `frameDocumentId`, & manifest intersection:**
   - Ignore all frames from `childPipe` arriving before child's `hello` completes.
   - Mint a fresh unique `frameDocumentId` (never reused within the parent) for each `relayPipe` attachment — AND mint a new `frameDocumentId` after retiring the old one if a second `hello` arrives on the same `childPipe` (reload rule).
   - Await `parentIpc.ready`, compute child `services` by intersecting the parent's effective routes with `only` (preserving every allowed member's exact `MemberKind` — NEVER defaulting wildcard members to `"call"`), and reply `{ type: "hello", version: 1, client: { id: "${parentId}:${name}:${frameDocumentId}", transport, window, frame: name }, services, capabilities }`.
2. **Allowlist enforcement (`only`):**
   - Check `only` on every inbound `call`, `stream`, and `subscribe` (both typed and by-name).
   - Refused operations MUST return `{ type: "error", id: message.id, error: { code: "FORBIDDEN", message: ..., outcome: "rejected" } }` directly to the child and MUST NOT reach upstream.
   - A blocked child MUST NOT bypass its relay by silently establishing an alternate direct connection.
3. **Frame & document stamping + composite monotonic IDs:**
   - Ignore/overwrite any `frame` or `frameDocumentId` sent by the child; stamp `{ frame: name, frameDocumentId }` onto every upstream dispatch (`frame: name, frameDocumentId` on Pipe/WebSocket; `x-ipc-frame: name` + `x-ipc-frame-document-id: frameDocumentId` on HTTP, Multiplexed SSE, and Pure-GET SSE).
   - Maintain monotonic non-reusable upstream IDs and match replies, items, ends, errors, cancels, and credits by the full composite key `(attachmentId, frame ?? "", frameDocumentId ?? "", id)` (`03` §2.3) so late frames from a retired child attachment cannot settle a replacement attachment that reuses `name`.
4. **Relayed `stream` backpressure & cancellation:**
   - Maintain a bounded `32`-item credit window toward the child (`{ type: "credit", id, credits }` refills from child resume pulling upstream).
   - Child `{ type: "cancel", id }` MUST abort the upstream stream so the backend generator's `finally` runs.
5. **Relayed `subscribe` with staged `ok` → `item` → `end` ordering:**
   - Parent MUST NOT send `{ type: "ok", id }` upon receiving child's `{ type: "subscribe" }`.
   - Parent subscribes upstream via `subscribe(..., { frame: name, frameDocumentId })` and forwards `{ type: "ok", id }` to the child **ONLY after upstream `sub.ready` resolves** (unless child cancelled or detached).
   - Parent MUST preserve strict FIFO order on `childPipe`: `{ type: "ok", id }` MUST ALWAYS be sent to the child **before** any `{ type: "item", id, value? }` or `{ type: "end", id }` frames (avoiding microtask inversion between `sub.ready.then` and `onItem`).
   - Upstream `sub.closed` failure sends `{ type: "error", id, error }` to child; clean end sends `{ type: "end", id }`.
   - Child `cancel` stops forwarding immediately and cancels upstream.
6. **Isolated teardown (`I6`):**
   - Calling the disposer returned by `relayPipe`/`relayIframe`, removing an automatically bridged iframe, or closing `childPipe` MUST retire ONLY that attachment's operations/subscriptions and call `transport.closeFrame?.(name, frameDocumentId)` on all parent transports (`{ type: "closeFrame", frame: name, frameDocumentId }` on Pipe/WebSocket; `POST <base>/frame-close` `{ frame: name, frameDocumentId }` with `x-ipc-connection-id` on multiplexed SSE).
   - Sibling iframes, the parent window, and any replacement document occupying `name` with a newer `frameDocumentId` MUST continue uninterrupted.
   - Reusing `name` for a later frame MUST NOT revive or receive messages targeted at the retired `frameDocumentId`.

---

## 3. Optional Standard `Shell` Service Profile (`D1`–`D10`)

Authoritative TypeScript contract: [`shell.d.ts`](./shell.d.ts).

When a web deployment omits `Shell` from its discovered or configured manifest (or uses explicit per-member ownership without binding `Shell`), `ipc.has(Shell)` MUST be `false`. (An undiscovered wildcard transport with `services === null` reports optimistic kind-level availability per [`02-client-api-and-routing.md`](./02-client-api-and-routing.md) §4.3.) Desktop hosts implementing a subset MUST use `implement.partial(Shell, ...)` so `ipc.has(Shell.<member>)` accurately reflects availability. Any host advertising a `Shell` member MUST implement its normative semantics below:

### 3.1 Windows (`D1`–`D4`)

- **`D1` — Window identity (`windows`, `thisWindow`):**
  - `windows()` returns a snapshot of all live application windows, including hidden ones. Two top-level windows with three iframes each contribute **two** window entries.
  - `thisWindow()` returns the `WindowInfo` of the window containing the calling document, including when invoked from a relayed iframe (or fails `NOT_FOUND` if the caller has no window).
  - `WindowInfo.id` is opaque, stable across document navigation/reloads, and distinct from `ClientInfo.id` and `ClientInfo.frame`.
- **`D2` — Creation (`openWindow`):**
  - Creates a window at `route` (treating `title`, `width`, `height` as initial preferences) and resolves once the host can address it.
  - When `key` is provided: concurrent and subsequent `openWindow` calls with the same `key` in the same app instance MUST return the existing live window and request its activation WITHOUT resetting its `route`. Closing that window releases `key`. Unkeyed calls create independent windows.
- **`D3` — Focus, close, and guards (`focusWindow`, `closeWindow`, `setCloseGuard`):**
  - `focusWindow({ id })` requests showing and activating window `id` (unknown ID fails `NOT_FOUND`; OS focus stealing rules may still decline foreground focus).
  - `closeWindow({})` (omitted `id`) targets the caller's window; explicit `id` targets that window (unknown ID fails `NOT_FOUND`).
  - `setCloseGuard({ message })` sets the caller's current window close prompt (`null` clears it). On an ordinary close request while non-null, the host MUST prompt for confirmation; if the user declines, the window stays open and `closeWindow` rejects with `CANCELLED` (`outcome: "rejected"`). Hosts MUST clear document-owned guards when that document retires/reloads.
- **`D4` — Window list changes (`windowsChanged`):**
  - State signal: MUST deliver the current `WindowInfo[]` snapshot first upon every confirmed registration (including reconnects), then subsequent snapshots when windows open, close, or change `title`/`route`/`focused`/`visible` (coalescing permitted).

### 3.2 Dialogs (`D5`)

- **`dialog` and `finishDialog`:**
  - A host advertising either `dialog` or `finishDialog` MUST advertise and support **both**.
  - `dialog({ route, title?, width?, height? })` opens a dialog window and keeps its call pending for one result.
  - ONLY the opened dialog window may settle it via `finishDialog({ result? })`; the first accepted result completes the opener's `dialog` call.
  - User dismissal without calling `finishDialog` MUST resolve `dialog` with `undefined`.
  - If the opening document/window retires, the host MUST retire the waiter; a late `finishDialog` MUST NEVER settle an unrelated dialog.

### 3.3 Launches and Commands (`D7`–`D8`)

- **`D7` — Launch inbox (`takeLaunches`, `launched`):**
  - Hosts offering launch handoff MUST enqueue the initial launch and every accepted second-instance `LaunchPayload` into the designated recipient window's FIFO inbox BEFORE emitting `launched`.
  - Pending entries MUST survive while that page loads or reloads.
  - `launched` is a void wake-up signal (`signal<void>()`). Upon confirmed registration of `launched`, if entries are already pending in the inbox, the host MUST also emit `launched` so the subscriber immediately drains.
  - `takeLaunches()` atomically drains and returns pending entries in arrival order (returning `[]` when empty). Other windows and relayed panels MUST NOT accidentally drain the designated recipient window's inbox.
  - Process singleton policy, keyed window reuse, and keep-alive-in-tray behavior are independent application choices.
- **`D8` — Commands (`command`):**
  - Occurrence signal delivering `{ id }` for tray/menu/accelerator actions to designated subscriber(s). MUST NOT be replayed on reconnect.

### 3.4 Native Files (`D9`–`D10`)

- **`D9` — File picker (`pickFiles`):**
  - User dismissal MUST resolve with `{ cancelled: true, files: [] }` (distinct from aborting the IPC call via `AbortSignal`, which rejects `CANCELLED`).
  - Selection resolves with `{ cancelled: false, files }`. Unless `multiple === true`, MUST return at most one entry. `title` and `accept` are picker preferences.
  - Every `FilePick` MUST carry `{ name, size, mimeType, url }` where `url` satisfies the Resource URL profile (`03` §5.3 Route 6, `04` §6).
- **`D10` — File drops (`filesDropped`):**
  - Window-targeted occurrence signal. `x` and `y` MUST be CSS pixels relative to the receiving document's viewport at drop time.
  - Closing a different window MUST NOT invalidate resource URLs delivered to a surviving window.

---

## 4. Single-Instance Lock & CLI Forwarding Protocol (`D6`)

Authoritative TypeScript declarations: [`shell.d.ts`](./shell.d.ts) (`SingleInstanceHandle`, `singleInstanceEndpoint`, `acquireSingleInstance`).

1. **Guarantees (`D6`):**
   - Selects at most one live primary process per `appId` within the same OS user session.
   - Preserves exact `argv` order, empty string arguments, Unicode characters, and the secondary process's `cwd` (primary resolves relative paths against `launch.cwd`).
   - Secondary returns `{ isPrimary: false, close() {} }` **only** after the primary acknowledges receipt (`"OK\n"`). If handoff fails and the secondary cannot claim primary either, MUST reject rather than falsely acknowledging a lost launch.
   - `handle.close()` MUST be idempotent; a secondary's `close()` MUST NEVER release the primary's claim.
2. **Interoperable OS wire protocol:**
   - `singleInstanceEndpoint(appId)`: replace every character outside `[a-zA-Z0-9._-]` with `_` (`safe`).
     - **Windows:** `\\.\pipe\<safe>`.
     - **POSIX (macOS / Linux):** `${XDG_RUNTIME_DIR || TMPDIR || "/tmp"}/${safe}.sock` (with trailing `/` stripped).
   - **Handoff attempt:** Connect to endpoint (`1500ms` timeout), write UTF-8 line `JSON.stringify({ argv, cwd }) + "\n"`, await `"OK\n"`, close socket, return `{ isPrimary: false, close() {} }`.
   - **Claim primary (only after connect attempt fails):** On POSIX, unlink any stale socket file at endpoint; listen on endpoint; for each secondary connection, buffer until `\n`, parse JSON `{ argv, cwd }`, invoke `onSecondLaunch`, write `"OK\n"`, close secondary socket. On `close()`, stop listener and (on POSIX) unlink endpoint.

---

## 5. Desktop Host Adapter Conventions

These integration requirements apply ONLY to desktop shells hosting WebViews:

- **Primary desktop targets:** Bun main process with custom C++ WebView bindings (Sweetview) or Bun main process with Rust WebView bindings. Both host the exact same TypeScript `Backend` in Bun — swapping C++ WebView bindings for Rust bindings leaves all service handlers and frontend code unchanged.
- **Secondary future targets:** Node, Electron, Tauri 2, and Qt (`QWebChannel`).

### Normative Host Adapter Requirements

1. **Pre-script injection:** Inject `window.__sweetipc__` (`Pipe | Promise<Pipe>`, declared in [`shell.d.ts`](./shell.d.ts)) into top-level WebView documents BEFORE application scripts execute.
2. **Main-frame-only direct pipe:** Attach the direct host `Pipe` ONLY for each window's **main frame** (e.g., Electron verifies `event.senderFrame === event.sender.mainFrame`). Child iframes MUST traverse the parent's `MessageChannel` relay (§2) so frame identity and `only` allowlists cannot be bypassed.
3. **Host-assigned `window`:** Attach each window via `backend.attach(pipe, { transport, window: windowId })` using a stable host-owned `windowId`.
4. **Window destroy & reload cleanup:** Fire the pipe's `onClose` (or invoke the detach function returned by `backend.attach`) when a window destroys. Top-level reloads are cleaned up automatically by the backend's second-`hello` teardown rule (`03` §2.3).
5. **Non-blocking `Range`-capable local files:** Supply `BackendOptions.fileUrlProvider` (and `revokeFileUrl`) backed either by a native custom protocol/asset handler answering `200`/`206 Range` directly from disk or by a `127.0.0.1:0` loopback HTTP Range server behind 128-bit random tokens.
6. **App-lifetime multi-window wakeup:** When a shared backend runs on a worker thread serving `N` native windows (e.g. Sweetview), UI thread wakeup MUST be bound to application lifetime (e.g. a dedicated hidden Win32 message window or main-queue dispatch), NEVER to Window 1's handle, so closing Window 1 never stalls IPC to surviving windows.
