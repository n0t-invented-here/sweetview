# 05 — Multi-Window Identity, Iframe Relays, Desktop `Shell`, Single-Instance, and Host Adapters

This document specifies how multiple native windows and multiple child `<iframe>` views share one backend without cross-talk, the exact `MessageChannel` iframe relay protocol, the optional desktop `Shell` service contract, the OS-level single-instance CLI forwarding protocol, and normative host adapter requirements.

---

## 1. Multi-Window and Multi-Iframe Identity Model

Every view talking to a backend is identified by a host/backend-assigned `ClientInfo`:

```ts
export interface ClientInfo {
  readonly id: string;
  readonly transport: string;
  readonly window?: string;
  readonly frame?: string;
}
```

### Normative Identity Rules

1. **Top-level view:**
   - `id`: root client ID (`hello.client`, `x-ipc-client`, or backend-generated UUID if absent).
   - `transport`: transport kind assigned by the backend/host (`"http"`, `"ws"`, `"native"`, `"electron"`, `"tauri"`, `"wry"`, `"qt"`, `"memory"`, etc.).
   - `window`: assigned EXCLUSIVELY by the desktop host in `backend.attach(pipe, { transport, window })`; omitted on plain browser connections. Backends MUST NOT accept `window` from client messages.
   - `frame`: omitted (`undefined`) for top-level frames.
2. **Relayed `<iframe>` view:**
   - `id`: MUST be `${rootId}:${frameName}`.
   - `transport`: inherited from parent connection.
   - `window`: inherited from parent connection (when present).
   - `frame`: `frameName`, assigned EXCLUSIVELY by the parent relay (stamped onto `frame.f` on Pipe frames or `x-ipc-frame` on HTTP/SSE requests).
3. **Targeting invariants:**
   - `emitTo(ctx.client.id)` MUST reach ONLY the exact invoking view (top-level window OR specific iframe), including across HTTP calls + multiplexed SSE.
   - `emitTo((c) => c.window === "win-1")` MUST reach `win-1` main frame AND all iframes inside `win-1`.
   - `emitTo((c) => c.window === "win-1" && !c.frame)` MUST reach ONLY `win-1`'s main frame.
   - `emitTo((c) => c.window === "win-1" && c.frame === "inspector")` MUST reach ONLY that specific iframe.

---

## 2. Iframe Relay Specification (`relayPipe`, `relayIframe`, `enableIframeBridge`)

Iframes share their parent window's single backend connection (1 Pipe, 1 WebSocket, or 1 multiplexed SSE stream per window/tab) instead of opening separate sockets or exhausting HTTP/1.1 connection limits.

### 2.1 Child ↔ Parent `MessageChannel` Handshake

When `createIpc` runs inside an iframe (`window.parent && window.parent !== window`, `!options.skipHost`, `window.__sweetipc__` absent):

1. Child creates a `MessageChannel` (`port1`, `port2`), wraps `port1` as a `Pipe`, and listens on `port1` for the exact control string `"__sweetipc_ready__"`.
2. Child calls:
   ```ts
   const targetOrigin =
     options.parentOrigin ??
     (window.location.origin !== "null" ? window.location.origin : "*");
   window.parent.postMessage({ sweetipc: "connect" }, targetOrigin, [port2]);
   ```
3. Child waits up to `400ms` (default) for `"__sweetipc_ready__"` on `port1`:
   - If received: removes the ready listener and proceeds with standard `pipeTransport(pipe, { label: "iframe" })` `hello` handshake.
   - If timed out: closes `port1` and falls through to `options.url` discovery (if configured).
4. **Parent-side acceptance:**
   - **`relayIframe(iframe, { name?, origin?, only? })`:**
     - MUST check `event.source === iframe.contentWindow`.
     - MUST check `event.origin === expectedOrigin` (where `expectedOrigin = opts.origin ?? location.origin`, when non-empty).
     - MUST check `event.data?.sweetipc === "connect"` and `event.ports[0]` is a `MessagePort`.
     - Frame name defaults to `opts.name ?? iframe.dataset.ipcFrame ?? (iframe.name || generatedName)`.
   - **`enableIframeBridge({ allowedOrigins? })`:**
     - `allowedOrigins` defaults to `[location.origin]`.
     - MUST verify `event.origin` is in `allowedOrigins` (when non-empty) AND `event.source` matches an existing child `<iframe>` element's `contentWindow`.
     - Frame name defaults to `iframe.dataset.ipcFrame || iframe.name || "iframe-<seq>"`.
   - **Iframe reload teardown:** If a previous relay attachment exists for that same `iframe` / `contentWindow`, the parent MUST invoke the previous relay's cleanup (aborting old ops/subs and sending `frame_close` to the backend) BEFORE attaching the new port.
   - Parent attaches `relayPipe(portToPipe(port), { name, only })` and immediately sends `"__sweetipc_ready__"` on `port`.

### 2.2 Parent `relayPipe(childPipe, { name, only? })` Normative Behavior

1. **Handshake gating & `hello` handling:**
   - Frames arriving from the child BEFORE the child's `hello` handshake completes MUST be ignored.
   - Upon receiving child `{ t: "hello" }`, parent MUST `await parentIpc.ready`. If a second `hello` arrives on the same `childPipe`, parent MUST tear down prior child ops/subs first (same reload rule as `03` §2.3).
   - Parent computes child `services`:
     - If parent's combined manifest is concrete (`!== null`): filter it by `only` (if provided).
     - If parent's combined manifest is wildcard (`null`) and `only` is provided: build a manifest containing exactly the allowed `BoundMember`s (preserving their `kind`).
     - If wildcard and no `only`: `services = null`.
   - Parent replies:
     ```json
     {
       "t": "hello",
       "v": 1,
       "client": { "id": "<parentId>:<name>", "transport": "<parentTransport>", "window": "<parentWindow>", "frame": "<name>" },
       "services": "<childServices>",
       "caps": { "calls": "<bool>", "streams": "<bool>", "signals": "<bool>" }
     }
     ```
2. **Allowlist enforcement (`only`):**
   - Before forwarding ANY `call`, `stream`, or `sub` frame from the child, parent MUST check `only` (if configured).
   - If disallowed, parent MUST reply `{ t: "err", id: frame.id, e: { code: "FORBIDDEN", message: ..., outcome: "rejected" } }` directly to the child and MUST NOT forward the frame upstream.
3. **Frame stamping:**
   - Every forwarded `call`, `stream`, and `sub` MUST carry `{ frame: name }` into the parent's dispatch options, causing the upstream transport to stamp `f: name` (Pipe/WS) or `x-ipc-frame: name` (HTTP/SSE). Any `f` field present on the child's inbound frame MUST be ignored/overwritten.
4. **Relayed `stream` backpressure:**
   - Parent MUST maintain an independent `32`-item credit window toward the child (`credit` frames from child replenish credits) and pause pulling from the upstream `AsyncIterable` when child credits reach `0`.
   - Child `cancel` MUST abort the upstream `AbortController` so the backend generator stops cleanly.
5. **Relayed `sub` and end-to-end `sub.ready` confirmation:**
   - Parent MUST NOT send `{ t: "ok", id }` upon receiving child's `{ t: "sub" }`.
   - Parent subscribes upstream via `rawSubscribe(frame.op, frame.i, onItem, { frame: name })`.
   - Parent MUST send `{ t: "ok", id }` to child **ONLY after upstream `sub.ready` resolves** (and only if the child has not cancelled or detached).
   - Parent MUST register the `sub.ready.then(...)` handler BEFORE `sub.closed.then(...)` so that on clean one-shot signals (`ok` followed immediately by `end`), `{ t: "ok" }` is ALWAYS delivered to the child before `{ t: "end" }`.
   - If upstream `sub.closed` resolves with `err`, parent sends `{ t: "err", id, e: err.toJSON() }` to child; if `undefined`, parent sends `{ t: "end", id }`.
   - If child sends `{ t: "cancel", id }`, parent marks the relayed sub as cancelled-by-child, calls upstream `sub()`, and MUST NOT send late `ok`/`end`/`err` back to the child.
6. **Isolated single-iframe teardown (`detach()` or `childPipe.onClose`):**
   - Abort all active relayed calls and streams for that frame.
   - Unsubscribe all active relayed subscriptions for that frame.
   - Invoke `transport.closeFrame?.(name)` on all parent transports (sending `{ t: "frame_close", f: name }` on Pipes/WS or `POST <base>/frame-close` `{ f: name }` on multiplexed SSE).
   - Sibling iframes and the parent top-level window MUST remain completely unaffected.

---

## 3. Optional Standard `Shell` Service Contract

Desktop hosts SHOULD expose desktop-native features through the standard optional `Shell` service contract. Web backends that do not register `Shell` automatically report `ipc.has(Shell) === false`. Hosts that implement a subset MUST use `implement.partial(Shell, ...)` so `ipc.has(Shell.<member>)` is exact per feature.

### 3.1 Contract Definition

```ts
export interface WindowInfo {
  id: string;
  title: string;
  route: string;
  focused: boolean;
  visible: boolean;
}

export interface LaunchPayload {
  argv: string[];
  cwd: string;
}

export interface FilePick {
  name: string;
  size: number;
  mime: string;
  url: string; // Range-capable fileUrl; never raw bytes
}

export const Shell = defineService("shell", {
  windows:        call<void, WindowInfo[]>(),
  thisWindow:     call<void, WindowInfo>(),
  openWindow:     call<{ route: string; key?: string; title?: string; width?: number; height?: number }, WindowInfo>(),
  focusWindow:    call<{ id: string }>(),
  closeWindow:    call<{ id?: string }>(),
  windowsChanged: signal<WindowInfo[]>(),

  dialog:         call<{ route: string; title?: string; width?: number; height?: number }, unknown>(),
  finishDialog:   call<{ result?: unknown }>(),

  takeLaunches:   call<void, LaunchPayload[]>(),
  launched:       signal<void>(),

  setCloseGuard:  call<{ message: string | null }>(),
  pickFiles:      call<{ title?: string; accept?: string[]; multiple?: boolean }, { cancelled: boolean; files: FilePick[] }>(),
  filesDropped:   signal<{ files: FilePick[]; x: number; y: number }>(),
  command:        signal<{ id: string }>(),
});
```

### 3.2 Member Semantics

1. **`openWindow({ route, key?, title?, width?, height? })`:**
   - When `key` is provided and an open window already holds that `key`, the host MUST focus/restore the existing window and return its `WindowInfo` instead of opening a duplicate.
2. **`closeWindow({ id? })`:**
   - When `id` is omitted, MUST target `ctx.client.window` (the calling window).
3. **`thisWindow()`:**
   - MUST return the `WindowInfo` corresponding to `ctx.client.window` (or throw `NOT_FOUND` if the caller has no window).
4. **`dialog(...)` and `finishDialog({ result? })`:**
   - `dialog` opens a modal/child window at `route` and keeps its call Promise pending until that dialog window invokes `finishDialog({ result })` (resolving `dialog` with `result`) or is closed by the user (resolving `dialog` with `undefined` or rejecting `CANCELLED`, documented consistently per host).
5. **`takeLaunches()` and `launched` (Launch Inbox Pattern):**
   - Hosts MUST buffer incoming cold-start and warm second-instance `LaunchPayload`s in a FIFO queue and emit `Shell.launched` on each arrival.
   - `takeLaunches()` MUST atomically drain and return all queued `LaunchPayload`s so no launch is lost during startup or page reload.
6. **`setCloseGuard({ message })`:**
   - Stores a per-window unsaved-changes prompt (`string`) or clears it (`null`). When non-null and the user attempts to close that window, the host intercepts close synchronously and shows a native confirmation prompt (no backend-to-page reverse RPC required).
7. **`pickFiles` and `filesDropped`:**
   - Every `FilePick.url` MUST be a `Range`-capable `fileUrl` minted by the host for the chosen/dropped file (zero file bytes cross JSON IPC).
8. **`command`:**
   - Emits menu bar, keyboard accelerator, or system-tray action identifiers `{ id }`.

---

## 4. Single-Instance Lock and CLI Forwarding Protocol (`acquireSingleInstance`)

```ts
export interface SingleInstanceHandle {
  readonly isPrimary: boolean;
  close(): void;
}

export function singleInstanceEndpoint(appId: string): string;

export function acquireSingleInstance(opts: {
  appId: string;
  argv: string[];
  cwd: string;
  onSecondLaunch: (launch: LaunchPayload) => void;
}): Promise<SingleInstanceHandle>;
```

### Normative Protocol

1. **Endpoint derivation (`singleInstanceEndpoint(appId)`):**
   - Sanitize `appId` by replacing every character outside `[a-zA-Z0-9._-]` with `_`.
   - **Windows:** `\\.\pipe\<sanitized>`.
   - **POSIX (macOS / Linux):** `${XDG_RUNTIME_DIR || TMPDIR || "/tmp"}/${sanitized}.sock` (with trailing slash stripped from directory).
2. **Handoff attempt first:**
   - Connect to `endpoint` with a `1500ms` timeout.
   - Upon connect, write one UTF-8 JSON line: `JSON.stringify({ argv, cwd }) + "\n"`.
   - Wait for the primary to reply `"OK\n"`. If received, close socket and return `{ isPrimary: false, close() {} }` (caller exits cleanly).
3. **Becoming primary (when connect fails or times out):**
   - On POSIX, unlink any stale socket file at `endpoint` (ONLY after the connect attempt above failed!).
   - Listen on `endpoint`. For each accepted secondary connection, buffer UTF-8 bytes until `\n`, parse `{ argv, cwd }`, invoke `onSecondLaunch({ argv: parsed.argv ?? [], cwd: parsed.cwd ?? "" })`, write `"OK\n"`, and close the secondary socket.
   - Return `{ isPrimary: true, close() }`. Calling `close()` MUST stop the listener and (on POSIX) unlink `endpoint`.

---

## 5. Desktop Host Adapter Requirements

Every desktop host adapter (Sweetview, Electron, Tauri 2, Rust `wry`, C++ Qt `QWebChannel`) MUST satisfy all of the following invariants so the exact same frontend bundle runs unchanged:

1. **Pre-script injection:** The host MUST inject `window.__sweetipc__` into top-level pages BEFORE application scripts execute (e.g., `webview_init`, Electron `preload` + `contextBridge`, Tauri init script, `wry::with_initialization_script`, Qt `QWebChannel` bootstrap), matching:
   ```ts
   declare global {
     interface Window {
       __sweetipc__?: Pipe | Promise<Pipe>;
     }
   }
   ```
2. **Main-frame-only direct pipe:** Direct host-to-backend pipe attachment MUST be restricted to each window's **main frame** (e.g., Electron checks `event.senderFrame === event.sender.mainFrame`). Child iframes MUST communicate through the parent's `MessageChannel` relay (§2) so `frameId` stamping and `only` allowlists cannot be bypassed.
3. **Host-assigned `window` identity:** Each top-level native window attaches its pipe via `backend.attach(pipe, { transport, window: winId })` using a stable host-owned window ID.
4. **Destroy & reload cleanup:**
   - When a window closes/destroys, the host MUST fire the pipe's `onClose` callback so the backend tears down that window's peer and all of its relayed frame peers.
   - When a top-level window reloads (re-sending `hello` on the same pipe), the backend's second-`hello` teardown rule (`03` §2.3) automatically cleans up the old document even without a native navigation hook.
5. **Non-blocking `Range`-capable local files:** The host MUST supply a `fileUrlProvider` backed either by a custom protocol/asset handler (`protocol.handle`, Tauri `asset:`, `wry` custom protocol, `QWebEngineUrlSchemeHandler`, `webview_set_asset_file`) or a loopback `127.0.0.1:0` HTTP server supporting `200`/`206 Partial Content` `Range` requests behind 128-bit random capability tokens.
6. **Multi-window UI wakeup (Sweetview / native event loops):** When a single shared backend runs on a worker thread serving `N` native windows, the host's UI wakeup mechanism MUST be tied to **application lifetime** (e.g., a dedicated hidden Win32 message window or main-queue dispatch), NOT to Window 1's handle, so closing Window 1 while Window 2 remains open never stalls IPC delivery.
