# Authoring Guide (Humans & AI Agents)

This is the complete day-to-day manual for authoring contracts, frontends, and backends against `@n1h/sweetipc`. Every API below matches the runnable [`sweetipc.ts`](./sweetipc.ts), [`verify.ts`](./verify.ts), and [`browser-verify.ts`](./browser-verify.ts).

## The Five Rules

1. **One file knows how the backend is reached (`src/ipc.ts`).** Feature code never imports `fetch`, `EventSource`, `WebSocket`, Electron preloads, Tauri `invoke`, or Sweetview globals.
2. **Three shapes, nothing else:** `call` (`Promise`), `signal` (Qt-style `on.*` listener returning `Unsubscribe`), and `stream` (ordered `AsyncIterable` to that caller only).
3. **One named object for inputs** (`{ id, title }`), or `void` for zero inputs — never positional multi-arg tuples. Keeps JSON bodies, Rust Serde structs, and C++ structs 1:1.
4. **Gate optional capabilities synchronously with `ipc.has(...)`**, never by inspecting transport names.
5. **Never expect automatic write retries.** Check `IpcError.outcome`: `"not-sent"` is safe to retry, `"rejected"` had no side effect, `"unknown"` means the write may have committed — reconcile state first.

---

## 1. Define a Service Contract

Each feature or package defines its own contract — **no monolithic `AppContract`**. Contracts contain only types and small descriptor objects (safe to import in browser, Bun, Node, or tests).

```ts
// shared/notes.ts
import { defineService, call, signal, stream } from "@n1h/sweetipc";

export interface Note {
  id: string;
  title: string;
  rev: number;
}

export const Notes = defineService("notes", {
  // Request -> single reply
  get:     call<{ id: string }, Note>(),
  rename:  call<{ id: string; title: string; ifRev: number }, Note>(),

  // Server -> client push (Qt signal)
  changed: signal<{ noteId: string }, Note>(), // parameterized topic + optional initial snapshot
  notice:  signal<{ text: string }>(),         // zero-topic Qt signal (1 type arg -> void topic)

  // Request -> ordered sequence of typed items to THIS caller only
  export:  stream<{ noteId: string; format: "md" | "html" }, { pct: number }>(),
});
```

| Need | Primitive | Works on HTTP-only? | Works on SSE-only? | Works on HTTP+SSE / WS / Desktop? |
|---|---|:---:|:---:|:---:|
| Query, mutation, dialog, file open | `call` | ✅ | ❌ | ✅ |
| Live updates, notifications, state sync | `signal` | ❌ (`has = false`) | ✅ | ✅ |
| Progress, log tail, LLM tokens (1 caller) | `stream` | ✅ (NDJSON) | ❌ | ✅ |

### Optional runtime validation (zero deps, zero banned Zod methods)

Pure TypeScript types are the default (zero overhead when frontend & backend ship together). Wherever untrusted input crosses a boundary, pass **any [Standard Schema v1](https://standardschema.dev)** validator (Zod v3.24+/v4, Valibot, ArkType) or **any `{ parse(v): T }`** validator — no bespoke `t.*` wrappers, no AST walker:

```ts
import { z } from "zod";

const RenameIn = z.object({ id: z.string().min(1), title: z.string().trim().min(1).max(200), ifRev: z.number().int() });
const NoteOut  = z.object({ id: z.string(), title: z.string(), rev: z.number().int() });

export const Notes = defineService("notes", {
  rename: call(RenameIn, NoteOut),   // types inferred automatically; validates at boundary -> BAD_INPUT
  // Mix pure TS and schemas freely in the same service!
  list:   call<void, Note[]>(),
});
```

**Portability conventions (for Rust / C++ / Qt backends):**
- Stick to JSON-safe values (objects, arrays, strings, finite numbers, booleans, `null`). Use strings for 64-bit integers outside `Number.MAX_SAFE_INTEGER`, ISO-8601 strings or epoch ms for timestamps.
- Never shove megabytes of file bytes through JSON — return a `Range`-capable URL via `ctx.fileUrl(path)`.

---

## 2. Wire Transports Once (`src/ipc.ts`)

### Default: 1-line auto-discovery (works for desktop shells, iframes, and Bun `backend.web()`)

```ts
// src/ipc.ts
import { createIpc } from "@n1h/sweetipc";

export const ipc = createIpc({ url: "/ipc" });

// Optional: allow same-origin child iframes to share this connection with their own frameId
if (window === window.top) ipc.enableIframeBridge();
```

Bootstrap resolution order:
1. Inside a desktop shell (`window.__sweetipc__` injected before app scripts) → binds immediately, zero network RTT.
2. Inside a relayed `<iframe>` → connects to parent via `MessageChannel`.
3. In a browser with `url` → runs `GET /ipc` once and picks the best mounted carrier (`ws` > `http` + 1-connection multiplexed `sse` > `http` only > pure-`GET` `sse` only).

Wait once before your first render so `ipc.has(...)` is already populated synchronously everywhere in UI handlers:

```ts
// main.ts
import { ipc } from "./ipc";

await ipc.ready;
mountApp();
```

*(A desktop-only app omits `url` so `ipc.ready` fails cleanly if opened in a plain browser.)*

### Explicit transport composition & wrapping existing legacy REST APIs

When you want zero-RTT startup, mixed carriers (e.g. HTTP calls + WS signals), or you are porting an existing web app **without rewriting its server**:

```ts
import { createIpc, customRoutes, onCall, sseTransport, wsTransport } from "@n1h/sweetipc";
import { Notes } from "@app/contracts/notes";

// Fully type-checked against Notes.get and Notes.rename — zero `as` casts!
const legacyRest = customRoutes("legacy-rest", [
  onCall(Notes.get, async ({ id }, { signal }) => {
    const dto = await fetchJson("GET", `/api/notes/${encodeURIComponent(id)}`, undefined, signal);
    return { id, title: dto.heading, rev: dto.version };
  }),
  onCall(Notes.rename, async ({ id, title, ifRev }, { signal }) => {
    const dto = await fetchJson("PATCH", `/api/notes/${encodeURIComponent(id)}`, { heading: title, version: ifRev }, signal);
    return { id, title: dto.heading, rev: dto.version };
  }),
]);

export const ipc = createIpc({
  transports: [
    legacyRest,                                              // existing REST owns Notes.get & Notes.rename
    sseTransport({ baseUrl: "/ipc", multiplex: false }),     // SSE owns live signals
    // wsTransport("/ipc/ws"),                               // or WS owns everything else
  ],
});
```

**Composition rule:** Transports are checked in order; the first transport that supports the operation kind and claims the op owns it. A runtime failure never silently replays a mutation on another transport.

### Two backends (local desktop shell + remote cloud API)

One `IpcClient` = one data authority. A hybrid desktop app creates two clients:

```ts
export const local = createIpc();                                           // desktop shell only
export const cloud = createIpc({ url: "https://api.example.com/ipc", skipHost: true });
```

---

## 3. Frontend Feature Code

Bind per feature with `ipc.use(Service)` (synchronous, cached, no React Context required; reusable UI packages accept `ipc: IpcClient` as an argument):

```ts
const notes = ipc.use(Notes);
```

### Calls, Errors, and `outcome`

```ts
try {
  const saved = await notes.rename({ id, title, ifRev: baseRev }, { signal, timeoutMs: 10_000 });
  accept(saved);
} catch (err) {
  if (isIpcError(err, "CONFLICT")) return showConflictAndKeepDraft(err.data);
  if (isIpcError(err, "CANCELLED")) return;
  if (isIpcError(err) && err.outcome === "not-sent") return showRetryButton("Offline — nothing was sent");
  if (isIpcError(err) && err.outcome === "unknown") return reconcileFromServer(); // may have committed!
  throw err;
}
```

| `err.outcome` | Meaning | Safe to auto-retry? |
|---|---|---|
| `"not-sent"` | Failed before dispatch (`UNSUPPORTED`, client `BAD_INPUT`, pre-aborted `CANCELLED`, offline) | Yes |
| `"rejected"` | Backend explicitly refused (`CONFLICT`, `FORBIDDEN`, `NOT_FOUND`, server `BAD_INPUT`) | No side effect occurred |
| `"unknown"` | Dispatched, then `DISCONNECTED`, `TIMEOUT`, mid-flight `CANCELLED`, or unhandled `INTERNAL` | **No — reconcile state first** |

### Signals (Qt-style callbacks with `.closed`)

`notes.on.<signal>` returns an `Unsubscribe` function that is **both** directly callable (`off()`) — ideal for `useEffect(() => notes.on.notice(show), [])` — **and** exposes `.closed: Promise<IpcError | undefined>`:

```ts
// Zero-topic signal
const offNotice = notes.on.notice((n) => toast(n.text));

// Parameterized topic signal (with AbortSignal + error hook)
const offNote = notes.on.changed({ noteId: id }, accept, {
  signal: scope.signal,
  onError: (err) => showStaleBanner(err.message),
});

// Clean up
offNotice();
offNote();
```

### Streams (`for await`)

```ts
for await (const progress of notes.export({ noteId: id, format: "md" }, { signal })) {
  bar.value = progress.pct;
  if (cancelledByUser) break; // stops backend generator and runs its `finally`
}
```

### Capabilities (`ipc.has`) & Honest Degradation

Check `ipc.has(Member)` or `ipc.has(Service)` synchronously (before any `await`, so browser click user-activation stays valid for `<input type="file">`):

```ts
export function followNote(ipc: IpcClient, noteId: string, render: (n: Note) => void, onError: (e: IpcError) => void) {
  const notes = ipc.use(Notes);
  let latestRev = -1;
  const accept = (n: Note) => {
    if (n.rev <= latestRev) return;
    latestRev = n.rev;
    render(n);
  };

  if (ipc.has(Notes.changed)) {
    const off = notes.on.changed({ noteId }, accept, { onError });
    return () => off();
  }

  // Plain HTTP JSON fallback: explicit one-shot snapshot (no hidden polling unless the feature chooses it)
  const ac = new AbortController();
  notes.get({ id: noteId }, { signal: ac.signal }).then(accept, (e) => !ac.signal.aborted && onError(e));
  return () => ac.abort();
}
```

### Generic by-name calls (command palettes, devtools, adapters)

```ts
await ipc.call("notes.rename", { id, title, ifRev });
for await (const item of ipc.stream("notes.export", { noteId: id, format: "md" })) { /* ... */ }
const off = ipc.subscribe("notes.notice", undefined, (p) => console.log(p));
```

---

## 4. Backend Authoring (Bun, Node, or Any Runtime)

Implement each service independently with `implement(Service, ({ emit }) => ({ ... }))`:

```ts
import { createBackend, implement, current, IpcError } from "@n1h/sweetipc";
import { Notes, type Note } from "../shared/notes";

const notes = implement(Notes, ({ emit }) => ({
  get({ id }) {
    const note = store.get(id);
    if (!note) throw new IpcError("NOT_FOUND", `No note ${id}`);
    return note;
  },

  async rename({ id, title, ifRev }, ctx) {
    const saved = await store.renameIfRev(id, title, ifRev);
    dirtyBus.mark(id); // triggers `changed` subscribers via current()
    emit.notice({ text: `Renamed "${saved.title}"` }, { to: (c) => c.id !== ctx.client.id });
    return saved;
  },

  // Optional signal handler: race-free initial snapshot + coalesced async re-reads
  changed({ noteId }, ctx, out) {
    return current<Note>({
      listen: (dirty) => dirtyBus.on(noteId, dirty),
      read: () => store.getAsync(noteId),
      out,
      signal: ctx.signal,
    });
  },

  async *export({ noteId, format }, ctx) {
    const job = startExport(noteId, format);
    try {
      for await (const pct of job.progress(ctx.signal)) yield { pct };
    } finally {
      job.dispose(); // runs on normal finish, client `break`, abort, or disconnect
    }
  },
}));
```

- **Simple signals need no subscribe handler:** omit `notice` from the returned handler object and just call `emit.notice({ text })` anywhere. Only subscribed clients receive it.
- **Partial service implementations:** use `implement.partial(Shell, ...)` so hosts advertise only the members they support (`launched: true` advertises a signal without a subscribe hook).
- **`ctx` fields:** `ctx.client` (`{ id, transport, window?, frame? }`), `ctx.signal`, `ctx.request` (when HTTP), `ctx.fileUrl(path, opts?)`, plus anything returned by `context()`.

### Targeting emits (`{ to }`)

```ts
emit.notice({ text: "hi" });                                                      // every subscriber
emit.notice({ text: "hi" }, { to: ctx.client.id });                               // exact caller (works on WS, native, iframe, AND HTTP+SSE!)
emit.notice({ text: "hi" }, { to: (c) => c.window === ctx.client.window });       // calling window + its iframes
emit.notice({ text: "hi" }, { to: (c) => c.window === "win-1" && !c.frame });     // win-1 main frame only
emit.notice({ text: "hi" }, { to: (c) => c.window === "win-1" && c.frame === "inspector" }); // one specific iframe!
emit.notice({ text: "hi" }, { to: (c) => c.id !== ctx.client.id });               // everyone except caller
```

From outside a handler (tray menu click, file watcher, single-instance handoff):
```ts
backend.emit(Notes.notice, { text: "Saved from tray" });
backend.emit(Notes.changed, { noteId: "n1" }, updatedNote);
```

### Auth hook (one function, zero session framework)

```ts
const backend = createBackend([notes], {
  async context({ auth, request, client }) {
    // `auth` contains Authorization/Cookie headers on HTTP/SSE/WS upgrade AND client `auth()` on pipe hello
    if (client.transport === "native") return { user: LOCAL_USER };
    const user = await verifyBearer(auth.authorization);
    if (!user) throw new IpcError("UNAUTHENTICATED", "Sign in required");
    return { user };
  },
});
```

On the frontend, pass `auth: () => ({ authorization: \`Bearer \${getToken()}\` })` to `createIpc(...)`. On sign-out or account switch, dispose the old client (`ipc.close()`) and bind a fresh client so no old subscriptions or cached state leak across principals.

### Mounting on Bun (or Node / Deno / Fetch runtimes)

```ts
// Default: mounts GET /ipc discovery, HTTP call/stream, multiplexed SSE, WS, and /file Range serving
const web = backend.web({ base: "/ipc" });

// Toggle transports with one option — zero frontend changes!
// backend.web({ ws: false })               -> HTTP + 1-connection multiplexed SSE
// backend.web({ ws: false, sse: false })   -> Plain HTTP JSON + NDJSON streams only
// backend.web({ http: false, ws: false })  -> Pure-GET SSE only
// backend.web({ only: [Notes] })           -> Expose only Notes on a LAN/web mount (hide Shell)

Bun.serve({
  port: 3000,
  fetch: (req, server) => (web.match(req) ? web.fetch(req, server) : serveStatic(req)),
  websocket: web.websocket,
});
```

---

## 5. Testing Without Sockets

Test features directly against the real backend in memory — including **degraded capability paths** — with zero ports:

```ts
import { createIpc, memoryTransport } from "@n1h/sweetipc";
import { backend } from "../backend";

const full = createIpc({ transports: memoryTransport(backend, { window: "main" }) });
const httpLike = createIpc({ transports: memoryTransport(backend, { signals: false }) });

await full.ready;
await httpLike.ready;
expect(httpLike.has(Notes.changed)).toBe(false); // exercises the HTTP-only fallback path!
```

---

## 6. Non-TypeScript Backends (Rust / C++ / Qt)

A second backend language does **not** need a TypeScript schema compiler, proc-macro IR, or Bun's router. It only needs to speak the **11 JSON frames** (or 6 HTTP routes) in [`wire-and-transports.md`](./wire-and-transports.md) for the operations it actually serves:

```rust
#[derive(Deserialize)] struct RenameIn { id: String, title: String, #[serde(rename = "ifRev")] if_rev: i64 }
#[derive(Serialize)]   struct Note     { id: String, title: String, rev: i64 }
```

Keep TypeScript contracts and Rust/C++ structs in sync with **one shared JSON fixture per operation** (sample input, sample output, sample error) run in both test suites — or generate TS types from Rust with an existing tool like `ts-rs` / `specta` if Rust owns the domain. Never build a bespoke schema compiler.
