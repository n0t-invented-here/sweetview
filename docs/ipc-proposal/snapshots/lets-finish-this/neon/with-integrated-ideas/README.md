# SweetIPC — One Typed IPC for Web Apps & Desktop Shells

**One frontend, zero transport imports, every deployment.** Write your app against **three shapes** — `call` (Promise), `signal` (Qt-style push, optional topic + snapshot-first), and `stream` (ordered typed `AsyncIterable` to one caller). Ship the exact same UI over **plain HTTP JSON only**, **SSE only**, **HTTP + 1-connection multiplexed SSE**, **WebSocket only**, **existing legacy REST + SSE/WS**, or **Sweetview (Bun + C++ WebView), Electron, Tauri 2, Rust `wry`, and C++ Qt** — including **N native windows × 3 iframes** talking to one shared backend, **40 GB `Range` media files**, and **pure-Bun single-instance CLI forwarding**.

Everything in this standalone folder is backed by a **zero-dependency, strict-TypeScript reference implementation** ([`sweetipc.ts`](./sweetipc.ts), **11.1 KB gzipped** browser client) proven end-to-end by **15 Bun integration scenarios** ([`verify.ts`](./verify.ts)) and **real headless Chrome** running 2 isolated windows × 3 real DOM `<iframe>` elements ([`browser-verify.ts`](./browser-verify.ts)).

---

## The Whole Thing in 30 Seconds

### 1. Define a service once (pure TS by default, or pass any Zod / Valibot / Standard Schema)

```ts
// shared/notes.ts — zero runtime dependencies, zero codegen, zero monolithic AppContract
import { defineService, call, signal, stream } from "@n1h/sweetipc";

export const Notes = defineService("notes", {
  get:     call<{ id: string }, Note>(),
  rename:  call<{ id: string; title: string; ifRev: number }, Note>(),
  changed: signal<{ noteId: string }, Note>(),          // topic-keyed, snapshot-first
  notice:  signal<{ text: string }>(),                  // zero-topic Qt signal
  export:  stream<{ noteId: string }, { pct: number }>(), // many answers to caller only
});
```

### 2. Wire transport ONCE in `src/ipc.ts` (feature code never touches transports)

```ts
// src/ipc.ts — auto-detects desktop shell -> parent iframe -> GET /ipc discovery!
import { createIpc } from "@n1h/sweetipc";

export const ipc = createIpc({ url: "/ipc" });

// One line in the top window lets all same-origin child iframes share this connection:
if (window === window.top) ipc.enableIframeBridge();
```

*(Prefer zero-RTT static wiring, per-member transport ownership like `via(http).only(Notes.get)` + `via(sse).only(Notes.changed)`, or wrapping an existing REST API without rewriting your server? Pass explicit `transports: [...]` — conflicting owners fail at init. See [`authoring-guide.md`](./authoring-guide.md).)*

### 3. Write feature code ONCE (degrades cleanly when a deployment lacks a capability)

```ts
import { ipc } from "@/ipc";
import { Notes } from "@app/contracts/notes";
import { Shell, isIpcError } from "@n1h/sweetipc";

const notes = ipc.use(Notes);
const shell = ipc.use(Shell);

// Calls work everywhere: HTTP JSON only, HTTP+SSE, WS, Sweetview, Electron, Tauri 2, Qt
// Strict positional signature: service.method(input, options?) — payload never collides with IPC options
try {
  const saved = await notes.rename({ id, title, ifRev: note.rev }, { signal });
  render(saved);
} catch (e) {
  if (isIpcError(e, "CONFLICT")) return refreshAndMerge();
  if (isIpcError(e) && e.outcome === "unknown") return reconcileBeforeRetry();
  throw e;
}

// Signals degrade honestly on plain HTTP JSON, confirm backend registration via `sub.ready`,
// auto-restore after unexpected disconnects, and expose `sub.closed` for permanent termination:
if (ipc.has(Notes.changed)) {
  const sub = notes.on.changed({ noteId: id }, render);
  await sub.ready;                                   // backend confirmed registration (works even with no snapshot)
  sub.closed.then((err) => err && showStaleBanner(err));
  // Later: sub()
} else {
  render(await notes.get({ id })); // HTTP-only: explicit snapshot + manual refresh
}

// Streams work over HTTP NDJSON AND pipes; `break` cancels the backend generator!
for await (const p of notes.export({ noteId: id }, { signal })) {
  progressBar.value = p.pct;
}

// Optional desktop features check synchronously (preserves browser user activation!)
const picked = ipc.has(Shell.pickFiles)
  ? await shell.pickFiles({ accept: [".mp4"] })
  : await pickViaHtmlInput(".mp4");
```

### 4. Write the backend ONCE, mount it anywhere

```ts
const notes = implement(Notes, ({ emit, emitTo }) => ({
  get: ({ id }) => store.get(id),
  rename({ id, title, ifRev }, ctx) {
    // ctx.client gives real host-assigned { id, transport, window?, frame? }
    const saved = store.rename(id, title, ifRev);
    markDirty(id);
    emitTo((c) => c.id !== ctx.client.id).notice({ text: `Renamed "${saved.title}"` });
    return saved;
  },
  // Optional onSubscribe: validates before confirming `sub.ready`, then sends snapshot + live updates via current()
  changed({ noteId }, ctx, out) {
    if (!store.has(noteId)) throw new IpcError("NOT_FOUND", `No note ${noteId}`);
    return current({ listen: (d) => changes.on(noteId, d), read: () => store.getAsync(noteId), out, signal: ctx.signal });
  },
  async *export({ noteId }, ctx) {
    for await (const pct of runExport(noteId, ctx.signal)) yield { pct };
  },
}));

export const backend = createBackend([notes]);

// Web (flip ws/sse/http booleans here — zero frontend edits!):
const web = backend.web({ base: "/ipc" });
Bun.serve({ fetch: (req, s) => (web.match(req) ? web.fetch(req, s) : serveApp(req)), websocket: web.websocket });

// Desktop (Sweetview — zero C++ changes on day one, zero listening ports!):
hostBackend(backend);

// Electron / Tauri 2 / Rust wry / Qt:
backend.attach(pipe, { transport: "electron", window: String(win.id) });
```

---

## Architecture at a Glance

```text
 Feature code    notes.rename(in)       notes.on.changed(topic, cb)     for await (p of notes.export(in))
                 └───────────────────────── ipc.use(Notes) · ipc.has(Member) ──────────────────────────┘

 Layer 2         Typed composable services · optional Standard Schema / { parse } · IpcError { code, outcome }

 Layer 1A        Operation Transport SPI  { call?, stream?, subscribe?, closeFrame? }
                 ├── Plain HTTP only     POST /ipc/call/<op> · POST /ipc/stream/<op> (NDJSON)
                 ├── SSE only            GET  /ipc/events/<op>?topic=...  (pure GET, zero POST!)
                 ├── HTTP + SSE          POST calls/streams + ONE multiplexed GET /ipc/events + x-ipc-client
                 ├── Legacy REST         customRoutes([onCall(Notes.get, ...)]) — keep existing URLs intact
                 └── Layer 1B: 11-Frame JSON Pipe Protocol  (credit-paced streams + frameId + frame_close)
                        └── any 3-method text Pipe: WebSocket · Sweetview · Electron · Tauri 2 ·
                                                    Rust wry · C++ Qt QWebChannel · iframe MessagePort · memory

 Giant files     ctx.fileUrl(path)  ──►  Range-capable HTTP 206 / native asset URL (never JSON messages)
```

---

## Deployment Capability Matrix

| Deployment | `call` | `stream` | `signal` | Caller Correlation & Iframes | Notes |
|---|:---:|:---:|:---:|---|---|
| **HTTP JSON only** (`{ ws: false, sse: false }`) | ✅ `POST` | ✅ NDJSON | ❌ (`has = false`) | `x-ipc-frame` on calls/streams | Zero persistent connections |
| **SSE only** (`{ http: false, ws: false }`) | ❌ | ❌ | ✅ Pure `GET` SSE | Snapshot-first `onSubscribe` works | Zero `POST` endpoints required |
| **HTTP + SSE** (`{ ws: false }`) | ✅ `POST` | ✅ NDJSON | ✅ 1-conn mux SSE | `x-ipc-client` + `x-ipc-frame` share **1** SSE stream | `emitTo(ctx.client.id)` works across HTTP↔SSE |
| **WebSocket only** (`{ http: false, sse: false }`) | ✅ Pipe | ✅ Credit-paced | ✅ Pipe | Frame-level `emitTo(...)` + `frame_close` | Zero HTTP RPC routes; auto-restores signals |
| **Legacy REST + SSE/WS** | ✅ `onCall` | Optional | ✅ SSE or WS | Explicit `via(...)` per-member ownership | Migrate one member at a time; conflicts fail at init |
| **Sweetview (Bun + C++ WebView)** | ✅ Pipe | ✅ Credit-paced | ✅ Pipe | 1 shared Worker, N windows × 3 iframes | **Zero C++ changes on day 1**; `Shell` service |
| **Electron / Tauri 2 / Rust `wry` / Qt** | ✅ Pipe | ✅ Credit-paced | ✅ Pipe | ~25–60 LOC `Pipe` adapter each | Same frontend bundle unchanged |

---

## Verified Proof You Can Run Right Now

Both verification suites run against the **actual** [`sweetipc.ts`](./sweetipc.ts) library (no mocks of the protocol):

```bash
# 1. All 15 Bun integration scenarios (real Bun.serve HTTP/SSE/WS, 3×3 iframes, Range files,
#    explicit per-member routing, reconnect signal recovery, positional signatures & sub.ready)
bun docs/ipc-proposal/snapshots/lets-finish-this/neon/with-integrated-ideas/verify.ts

# 2. Real headless Chrome/Edge browser verification (bundles sweetipc.ts with Bun.build,
#    runs HTTP-only / SSE-only / HTTP+SSE / WS-only, sub.ready + 0 unhandled rejections,
#    plus 2 real Chrome windows × 3 real DOM <iframe>s!)
bun docs/ipc-proposal/snapshots/lets-finish-this/neon/with-integrated-ideas/browser-verify.ts
```

What they prove live:
- **Browser client bundle size**: `34.5 KB` minified / **`11.1 KB` gzipped** with zero runtime dependencies.
- **15 Bun scenarios**: HTTP-only (incl. NDJSON early-break `finally`), SSE-only pure `GET`, HTTP + 1-connection multiplexed SSE + `x-ipc-client` targeting, WS-only (incl. 80-item credit-paced stream > 32-item window), mixed HTTP+WS, legacy REST wrapped via typed `onCall`, auto-discovery across all 4 server mounts, **3 windows × 3 iframes (12 views)** with frame-level targeting + `only` allowlist + `frame_close` isolation + HTTP+SSE iframe sharing, `206 Partial Content` `Range` file URLs + `revoke`, Standard Schema + `{ parse }` + `auth`/`context()` + `IpcError.outcome`, **live pure-Bun single-instance `{ argv, cwd }` forwarding** over a real Windows named pipe / Unix socket, **explicit per-member ownership** (`via(...)` order-independence + wildcard fallback + synchronous `CONFIG_ERROR` on conflicts/capability mismatches), **automatic signal recovery on WS/iframe/SSE reconnects** (while never replaying calls or restarting streams), **strict positional invocation & emit signatures** (including `{ timeoutMs, signal }` and `{ to }` payloads + `@ts-expect-error` compile check), and **confirmed `sub.ready` readiness** across Desktop Pipe, WebSocket, Multiplexed SSE, Pure-GET SSE, and Iframe Relay (ordinary event signals, gated async `onSubscribe`, registration failure, early cancel → `CANCELLED`, transient disconnect before initial confirmation, independent re-confirmation after reconnect, and **0 unhandled promise rejections** when `sub.ready` is ignored).
- **Real headless Chrome**: real browser `fetch` / `WebSocket` across all 4 web modes with `await sub.ready` and 0 `unhandledrejection` events, plus **2 isolated Chrome windows × 3 real DOM `<iframe>` elements (8 live views)** sharing just **2 WebSocket connections**, with single-iframe targeting, allowlist enforcement, and DOM removal `frame_close` isolation.

---

## Files in This Folder

| File | What's in it |
|---|---|
| **[`authoring-guide.md`](./authoring-guide.md)** | Day-to-day frontend & backend authoring guide for humans and AI agents: defining services, optional schemas, auto-discovery vs explicit per-member `via(...)` ownership, strict positional invocation & `emitTo`, `sub.ready` + automatic signal recovery, `ipc.has`, `IpcError.outcome`, `current()` race-free snapshots, auth, in-memory testing, and Rust/C++ backends. |
| **[`wire-and-transports.md`](./wire-and-transports.md)** | Complete wire & transport specification: Layer 1 `Transport` SPI, explicit ownership & routing rules, all 11 JSON frames on a `Pipe`, per-transport `sub.ready` confirmation rules (WS, desktop pipes, multiplexed SSE, GET-only SSE, iframe relays), reconnection/recovery semantics, all 6 HTTP/SSE/WS/`Range` routes, correlation headers, stream `credit` flow control, and standard error codes. |
| **[`desktop-and-hosts.md`](./desktop-and-hosts.md)** | Multi-window + **N windows × 3 iframes** (`enableIframeBridge`, `relayIframe`, `frameId` targeting, end-to-end `sub.ready`, `frame_close`), optional `Shell` contract, pure-Bun named-pipe single-instance forwarding, 40 GB `Range` files, and concrete adapters for **Sweetview** (grounded in real `src/`), **Electron**, **Tauri 2**, **Rust `wry`**, and **C++ Qt**. |
| **[`decisions-and-scope.md`](./decisions-and-scope.md)** | The Electron/Tauri litmus test, finalized specification decisions, every deliberate cut (and what trigger would bring it back), honest weak spots / trade-offs, and the incremental build order. |
| **[`sweetipc.ts`](./sweetipc.ts)** | Zero-dependency, strict-TypeScript reference library implementing the entire client, backend, web mount, iframe relay, `current()`, `Shell` contract, and pure-Bun single-instance forwarder. |
| **[`verify.ts`](./verify.ts)** | 15-scenario executable Bun verification suite. |
| **[`browser-verify.ts`](./browser-verify.ts)** | Real headless Chrome/Edge verification suite (including 2 windows × 3 real DOM `<iframe>`s). |

---

## Incremental Build Order

| Phase | Deliverable | Exit Proof |
|---|---|---|
| **1. Core + Web Mount** | Move `sweetipc.ts` into `@n1h/sweetipc` (split cleanly into `core`, `client`, `server`, `single-instance` entrypoints so browser bundles import zero server/Bun code). | Port one real web app (HTTP-only or HTTP+SSE or WS); feature code has zero transport imports. |
| **2. Multi-Window Sweetview Host (Zero C++)** | One shared Worker hosting `createBackend` + one `Ring` for N windows (`src/app.ts` + `src/worker.ts` + Windows `createMessageWindow` wake-up), `Shell` service, lazy Day-1 loopback `ctx.fileUrl`, `acquireSingleInstance`. | Open that exact web app as a multi-window Sweetview app with 3 iframes per window: **empty frontend diff**. |
| **3. Optional Zero-Port Media Hook** | One C++ addition to `sweetview-webview`: `webview_set_asset_file(w, url_path, mime, file_path)` answering `Range` straight from disk on the page's origin. | 40 GB video seeks smoothly in `<video>` with zero listening TCP ports. |
| **4. Extra Shell Adapters (Only When Needed)** | ~30–60 LOC `Pipe` adapters for Electron, Tauri 2, Rust `wry`, or Qt `QWebChannel` — build only the shell an actual app ships on. | Same frontend bundle runs unchanged in the target shell. |
