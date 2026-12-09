# Backend Authoring Guide — Bun / TypeScript (`@mrowr/desktop-common-ipc`)

Author your TypeScript backend once, on **Bun** at every stage. Independent, composable service contracts and pure domain services run unchanged on `localhost` (Bun WebSockets), hosted multi-tenant SaaS (`wss://`), embedded desktop shells (in-process — **zero TCP**), and in-memory `bun test` suites.

> **Runtime Note:** Every server-side stage runs on Bun: the dev server, SaaS, and the desktop shell, whose backend is a Bun `Worker` (§5 Stage 3). So repositories and drivers may use Bun APIs directly (`bun:sqlite`, `Bun.file`, `Bun.CryptoHasher`). Contract packages are the exception: the frontend imports them too, so they use only `zod` and `@mrowr/desktop-common-ipc`. For embedded **mobile (iOS/Android)** backends, use the [Rust Backend Authoring Guide](./backend-authoring-rust.md).

---

## 1. Composable Monorepo Layout (Zero Codegen, No Monolith)

Each domain feature or plugin can own its own contract package — frontend and backend import only the contracts they use (or group them in one folder for small apps):

```text
packages/
  auth-contract/      # @my-app/auth-contract      — independent auth service contract (no I/O)
  todos-contract/     # @my-app/todos-contract     — independent todos service contract (no I/O)
  files-contract/     # @my-app/files-contract     — independent files service contract (no I/O)
  assistant-contract/ # @my-app/assistant-contract — independent assistant (LLM summary) contract (no I/O)
  core/            # @my-app/core — pure domain services & router composition (no WS, no shell)
  local-storage/   # @my-app/local-storage — node:fs storage driver for the dev server & the desktop shell (§5)
apps/
  web/             # Vite frontend (depends ONLY on @mrowr/desktop-common-ipc + feature contracts)
  server/          # Bun WS server for localhost & SaaS (@mrowr/desktop-common-ipc-ws)
  desktop/         # Desktop shell: src/main.ts (UI thread) + src/backend.ts (Bun Worker); in-process mount, zero TCP;
                   #   scripts/package-mac.ts (macOS .app bundle, §5 Stage 3)
```

```bash
bun add @mrowr/desktop-common-ipc zod                  # contract packages & packages/core
bun add @mrowr/desktop-common-ipc-ws                   # apps/server ONLY
bun add @mrowr/desktop-common-ipc-webview              # apps/desktop ONLY
```

**Toolchain floors:** TypeScript **≥ 7.0**, `zod` **`^4.6`** (the peer range), Bun **≥ 1.4.2** (type-checked with `@types/bun` or `bun-types` `^1.4`, which declare the `ServerWebSocket.getBufferedAmount()` the `-ws/bun` adapter's drain uses and the `Bun.serve({ idleTimeout })` option the LAN server below passes), and for the desktop shell `@mrowr/desktop-common-ipc-webview` with its `@n1h/sweetview` and `@n1h/sweetview-webview-bun` dependencies, the WebView2 Evergreen Runtime on Windows and macOS 12 or later.

---

## 2. Defining Independent Service Contracts

Each service contract is self-contained with its own namespace and integer major version (`defineService(name, { version, ... })`), using the portable Zod 4 subset (`t.bytes()`, `t.int53()`, `t.int64()`, `t.string(...)`, `t.trimmedString(...)`, `t.json()`). `defineService` makes request objects strict/closed, measures `t.string` / `t.trimmedString` lengths in Unicode scalars (matching Rust), and throws at startup on anything outside the subset. Use the `t.*` helper instead:

| Rejected Zod | Use instead |
| :--- | :--- |
| `z.string().min(n)` / `.max(n)` / `.length(n)` | `t.string({ minChars, maxChars })` or `t.trimmedString({ minChars, maxChars })` |
| `z.string().email()` / `.uuid()` / `.url()` / `.regex(...)` and other string formats | plain `z.string()`, validated in the handler |
| `z.number().int()` / `.min()` / `.max()` / `.positive()` | `t.int53({ min, max })` (or `t.int64(...)` for 64-bit `bigint`) |
| `z.bigint()`, `z.date()` | `t.int64()`; an ISO string or `t.int53()` epoch ms |
| `z.array(T).min()` / `.max()` / `.nonempty()` | plain `z.array(T)`, length checked in the handler |
| `z.union([...])` | `z.discriminatedUnion(tag, [...])` with a `z.literal('…')` tag |
| standalone `z.literal(...)` (outside a discriminated-union tag) | `z.enum([...])` |
| `.refine()` / `.superRefine()` / `.transform()` / `z.coerce.*` | checks in the handler; `t.trimmedString()` for trimming |
| `.passthrough()` / `.catchall()` / `z.looseObject`, `z.any()` / `z.unknown()`, `z.map()` / `z.set()` | `z.object(...)`, `t.json()` for arbitrary JSON, `z.record(z.string(), T)` |

Array lengths and float (`z.number()`) bounds have no portable helper: validate them in the handler and throw `RpcError('INVALID_INPUT', …)`.

```ts
// packages/todos-contract/src/index.ts
import { defineService, t } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const TodoList = z.object({
  id: z.string(),
  name: z.string(),
  itemCount: t.int53({ min: 0, max: 0xffff_ffff }),
});
export type TodoList = z.infer<typeof TodoList>;

export const TodoItem = z.object({
  id: z.string(),
  listId: z.string(),
  text: z.string(),
  done: z.boolean(),
});
export type TodoItem = z.infer<typeof TodoItem>;

export const ListChangeEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('added'),   rev: t.int53({ min: 1 }), item: TodoItem }),
  z.object({ kind: z.literal('toggled'), rev: t.int53({ min: 1 }), item: TodoItem }),
  z.object({ kind: z.literal('removed'), rev: t.int53({ min: 1 }), item: TodoItem }),
]);
export type ListChangeEvent = z.infer<typeof ListChangeEvent>;

export const todosService = defineService('todos', {
  version: 1,
  errors: {
    LIST_LIMIT_REACHED: z.object({ max: t.int53({ min: 1 }) }),
  },
  calls: {
    listLists:  { output: z.array(TodoList) },
    createList: { input: z.object({ name: t.trimmedString({ minChars: 1, maxChars: 120 }) }), output: TodoList },
    renameList: { input: z.object({ listId: z.string(), name: t.trimmedString({ minChars: 1, maxChars: 120 }) }), output: TodoList },
    listItems:  { input: z.object({ listId: z.string() }), output: z.object({ rev: t.int53({ min: 0 }), items: z.array(TodoItem) }) },
    addItem:    { input: z.object({ listId: z.string(), text: t.trimmedString({ minChars: 1, maxChars: 500 }) }), output: TodoItem },
    search:     { input: z.object({ query: z.string(), limit: t.int53({ min: 1, max: 200, default: 50 }) }), output: z.array(TodoItem) },
  },
  signals: {
    listAdded:   { topic: z.object({}), payload: z.object({ list: TodoList }) }, // per-user (emitTo), so no `rev`: not for useSyncedResource
    listChanged: { topic: z.object({ listId: z.string() }), payload: ListChangeEvent },
  },
});
```

### Handle-Based Files, Auth & Optional `hostService`
```ts
// packages/files-contract/src/index.ts
import { defineService, ResourceHandle, t } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export { ResourceHandle };

export const filesService = defineService('files', {
  version: 1,
  calls: {
    pickFile: {
      optionalCapability: true, // required methods remain compile-time exhaustive
      input: z.object({ accept: z.array(z.string()).optional(), multiple: z.boolean().default(false) }),
      output: z.object({ cancelled: z.boolean(), handles: z.array(ResourceHandle) }),
    },
    pickSaveFile: {
      optionalCapability: true, // desktop: the native Save dialog; returns a writable handle for `writeStream`
      input: z.object({ suggestedName: z.string().optional() }),
      output: z.object({ cancelled: z.boolean(), handle: ResourceHandle.optional() }),
    },
    createUploadHandle: {
      input: z.object({ filename: t.string({ minChars: 1 }), contentType: z.string().optional() }),
      // `docId` is durable: the client keeps it and reopens the file with `openDocument` after the server restarts
      output: z.object({ handle: ResourceHandle, docId: z.string() }),
    },
    // A fresh handle for a `docId` from `createUploadHandle` (handles end with the server process; a docId does not)
    openDocument: { input: z.object({ docId: z.string() }), output: z.object({ handle: ResourceHandle }) },
    readText:       { input: z.object({ handle: ResourceHandle }), output: z.object({ text: z.string() }) },
    getResourceUrl: { input: z.object({ handle: ResourceHandle }), output: z.object({ url: z.string(), expiresAt: t.int53({ min: 0 }).optional() }) },
  },
  streams: {
    readStream:  { direction: 'server-to-client', input: z.object({ handle: ResourceHandle }), chunk: t.bytes() },
    writeStream: { direction: 'client-to-server', input: z.object({ handle: ResourceHandle }), chunk: t.bytes(), maxBytes: 100 * 1024 * 1024, output: z.object({ bytesWritten: t.int53({ min: 0 }), sha256: z.string() }) },
  },
});
```

```ts
// packages/auth-contract/src/index.ts
import { defineService, t } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const authService = defineService('auth', {
  version: 1,
  errors: {
    INVALID_CREDENTIALS: z.object({}), // a unit error (no details); wrong email or password, not the connection's UNAUTHENTICATED
  },
  calls: {
    signIn:  { input: z.object({ email: t.string({ minChars: 3 }), password: t.string({ minChars: 8 }) }), output: z.object({ token: z.string() }) },
    // Ends the token's server-side session, like an OAuth token revocation. Sent after the client's `session.signOut()`.
    signOut: { input: z.object({ token: z.string() }) },
  },
});
```

A request-scoped typed feed (one summary's LLM tokens, one job's progress) is a byte stream of UTF-8 NDJSON lines whose line type is a plain Zod schema exported next to the contract (§3 and frontend guide §3 show both ends). Feeds that many views share stay signals:

```ts
// packages/assistant-contract/src/index.ts
import { defineService, t } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

/** One NDJSON line of `assistant.summarize`: tokens, then exactly one `done`. */
export const AssistantEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('token'), text: z.string() }),
  z.object({ kind: z.literal('done') }),
]);
export type AssistantEvent = z.infer<typeof AssistantEvent>;

export const assistantService = defineService('assistant', {
  version: 1,
  streams: {
    summarize: { direction: 'server-to-client', input: z.object({ listId: z.string() }), chunk: t.bytes() },
  },
});
```

A `ResourceHandle` is an opaque, owner-bound grant that lives only as long as the host process: storage drivers resolve it for its owner on every call, and nothing (client or server) should persist it. Persist paths or document IDs instead, and mint a fresh handle when the file is reopened: on server storage that is `createUploadHandle`'s durable `docId` and `openDocument` (a web page outlives every deploy and `bun --watch` restart of its server, so it reopens by `docId`, frontend guide §5); on the desktop, where the router lives and dies with the app, the host keeps the path and calls `shell.dialogs.mint` (§5 Stage 3). Grants are also capped at 16,384 per process (oldest evicted), so even a very long session may meet `NOT_FOUND` for an old handle and reopens it the same way.

*(Framework-owned `hostService` is imported directly from `@mrowr/desktop-common-ipc` as an independent optional service defining `openView`, `closeView`, `awaitViewClosed`, `filesDropped`, `saveRequested` [`stack`], `beforeClose` [`all` → `BeforeCloseRes[]`], and `backRequested` [`stack`]. No central `appContract` wrapper is needed anywhere.)*

---

## 3. Implementing Pure Domain Services (`packages/core`)

Handlers receive `(input, ctx)` — zero WebSocket or desktop-shell imports. Enforce both `tenantId` and `userId` atomically inside repository methods so desktop single-user and multi-tenant SaaS share identical ACLs (when mutating an entity ACL, invoke `await ctx.revokeSubscriptions('listChanged', { listId }, { userId })` — tenant implied from `ctx.auth.tenantId` — immediately after committing the access change so live and pending grants stop delivering on this replica before the call resolves).

Read the caller with one of two helpers. **`ctx.auth.require()`** is for tenant-scoped data like these todos: it returns `{ tenantId, userId, roles }` with both IDs non-null, and throws `UNAUTHENTICATED` when the caller is signed out and `FORBIDDEN` when a signed-in user has no tenant (this feature needs an organization they do not have; never "sign in again"). A **tenantless (B2C) app**, whose `authenticate()` returns `tenantId: null` for its users, uses **`ctx.auth.requireUser()`** instead, which returns `{ userId, tenantId: string | null, roles }` and throws only `UNAUTHENTICATED`, and keys its repositories by `userId` (with `tenantId` `null`, as `createLocalStorage` does in §5):

```ts
// packages/core/src/services/todos.ts
import { createService, RpcError, Target } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';
import type { Logger } from '../logger';
import type { TodoRepo } from '../repos/todo-repo';

export function makeTodosService(repo: TodoRepo, logger: Logger) {
  return createService(todosService, {
    onSubscribe: {
      listAdded: async (_topic, ctx) => Boolean(ctx.auth.tenantId && ctx.auth.userId),
      listChanged: async ({ listId }, ctx) => {
        const { tenantId, userId } = ctx.auth;
        return tenantId && userId ? repo.canAccessList(tenantId, userId, listId) : false;
      },
    },

    calls: {
      listLists(_input, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        return repo.listLists(tenantId, userId, { signal: ctx.signal });
      },

      async createList({ name }, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        const res = await repo.createListAtomic(tenantId, userId, name, 100);
        // ctx.error is typed by the contract: the code must be one of todosService's errors, with its exact details
        if (res.kind === 'limit_reached') throw ctx.error('LIST_LIMIT_REACHED', 'Maximum of 100 lists.', { max: 100 });
        // Scoped to authorized user so private lists never leak to other tenant members
        await ctx
          .emitTo(Target.user(userId), 'listAdded', {}, { list: res.list })
          .catch((err) => logger.warn({ err }, 'Signal publish failed'));
        return res.list;
      },

      async renameList({ listId, name }, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        const res = await repo.renameListAtomic(tenantId, userId, listId, name);
        if (res.kind === 'forbidden') throw new RpcError('FORBIDDEN', 'No access to this list.');
        if (res.kind === 'conflict') throw new RpcError('CONFLICT', `List "${name}" already exists.`);
        return res.list;
      },

      async listItems({ listId }, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        const snap = await repo.listItemsWithRev(tenantId, userId, listId, { signal: ctx.signal });
        if (!snap) throw new RpcError('FORBIDDEN', 'No access to this list.');
        return snap;
      },

      async addItem({ listId, text }, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        const res = await repo.addItemAtomic(tenantId, userId, listId, text);
        if (res.kind === 'forbidden') throw new RpcError('FORBIDDEN', 'No access to this list.');
        // Scoped to ctx.auth.tenantId and delivered ONLY to subscribers authorized by `onSubscribe.listChanged`.
        // Use `emit` (never `emitTo`) for topics read by `useSyncedResource`: every subscriber must see every `rev`.
        await ctx
          .emit('listChanged', { listId }, { kind: 'added', rev: res.rev, item: res.item })
          .catch((err) => logger.warn({ err }, 'Signal publish failed'));
        return res.item;
      },

      search({ query, limit }, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        return repo.search(tenantId, userId, query, limit, { signal: ctx.signal });
      },
    },
  });
}
```

### Streams, Handles & Capability Filtering
The files service keeps all I/O behind one storage seam, so the same service runs on local files (`createLocalStorage`, §5) and on object storage in SaaS:

```ts
// packages/core/src/storage.ts
import type { AuthInfo, EndpointId, ResourceHandle } from '@mrowr/desktop-common-ipc';

/** What a native picker needs from the calling op: who asks, and from which window (its dialog is modal to it). */
export interface PickerCtx { readonly auth: AuthInfo; readonly endpoint: EndpointId }

/** A file being read: iterate its bytes, then close it. */
export interface FileReadStream extends AsyncIterable<Uint8Array> { close(): Promise<void> }

/** A write staged beside its target: `commit` publishes it atomically, `abort` discards it. */
export interface StagedWrite {
  write(chunk: Uint8Array, opts: { signal: AbortSignal }): Promise<void>;
  commit(opts: { signal: AbortSignal }): Promise<{ sha256: string }>;
  abort(): Promise<void>;
}

/** Every method resolves handles for `auth`'s user, so another user's handle (or docId) is NOT_FOUND. */
export interface StorageDriver {
  /** Native pickers (desktop only). A driver without them leaves pickFile / pickSaveFile unadvertised. */
  pickFile?(input: { accept?: string[]; multiple: boolean }, ctx: PickerCtx): Promise<{ cancelled: boolean; handles: ResourceHandle[] }>;
  pickSaveFile?(input: { suggestedName?: string }, ctx: PickerCtx): Promise<{ cancelled: boolean; handle?: ResourceHandle }>;
  /** A writable handle for a new file, plus the durable docId that reopens it after a restart. */
  createUploadHandle(auth: AuthInfo, filename: string, contentType?: string): Promise<{ handle: ResourceHandle; docId: string }>;
  /** A fresh handle for a docId this user got from createUploadHandle and saved to; NOT_FOUND otherwise. */
  openDocument(auth: AuthInfo, docId: string): Promise<ResourceHandle>;
  /** Throws PAYLOAD_TOO_LARGE above maxBytes, checking the size BEFORE reading. */
  readText(auth: AuthInfo, handle: ResourceHandle, opts: { maxBytes: number; signal: AbortSignal }): Promise<string>;
  openReadStream(auth: AuthInfo, handle: ResourceHandle, opts: { signal: AbortSignal }): Promise<FileReadStream>;
  openStagedWrite(auth: AuthInfo, handle: ResourceHandle): Promise<StagedWrite>;
  /** A URL on an isolated media origin: inline for allowlisted media types, a download otherwise. */
  issueIsolatedResourceUrl(auth: AuthInfo, handle: ResourceHandle): Promise<{ url: string; expiresAt?: number }>;
}
```

Omitted optional handlers (`pickFile: undefined`) automatically report unavailable — `canAccess` expresses runtime capability policy only, while `serviceMiddleware` owns `UNAUTHENTICATED`:

```ts
// packages/core/src/services/files.ts
import { createService, abortable } from '@mrowr/desktop-common-ipc';
import { filesService } from '@my-app/files-contract';
import type { StorageDriver } from '../storage';

export function makeFilesService(storage: StorageDriver) {
  return createService(filesService, {
    // Capability policy only (CAPABILITY_UNAVAILABLE); auth stays in middleware, plugin iframes are limited by the parent's `allowService`.
    // Here dialogs open no native pickers: a dialog works on files its opener picked and passed to it.
    canAccess(member, session) {
      return member === 'pickFile' || member === 'pickSaveFile' ? session.endpoint.viewKind !== 'dialog' : true;
    },

    calls: {
      // Native pickers exist only where the driver has them (the desktop shell); elsewhere they are not advertised
      pickFile: storage.pickFile ? (input, ctx) => storage.pickFile!(input, ctx) : undefined,
      pickSaveFile: storage.pickSaveFile ? (input, ctx) => storage.pickSaveFile!(input, ctx) : undefined,
      createUploadHandle: ({ filename, contentType }, ctx) => storage.createUploadHandle(ctx.auth, filename, contentType),
      openDocument: async ({ docId }, ctx) => ({ handle: await storage.openDocument(ctx.auth, docId) }),
      // A reply must fit one 1 MiB frame, and JSON escaping can grow text up to 6×. The driver checks the file size
      // BEFORE reading and throws PAYLOAD_TOO_LARGE above `maxBytes`, so large files fail clearly (use `readStream`)
      // instead of as an opaque INTERNAL "reply too large".
      readText: async ({ handle }, ctx) => ({
        text: await storage.readText(ctx.auth, handle, { maxBytes: 128 * 1024, signal: ctx.signal }),
      }),
      getResourceUrl: ({ handle }, ctx) => storage.issueIsolatedResourceUrl(ctx.auth, handle),
    },

    streams: {
      async *readStream({ handle }, ctx) {
        const reader = await storage.openReadStream(ctx.auth, handle, { signal: ctx.signal });
        try {
          for await (const chunk of abortable(reader, ctx.signal)) yield chunk;
        } finally {
          await reader.close();
        }
      },

      async writeStream({ handle }, chunks, ctx) {
        // Library guarantees: `chunks` ends cleanly ONLY on explicit EOF; disconnect/cancel throws!
        // The contract's `maxBytes` (100 MiB) already ends oversize uploads with PAYLOAD_TOO_LARGE.
        const writer = await storage.openStagedWrite(ctx.auth, handle);
        let bytesWritten = 0;
        try {
          for await (const chunk of chunks) {
            await writer.write(chunk, { signal: ctx.signal });
            bytesWritten += chunk.byteLength;
          }
          // `openStagedWrite` checked the handle's owner when it opened; `commit` publishes the staged bytes atomically
          // (a temp file + rename in `createLocalStorage`, §5; a completed multipart upload on S3)
          const { sha256 } = await writer.commit({ signal: ctx.signal });
          return { bytesWritten, sha256 };
        } catch (err) {
          await writer.abort().catch(() => {}); // don't mask original CANCELLED/DISCONNECTED error
          throw err;
        }
      },
    },
  });
}
```

### Auth Service (Token Sign-In & Sign-Out)
`authenticate()` (§5) can put server-only fields on the principal, which handlers read from `ctx.auth` and which are never sent to the client: `sessionId` (`ctx.auth.sessionId`), `expiresAt`, and app-defined `claims` (`ctx.auth.claims`, any JSON values, e.g. `{ plan: 'pro' }`; Socket.IO's `socket.data`). A wrong password is the domain error `INVALID_CREDENTIALS`, never `UNAUTHENTICATED`, which means "this connection is not signed in". The client signs out locally first with `session.signOut()` and then sends `auth.signOut({ token })` on its new anonymous connection (frontend guide §6), so the server ends that session and closes any connection still using it:

```ts
// packages/core/src/services/auth.ts
import { createService } from '@mrowr/desktop-common-ipc';
import { authService } from '@my-app/auth-contract';
import type { AuthDriver } from '../deps';

export function makeAuthService(driver: AuthDriver) {
  return createService(authService, {
    calls: {
      async signIn({ email, password }, ctx) {
        const s = await driver.signIn(email, password);
        if (!s) throw ctx.error('INVALID_CREDENTIALS', 'Wrong email or password.'); // a unit error: no details
        return { token: s.token };
      },
      // Called on the client's anonymous connection, so revoking the session never closes the caller itself.
      async signOut({ token }, ctx) {
        const ended = await driver.signOut(token); // { userId, sessionId } of the session it ended, or null
        if (ended) await ctx.router.revokeSessions({ userId: ended.userId, sessionId: ended.sessionId }, 'Signed out');
      },
    },
  });
}
```

### Typed Feeds over a Stream (NDJSON)
Stream one request's typed events as UTF-8 NDJSON lines. `JSON.stringify` escapes newlines, so every event is exactly one line. Auth, backpressure and cancellation come from the stream itself, and a client `break` or abort aborts `ctx.signal` and calls the generator's `return()`. Many tiny token yields are fine: stream credit is counted in bytes (like HTTP/2's window), so each token goes out at once as its own chunk, one window holds about a thousand of them, and a slow reader pauses the generator at its `yield`. `buildAppRouter` (§4) registers it with the model client from `AppDeps`:

```ts
// packages/core/src/services/assistant.ts
import { createService, RpcError } from '@mrowr/desktop-common-ipc';
import { assistantService, type AssistantEvent } from '@my-app/assistant-contract';
import type { TodoRepo } from '../repos/todo-repo';

/** Streams text tokens for a prompt and stops when `signal` aborts (any model client fits). */
export type TokenSource = (prompt: string, signal: AbortSignal) => AsyncIterable<string>;

export function makeAssistantService(repo: TodoRepo, llm: TokenSource) {
  const encoder = new TextEncoder();
  const line = (ev: AssistantEvent) => encoder.encode(`${JSON.stringify(ev)}\n`);
  return createService(assistantService, {
    streams: {
      async *summarize({ listId }, ctx) {
        const { tenantId, userId } = ctx.auth.require();
        const snap = await repo.listItemsWithRev(tenantId, userId, listId, { signal: ctx.signal });
        if (!snap) throw new RpcError('FORBIDDEN', 'No access to this list.');
        const prompt = snap.items.map((item) => `- ${item.text}`).join('\n');
        for await (const text of llm(prompt, ctx.signal)) yield line({ kind: 'token', text });
        yield line({ kind: 'done' });
      },
    },
  });
}
```

---

## 4. Reverse Calls & Composable Router Assembly

All view-level `Target` constructors require a `userId` (`'local'` on desktop). Outside a handler, a `Target`, `router.emit` or `callClient` without `{ tenantId }` means the desktop's `'local'` tenant, and only inside the desktop shell (a router that `shell.mountIpc` wired up); on any server (dev, SaaS, B2C with tenantless users) omitting it rejects with `INVALID_INPUT` from the first call instead of silently reaching nobody, so servers always pass `{ tenantId }` (`null` for tenantless users). `Router` is decoupled from any central contract — reverse-call helpers pass `hostService` directly so they stay reusable across apps and packages. Reverse calls always go through `router.callClient` / `router.callClients` (handlers have no `ctx.callClient`), usually from shell events, menus or jobs. A handler that needs to ask the view calling it uses the dispatching router, `ctx.router` (Socket.IO's `io`), with its own `ctx.auth`: `ctx.router.callClient(Target.view(userId, ctx.endpoint.viewId, { tenantId }), …)`. `callClient` asks the target view and only reports `NO_HANDLER` if none of its connections has a handler; its `timeoutMs` bounds the whole call. `callClients` never rejects for one view's failure: each view's veto, error or `TIMEOUT` is an entry. `Target.window` resolves an outcome for **every** top-level view in the window (excluding iframes): a view with no live connection (loading, disconnected or crashed) has no close guard to ask and reports `NO_HANDLER`, like a Tauri window that has not loaded its `beforeunload` handler, so a loading window closes without a spurious prompt:

```ts
// packages/core/src/reverse-calls.ts
import { hostService, isRpcError, Target, type Router } from '@mrowr/desktop-common-ipc';

export async function onMenuSave(router: Router, userId: string): Promise<boolean> {
  try {
    // No timeout: a first save opens the native Save dialog and waits for the user, however long they take. A view
    // that closes or crashes meanwhile settles the call with DISCONNECTED, so nothing waits forever on a dead view.
    return (await router.callClient(Target.activePrimary(userId), hostService, 'saveRequested', {})).handled;
  } catch (err) {
    if (isRpcError(err, 'NO_HANDLER')) return false;
    throw err;
  }
}

// `Target.window` asks only views connected as `userId` (anonymous views are skipped), which is why the desktop shell
// signs every app view in as 'local' (§5 Stage 3): a close guard in a view nobody can target would never be asked.
export async function canCloseWindow(router: Router, userId: string, windowId: string) {
  const results = await router.callClients(Target.window(userId, windowId), hostService, 'beforeClose', {}, { timeoutMs: 3_000 });
  if (results.length === 0) return { allow: false, reasons: ['Window views unavailable'] }; // fail CLOSED
  const reasons: string[] = [];
  for (const entry of results) {
    if (entry.ok) {
      for (const g of entry.value) if (!g.allow) reasons.push(g.reason ?? 'Unsaved changes');
    } else if (entry.error.code !== 'NO_HANDLER') { // NO_HANDLER = unguarded (no close guard, or not connected yet)
      reasons.push(`View ${entry.endpoint.viewId} unresponsive (${entry.error.code})`); // fail CLOSED
    }
  }
  return { allow: reasons.length === 0, reasons };
}
```

Apps define their own reverse calls the same way `hostService` does, under `clientCalls` (`mode: 'single'` asks one handler, `stack` walks handlers newest-first until one returns `{ handled: true }`, `all` collects every reply):

```ts
// packages/editor-contract/src/index.ts
import { defineService } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const editorService = defineService('editor', {
  version: 1,
  clientCalls: {
    exportRequested: { mode: 'single', input: z.object({ format: z.enum(['md', 'pdf']) }), output: z.object({ exported: z.boolean() }) },
  },
});
```

Register it like any service (`.register(createService(editorService, {}))`; there is nothing to implement server-side), let the view answer with `ipc.use(editorService).handle.exportRequested(...)`, and wire a custom menu item to `router.callClient(Target.activePrimary('local'), editorService, 'exportRequested', { format: 'pdf' })`, handling `NO_HANDLER` as `onMenuSave` does. The desktop shell owns the default application menu (on macOS the standard app, Edit and Window menus, on Windows File → Exit, plus File → Save wired to `shell.onMenuSave` on both). A packaged build has **no Reload** anywhere (no menu item, F5, CmdOrCtrl+R and the back/forward keys do nothing, and the context menu has no Reload, Back or Forward item, while Copy and Paste stay): a reload is not a window close, so it would skip `onCloseRequested` and every `beforeClose` guard and drop unsaved work; a `ui: { devUrl }` build keeps Reload for development. Menus are native objects on the UI thread, so you add items in `apps/desktop/src/main.ts`: pass `menu: (defaults) => [...defaults, { label: 'Export', submenu: [{ label: 'Export as PDF', accelerator: 'CmdOrCtrl+E', click: menuCommand('export-pdf') }] }]` to `runDesktopShell` (`menuCommand` from `@mrowr/desktop-common-ipc-webview/main`; Save keeps working because you extend the defaults), and handle the command in `backend.ts` with `shell.onMenuCommand((id) => …)`, where the router lives. `runDesktopShell({ onWindowCreated(win, view) { … } })` hands you each window's sweetview `NativeWindow` for anything else that needs it (except close handling: `win.onCloseRequest` throws there, because closes go through `shell.onCloseRequested`).

Each deployment (§5) hands `packages/core` its drivers through one `AppDeps` object. The core declares what it needs and imports nothing deployment-specific:

```ts
// packages/core/src/logger.ts
import type { IpcLogger } from '@mrowr/desktop-common-ipc';

/** Pino-style `(obj, msg)` logging; `console`, pino and the desktop shell's `shell.logger` all satisfy it. */
export type Logger = IpcLogger;
```

```ts
// packages/core/src/repos/todo-repo.ts
import type { TodoItem, TodoList } from '@my-app/todos-contract';

/** Every method enforces (tenantId, userId) itself, so the desktop and SaaS share one ACL. Mutations that emit
 *  `listChanged` return the list's next contiguous `rev` (useSyncedResource's revision contract, frontend guide §4). */
export interface TodoRepo {
  listLists(tenantId: string, userId: string, opts: { signal: AbortSignal }): Promise<TodoList[]>;
  createListAtomic(tenantId: string, userId: string, name: string, max: number):
    Promise<{ kind: 'ok'; list: TodoList } | { kind: 'limit_reached' }>;
  renameListAtomic(tenantId: string, userId: string, listId: string, name: string):
    Promise<{ kind: 'ok'; list: TodoList } | { kind: 'forbidden' } | { kind: 'conflict' }>;
  /** null when this user cannot see the list; `rev` is the revision of the last change the snapshot includes. */
  listItemsWithRev(tenantId: string, userId: string, listId: string, opts: { signal: AbortSignal }):
    Promise<{ rev: number; items: TodoItem[] } | null>;
  addItemAtomic(tenantId: string, userId: string, listId: string, text: string):
    Promise<{ kind: 'ok'; rev: number; item: TodoItem } | { kind: 'forbidden' }>;
  search(tenantId: string, userId: string, query: string, limit: number, opts: { signal: AbortSignal }): Promise<TodoItem[]>;
  canAccessList(tenantId: string, userId: string, listId: string): Promise<boolean>;
}
```

```ts
// packages/core/src/deps.ts
import type { RouterOptions } from '@mrowr/desktop-common-ipc';
import type { Logger } from './logger';
import type { TodoRepo } from './repos/todo-repo';
import type { TokenSource } from './services/assistant';
import type { StorageDriver } from './storage';

/** The account store behind `auth.signIn` / `auth.signOut` (§3). */
export interface AuthDriver {
  /** A session token for valid credentials, or null for a wrong email or password. */
  signIn(email: string, password: string): Promise<{ token: string } | null>;
  /** Ends the token's session: the session it ended, or null if the token was unknown or already ended. */
  signOut(token: string): Promise<{ userId: string; sessionId: string } | null>;
}

export interface AppDeps {
  authenticate: RouterOptions['authenticate']; // a principal object, Principal.anonymous(), or null (reject)
  authDriver: AuthDriver;
  todoRepo: TodoRepo;
  storage: StorageDriver;
  logger: Logger;
  llm: TokenSource;
}
```

Compose any combination of core services, host adapters, or dynamic plugins via `.register(...)` (duplicate service names throw immediately at startup):

```ts
// packages/core/src/router.ts
import { createRouter, RpcError } from '@mrowr/desktop-common-ipc';
import type { AppDeps } from './deps';
import { makeAssistantService } from './services/assistant';
import { makeAuthService } from './services/auth';
import { makeFilesService } from './services/files';
import { makeTodosService } from './services/todos';

export function buildAppRouter(deps: AppDeps) {
  return createRouter({
    authenticate: deps.authenticate, // returns a principal object, Principal.anonymous(), or null (reject)
    logger: deps.logger, // router warnings/errors (failed authenticate, stalled cancelled handlers); default: console
    onInternalError(err, meta, ctx) {
      const ref = crypto.randomUUID();
      deps.logger.error({ err, meta, ref, endpoint: ctx.endpoint }, 'Unhandled IPC error');
      return new RpcError('INTERNAL', `Internal error (ref: ${ref})`);
    },
    // Runs across calls, streams, and subscriptions
    serviceMiddleware: [
      async (meta, ctx, next) => {
        if (!ctx.auth.userId && meta.service !== 'auth') throw new RpcError('UNAUTHENTICATED', 'Sign in required.');
        return next();
      },
    ],
  })
    .register(makeAuthService(deps.authDriver))
    .register(makeTodosService(deps.todoRepo, deps.logger))
    .register(makeFilesService(deps.storage))
    .register(makeAssistantService(deps.todoRepo, deps.llm));
}
```

`@my-app/core` exports the router, the reverse-call helpers and the types its drivers implement from one entry point:

```ts
// packages/core/src/index.ts
export { buildAppRouter } from './router';
export { canCloseWindow, onMenuSave } from './reverse-calls';
export { makeAssistantService, type TokenSource } from './services/assistant';
export { makeAuthService } from './services/auth';
export { makeFilesService } from './services/files';
export { makeTodosService } from './services/todos';
export type { AppDeps, AuthDriver } from './deps';
export type { Logger } from './logger';
export type { TodoRepo } from './repos/todo-repo';
export type { FileReadStream, PickerCtx, StagedWrite, StorageDriver } from './storage';
```

---

## 5. Three Deployment Targets — Same Router, Zero Handler Changes

### Local File Storage (Stages 1 and 3)
The files service (§3) calls a `StorageDriver`. On the dev server and in the desktop shell, both backed by local files, one driver serves both: every call resolves the caller's `ResourceHandle` through the **one** grant registry (`resolve` checks the owner, so a handle from another user is simply not found), and `getResourceUrl` signs a URL on the isolated media origin with `MediaOrigin.signUrl`. The dev server passes a plain `createFileGrants()` and signs root URLs inside its workspace; the desktop shell passes `shell.dialogs` (its `FileGrants`, which also mints picked and dropped files) and signs grant URLs, which live as long as the grant:

```ts
// packages/local-storage/src/index.ts
import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { RpcError, type AuthInfo, type ResourceHandle } from '@mrowr/desktop-common-ipc';
import { mediaContentTypeForPath, type FileGrants, type GrantOwner, type SignUrlOptions } from '@mrowr/desktop-common-ipc/host';
import type { StorageDriver } from '@my-app/core';
import { openFileReader, openStagedFile, readTextFile } from './file-io'; // plain node:fs reads; temp file + rename writes

/** Native pickers (desktop only): `shell.dialogs` has exactly these. */
interface Pickers {
  pickFiles(opts: { accept?: readonly string[]; multiple: boolean; windowId: string }, owner: GrantOwner): Promise<{ cancelled: boolean; handles: ResourceHandle[] }>;
  pickSavePath(opts: { suggestedName?: string; windowId: string }, owner: GrantOwner): Promise<{ cancelled: boolean; handle?: ResourceHandle }>;
}

export function createLocalStorage(opts: {
  grants: Pick<FileGrants, 'mint' | 'resolve'>;                              // createFileGrants() (dev) or shell.dialogs (desktop)
  signUrl(handle: ResourceHandle, path: string, how: SignUrlOptions): string; // a MediaOrigin.signUrl call with a root or grant target
  uploadDir: string;                                                          // where createUploadHandle puts new files (created if missing)
  pickers?: Pickers;                                                          // shell.dialogs; omit on the dev server
}): StorageDriver {
  const { grants, signUrl, uploadDir, pickers } = opts;
  // Grants belong to a signed-in user, with or without a tenant (GrantOwner.tenantId may be null)
  const ownerOf = (auth: AuthInfo): GrantOwner => {
    if (auth.userId === null) throw new RpcError('UNAUTHENTICATED', 'Sign in required.');
    return { tenantId: auth.tenantId, userId: auth.userId };
  };
  // An unknown, evicted or another user's handle is NOT_FOUND
  const pathOf = (auth: AuthInfo, handle: ResourceHandle): string => {
    const path = grants.resolve(handle, ownerOf(auth));
    if (path === null) throw new RpcError('NOT_FOUND', 'File not found.');
    return path;
  };
  // Names from the client must be one bare path segment: never a path, '', '.', '..' or a NUL (`join(dir, '..')` would
  // point outside the folder), never a ':' (a Windows drive prefix or NTFS stream, `a:b`), and never a Windows reserved
  // device name (CON, PRN, AUX, NUL, COM1–COM9, LPT1–LPT9), with or without an extension (`nul.txt` is the device too),
  // and never ending in a dot or a space, which Windows silently strips (`foo.` would become `foo`, `CON ` the device)
  const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[. ].*)?$/i;
  const isBareName = (name: string): boolean =>
    name !== '' && name !== '.' && name !== '..' && basename(name) === name && !/[\0/\\:]/.test(name) &&
    !/[. ]$/.test(name) && !RESERVED_DEVICE.test(name);
  // Each user's uploads live in a folder named by a hash of the owner, so a docId can only ever name its owner's files
  const ownerDir = (owner: GrantOwner): string =>
    join(uploadDir, createHash('sha256').update(JSON.stringify([owner.tenantId, owner.userId])).digest('hex'));
  // mint returns one handle per path; checking it keeps this file clean under `noUncheckedIndexedAccess` too
  const mintOne = (path: string, owner: GrantOwner): ResourceHandle => {
    const [handle] = grants.mint([path], owner);
    if (handle === undefined) throw new RpcError('INTERNAL', 'No file handle was minted.');
    return handle;
  };
  return {
    pickFile: pickers && ((input, ctx) => pickers.pickFiles({ ...input, windowId: ctx.endpoint.windowId }, ownerOf(ctx.auth))),
    pickSaveFile: pickers && ((input, ctx) => pickers.pickSavePath({ ...input, windowId: ctx.endpoint.windowId }, ownerOf(ctx.auth))),
    async createUploadHandle(auth, filename) {
      const owner = ownerOf(auth);
      if (!isBareName(filename)) throw new RpcError('INVALID_INPUT', 'Invalid file name.');
      // One fresh folder per upload (creating `uploadDir` too on first use), so the file keeps its own name
      const id = crypto.randomUUID();
      const dir = join(ownerDir(owner), id);
      await mkdir(dir, { recursive: true });
      const handle = mintOne(join(dir, filename), owner);
      return { handle, docId: `${id}/${filename}` };
    },
    // After a restart the grant registry is empty: the docId alone finds the file again, inside the caller's own folder
    async openDocument(auth, docId) {
      const owner = ownerOf(auth);
      const parts = docId.split('/');
      if (parts.length !== 2 || !parts.every(isBareName)) throw new RpcError('NOT_FOUND', 'File not found.');
      const path = join(ownerDir(owner), ...parts);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new RpcError('NOT_FOUND', 'File not found.'); // never saved, or deleted since
      return mintOne(path, owner);
    },
    readText: async (auth, handle, o) => readTextFile(pathOf(auth, handle), o), // PAYLOAD_TOO_LARGE above maxBytes, before reading
    openReadStream: async (auth, handle, o) => openFileReader(pathOf(auth, handle), o),
    openStagedWrite: async (auth, handle) => openStagedFile(pathOf(auth, handle)),
    async issueIsolatedResourceUrl(auth, handle) {
      const path = pathOf(auth, handle);
      // Signing never touches the file, so check it is there: a deleted file fails here, not later as a media 404
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new RpcError('NOT_FOUND', 'File not found.');
      const contentType = mediaContentTypeForPath(path); // an allowlisted inline type, or null: serve it as a download
      return { url: signUrl(handle, path, contentType ? { contentType } : { download: { filename: basename(path) } }) };
    },
  };
}
```

### Stage 1: Localhost Dev (`apps/server/src/dev.ts` — Bun on `127.0.0.1`)
> **Development only.** Stage 1 signs every connection in as one fixed dev principal, keeps its media signing secret in a local file and serves no TLS. It binds loopback only; never expose it to a network or deploy it.

```ts
// apps/server/src/dev.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { createFileGrants } from '@mrowr/desktop-common-ipc/host';
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { startDevMediaServer } from '@mrowr/desktop-common-ipc-ws/dev';
import { buildAppRouter } from '@my-app/core';
import { createLocalStorage } from '@my-app/local-storage';

// A random signing secret per checkout, persisted so signed media URLs stay valid across `bun --watch` restarts
// (add `.dev-media-secret` to .gitignore; never ship a hard-coded secret).
const SECRET_FILE = '.dev-media-secret';
if (!existsSync(SECRET_FILE)) writeFileSync(SECRET_FILE, crypto.randomUUID(), { mode: 0o600 });
const WORKSPACE = './dev-workspace';
mkdirSync(WORKSPACE, { recursive: true }); // the media root must exist before it is registered

// Library dev helper: starts an isolated local media server on 127.0.0.1:3001 (returns a MediaOrigin signer handle).
// It answers only loopback `Host` headers (DNS-rebinding guard).
const mediaServer = startDevMediaServer(WORKSPACE, {
  hostname: '127.0.0.1',
  port: 3001,
  signingSecret: readFileSync(SECRET_FILE, 'utf8'),
  allowOrigins: ['http://localhost:5173'], // CORS for the Vite page (canvas, pdf.js, fetch + Range); omit if unused
});

// Origins are compared as exact strings: open the Vite page as http://localhost:5173 (not http://127.0.0.1:5173,
// which gets a 403), or list both here and in `allowedOrigins` below.

const router = buildAppRouter({
  authenticate: async () => ({ userId: 'dev', tenantId: 'local', roles: ['owner'] }),
  authDriver: createDevAuthDriver(),
  todoRepo: createSqliteTodoRepo('./dev.db'),
  storage: createLocalStorage({
    grants: createFileGrants(),
    uploadDir: WORKSPACE,
    // A root URL for the file's place in the registered 'workspace' root (1 h by default; VideoPlayer refreshes it)
    signUrl: (_handle, path, how) => mediaServer.signUrl({ root: 'workspace', path: relative(WORKSPACE, path).replaceAll('\\', '/') }, how),
  }),
  logger: console,
  llm: createModelClient(),
});

const wsHandler = createBunWsHandler(router, { allowedOrigins: ['http://localhost:5173'] });

Bun.serve({
  hostname: '127.0.0.1', // loopback only
  port: 3000,
  fetch: (req, server) => (new URL(req.url).pathname === '/_ipc' ? wsHandler.upgrade(req, server) : new Response('Not found', { status: 404 })),
  websocket: wsHandler.websocket,
});
```


### Stage 2: Hosted SaaS (`apps/server/src/prod.ts`)
Browsers can sign in with a token (`auth.signIn` + `authProvider`, frontend §6) or with an `HttpOnly` session cookie set by a plain HTTP route, after which the frontend calls `session.reauthenticate()` so the new WebSocket carries the cookie (the frontend guide's `signInWithCookie`, §6).

**Credential lifetime:** `authenticate()` runs once per connection (and again on every reconnect), so a connection keeps the principal it authenticated with until it closes. Two server-only principal fields cover the rest, and neither is ever sent to the client:
- **`expiresAt`** (epoch **milliseconds**): the router plainly closes the connection when the credential expires. The client reconnects, re-runs `authProvider()` and `authenticate()`, and keeps every subscription if it is still the same user; it lands signed out (`session.on.revoked`) if not. Use the **session's absolute expiry** (when the user must sign in again), not a short-lived access token's expiry, or every live connection is closed and re-authenticated every few minutes. A principal that is already expired when `authenticate()` returns it is welcomed as anonymous (with a logged warning, which also flags a value that looks like JWT seconds), so a stale credential never causes a reconnect loop.
- **`sessionId`**: `router.revokeSessions({ userId, sessionId }, reason)` closes just that session's connections (Socket.IO's `session:<id>` room), so signing out one browser leaves the user's other devices signed in. Omit `sessionId` to drop every session of the user (password change, account lock). Call it wherever a credential dies early: the logout route below, `auth.signOut` (§3) and admin/webhook revocations.

A third server-only field, **`claims`** (any JSON values), carries app-defined facts from the credential, such as a plan or scopes, which handlers and middleware read as `ctx.auth.claims` without querying the session store on every call.

> **Run one replica (v0.1).** The router keeps connections, subscriptions and revocations in memory, so `emit`, `emitTo`, `revokeSessions`, `revokeSubscriptions` and `callClient` reach only the connections on the replica that runs them. Deploy a single server replica, or sticky routing plus your own cross-replica fan-out of those calls; a multi-replica broker is deferred past v0.1.

> **Cap connections per client.** Each connection's memory is bounded by its concurrency caps, but the worst case is large: a client that sends crafted 1 MiB frames and then stops reading can pin **about 340 MiB** on one connection (requests waiting to run, answers it asked for but has not read, 16 MiB of events and 16 MiB of upload windows; wire §5), plus whatever your contracts let its decoded inputs and subscription topics grow to. Every connection that `authenticate()` admits gets the same caps, anonymous ones included, so a public server limits concurrent WebSocket connections per IP and per signed-in user at its reverse proxy or load balancer, sized against that bound, as for any WebSocket server. Keep inputs and topic strings small with `t.string({ maxChars })` and paged calls.

The page's **Content-Security-Policy** belongs to the server that serves it (the desktop shell sets its own, Stage 3). `frame-src` must list exactly your approved plugin origins (frontend guide §8: it is what keeps any other origin out of a plugin `<iframe>`), and media comes only from the isolated media origin. One helper serves Stage 2 and the LAN server below:

```ts
// apps/server/src/csp.ts
/** The page's CSP: scripts only from the page's own origin, media from the isolated media origin, and frames only
 *  from the media origin (inline PDFs) and exactly the approved plugin origins. Like the desktop shell's default CSP,
 *  it fits a stock Vite build: inline styles, data: images and fonts (small assets Vite inlines), blob: previews
 *  and module workers. */
export function pageCsp(opts: { mediaOrigin: string; pluginOrigins: readonly string[] }): string {
  const { mediaOrigin, pluginOrigins } = opts;
  return [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${mediaOrigin}`, "font-src 'self' data:", `media-src 'self' blob: ${mediaOrigin}`,
    `connect-src 'self' ${mediaOrigin}`, // 'self' also covers this origin's wss://…/_ipc
    `frame-src ${[mediaOrigin, ...pluginOrigins].join(' ')}`,
    "object-src 'none'", "worker-src 'self' blob:", "base-uri 'self'", "form-action 'self'",
  ].join('; ');
}

/** A copy of `res` with the CSP header set (headers of a fetched Response are immutable, so never mutate them). */
export async function withCsp(res: Response | Promise<Response>, csp: string): Promise<Response> {
  const r = await res;
  const headers = new Headers(r.headers);
  headers.set('Content-Security-Policy', csp);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
}
```

```ts
// apps/server/src/prod.ts
import { z } from 'zod';
import { Principal } from '@mrowr/desktop-common-ipc';
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { todosService } from '@my-app/todos-contract';
import { buildAppRouter } from '@my-app/core';
import { pageCsp, withCsp } from './csp';

const APP_ORIGIN = 'https://app.example.com';
const MEDIA_ORIGIN = 'https://media.example.com';
const CSP = pageCsp({ mediaOrigin: MEDIA_ORIGIN, pluginOrigins: ['https://plugins.example.com'] });
const authDriver = createProdAuthDriver();

const router = buildAppRouter({
  async authenticate(authCtx) {
    const s = await verifySession(authCtx.cookies, authCtx.helloAuth);
    return s
      ? { userId: s.userId, tenantId: s.orgId, roles: s.roles, sessionId: s.sessionId, expiresAt: s.expiresAt }
      : Principal.anonymous();
  },
  authDriver,
  todoRepo: createPostgresTodoRepo(process.env.DATABASE_URL!),
  storage: createS3Storage(process.env.S3_BUCKET!, MEDIA_ORIGIN), // isolated media origin
  logger: prodLogger,
  llm: createModelClient(),
});

const wsHandler = createBunWsHandler(router, {
  // For hybrid desktop+cloud apps, also allowlist the packaged desktop origins alongside token auth: one per OS, both
  // fixed by the appId, e.g. DESKTOP_ORIGINS=https://com.example.myapp.app.localhost,app://com.example.myapp
  allowedOrigins: [APP_ORIGIN, ...(process.env.DESKTOP_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)],
  logger: prodLogger, // rejected-Origin warnings; default: console
});

// POST /login → HttpOnly session cookie (then the frontend calls `session.reauthenticate()`)
const LoginBody = z.object({ email: z.string().max(320), password: z.string().max(1024) });
async function login(req: Request): Promise<Response> {
  if (req.headers.get('Origin') !== APP_ORIGIN) return new Response(null, { status: 403 }); // login CSRF guard
  // A malformed or non-JSON body is the client's mistake: 400, never an unhandled 500
  const body = LoginBody.safeParse(await req.json().catch(() => null));
  if (!body.success) return new Response(null, { status: 400 });
  const { email, password } = body.data;
  const s = await authDriver.createSession(email, password);
  if (!s) return new Response(null, { status: 401 });
  const cookie = `sid=${s.sessionId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${s.maxAgeSeconds}`;
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie } });
}

// POST /logout → end the session FIRST (so a reconnect still carrying the old cookie lands anonymous), then close
// that session's live connections: every tab of this browser reconnects anonymous on its own, so the frontend's
// `signOutWithCookie()` needs no `reauthenticate()`. The user's other devices keep their own sessions.
async function logout(req: Request): Promise<Response> {
  if (req.headers.get('Origin') !== APP_ORIGIN) return new Response(null, { status: 403 }); // logout CSRF guard
  const ended = await authDriver.endSession(req.headers.get('Cookie') ?? '');
  if (ended) await router.revokeSessions({ userId: ended.userId, sessionId: ended.sessionId }, 'Signed out');
  const cleared = 'sid=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
  return new Response(null, { status: 204, headers: { 'Set-Cookie': cleared } });
}

// Out-of-band revocations from webhooks/admin tools (v0.1 is single-replica; in-request ACL mutations also call `await ctx.revokeSubscriptions('listChanged', { listId }, { userId })` inline)
onSessionRevoked(({ userId, sessionId }, reason) => {
  void router
    .revokeSessions({ userId, sessionId }, reason)
    .catch((err) => prodLogger.error({ err, userId }, 'Session revocation failed'));
});
onListAccessRevoked((tenantId, userId, listId) => {
  void router
    .revokeSubscriptions({ tenantId, userId, service: todosService, signal: 'listChanged', topic: { listId } })
    .catch((err) => prodLogger.error({ err, tenantId, userId }, 'Subscription revocation failed'));
});

Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  fetch: (req, server) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/_ipc') return wsHandler.upgrade(req, server);
    if (pathname === '/login' && req.method === 'POST') return login(req);
    if (pathname === '/logout' && req.method === 'POST') return logout(req);
    return withCsp(serveStaticFrontend(req), CSP);
  },
  websocket: wsHandler.websocket,
});
```

### Local Network (LAN) Server (`apps/server/src/lan.ts`)
A household or office server that other devices on the network open in a browser is Stage 2 on a smaller scale, not Stage 1: real accounts with token sign-in (frontend guide §6), TLS (tokens must not cross the network in clear), an explicit `allowedOrigins`, and a media origin of its own on a second port (a different port is a different origin). `startDevMediaServer` binds loopback only, so a LAN server builds its `MediaRouter` with `createMediaRouter` and serves it itself:

```ts
// apps/server/src/lan.ts
import { mkdirSync } from 'node:fs';
import { relative } from 'node:path';
import { Principal } from '@mrowr/desktop-common-ipc';
import { createFileGrants, createMediaRouter } from '@mrowr/desktop-common-ipc/host';
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { buildAppRouter } from '@my-app/core';
import { createLocalStorage } from '@my-app/local-storage';
import { pageCsp, withCsp } from './csp';

const HOST = process.env.LAN_HOST ?? 'nas.local';   // the name the other devices use (it must match the TLS certificate)
const APP_ORIGIN = `https://${HOST}:8443`;
const MEDIA_ORIGIN = `https://${HOST}:8444`;        // isolated from the app: same host, another port
const CSP = pageCsp({ mediaOrigin: MEDIA_ORIGIN, pluginOrigins: [] });
const tls = { cert: Bun.file(process.env.TLS_CERT!), key: Bun.file(process.env.TLS_KEY!) };
const WORKSPACE = process.env.WORKSPACE ?? './workspace';
mkdirSync(WORKSPACE, { recursive: true }); // the media root must exist before it is registered

const media = createMediaRouter({
  origin: MEDIA_ORIGIN,
  signingSecret: process.env.MEDIA_SECRET!, // stable across restarts, so signed URLs survive them
  allowOrigins: [APP_ORIGIN],               // CORS for canvas, pdf.js and fetch + Range from the app
});
media.registerRoot('workspace', WORKSPACE);

const router = buildAppRouter({
  // Every LAN user is a real account; the whole LAN is one tenant. Never Stage 1's fixed dev principal.
  async authenticate(authCtx) {
    const s = await verifySession(authCtx.cookies, authCtx.helloAuth);
    return s
      ? { userId: s.userId, tenantId: 'local', roles: s.roles, sessionId: s.sessionId, expiresAt: s.expiresAt }
      : Principal.anonymous();
  },
  authDriver: createLocalAuthDriver(),
  todoRepo: createSqliteTodoRepo('./lan.db'),
  storage: createLocalStorage({
    grants: createFileGrants(),
    uploadDir: WORKSPACE,
    signUrl: (_handle, path, how) => media.signUrl({ root: 'workspace', path: relative(WORKSPACE, path).replaceAll('\\', '/') }, how),
  }),
  logger: console,
  llm: createModelClient(),
});

const wsHandler = createBunWsHandler(router, { allowedOrigins: [APP_ORIGIN] });

// All interfaces, so other devices can connect. Do not forward these ports to the internet.
Bun.serve({
  hostname: '0.0.0.0',
  port: 8443,
  tls,
  fetch: (req, server) =>
    new URL(req.url).pathname === '/_ipc' ? wsHandler.upgrade(req, server) : withCsp(serveStaticFrontend(req), CSP),
  websocket: wsHandler.websocket,
});
Bun.serve({ hostname: '0.0.0.0', port: 8444, tls, idleTimeout: 120, fetch: (req) => media.handle(req) }); // 120 s: a paused <video>
```

The frontend is unchanged: it connects through `fallbackUrl: '/_ipc'` and signs in with a token as in the frontend guide's `AuthGate`.

### Stage 3: Embedded Desktop Shell (`apps/desktop` — Zero TCP)
The desktop shell is our own stack: `sweetview-webview` (WebView2 on Windows, WKWebView on macOS) driven from Bun by `@n1h/sweetview`. Like every sweetview app it has **two entry files**. `src/main.ts` runs on the main thread, which owns the native windows and spends the app's whole life inside the OS event loop, so nothing asynchronous can run there: it only describes the shell. `src/backend.ts` runs in a Bun `Worker` and holds the router, the storage and every `await`, with all of Bun available (`createSqliteTodoRepo` can use `bun:sqlite` directly). Build both into one executable with `bun build --compile ./src/main.ts ./src/backend.ts` (the Worker is the second entrypoint; on Windows add `--windows-hide-console`, or a console window opens beside the app: `bun build --compile --windows-hide-console ./src/main.ts ./src/backend.ts`) and ship the built UI folder next to it: on Windows in the install folder beside the `.exe`, on macOS in the `.app`'s `Contents/Resources` (`makeMacApp({ …, resources: ['ui'] })` copies it there before signing; `Contents/MacOS` may hold only code, or `codesign` rejects the bundle), which is where a relative `ui.dir` resolves inside a bundle.

The app's lifetime follows each OS: on Windows closing the last window quits the app; on macOS the app keeps running with no window (the Dock icon or a deep link opens the main window again) until Cmd+Q or the app menu's Quit. Either way quitting first asks `shell.onCloseRequested` for every open window (no window closes while it asks, and Cancel on any confirm keeps every window open), then cancels any native picker or confirm still open, hides the windows and runs your `shell.onBeforeQuit` callbacks (also on log-out and shut-down, where no close check runs) within a 5 s budget (3 s when Windows logs off or shuts down, because Windows gives an app only about 5 s in all), and only then stops the Worker. Closing a window that has dialogs open (`openView` with `target: 'dialog'`) closes them too: `shell.onCloseRequested` is asked for each dialog first, then for the window, and Cancel on any confirm keeps them all open. **Call `shell.start()` within 15 s of the Worker starting** (do slow work such as a large migration after it, or in the background): in a packaged build, if `backend.ts` throws before `shell.start()`, or has not called it 15 s after the Worker started, the shell shows a "The app could not start." screen and ignores a later `start()`; with `ui: { devUrl }` there is no such deadline, so you can stop `backend.ts` at a debugger breakpoint before `shell.start()` (only a throw shows that screen). If the Worker dies later, the shell shows a "stopped unexpectedly" screen. Either way the app still quits normally (closing that window quits, on macOS too), so it never lingers as an invisible process.

**Native dialogs are one at a time, app-wide.** While a native picker, Save dialog or "Close anyway?" confirm is open (on macOS also a page's own `<input type="file">` sheet), every other window keeps working and receiving data, but another native dialog, a new window from `openView` and the close of another window wait until it is dismissed; closing the dialog's own window, or quitting, cancels it (a picker then resolves `{ cancelled: true }`). So never keep a native dialog open as a long-lived UI element, and expect `openView` or a picker call issued meanwhile to resolve only after the user has answered it.

`shell.mountIpc(router)` binds native in-process IPC into `shell.appOrigin` and automatically wires view reveal (a window is created hidden and shown on its page's first `ready`, or with an error screen after a 15 s boot timeout, a load failure or a crash of its web content process) and deep-link delivery. The packaged origins are fixed by `appId`, one per OS: `https://com.example.myapp.app.localhost` on Windows and `app://com.example.myapp` on macOS (media on `https://com.example.myapp.media.localhost` and `media://com.example.myapp`); list both wherever an origin is allowlisted (Stage 2's `DESKTOP_ORIGINS`, a plugin's `parentOrigins`). To reopen a file later (Open Recent, a path passed on the command line), keep its path on the host and mint a fresh handle for the view's user with `shell.dialogs.mint([path], { tenantId: 'local', userId: 'local' })`. The shell also locks the window down for you: the top frame never navigates away from `shell.appOrigin` (in-app navigations work), `window.open` opens `https:` links in the system browser and nothing else, and every web permission request is denied unless `main.ts` grants it with `permissions` (`'camera'`, `'microphone'`, `'geolocation'`, `'notifications'`, `'clipboard-read'`). Windows honours every kind; on macOS WKWebView can only be asked for `'camera'` and `'microphone'` (pass `usageDescriptions` to `makeMacApp` for them, or macOS stops the app when the page opens the camera), `'geolocation'` and `'notifications'` stay unavailable there, and a clipboard read shows WebKit's own Paste prompt each time. A `<video>`'s fullscreen button and clipboard writes (`navigator.clipboard.writeText` or `document.execCommand('copy')` from a click) need no grant. A non-media file's `getResourceUrl` is a download URL on the media origin, and `<a href={url} download>` saves it through the native Save dialog: the shell turns that navigation into a save. `uploadDir` (here `shell.paths.appData('uploads')`) does not need to exist: `createLocalStorage` creates it on the first upload. `shell.paths.appData(name)` itself creates the app's per-user folder before it returns the path, so a SQLite database there opens on the very first launch. A back or forward navigation (the mouse's back button, a cross-document `history.back()`) is denied in a packaged build too, so it cannot discard a document either. On Windows a packaged build also has none of WebView2's browser shortcuts: Ctrl+F (find), Ctrl+P (print), Ctrl+plus / Ctrl+minus (zoom) and F12 do nothing, so give the app its own menu items for any of them it needs (a `menuCommand` item with an `accelerator`, Stage 3's `main.ts`). A menu item's `click` and `onWindowCreated` run synchronously on the UI thread inside a native callback, so they must not `await` or start timers: `menuCommand(id)` forwards the click to `shell.onMenuCommand` in the Worker, where async work belongs.

```ts
// apps/desktop/src/main.ts
// The UI thread: native windows and the OS event loop. Nothing asynchronous runs here once the shell is up, so all
// app code lives in backend.ts.
import { runDesktopShell } from '@mrowr/desktop-common-ipc-webview/main';

await runDesktopShell({
  // Fixes the origins: shell.appOrigin is 'https://com.example.myapp.app.localhost' on Windows and
  // 'app://com.example.myapp' on macOS; media is served on '…media.localhost' / 'media://com.example.myapp'.
  appId: 'com.example.myapp',
  urlScheme: 'my-app',
  backend: './backend.ts', // the Worker below; resolved against this file, like sweetview's `worker` option
  // Packaged: the built UI, served from the app origin with SPA fallback and a default CSP that fits a stock Vite
  // build: scripts only from the app ('self', no inline script), inline styles and data:/blob: images, fonts and workers
  // allowed, media, fetch and frames from shell.mediaOrigin, and no other origin reachable. `csp` ADDS sources to the
  // defaults (connectSrc, frameSrc, imgSrc, mediaSrc, fontSrc, styleSrc, objectSrc; script-src stays 'self' apart from an
  // opt-in wasmUnsafeEval), here a hybrid cloud peer and a plugin origin. Dev: the Vite server on loopback,
  // shown at once so HMR works inside the shell; `shell.appOrigin` follows whichever is selected.
  ui: process.env.DEV_UI_URL
    ? { devUrl: process.env.DEV_UI_URL }
    : { dir: './ui', csp: { connectSrc: ['wss://api.example.com'], frameSrc: ['https://plugins.example.com'] } }, // dir: next to the .exe (macOS: Contents/Resources), never the working directory
  window: { title: 'My App', width: 1200, height: 800, minWidth: 640, minHeight: 480 }, // the main window
});
```

```ts
// apps/desktop/src/backend.ts
// The Bun Worker that main.ts starts: the router, storage and every await live here.
import { connectDesktopShell } from '@mrowr/desktop-common-ipc-webview/backend';
import { buildAppRouter, canCloseWindow, onMenuSave } from '@my-app/core';
import { createLocalStorage } from '@my-app/local-storage';

const shell = await connectDesktopShell();

const router = buildAppRouter({
  // Runs on top-level views (attached iframes inherit attenuated grants from their parent session). Every app view is
  // signed in as 'local' (never anonymous), so `canCloseWindow(router, 'local', …)` reaches every close guard.
  authenticate: async (authCtx) =>
    authCtx.origin === shell.appOrigin ? { userId: 'local', tenantId: 'local', roles: ['owner'] } : null,
  authDriver: createLocalAuthDriver(),
  todoRepo: createSqliteTodoRepo(shell.paths.appData('app.db')), // appData creates the app folder on first use
  // Picked, dropped and uploaded files share the shell's one FileGrants; mediaOrigin is served by the shell (zero TCP)
  storage: createLocalStorage({
    grants: shell.dialogs,
    pickers: shell.dialogs,
    uploadDir: shell.paths.appData('uploads'), // created by createLocalStorage on the first upload
    signUrl: (handle, _path, how) => shell.mediaOrigin.signUrl({ grant: handle }, how), // valid as long as the grant
  }),
  logger: shell.logger,
  llm: createModelClient(),
}).register(shell.createHostService());

shell.mountIpc(router); // native in-process binding into the main frame of shell.appOrigin (zero TCP)

// Wire native window close & menu Save directly to fail-closed reverse calls.
// On `{ allow: false, reasons }` the shell shows a native "Close anyway?" confirm listing `reasons`: Close anyway (the
// OS's Yes on Windows) closes the window, Cancel (No) keeps it open. A callback that throws or rejects counts as
// `{ allow: false }` (fail closed). Every way of closing asks (the close button, Alt+F4, Cmd+W, a page's
// window.close()), and quitting (Cmd+Q, File → Exit) asks every window in turn and closes none of them until all have
// agreed: Cancel on any confirm aborts the quit and keeps every window open. A second close click while a window's check or confirm is still open is ignored. A window whose page crashed
// shows the shell's error screen and has no connection, so `canCloseWindow` reports it NO_HANDLER and lets it close
// without a prompt. A packaged build cannot reload or go back (no Reload item, F5, CmdOrCtrl+R and the mouse's back
// button do nothing, and the context menu has no Reload, Back or Forward), so neither can discard a document behind
// this guard.
shell.onCloseRequested((windowId) => canCloseWindow(router, 'local', windowId));
shell.onMenuSave(() => onMenuSave(router, 'local').catch((err) => shell.logger.warn({ err }, 'Menu save failed')));
// Runs once after a quit was allowed (and on log-out or shut-down) before the Worker stops; 5 s budget (3 s on a
// Windows log-off or shut-down). Finish staged writes or flush a database here.
shell.onBeforeQuit(() => shell.logger.info({}, 'Quitting'));

shell.start(); // only now does the main window load the UI (no page connects before the router is mounted); within 15 s
// in a packaged build (a ui: { devUrl } build has no deadline, so a debugger may pause before this line)
```

On macOS, ship the app as a signed `.app` bundle: it is what registers `my-app://` links with LaunchServices, holds the camera and microphone usage descriptions macOS requires, and carries the built UI in `Contents/Resources`. Build it with `makeMacApp` from the shell's `/build` entry point, in a script that runs with Bun on the build machine after the UI build and the compile:

```ts
// apps/desktop/scripts/package-mac.ts
// Run from apps/desktop on macOS, after the Vite build has written ./ui and after
// `bun build --compile --target=bun-darwin-arm64 --outfile dist/my-app ./src/main.ts ./src/backend.ts`.
import { makeMacApp } from '@mrowr/desktop-common-ipc-webview/build';

const bundle = makeMacApp({
  name: 'My App', // dist/My App.app
  bundleId: 'com.example.myapp', // must equal runDesktopShell's appId in main.ts
  binary: 'dist/my-app',
  outDir: 'dist',
  urlSchemes: ['my-app'], // runDesktopShell's urlScheme: macOS delivers my-app:// links to this bundle
  resources: ['ui'], // copied to Contents/Resources/ui, where main.ts's relative `ui: { dir: './ui' }` resolves
  // One per kind main.ts lists in `permissions` ('camera', 'microphone'): macOS stops an app that opens the camera
  // without its description. Harmless while main.ts grants nothing.
  usageDescriptions: { camera: 'My App uses the camera for video notes.' },
  // minimumSystemVersion defaults to '12.0' (the shell's floor); `sign` defaults to an ad-hoc signature
});
console.log(`Built ${bundle}`);
```

---

## 6. Testing (`bun test` — Zero Sockets)

`createMemoryPair({ auth })` injects the test principal directly (bypassing `authenticate`, matching Rust's `MemoryPair::new(Principal)`). For reconnect, `reauthenticate()` and revocation tests, use `createMemoryPair({ origin, cookies })` (runs your real `authenticate()`) and pass the pair's factory, `createIpc({ transport: pair.connect })`:

```ts
// packages/core/test/isolation.test.ts
import { test, expect } from 'bun:test';
import { createIpc } from '@mrowr/desktop-common-ipc';
import { createMemoryPair } from '@mrowr/desktop-common-ipc/testing';
import { todosService } from '@my-app/todos-contract';
import { buildAppRouter } from '@my-app/core';
// Your in-memory fakes; the repo enforces the same (tenantId, userId) ACLs as production
import { createInMemoryTodoRepo, fakeAuthDriver, fakeLlm, fakeStorage, silentLogger } from './test-fixtures';

test('isolation: Alice Window 2 receives events; unauthorized Charlie & cross-tenant Bob do not', async () => {
  const router = buildAppRouter({
    authenticate: async () => null,
    authDriver: fakeAuthDriver,
    todoRepo: createInMemoryTodoRepo(),
    storage: fakeStorage,
    logger: silentLogger,
    llm: fakeLlm,
  });

  const alice1  = createMemoryPair({ auth: { userId: 'alice',   tenantId: 't1', roles: ['owner'] } });
  const alice2  = createMemoryPair({ auth: { userId: 'alice',   tenantId: 't1', roles: ['owner'] } });
  const charlie = createMemoryPair({ auth: { userId: 'charlie', tenantId: 't1', roles: ['guest'] } });
  const bob     = createMemoryPair({ auth: { userId: 'bob',     tenantId: 't2', roles: ['owner'] } });
  const pairs = [alice1, alice2, charlie, bob];
  for (const p of pairs) p.mountServer(router);

  try {
    const tA1  = createIpc({ transport: alice1.clientTransport }).use(todosService);
    const tA2  = createIpc({ transport: alice2.clientTransport }).use(todosService);
    const tCh  = createIpc({ transport: charlie.clientTransport }).use(todosService);
    const tBob = createIpc({ transport: bob.clientTransport }).use(todosService);

    const a2Lists: string[] = [];
    const chLists: string[] = [];
    await Promise.all([
      tA2.on.listAdded({}, ({ list }) => a2Lists.push(list.name)).ready,
      tCh.on.listAdded({}, ({ list }) => chLists.push(list.name)).ready,
    ]);

    const list = await tA1.createList({ name: 'Private' });
    // The handler's emit was enqueued before its reply; flush the subscribers' pairs so delivery has run
    await Promise.all(pairs.map((p) => p.flush()));
    expect(a2Lists).toEqual(['Private']);
    expect(chLists).toEqual([]);

    const a2Items: string[] = [];
    await tA2.on.listChanged({ listId: list.id }, (ev) => a2Items.push(ev.item.text)).ready;
    await expect(tCh.on.listChanged({ listId: list.id }, () => {}).ready).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(tBob.on.listChanged({ listId: list.id }, () => {}).ready).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await tA1.addItem({ listId: list.id, text: 'Secret' });
    await Promise.all(pairs.map((p) => p.flush()));
    expect(a2Items).toEqual(['Secret']);
  } finally {
    for (const p of pairs) p.close();
  }
});
```

---

## 7. Rules & Anti-Patterns

- **DO** keep service contracts independent (`defineService(name, { version: 1, ... })`) and compose routers via `.register(...)` — never couple unrelated features into one monolithic contract.
- **DO** keep contract packages on `zod` and `@mrowr/desktop-common-ipc` only (the frontend imports them), and `@my-app/core` free of WS and desktop-shell APIs; inject storage, databases and model clients through repository/driver factories, so each stage picks its own (`bun:sqlite` on the desktop and the LAN server, Postgres and S3 in SaaS) and tests run on fakes.
- **DO** bind localhost dev servers to `127.0.0.1` with default-deny `allowedOrigins`, and check `authCtx.origin === shell.appOrigin` on desktop.
- **DO** pass `ctx.signal` to every slow `await` in a handler (repository queries, `fetch`, model clients, file I/O) and stop when it aborts. A cancelled operation keeps its client's concurrency permit until the handler settles, so a handler that ignores the signal throttles that client; the router logs a `warn` naming `service.member` when a cancelled handler is still running 30 s later.
- **DO** read the caller with `ctx.auth.require()` in tenant-scoped handlers (`FORBIDDEN` for a user without a tenant) and with `ctx.auth.requireUser()` in tenantless (B2C) apps; both throw `UNAUTHENTICATED` only for a signed-out caller.
- **DO** cap concurrent WebSocket connections per IP and per user in front of a public server (§5 Stage 2), and keep the `docId` from `createUploadHandle`, never a `ResourceHandle`, to reopen a file after a restart.
- **DO** enforce atomic `(tenantId, userId)` ACLs in repos + `onSubscribe` (the whole subscribe, middleware included, must settle within 10 s of the server receiving it), keep `canAccess` capability-only, and fail closed on `beforeClose` (only `NO_HANDLER`, from a view with no close guard or no live connection, means unguarded).
- **DO** return `expiresAt` (epoch ms, the session's absolute expiry) from `authenticate()` for credentials that expire, and call `router.revokeSessions({ userId, sessionId })` wherever a credential dies early (logout, admin revocation), after invalidating it: a connection keeps the principal it authenticated with until it is closed.
- **DO** use binary streams (`readStream` / `writeStream`) for payloads exceeding the `1 MiB` RPC frame limit (fail larger `readText`-style calls with `PAYLOAD_TOO_LARGE` before reading), NDJSON over an `s2c` stream for one request's typed progress or tokens, and avoid tight unbounded `emit` loops exceeding the `16 MiB` slow-consumer disconnect budget.
- **DO** publish topics read by `useSyncedResource` with `ctx.emit` / `router.emit`, never `emitTo`.
- **DO** report a failed sign-in as a domain error (`INVALID_CREDENTIALS`), never `UNAUTHENTICATED`, which the client treats as "this connection is not signed in", and build domain errors with `ctx.error(code, message, details?)`, which the contract types (a wrong code or wrong `details` does not compile).
- **DO** run a single server replica in v0.1 (or sticky routing plus your own fan-out), and pass `{ tenantId }` (`null` for tenantless users) to every out-of-handler `router.emit`, `emitTo`, `callClient` and `callClients` on a server; only the desktop shell defaults it to `'local'`.
- **DO** wait for delivery in tests with `await pair.flush()` (on the subscriber's pair) before asserting on received signals.
- **DO NOT** open a TCP/WebSocket server inside `apps/desktop`, or put async work or app code in `apps/desktop/src/main.ts`: the UI thread lives inside the OS event loop, so the router and everything it awaits belong in `backend.ts` (the Worker).
- **DO NOT** serve user-controlled files via `getResourceUrl` from `shell.appOrigin` — isolate them onto a separate media origin with `nosniff`.
- **DO NOT** leak raw internal errors across the wire — sanitize in `onInternalError`.
