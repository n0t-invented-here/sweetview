# Portable Common IPC — The Goldilocks Proposal

**TL;DR:** Keep the Qt-inspired composable service ergonomics from `@mrowr/desktop-common-ipc` (`defineService`, `ipc.use(service)`, `on.<signal>`, `handle.<reverseCall>`, synchronous `ipc.can`), adopt the composable multi-transport model from `astra-6-3` (HTTP JSON XHR, SSE, WebSocket, mixed legacy routes, or native desktop), add first-class **N windows × M iframes** on one shared backend, and **cut the 25-round enterprise SaaS / formal-methods / custom-compiler bloat** using the Electron/Tauri litmus test.

Everything in this folder is backed by a **zero-dependency, runnable, strict-TypeScript proof of concept** in [`prototype.ts`](./prototype.ts) (`bun docs/ipc-proposal/snapshots/lets-finish-this/neon/prototype.ts`) that runs the exact same feature code over real `Bun.serve` HTTP-only, SSE-only, HTTP+SSE, WebSocket-only, mixed legacy REST+SSE+WS, and a simulated **3 windows × 3 iframes (12 views)** desktop shell.

---

## The 30-Second Preview

### 1. Define a service once (pure TS types, OR pass any Zod / Valibot / Standard Schema)

```ts
// shared/notes.ts — zero runtime dependencies, zero bespoke `t.*` helpers
import { defineService, call, signal, streamOut, streamIn, channel } from "@n1h/ipc";

export const notesService = defineService("notes", {
  calls: {
    get:    call<{ id: string }, Note>(),
    rename: call<{ id: string; title: string }, Note>(),
  },
  signals: {
    changed: signal<{ noteId: string }, Note>(),
  },
  streamsOut: {
    download: streamOut<{ id: string }>(),
  },
  channels: {
    scrub: channel<{ id: string }, { seq: number; ms: number }, { seq: number; frame: string }>(),
  },
});
```

### 2. Wire transports ONCE at app startup (`src/ipc.ts`)

```ts
// Only this file ever touches transports. Feature code never knows or cares.
import { createIpc, autoHost, httpTransport, sseTransport, wsTransport } from "@n1h/ipc";

export const ipc = createIpc({
  transports: [
    autoHost(),                              // Sweetview / Electron / Tauri / Qt / iframe bridge (if present)
    httpTransport({ baseUrl: "/rpc" }),      // HTTP JSON XHR calls (+ streaming fetch)
    sseTransport({ baseUrl: "/rpc" }),       // SSE server→client signals (omit for HTTP-JSON-only!)
    // wsTransport("/ws"),                   // Or WebSocket-only (omit HTTP & SSE!)
  ],
});
```

### 3. Write feature code ONCE (runs unchanged everywhere)

```ts
import { ipc } from "@/ipc";
import { notesService } from "@my-app/contracts/notes";
import { shellService } from "@n1h/ipc/shell";

const notes = ipc.use(notesService);
const shell = ipc.use(shellService);

// Calls work on HTTP JSON, WS, Sweetview, Electron, Tauri, Qt:
const saved = await notes.rename({ id, title }, { signal });

// Signals (Qt-style callback OR `for await` iterable) — honest capability check for HTTP-only!
if (ipc.can(notesService, "changed")) {
  const sub = notes.on.changed({ noteId: id }, render);       // Qt-style!
  // or: for await (const n of notes.watch.changed({ noteId: id }, { signal })) render(n);
} else {
  render(await notes.get({ id }));                            // Plain HTTP JSON: explicit snapshot!
}

// Optional desktop features degrade cleanly in a browser (synchronous check preserves user activation):
const files = ipc.can(shellService, "pickFiles")
  ? await shell.pickFiles({ accept: [".mp4"] })
  : await pickViaHtmlInput(".mp4");
```

---

## Two Clean Layers

The single biggest architectural mistake in the prior 25-round spec (`bun-cpp-webview` / `node-electron` / `rust`) was making **Layer 1 a stateful duplex frame socket**. That made plain HTTP JSON XHR and one-way SSE impossible without faking a socket.

Splitting the library into **two small layers** fixes everything at once:

```mermaid
flowchart TD
    UI["Frontend Feature Code (zero transport imports)"] --> L2
    L2["Layer 2: Typed Services & Qt-Style DX<br/>defineService · ipc.use · on/watch · handle · ipc.can"] --> L1

    L1["Layer 1A: Operation TransportAdapter SPI<br/>{ call?, subscribe?, streamOut?, streamIn?, onReverseCall?, openChannel? }"]

    L1 --> HTTP["HTTP JSON Adapter<br/>(calls + streaming fetch)"]
    L1 --> SSE["SSE Adapter<br/>(signals only)"]
    L1 --> LEGACY["Custom / Legacy Routes<br/>(wrap existing REST/SSE)"]
    L1 --> MUX["Layer 1B: Shared Duplex Frame Mux (~350 LOC)<br/>12 JSON frames + 1 binary chunk frame + frameId"]

    MUX --> WS["WebSocket"]
    MUX --> SV["Sweetview (Bun + C++ WebView)"]
    MUX --> EL["Electron (preload / MessagePort)"]
    MUX --> TA["Tauri 2 (invoke + Channel)"]
    MUX --> QT["C++ Qt (QWebChannel)"]
    MUX --> IF["Iframe MessagePort Relay"]
    MUX --> MEM["In-Memory Test Pipe"]
```

- **Want high-level typed RPC + Qt signals?** Use Layer 2 (`defineService` + `ipc.use`).
- **Want a raw bidirectional pipe** (video scrubber, PTY, binary stream, custom events)? Use `channels` or Layer 1 directly (`openChannel` / `DuplexPipe`).
- **Already have a REST API or SSE endpoint?** Wrap those specific endpoints with `customRoutes(...)` and compose them next to a WebSocket or native desktop shell — migrate one screen at a time without rewriting your server.

---

## Capability Matrix Across All Supported Topologies

| Deployment | Calls | Signals (`on` / `watch`) | Binary Streams (`Uint8Array`) | Reverse Calls (`handle`) | Raw Channels (`open`) | Native `shell.*` |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| **HTTP JSON XHR only** | ✅ `POST` | ❌ (`can = false`) | ✅ streaming `fetch` (opt-in) | ❌ | ❌ | ❌ |
| **SSE only** | ❌ | ✅ `EventSource` / `fetch` | ❌ | ❌ | ❌ | ❌ |
| **HTTP JSON + SSE** | ✅ `POST` | ✅ SSE | ✅ streaming `fetch` | ❌ | ❌ | ❌ |
| **WebSocket only** | ✅ Mux | ✅ Mux | ✅ Mux (raw `0x01` binary) | ✅ Mux | ✅ Mux | ❌ |
| **HTTP + WS (or all 3)** | ✅ REST or WS | ✅ SSE or WS | ✅ HTTP or WS | ✅ WS | ✅ WS | ❌ |
| **Sweetview (Bun + C++ WebView)** | ✅ Mux | ✅ Mux | ✅ Mux + `Range` media URL | ✅ Mux | ✅ Mux | ✅ |
| **Electron** | ✅ `invoke` / Mux | ✅ `send` / Mux | ✅ `Uint8Array` + `protocol.handle` | ✅ Mux | ✅ `MessagePort` | ✅ |
| **Tauri 2** | ✅ `invoke` | ✅ `Channel` / `listen` | ✅ `Channel` / `Response` + `asset:` | ✅ `emit`+reply | ✅ command+`Channel` | ✅ |
| **Rust (`wry`) / C++ Qt** | ✅ Mux / `Q_INVOKABLE` | ✅ Mux / Qt `signals:` | ✅ Mux + custom scheme | ✅ Mux | ✅ Mux | ✅ |

---

## What Lives in This Folder

| File | Read this for… |
|---|---|
| **[`authoring-guide.md`](./authoring-guide.md)** | Day-to-day guide for humans & AI agents: defining services (pure TS or Zod/Standard Schema), frontend usage, backend handlers, capability checks, large files, testing, and porting existing web apps without rewriting servers. |
| **[`transports-and-wire.md`](./transports-and-wire.md)** | Layer 1 `TransportAdapter` SPI, transport composition order, HTTP JSON conventions & legacy route wrapping, per-topic vs multiplexed SSE, the 12-frame JSON + `0x01` binary Mux wire format, reconnect, and sane YAGNI flow control. |
| **[`desktop-and-iframes.md`](./desktop-and-iframes.md)** | Multi-window + **N windows × 3 iframes** talking to one shared backend (`Caller`, `Target`, `MessagePort` relay, teardown isolation, optional `allow`), single-instance + CLI argv forwarding via Bun named pipes / Unix sockets (zero Win32 `WM_COPYDATA` C++), 40 GB media files, `shellService`, and concrete adapter maps for Sweetview, Electron, Tauri 2, Rust `wry`, and Qt. |
| **[`postmortem-and-cuts.md`](./postmortem-and-cuts.md)** | Direct comparison with `bun-cpp-webview` (25 rounds), `node-electron`, `rust`, and `astra-6-3` — what we kept, why the earlier spec stalled, and every feature we deliberately cut (with the Electron/Tauri litmus test). |
| **[`prototype.ts`](./prototype.ts)** | Executable zero-dependency Bun prototype proving all 6 topologies (including real `Bun.serve` HTTP/SSE/WS and a 3-window × 3-iframe desktop shell with 12 live clients). |

---

## Phased Build Order (Shippable Incrementally)

| Phase | Scope | Exit Proof |
|---|---|---|
| **1. Core + Web Transports** | `@n1h/ipc` (zero runtime deps): `defineService`, `createIpc`, `createRouter`, `IpcError`, `httpTransport`, `sseTransport`, `wsTransport`, `customRoutes`, `createMuxTransport`, `createMemoryPipePair`, `router.httpHandler()`, `router.bunWsHandler()`. | Port one real web app (HTTP-only or HTTP+SSE or WS). Feature code has zero transport imports. |
| **2. Multi-Window + Iframes on Sweetview** | `@n1h/ipc-sweetview`: one shared Bun Worker hosting `router` for N windows, parent `enableIframeBridge()` relaying `frameId`, single-instance named pipe / Unix socket for `{ argv, cwd }`, `shellService`, Day-1 loopback media URLs (swap to C++ scheme later). | 3 windows × 3 iframes all talk to 1 backend, edit syncs live, closing 1 iframe isolates cleanup, second launch forwards `argv`+`cwd`. |
| **3. Minimal C++ Sweetview Upgrades** | 3 focused additions to `sweetview-webview`: (1) app-level dispatch + non-terminating window close, (2) raw ordered string IPC channel + nav-commit hook, (3) async file-slice media scheme handler for zero-TCP 40 GB `Range` streaming. | Zero local TCP ports in packaged desktop app; 40 GB video seeks smoothly in `<video>`. |
| **4. Extra Shell Adapters (as needed)** | Thin (~80–120 LOC) adapters for Electron, Tauri 2, Rust `wry`, or Qt `QWebChannel` — only build the ones you actually ship on. | Same frontend bundle runs unchanged inside the target shell. |

---

## Try the Prototype Right Now

```bash
bun docs/ipc-proposal/snapshots/lets-finish-this/neon/prototype.ts
```

It spins up real ephemeral `Bun.serve` HTTP, SSE, WebSocket, and legacy REST routes alongside a simulated 3-window × 3-iframe desktop shell and verifies:
1. HTTP JSON only (calls + streaming fetch + honest `can = false` fallback + Standard Schema validation)
2. SSE only (live signal push, calls cleanly unavailable)
3. HTTP JSON + SSE (calls over HTTP, live signals over SSE)
4. WebSocket only (calls, Qt `on.*` + `watch.*`, raw `0x01` binary streams, raw bidirectional channel)
5. Mixed legacy REST + SSE + WS composed seamlessly
6. 3 windows × 3 iframes (12 live views) on 1 shared backend router: host-assigned `windowId`/`frameId`, broadcast + `Target.window` isolation, single-iframe detach cleanup, optional `allow` filtering, `beforeClose` reverse calls, and text-only webview binary streaming.
