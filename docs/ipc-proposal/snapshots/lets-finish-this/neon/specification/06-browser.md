# 06 — Browser Bootstrap, Multi-Iframe Identity, and Iframe Relay Bridge (`@mrowr/ipc.browser`)

**Package:** `@mrowr/ipc.browser`  
**Authoritative TypeScript declarations:** [`browser.d.ts`](./browser.d.ts)  
**Dependencies:** `@mrowr/ipc`, `@mrowr/ipc.web` (for web discovery fallback when `url` is supplied).

This document defines browser and embedded WebView automatic transport bootstrap (`browserTransports`), DOM iframe relay bridging (`createBrowserBridge`), and multi-window × multi-iframe identity guarantees (`I1`–`I7`). Core `@mrowr/ipc` knows nothing about `window`, `HTMLIFrameElement`, or `MessageChannel`; `@mrowr/ipc.browser` composes onto `createIpc` via `TransportDiscovery` and `ipc.relayPipe(...)`.

---

## 1. Automatic Browser & WebView Bootstrap (`browserTransports`)

```ts
// frontend/ipc.ts
import { createIpc } from "@mrowr/ipc";
import { browserTransports } from "@mrowr/ipc.browser";

export const ipc = createIpc({
  transports: browserTransports({ url: "/ipc" }),
});
```

`browserTransports(options?)` returns a core `TransportDiscovery` function (`02-client-api-and-routing.md` §4.1) that resolves `effectiveAuthentication = options?.authentication ?? discoveryOptions.authentication` and `effectiveReconnect = options?.reconnect ?? discoveryOptions.reconnect`, respects `discoveryOptions.signal` at every step, and executes the following exact selection order:

1. **Step 1 — Injected desktop host pipe (`window.__sweetipc__`):**
   - If `!options?.skipHost` and `(globalThis as DesktopHostGlobals).__sweetipc__` is defined:
     - Await `__sweetipc__` (racing `discoveryOptions.signal` so `ipc.close()` aborts cleanly).
     - Return `[pipeTransport(pipe, { label: "host", authentication: effectiveAuthentication, reconnect: effectiveReconnect })]`.
2. **Step 2 — Parent iframe `MessageChannel` relay:**
   - Else if `!options?.skipHost` and running in a child frame (`window.parent && window.parent !== window` with `typeof MessageChannel === "function"`):
     - Attempt the parent `MessageChannel` handshake (§3.1 below, timeout `options?.parentHandshakeTimeoutMs ?? 400`, racing `discoveryOptions.signal`).
     - If accepted, return `[pipeTransport(parentPipe, { label: "iframe", authentication: effectiveAuthentication, reconnect: effectiveReconnect })]`.
     - If the handshake times out without acceptance, close `port1` and fall through to Step 3.
3. **Step 3 — Web discovery (`options?.url`):**
   - Else if `options?.url` is set:
     - Delegate to `webTransports({ url: options.url, authentication: effectiveAuthentication, reconnect: effectiveReconnect })(discoveryOptions)` (`05-web.md` §1.2), returning `[webSocketTransport(...)]`, `[httpTransport(...)]`, `[sseTransport(...)]`, or `[httpTransport(...), sseTransport(...)]`.
4. **Step 4 — No source available:**
   - Reject with `IpcError("DISCONNECTED", "No IPC transport source available", { outcome: "not-sent" })`.

**No silent authority switching:**
- If `window.__sweetipc__` is defined and rejects (or its Pipe `hello` fails), OR if a parent iframe accepts the `MessageChannel` handshake (`"__sweetipc_ready__"`) and its Pipe `hello` fails, `ipc.ready` MUST reject and MUST NOT silently fall back to `options.url` or another backend authority.
- To connect to a separate remote API from inside a desktop WebView or iframe, pass `browserTransports({ url: "https://api.example.invalid/ipc", skipHost: true })` on a separate `createIpc(...)` instance.

---

## 2. Multi-Window and Multi-Iframe Identity (`I1`–`I7`)

Every view talking to a backend is identified by a host/backend-assigned `ClientInfo` (`{ id, transport, window?, frame? }` in [`api.d.ts`](./api.d.ts) §5):

1. **One logical caller (`I1`):**
   - One `IpcClient` instance represents one page or one relayed iframe at one backend authority.
   - `context.client.id` is its stable, opaque correlation ID for that document lifetime — identical across HTTP, SSE, and WebSocket transports bound to the same `IpcClient` (`02-client-api-and-routing.md` §3).
   - Each operation reports the actual `transport` label that carried it (`"http"`, `"websocket"`, `"sweetview"`, `"native"`, `"electron"`, `"tauri"`, `"wry"`, `"qt"`, `"memory"`, etc.).
   - Client IDs are correlation handles only and NEVER grant permissions.
2. **Independent physical connection lifetimes (`I2`):**
   - Each live connection (Pipe, WebSocket, Multiplexed SSE, Pure-GET SSE) and each subscription attempt has a distinct internal lifetime (`attachmentId`).
   - Closing or replacing one connection retires ONLY its own work (`03-backend-api.md` §3): closing a WebSocket leaves an independently connected SSE listener for the same page intact.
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
   - Calling `relayIframe` / `relayPipe` with a `name` already held by another live sibling MUST throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`. Auto-generated names MUST be unique across live siblings.
5. **Isolated teardown (`I6`):**
   - Detaching, removing, or reloading a single iframe retires ONLY that document's operations and subscriptions (`closeFrame` / `POST /frame-close` with `(frame, frameDocumentId)`). Sibling iframes, the parent window, and any replacement document occupying `name` with a newer `frameDocumentId` continue uninterrupted.
6. **Document & window lifetime (`I7`):**
   - A new document loaded on an existing bridge (second `hello` on Pipe, or iframe reload) replaces its predecessor: retire all old calls, streams, listeners, relays, and document-owned close guards BEFORE accepting work for the replacement, and assign the new document a fresh logical `clientId`.

---

## 3. Iframe Relay Bridge (`createBrowserBridge`, `BrowserBridge`)

Iframes share their parent window's existing backend connection(s) via `createBrowserBridge(ipc)`, which consumes core `ipc.relayPipe(...)` (`02-client-api-and-routing.md` §5) without adding any methods to `IpcClient`:

```ts
// Automatic bridge for all same-origin child iframes
import { createIpc } from "@mrowr/ipc";
import { browserTransports, createBrowserBridge } from "@mrowr/ipc.browser";

export const ipc = createIpc({
  transports: browserTransports({ url: "/ipc" }),
});

export const browser = createBrowserBridge(ipc);
export const stopBridge = browser.enableIframeBridge();
```

```ts
// Explicit per-iframe allowlist relay
import { call, createIpc, defineService } from "@mrowr/ipc";
import { browserTransports, createBrowserBridge } from "@mrowr/ipc.browser";

const Notes = defineService("notes", {
  get: call<{ id: string }, { id: string; title: string }>(),
});

export const ipc = createIpc({
  transports: browserTransports({ url: "/ipc" }),
});

export const browser = createBrowserBridge(ipc);

export function attachInspector(iframe: HTMLIFrameElement) {
  return browser.relayIframe(iframe, {
    name: "inspector",
    only: [Notes],
  });
}
```

### 3.1 Child ↔ Parent `MessageChannel` Handshake

1. Child (`browserTransports` Step 2) creates a `MessageChannel` (`port1`, `port2`), wraps `port1` as a `Pipe`, listens on `port1` for the exact string `"__sweetipc_ready__"`, and posts:
   ```ts
   const targetOrigin =
     options?.parentOrigin ??
     (window.location.origin !== "null" ? window.location.origin : "*");
   window.parent.postMessage({ sweetipc: "connect" }, targetOrigin, [port2]);
   ```
2. Child waits up to `parentHandshakeTimeoutMs` (default `400ms`, aborted immediately if `discoveryOptions.signal` fires) for `"__sweetipc_ready__"`:
   - On receipt: removes the ready listener and returns `[pipeTransport(port1Pipe, { label: "iframe", ... })]` so core `createIpc` runs the standard Pipe `hello` handshake over `port1`.
   - On timeout: closes `port1` and falls through to Step 3 (`options.url`).
3. **Parent acceptance on `BrowserBridge`:**
   - **`browser.relayIframe(iframe, { name?, origin?, only? })`:**
     - MUST verify `event.source === iframe.contentWindow`, `event.origin === (options?.origin ?? location.origin)` (when non-empty), `event.data?.sweetipc === "connect"`, and `event.ports[0]` is a `MessagePort`.
     - Frame name defaults to `options?.name ?? iframe.dataset?.ipcFrame ?? (iframe.name || uniqueGeneratedName)`.
   - **`browser.enableIframeBridge({ allowedOrigins? })`:**
     - `allowedOrigins` defaults to `[location.origin]`.
     - MUST verify `event.origin` is in `allowedOrigins` (when non-empty) and `event.source` matches an existing child `<iframe>` element's `contentWindow`.
   - **Iframe reload:** If a previous relay attachment exists for that same `iframe` / `contentWindow`, the bridge MUST invoke the previous `relayPipe` disposer (aborting old operations/subscriptions and sending `closeFrame` / `POST /frame-close` with the retiring `(frame, frameDocumentId)`) BEFORE calling `ipc.relayPipe(newPortPipe, { name, only })` and posting `"__sweetipc_ready__"` on `newPort`.
   - **Allowlist & staged readiness:** All `only` enforcement, `frame` + `frameDocumentId` stamping, composite key isolation, stream credit windowing, and staged `ok` → `item` → `end` forwarding are inherited directly from core `ipc.relayPipe` (`02-client-api-and-routing.md` §5). A blocked child MUST NOT bypass its relay by silently establishing a direct connection.

### 3.2 Coordinated Disposal Between `BrowserBridge` and `IpcClient`

1. **`browser.close()`:** MUST be synchronous and idempotent. Immediately removes all DOM `message` listeners registered by `relayIframe` and `enableIframeBridge`, closes every active `MessagePort`, and invokes every active `ipc.relayPipe` disposer (retiring child subscriptions upstream via `closeFrame` / `POST /frame-close`) — WITHOUT closing the parent `ipc` client.
2. **Automatic cleanup on `ipc.close()` / permanent closure:** `createBrowserBridge(ipc)` MUST subscribe to `ipc.onState` (and check `ipc.state === "closed"` immediately on creation). Whenever `ipc.state` transitions to `"closed"`, the bridge MUST synchronously invoke its own `close()` logic so zero DOM `message` listeners, `MessagePort`s, or orphaned subscriptions leak even if the caller only called `ipc.close()`.
3. **Post-close calls:** Calling `browser.relayIframe(...)` or `browser.enableIframeBridge(...)` after `browser.close()` or `ipc.close()` MUST synchronously throw `IpcError("DISCONNECTED", ..., { outcome: "not-sent" })` rather than silently installing dead listeners.
