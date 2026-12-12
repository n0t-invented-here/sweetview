# Authoring Guide (Humans & AI Agents)

This guide defines how to author frontends, shared contracts, and backends against `@n1h/ipc`. Every API shown here matches the working [`prototype.ts`](./prototype.ts).

**Core rule:** Feature and UI code **never** imports `fetch`, `EventSource`, `WebSocket`, Electron preload APIs, Tauri `invoke`, or Sweetview globals. Only one startup file (`src/ipc.ts`) wires transports.

---

## 1. Define Composable Service Contracts

Each feature or package defines its own service contract — **no monolithic `AppContract`**. Put contracts in a shared folder/package that imports nothing Node-, Bun-, or DOM-specific.

### Pick the right primitive

| What you need | Primitive | Caller gets | Works on HTTP-only? | Works on HTTP+SSE? | Works on WS / Desktop? |
|---|---|---|---|---|---|
| Request → reply (CRUD, queries, dialogs) | `call` | `Promise<Out>` | ✅ | ✅ | ✅ |
| Server → client live updates / events | `signal` | Qt-style `on.*` (`Subscription`) **or** `watch.*` (`AsyncIterable`) | ❌ (`can = false`) | ✅ | ✅ |
| Server → client byte download / token stream | `streamOut` | `AsyncIterable<Uint8Array>` | ✅ | ✅ | ✅ |
| Client → server byte upload | `streamIn` | `Promise<Out>` | ✅ | ✅ | ✅ |
| Host → client question (close guard, menu cmd) | `clientCall` | `handle.*` registration | ❌ | ❌ | ✅ |
| Stateful bidirectional pipe (scrubber, PTY) | `channel` | `Promise<RawChannel<Up, Down>>` | ❌ | ❌ | ✅ |

### Pure TypeScript OR Runtime Schemas (Your Choice!)

Schemas are **optional** and **library-agnostic**. Pass nothing for zero-overhead TS↔TS contracts, or pass **any Standard Schema** (Zod v3/v4, Valibot, ArkType) or any `{ parse(v): T }` validator — with **zero banned Zod methods** and **zero bespoke `t.*` wrappers**:

```ts
// packages/contracts/notes.ts
import { defineService, call, signal, streamOut, streamIn, channel } from "@n1h/ipc";
import { z } from "zod"; // optional!

export interface Note {
  id: string;
  title: string;
  rev: number;
}

// Mix and match freely: pure TS where speed matters, Zod/Standard Schema where boundary validation matters.
export const notesService = defineService("notes", {
  calls: {
    list:   call<void, Note[]>(),
    get:    call<{ id: string }, Note>(),
    rename: call(
      z.object({ id: z.string().min(1), title: z.string().trim().min(1).max(200) }),
      z.object({ id: z.string(), title: z.string(), rev: z.number().int() }),
    ),
  },
  signals: {
    // Topic can be an object (parameterized subscription) or `void` (global feed)
    changed: signal<{ noteId: string }, Note>(),
    created: signal<void, Note>(),
  },
  streamsOut: {
    exportZip: streamOut<{ noteId: string }>(),
  },
  streamsIn: {
    uploadAsset: streamIn<{ noteId: string; filename: string }, { assetId: string; bytes: number }>(),
  },
  channels: {
    // Only reach for `channel` when a single session truly needs continuous two-way frames
    scrub: channel<{ clipId: string }, { seq: number; ms: number }, { seq: number; previewUrl: string }>(),
  },
});
```

**Conventions to keep contracts portable to Rust / C++ / Qt:**
- Use a single **named object** for inputs (`{ id, title }`), or `void` for zero-input calls — never positional multi-arg tuples.
- Keep wire payloads JSON-safe (objects, arrays, strings, finite numbers, booleans, `null`). Use decimal strings for 64-bit integers beyond `Number.MAX_SAFE_INTEGER`, ISO-8601 strings or epoch ms for timestamps.
- Keep big binary data out of JSON calls: use `streamOut`/`streamIn` for byte streams, or return a `FileRef` with a `Range`-capable URL for multi-gigabyte media.

---

## 2. Wire Transports Once (`src/ipc.ts`)

`src/ipc.ts` is the **only** frontend file that mentions transports:

```ts
// src/ipc.ts
import { createIpc, autoHost, httpTransport, sseTransport, wsTransport } from "@n1h/ipc";

export const ipc = createIpc({
  transports: [
    // 1. Inside Sweetview / Electron / Tauri / Qt / iframe bridge: binds automatically!
    //    In a plain browser: inactive, falls through to the web transports below.
    autoHost(),

    // 2. Pick whichever web combination your backend actually exposes:
    httpTransport({ baseUrl: "/rpc" }),     // HTTP JSON XHR calls + streaming fetch
    sseTransport({ baseUrl: "/rpc" }),      // SSE signals (delete this line for HTTP-JSON-only!)
    // wsTransport("/ws"),                  // Or WebSocket-only (delete HTTP + SSE lines!)
  ],
});

// If your app embeds iframes in desktop windows (or wants iframes to share 1 SSE/WS connection):
if (window === window.top) {
  ipc.enableIframeBridge(); // same-origin iframes connect automatically with their own frameId!
}
```

### All web combinations work out of the box

| Backend you actually have | `transports: [...]` in `src/ipc.ts` |
|---|---|
| Plain HTTP JSON API only | `[autoHost(), httpTransport({ baseUrl: "/rpc" })]` |
| HTTP JSON + SSE | `[autoHost(), httpTransport({ baseUrl: "/rpc" }), sseTransport({ baseUrl: "/rpc" })]` |
| Read-only SSE display | `[autoHost(), sseTransport({ baseUrl: "/rpc" })]` |
| WebSocket only (no HTTP API) | `[autoHost(), wsTransport("/ws")]` |
| Existing legacy REST + new WS | `[autoHost(), legacyRestRoutes, wsTransport("/ws")]` |
| Desktop + remote cloud SaaS | Create two clients: `hostIpc = createIpc({ transports: [autoHost()] })` and `cloudIpc = createIpc({ transports: [httpTransport(...), sseTransport(...)] })` |

---

## 3. Bind Services & Call Methods in Feature Code

Bind per feature with `ipc.use(service)` — synchronous, cached, zero React Context ceremony:

```ts
// src/features/notes/ipc.ts
import { ipc } from "@/ipc";
import { notesService } from "@my-app/contracts/notes";

export const notes = ipc.use(notesService);
```

### Calls (with cancellation, timeout, and structured errors)

```ts
import { isIpcError } from "@n1h/ipc";
import { notes } from "./ipc";

// Zero-arg calls take no arguments
const all = await notes.list();

// Named input object + optional AbortSignal / timeoutMs
const ac = new AbortController();
try {
  const updated = await notes.rename(
    { id: "n1", title: "New Title" },
    { signal: ac.signal, timeoutMs: 5_000 },
  );
} catch (err) {
  if (isIpcError(err, "CONFLICT")) showConflictBanner();
  else if (isIpcError(err, "INVALID_INPUT")) showFieldError(err.message);
  else if (isIpcError(err, "OUTCOME_UNKNOWN")) await refreshBeforeRetrying();
  else if (!isIpcError(err, "CANCELLED")) showToast(err.message);
}
```

> **No silent write retries:** If a connection drops while a mutating call is in flight, it rejects with `DISCONNECTED` / `OUTCOME_UNKNOWN`. The library never silently replays mutations.

### Signals — Qt-Style Callbacks (`on.*`) OR Async Iterables (`watch.*`)

Both use the exact same underlying subscription. Pick whichever fits the call site:

```ts
// Style 1: Qt-style callback (great in React useEffect, class controllers, event wiring)
const sub = notes.on.changed(
  { noteId },
  (note) => setNote(note),
  (err) => showError(err.message), // optional error callback
);
await sub.ready; // optional: await server confirmation before fetching a snapshot
// cleanup:
sub.unsubscribe(); // also supports `using sub = ...` via Symbol.dispose!

// Style 2: AsyncIterable (great in async tasks / pipelines)
for await (const note of notes.watch.changed({ noteId }, { signal })) {
  render(note);
}
```

### Capabilities — Handling HTTP-Only vs SSE/WS vs Desktop Honestly

Use `ipc.can(service, member)` synchronously to adapt UI or feature policy. **Never branch on transport names (`if (via === "ws")`).**

```ts
// Pattern A: Live updates when supported (SSE / WS / Desktop), clean snapshot on HTTP-JSON-only!
export function followNote(noteId: string, onNote: (n: Note) => void) {
  const ac = new AbortController();
  let latestRev = -1;
  const accept = (n: Note) => {
    if (n.rev <= latestRev) return;
    latestRev = n.rev;
    onNote(n);
  };

  if (ipc.can(notesService, "changed")) {
    const sub = notes.on.changed({ noteId }, accept);
    // If your signal doesn't emit an initial snapshot on subscribe, await sub.ready then call notes.get():
    void sub.ready.then(() => notes.get({ id: noteId }, { signal: ac.signal })).then(accept).catch(() => {});
    return () => { ac.abort(); sub.unsubscribe(); };
  }

  // Plain HTTP JSON: explicit one-shot snapshot (add a Refresh button or opt-in timer if the app wants one)
  void notes.get({ id: noteId }, { signal: ac.signal }).then(accept);
  return () => ac.abort();
}
```

```ts
// Pattern B: Optional desktop picker vs browser <input type="file">
// Synchronous ipc.can(...) BEFORE any `await` preserves browser transient user activation!
async function onOpenClicked() {
  if (ipc.can(shellService, "pickFiles")) {
    const res = await shell.pickFiles({ accept: [".md", ".txt"] });
    if (!res.cancelled) openRefs(res.files);
    return;
  }
  const browserFiles = await pickViaHtmlInput(".md,.txt");
  if (browserFiles.length) uploadBrowserFiles(browserFiles);
}
```

In React, subscribe to capability changes (e.g., once a WebSocket or desktop `welcome` arrives) with a tiny 6-line hook:

```ts
export function useCan<S extends ServiceContract>(ipc: IpcClient, service: S, member?: ServiceMemberName<S>) {
  return useSyncExternalStore(
    (cb) => ipc.onCapabilitiesChange(cb),
    () => ipc.can(service, member),
  );
}
```

### Binary Streams & Giant Files (40 GB Video Test)

- **For `<video>`, `<audio>`, `<img>`, PDFs, or random-access reads of huge files:** Call an RPC that returns a `FileRef` (`{ id, name, size, mime, url? }`) and pass `file.url` straight to `<video src={file.url} />` or `fetch(file.url, { headers: { Range: "bytes=..." } })`. Never buffer a 40 GB file into JS memory!
- **For streaming bytes into JS or uploading files:** Use `streamOut` / `streamIn` (`Uint8Array` chunks):

```ts
// Download stream (O(chunk) memory)
for await (const chunk of notes.exportZip({ noteId }, { signal })) {
  await writer.write(chunk);
}

// Upload stream
const { assetId, bytes } = await notes.uploadAsset(
  { noteId, filename: file.name },
  fromReadableStream(file.stream()),
  { signal },
);
```

### Reverse Calls (`handle.*` — Close Guards & Native Menu Commands)

```ts
useEffect(() => {
  if (ipc.can(shellService, "beforeClose")) {
    return shell.handle.beforeClose(() =>
      isDirtyRef.current ? { allow: false, reason: "Unsaved changes" } : { allow: true },
    );
  }
  // Browser / HTTP / SSE fallback:
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (isDirtyRef.current) e.preventDefault();
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => window.removeEventListener("beforeunload", onBeforeUnload);
}, []);
```

### Raw Channels (Escape Hatch for Stateful Two-Way Streams)

Most two-way UX is just `call` + `signal`. Only open a `channel` when both sides genuinely need one stateful session (e.g., video scrubber, terminal PTY):

```ts
if (ipc.can(notesService, "scrub")) {
  const pipe = await notes.open.scrub({ clipId }, { signal });
  pipe.send({ seq: 1, ms: 4200 });
  for await (const frame of pipe.incoming) {
    renderPreview(frame.previewUrl);
  }
  pipe.close();
}
```

---

## 4. Write the Backend Service Once (Bun or Node)

Backend services import **zero** HTTP, WebSocket, or desktop-shell libraries:

```ts
// packages/core/notes-service.ts
import { createRouter, IpcError, Target } from "@n1h/ipc";
import { notesService } from "@my-app/contracts/notes";

export function registerNotes(router: ReturnType<typeof createRouter>, repo: NoteRepo) {
  router.register(notesService, {
    calls: {
      list: (_in, ctx) => repo.list(ctx.caller.auth, ctx.signal),
      get: async ({ id }, ctx) => {
        const note = await repo.get(id, ctx.caller.auth);
        if (!note) throw new IpcError("NOT_FOUND", `Note ${id} not found`);
        return note;
      },
      rename: async ({ id, title }, ctx) => {
        const updated = await repo.rename(id, title, ctx.caller.auth);
        // Broadcast to every subscribed window & iframe across the app!
        ctx.emit("changed", { noteId: id }, updated);
        return updated;
      },
    },

    // Optional: authorize subscriptions AND optionally push the current snapshot atomically on subscribe!
    onSubscribe: {
      async changed({ noteId }, ctx, emitInitial) {
        const note = await repo.get(noteId, ctx.caller.auth);
        if (!note) return false; // returns FORBIDDEN
        emitInitial(note);       // prevents the get-then-subscribe race!
        return true;
      },
    },

    streamsOut: {
      async *exportZip({ noteId }, ctx) {
        yield* repo.streamExport(noteId, ctx.signal);
      },
    },

    streamsIn: {
      async uploadAsset({ noteId, filename }, chunks, ctx) {
        return repo.saveStagedUpload(noteId, filename, chunks, ctx.signal);
      },
    },
  });
}
```

### Mount the exact same router anywhere

```ts
// 1. Web server (Bun.serve — supports HTTP JSON, SSE, Streaming Fetch, AND WebSocket all at once!)
const rpcHttp = router.httpHandler("/rpc");
const rpcWs = router.bunWsHandler();

Bun.serve({
  port: 3000,
  async fetch(req, server) {
    const auth = await authenticate(req); // your own auth — IPC doesn't care how you auth!
    if (new URL(req.url).pathname === "/ws") {
      return server.upgrade(req, { data: { auth } }) ? undefined : new Response("Bad upgrade", { status: 400 });
    }
    const rpcRes = await rpcHttp(req, auth);
    if (rpcRes) return rpcRes;
    return serveFrontend(req);
  },
  websocket: rpcWs.websocket,
});

// 2. Desktop shell (Sweetview Bun Worker — zero TCP ports, N windows × M iframes!)
// See desktop-and-iframes.md:
mountSweetviewBackend(router);

// 3. Unit tests (in-memory, < 1ms, zero sockets!)
const [clientPipe, serverPipe] = createMemoryPipePair();
router.attachPipe(serverPipe, { windowId: "test-win", kind: "desktop" });
const ipc = createIpc({ transports: [createMuxTransport(clientPipe)] });
```

---

## 5. Porting an Existing Web App Without Rewriting Its Server

You do **not** have to throw away an existing REST/SSE/WS backend to adopt this library:

1. **Declare the service contract** for one screen (`notesService`).
2. **Wrap your existing endpoints** in `customRoutes(...)` inside `src/ipc.ts` — keep existing URLs (`/api/notes/:id`), cookies, CSRF headers, and JSON shapes untouched:
   ```ts
   const legacyRest = customRoutes("legacy-rest", {
     calls: {
       "notes.get": async ({ id }, { signal }) => {
         const r = await fetch(`/api/notes/${encodeURIComponent(id)}`, { signal });
         if (!r.ok) throw mapLegacyHttpError(r);
         return r.json();
       },
     },
   });
   export const ipc = createIpc({ transports: [autoHost(), legacyRest, sseTransport({ baseUrl: "/events" })] });
   ```
3. **Switch your UI components** from `fetch()` / `WebSocket` to `ipc.use(notesService)`.
4. **Drop it into your desktop shell** unchanged: either keep talking to the remote REST API and only add `shellService` locally, **or** register `notesService` on the local Bun Worker router and swap nothing in your components!

---

## 6. Agent Checklist When Adding a Feature

1. Add the operation (`call` / `signal` / `streamOut` / `streamIn` / `clientCall` / `channel`) to its feature contract. Use named object inputs.
2. Add validation schemas (Zod / Standard Schema) on inputs that come from untrusted or user-edited fields.
3. Implement the handler on the backend router using `ctx.caller` and `ctx.signal` (never read transport globals).
4. For signals, emit the initial snapshot inside `onSubscribe` (via `emitInitial`) whenever clients need state recovery without a get-then-subscribe gap.
5. In UI code, bind with `ipc.use(...)`, guard optional/push/desktop capabilities synchronously with `ipc.can(...)`, and pass `AbortSignal` on unmount.
6. Test against `createMemoryPipePair()` — and if the feature supports HTTP-only deployments, test with `httpTransport` alone to verify its degraded branch works.
