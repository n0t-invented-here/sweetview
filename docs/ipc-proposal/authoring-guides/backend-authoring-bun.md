# Backend Authoring Guide — Bun / TypeScript (`@mrowr/desktop-common-ipc`)

This guide covers authoring a TypeScript backend (**Bun** primary runtime; **Node.js** compatible) so the **exact same contract and service logic** deploy across:

1. **Localhost development** (`Bun.serve` + `@mrowr/desktop-common-ipc-ws` with default-deny origin checks)
2. **Hosted SaaS** (multi-tenant, multi-replica HTTPS/WSS + `ClusterBroker`)
3. **Embedded desktop shell** (mounted directly in-process via the host shell — **zero TCP**)
4. **In-memory tests** (`bun test` — real router + real client, zero sockets)

> **Runtime Portability Note:** Keep `@my-app/core` on standard Web APIs (`crypto.subtle`, `TextEncoder`, `AbortSignal`) rather than Bun-only APIs (`Bun.CryptoHasher`, `Bun.file`) so the core runs identically under Bun, Node.js, and embedded JS runtimes. For embedded **mobile (iOS/Android)** backends where Bun is not natively embeddable, use the [Rust Backend Authoring Guide](./backend-authoring-rust.md) (or a mobile-embeddable runtime implementing the [Protocol & Contract IR Spec](./protocol-and-ir-spec.md)).

---

## 1. Monorepo Layout & Packages

Because frontend and backend share TypeScript, they import `@my-app/contract` directly — zero codegen required, with automatic compilation to the same portable Contract IR ([Protocol Spec §7](./protocol-and-ir-spec.md#7-portable-contract-ir-cross-language-interchange)):

```text
packages/
  contract/        # @my-app/contract — portable schemas, services, errors (zero runtime I/O)
  core/            # @my-app/core — pure domain services & router (no WS, no desktop shell)
apps/
  web/             # Vite frontend (imports @my-app/contract)
  server/          # Bun HTTP/WS entrypoint for localhost & SaaS (@mrowr/desktop-common-ipc-ws)
  desktop/         # Desktop shell entrypoint (mounts @my-app/core in-process; zero TCP)
```

```bash
# packages/contract & packages/core
bun add @mrowr/desktop-common-ipc zod

# apps/server ONLY (localhost & SaaS WebSocket host + optional Redis cluster broker)
bun add @mrowr/desktop-common-ipc-ws @mrowr/desktop-common-ipc-redis
```

> **Never install or import `@mrowr/desktop-common-ipc-webview`** in `@my-app/contract` or `@my-app/core`.

---

## 2. Defining Portable Contracts (`packages/contract`)

Contracts use the **portable schema subset** (Standard Schema / Zod primitives plus `t.bytes()`, `t.int53()`, `t.int64()`, `t.trimmedString({ minChars, maxChars })`) so validation semantics match Rust, Python, and C++ 100% (no arbitrary JS `.transform()` functions, explicit `optional` [absent] vs `nullable` [`null`], explicit `optional: true` on optional capabilities):

```ts
// packages/contract/src/todos.ts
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

export const ItemEvent = z.object({
  rev: t.int53({ min: 1 }),
  item: TodoItem,
});

export const todosService = defineService({
  errors: {
    LIST_LIMIT_REACHED: z.object({ max: t.int53({ min: 1 }) }),
  },

  calls: {
    listLists: {
      output: z.array(TodoList),
    },
    createList: {
      idempotent: true, // supports idempotencyKey replay safety
      input: z.object({
        name: t.trimmedString({ minChars: 1, maxChars: 120 }),
        idempotencyKey: z.string().optional(),
      }),
      output: TodoList,
    },
    renameList: {
      input: z.object({
        listId: z.string(),
        name: t.trimmedString({ minChars: 1, maxChars: 120 }),
      }),
      output: TodoList,
    },
    listItems: {
      input: z.object({ listId: z.string() }),
      output: z.object({ rev: t.int53({ min: 0 }), items: z.array(TodoItem) }),
    },
    search: {
      input: z.object({
        query: z.string(),
        limit: t.int53({ min: 1, max: 200, default: 50 }),
      }),
      output: z.array(TodoItem),
    },
  },

  // Parameterized, server-authorized signals with declared slow-consumer policy
  signals: {
    listAdded: {
      topic: z.object({}),
      payload: z.object({ rev: t.int53({ min: 1 }), list: TodoList }),
      slowConsumer: 'disconnect_slow',
    },
    itemAdded: {
      topic: z.object({ listId: z.string() }),
      payload: ItemEvent,
      slowConsumer: 'disconnect_slow',
    },
    itemToggled: {
      topic: z.object({ listId: z.string() }),
      payload: ItemEvent,
      slowConsumer: 'coalesce',
    },
  },
});
```

### Handle-Based Files, Streams & Host Reverse Calls
Files operate strictly on **server-issued `ResourceHandle` tokens** (zero ambient filesystem paths):

```ts
// packages/contract/src/files.ts
import { defineService, t } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const ResourceHandle = z.string().brand<'ResourceHandle'>();
export type ResourceHandle = z.infer<typeof ResourceHandle>;

export const filesService = defineService({
  calls: {
    pickFile: {
      optional: true, // explicitly optional; required methods are compile-time exhaustive!
      input: z.object({
        accept: z.array(z.string()).optional(),
        multiple: z.boolean().default(false),
      }),
      output: z.object({ cancelled: z.boolean(), handles: z.array(ResourceHandle) }),
    },
    readText: {
      input: z.object({ handle: ResourceHandle }),
      output: z.object({ text: z.string() }),
    },
    getResourceUrl: {
      input: z.object({ handle: ResourceHandle }),
      output: z.object({ url: z.string(), expiresAt: t.int53().optional() }),
    },
  },

  streams: {
    readStream: {
      direction: 'server-to-client',
      input: z.object({ handle: ResourceHandle }),
      chunk: t.bytes(), // CBOR major type 2 byte string (Uint8Array)
    },
    writeStream: {
      direction: 'client-to-server',
      input: z.object({ handle: ResourceHandle, contentType: z.string().optional() }),
      chunk: t.bytes(),
      output: z.object({ bytesWritten: t.int53({ min: 0 }), sha256: z.string() }),
    },
  },
});

// packages/contract/src/host.ts (named `host`, distinct from desktop runtime variable `shell`)
export const hostService = defineService({
  calls: {
    openView: {
      optional: true,
      input: z.object({
        route: z.string(),
        target: z.enum(['tab', 'window', 'dialog']),
        params: z.record(z.unknown()).optional(),
      }),
      output: z.object({ viewId: z.string() }),
    },
    closeView: {
      optional: true,
      input: z.object({ viewId: z.string().optional(), result: z.unknown().optional() }),
    },
  },

  signals: {
    viewClosed: {
      topic: z.object({ viewId: z.string() }),
      payload: z.object({ viewId: z.string(), result: z.unknown().optional() }),
      slowConsumer: 'disconnect_slow',
    },
    filesDropped: {
      topic: z.object({}),
      payload: z.object({ handles: z.array(ResourceHandle), x: z.number(), y: z.number() }),
      slowConsumer: 'drop_oldest',
    },
  },

  // Host/Server -> Client reverse RPCs with explicit multi-handler composition mode
  clientCalls: {
    saveRequested: {
      mode: 'stack', // LIFO chain; stops at first { handled: true }
      output: z.object({ handled: z.boolean() }),
    },
    beforeClose: {
      mode: 'all', // runs every mounted guard; any allow:false vetoes
      output: z.object({ allow: z.boolean(), reason: z.string().optional() }),
    },
    backRequested: {
      mode: 'stack', // mobile Android back / shell back navigation
      output: z.object({ handled: z.boolean() }),
    },
  },
});
```

*(Full-duplex streams declare `direction: 'duplex'` with `input`, `clientChunk`, and `serverChunk` — e.g. for PTY/LSP/interactive sessions.)*

Combine services into one versioned contract (service names are defined once in `services`, eliminating duplicate declarations):

```ts
// packages/contract/src/index.ts
import { defineContract } from '@mrowr/desktop-common-ipc';
import { todosService } from './todos';
import { filesService } from './files';
import { hostService } from './host';

export const appContract = defineContract({
  version: '1.0',
  services: {
    todos: todosService,
    files: filesService,
    host: hostService,
  },
});

export type AppContract = typeof appContract;
export * from './todos';
export * from './files';
export * from './host';
```

---

## 3. Implementing Pure Domain Services (`packages/core`)

Required methods are compile-time exhaustive; only methods declared `optional: true` in the contract may be omitted. Every handler is transaction-safe and transport-blind:

```ts
// packages/core/src/services/todos.ts
import { createService, RpcError } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/contract';
import type { TodoRepo } from '../repos/todo-repo';

export function makeTodosService(repo: TodoRepo) {
  return createService(todosService, {
    // Per-topic subscription authorization (prevents intra-tenant data leaks!)
    onSubscribe: {
      async listAdded(_topic, ctx) {
        return ctx.auth.userId !== null;
      },
      async itemAdded({ listId }, ctx) {
        return repo.canAccessList(ctx.auth.tenantId!, ctx.auth.userId!, listId);
      },
      async itemToggled({ listId }, ctx) {
        return repo.canAccessList(ctx.auth.tenantId!, ctx.auth.userId!, listId);
      },
    },

    calls: {
      async listLists(_input, ctx) {
        return repo.listLists(ctx.auth.tenantId!, { signal: ctx.signal });
      },

      async createList({ name, idempotencyKey }, ctx) {
        // Atomic transaction: handles limit check + idempotencyKey deduplication without TOCTOU races
        const result = await repo.createListAtomic({
          tenantId: ctx.auth.tenantId!,
          name,
          maxLists: 100,
          idempotencyKey,
        });

        if (result.kind === 'limit_reached') {
          throw new RpcError('LIST_LIMIT_REACHED', 'Maximum of 100 lists per workspace.', {
            retryable: false,
            details: { max: 100 },
          });
        }

        // Emit ONLY AFTER commit succeeded; scoped to ctx.auth.tenantId and authorized by onSubscribe
        if (result.created) {
          await ctx.emit('listAdded', {}, { rev: result.rev, list: result.list });
        }
        return result.list;
      },

      async renameList({ listId, name }, ctx) {
        const res = await repo.renameListAtomic(ctx.auth.tenantId!, listId, name);
        if (res.kind === 'conflict') {
          throw new RpcError('CONFLICT', `List "${name}" already exists.`);
        }
        return res.list;
      },

      async listItems({ listId }, ctx) {
        return repo.listItemsWithRev(ctx.auth.tenantId!, listId, { signal: ctx.signal });
      },

      async search({ query, limit }, ctx) {
        return repo.search(ctx.auth.tenantId!, query, limit, { signal: ctx.signal });
      },
    },
  });
}
```

### Safe Streams (Abortable I/O, Explicit Commit, Portable Crypto & Capability Filter)
```ts
// packages/core/src/services/files.ts
import { createService, abortable, RpcError } from '@mrowr/desktop-common-ipc';
import { filesService } from '@my-app/contract';
import type { StorageDriver } from '../storage';

export function makeFilesService(storage: StorageDriver) {
  return createService(filesService, {
    // Unified per-session capability filter (evaluated at Welcome & SessionUpdate)
    canAccess(member, session) {
      if (member === 'pickFile') return Boolean(storage.pickFile) && session.endpoint.frameId === 'main';
      return session.auth.userId !== null;
    },

    calls: {
      pickFile: storage.pickFile ? (input, ctx) => storage.pickFile!(input, ctx) : undefined,

      async readText({ handle }, ctx) {
        return { text: await storage.readText(ctx.auth, handle, { signal: ctx.signal }) };
      },

      async getResourceUrl({ handle }, ctx) {
        return storage.issueResourceUrl(ctx.auth, handle);
      },
    },

    streams: {
      async *readStream({ handle }, ctx) {
        const reader = await storage.openReadStream(ctx.auth, handle, { signal: ctx.signal });
        try {
          // `abortable()` wakes immediately when `ctx.signal` fires, even if parked on I/O
          for await (const chunk of abortable(reader, ctx.signal)) {
            yield chunk; // paused automatically when client Credit bytes reach 0
          }
        } finally {
          await reader.close();
        }
      },

      async writeStream({ handle, contentType }, chunks, ctx) {
        // Protocol guarantees: `chunks` finishes cleanly ONLY on explicit `StreamEnd { ok: true }`.
        // Disconnect, client abort, or stream error throws RpcError('CANCELLED' | 'DISCONNECTED')
        // so `commit()` NEVER runs on a truncated transfer!
        // The storage driver streams chunks directly to disk/S3 with an incremental digest —
        // O(chunk) memory and zero Bun-only runtime calls inside `@my-app/core`.
        const writer = await storage.openStagedWrite(ctx.auth, handle, contentType);
        let bytesWritten = 0;

        try {
          for await (const chunk of chunks) {
            await writer.write(chunk);
            bytesWritten += chunk.byteLength;
          }
          const { sha256 } = await writer.commit();
          return { bytesWritten, sha256 };
        } catch (err) {
          await writer.abort();
          throw err;
        }
      },
    },
  });
}
```

---

## 4. `Ctx`, Principal-Scoped Targeting & Fail-Closed Reverse Calls

Every handler receives `(input, ctx)` with:
- `ctx.endpoint` (`EndpointId` + `isActive`)
- `ctx.auth` (`Principal { userId: string | null, tenantId: string | null, roles: string[] }`)
- `ctx.signal` (`AbortSignal` with `ctx.signal.reason`: `'user' | 'timeout' | 'disconnect' | 'teardown'`)
- `ctx.emit(signal, topic, payload)` (async, scoped to `ctx.auth.tenantId` and filtered by `onSubscribe`; returns `Promise<void>`)
- `ctx.emitTo(target, signal, topic, payload)` (automatically intersected with `ctx.auth`)
- `ctx.callClient(singleTarget, service, call, input, opts)` & `ctx.callClients(multiTarget, service, call, input, opts)`

### Fail-Closed Window Close & Active-View Save (Out-of-Band `router.*`)
All view-level `Target` constructors require a `userId` (`'local'` on desktop, `session.userId` on SaaS — never an entire org):

```ts
import { isRpcError, Target } from '@mrowr/desktop-common-ipc';

// Menu bar "File -> Save": query ONLY the active primary view of this user
export async function onMenuSave(router: AppRouter, userId: string): Promise<boolean> {
  try {
    const reply = await router.callClient(
      Target.activePrimary(userId),
      'host',
      'saveRequested',
      undefined,
      { timeoutMs: 2_000 },
    );
    return reply.handled;
  } catch (err) {
    if (isRpcError(err, 'NOT_FOUND')) return false; // no view registered a Save handler
    throw err; // do NOT silently double-save on TIMEOUT/DISCONNECTED!
  }
}

// Closing an OS window with N native tabs: scatter-gather + FAIL CLOSED on hung/dirty tabs
export async function canCloseWindow(router: AppRouter, userId: string, windowId: string): Promise<{ allow: boolean; reasons: string[] }> {
  const results = await router.callClients(
    Target.window(userId, windowId),
    'host',
    'beforeClose',
    undefined,
    { timeoutMs: 3_000 },
  );

  const reasons: string[] = [];
  for (const entry of results) {
    if (entry.ok) {
      if (!entry.value.allow) reasons.push(entry.value.reason ?? 'Unsaved changes');
    } else if (entry.error.code !== 'NOT_FOUND') {
      // TIMEOUT / DISCONNECTED / INTERNAL -> fail CLOSED so hung dirty tabs don't silently lose work
      reasons.push(`View ${entry.endpoint.viewId} did not respond (${entry.error.code})`);
    }
  }
  return { allow: reasons.length === 0, reasons };
}

// Out-of-band signal emit (e.g. filesystem watcher, webhook, background job)
export async function notifyExternalFileDrop(
  router: AppRouter,
  userId: string,
  viewId: string,
  handles: ResourceHandle[],
  coords: { x: number; y: number },
) {
  await router.emitTo(Target.view(userId, viewId), 'host', 'filesDropped', {}, { handles, ...coords });
}
```

---

## 5. Composing the Router (`packages/core/src/router.ts`)

App middleware runs **only** on application services (never blocking reserved `lifecycle` / `capabilities` / `session` bridges) and receives `OperationMeta`:

```ts
// packages/core/src/router.ts
import { createRouter, RpcError } from '@mrowr/desktop-common-ipc';
import { appContract } from '@my-app/contract';
import { makeTodosService } from './services/todos';
import { makeFilesService } from './services/files';

export function buildAppRouter(deps: AppDeps) {
  return createRouter(appContract, {
    services: {
      todos: makeTodosService(deps.todoRepo),
      files: makeFilesService(deps.storage),
      host: deps.hostService,
    },

    // Pluggable ClusterBroker (in-process default; Redis/NATS in multi-replica SaaS for
    // BOTH signal fanout and cross-replica reverse calls)
    clusterBroker: deps.clusterBroker,

    lifecycle: {
      onReady: (ctx) => deps.onViewReady?.(ctx.endpoint),
      onBootFatal: (err, ctx) => deps.onViewBootFatal?.(ctx.endpoint, err),
      onError: (err, ctx) => deps.logger.error({ err, endpoint: ctx.endpoint }, 'Client error'),
    },

    // Sanitize unexpected internal errors before sending across the wire
    onInternalError(err, meta, ctx) {
      const traceId = crypto.randomUUID();
      deps.logger.error({ err, meta, traceId, endpoint: ctx.endpoint }, 'Unhandled IPC error');
      return new RpcError('INTERNAL', `Internal error (ref: ${traceId})`);
    },

    // Runs on service calls, streams, and subscriptions — NOT on reserved lifecycle/session bridges
    serviceMiddleware: [
      async (meta, ctx, next) => {
        if (!ctx.auth.userId && meta.service !== 'auth') {
          throw new RpcError('UNAUTHENTICATED', 'Sign in required.');
        }
        return next();
      },
      ...(deps.rateLimiter ? [deps.rateLimiter] : []),
    ],
  });
}
```

---

## 6. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Development (`apps/server/src/dev.ts` — Bun, Default-Deny Origin)
```ts
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { buildAppRouter } from '@my-app/core';

const router = buildAppRouter({
  todoRepo: createSqliteTodoRepo('./dev.db'),
  storage: createScopedLocalStorage('./dev-workspace'),
  logger: console,
});

const wsHandler = createBunWsHandler(router, {
  // Default-deny CSWSH protection even in local dev (matches Vite proxy origin)
  allowedOrigins: ['http://localhost:5173'],
  authenticate: async () => ({ userId: 'dev', tenantId: 'local', roles: ['owner'] }),
});

Bun.serve({
  port: 3000,
  fetch(req, server) {
    if (new URL(req.url).pathname === '/_ipc') return wsHandler.upgrade(req, server);
    return new Response('Not found', { status: 404 });
  },
  websocket: wsHandler.websocket,
});
```

*(Node.js compatibility: swap `createBunWsHandler` for `mountNodeWsServer(router, { wss, allowedOrigins, authenticate })` from `@mrowr/desktop-common-ipc-ws/node`.)*

### Stage 2: Hosted SaaS (`apps/server/src/prod.ts` — Multi-Tenant, Multi-Replica)
```ts
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { createRedisClusterBroker } from '@mrowr/desktop-common-ipc-redis';
import { buildAppRouter } from '@my-app/core';

const router = buildAppRouter({
  todoRepo: createPostgresTodoRepo(process.env.DATABASE_URL!),
  storage: createS3Storage(process.env.S3_BUCKET!),
  clusterBroker: createRedisClusterBroker(process.env.REDIS_URL!),
  rateLimiter: createTokenBucketMiddleware({ rpm: 600 }),
  logger: prodLogger,
});

const wsHandler = createBunWsHandler(router, {
  allowedOrigins: ['https://app.example.com'],
  // Runs during Hello/Welcome (upgrade succeeds so browser receives typed anonymous session!)
  async authenticate(authCtx) {
    const session = await verifySession(authCtx.cookies, authCtx.helloAuth);
    if (!session) {
      return { userId: null, tenantId: null, roles: [] };
    }
    return {
      userId: session.userId,
      tenantId: session.orgId,
      roles: session.roles,
    };
  },
});

// When a user logs out or loses org access elsewhere, revoke live sockets across all replicas
onSessionRevoked((userId, reason) => router.revokeSessions({ userId }, reason));
```

### Stage 3: Embedded Desktop Shell (`apps/desktop/src/main.ts` — Zero TCP)
The desktop framework mounts `router` on its native in-process binding (`shell.mountIpc`). No WebSocket server is imported or bound to any TCP port:

```ts
import { createDesktopShell } from '@some-shell/runtime';
import { Target } from '@mrowr/desktop-common-ipc';
import { buildAppRouter } from '@my-app/core';

const shell = createDesktopShell({
  appId: 'com.example.myapp',
  appOrigin: 'app://main', // standard secure origin with SPA path routing
  urlScheme: 'my-app',     // registers my-app:// deep links + single-instance handoff
});

const router = buildAppRouter({
  todoRepo: createSqliteTodoRepo(shell.paths.appData('app.db')),
  storage: createLocalStorageWithNativePickers(shell.dialogs),
  hostService: createDesktopHostService(shell),
  onViewReady: (ep) => shell.markViewReady(ep.viewId, ep.docId),
  onViewBootFatal: (ep, err) => shell.showBootFatalScreen(ep.viewId, err),
  logger: shell.logger,
});

// Shell injects native transport ONLY into main frame of `app://main` (zero TCP).
// Handlers run off the native GUI thread so opening modal dialogs never deadlocks.
shell.mountIpc(router, {
  authenticate(endpoint) {
    if (endpoint.origin !== 'app://main') return null;
    return { userId: 'local', tenantId: 'local', roles: ['owner'] };
  },
});

// Cold & warm deep links go through one ordered, acknowledged per-view queue
shell.onDeepLink((rawLink) => {
  const route = shell.normalizeDeepLink(rawLink);
  const targetViewId = shell.resolveOrCreatePrimaryView(); // spawns window if macOS has 0 open!
  router.enqueueDeepLink(Target.view('local', targetViewId), route);
});

shell.start();
```

---

## 7. Testing Backend Services (`bun test`)

### Non-Vacuous In-Memory Isolation Test (SubscribeAck + Positive Control)
```ts
import { describe, test, expect } from 'bun:test';
import { createIpc } from '@mrowr/desktop-common-ipc';
import { createMemoryPair } from '@mrowr/desktop-common-ipc/testing';
import { appContract } from '@my-app/contract';
import { buildAppRouter } from '@my-app/core';

test('tenant isolation: Alice Window 2 receives signal; Bob does not', async () => {
  const router = buildAppRouter({ todoRepo: createInMemoryTodoRepo(), storage: fakeStorage, logger: silentLogger });

  const alice1 = createMemoryPair({ auth: { userId: 'a', tenantId: 't1', roles: ['owner'] } });
  const alice2 = createMemoryPair({ auth: { userId: 'a', tenantId: 't1', roles: ['owner'] } });
  const bob = createMemoryPair({ auth: { userId: 'b', tenantId: 't2', roles: ['owner'] } });
  alice1.mountServer(router);
  alice2.mountServer(router);
  bob.mountServer(router);

  const cAlice1 = createIpc(appContract, { transport: alice1.clientTransport });
  const cAlice2 = createIpc(appContract, { transport: alice2.clientTransport });
  const cBob = createIpc(appContract, { transport: bob.clientTransport });

  const alice2Seen: string[] = [];
  const bobSeen: string[] = [];
  const subA2 = cAlice2.todos.on.listAdded({}, ({ list }) => alice2Seen.push(list.name));
  const subBob = cBob.todos.on.listAdded({}, ({ list }) => bobSeen.push(list.name));
  await Promise.all([subA2.ready, subBob.ready]); // deterministic SubscribeAck barrier

  await cAlice1.todos.createList({ name: 'Private' });
  await router.flushSignals(); // deterministic broker flush barrier

  expect(alice2Seen).toEqual(['Private']); // positive control proves delivery worked
  expect(bobSeen).toEqual([]);             // negative assertion proves tenant isolation
});
```

### WebSocket Protocol & E2E Tests
Start `apps/server` on `port: 0`, connect via `@mrowr/desktop-common-ipc-ws` (or Playwright), await `router.waitForReady({ viewKind: 'window' })`, and test binary uploads, mid-stream disconnects (verifying staged file is aborted, never committed), auth revocation, and origin rejection.

---

## 8. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** keep `@my-app/contract` and `@my-app/core` free of WebSocket, HTTP, desktop-shell, and Bun-only runtime APIs (`Bun.CryptoHasher`, `Bun.file`).
- **DO** mark optional methods `optional: true` in the contract and implement `canAccess(member, session)` for per-session capability filtering.
- **DO** authorize every parameterized signal in `onSubscribe`, emit signals only after atomic DB commits, and enforce `allowedOrigins` even in localhost dev.
- **DO** fail closed on `beforeClose` timeouts/disconnects and use `callClients` for multi-endpoint targets (`Target.window`).
- **DO** pass `ctx.signal` / `abortable()` into stream readers and abort staged writes on any non-clean stream exit.
- **DO NOT** open a TCP/WebSocket server inside `apps/desktop`.
- **DO NOT** accept raw client filesystem paths in `files.*` — issue scoped `ResourceHandle`s.
- **DO NOT** ignore `endpoint.origin` in `authenticate`, or let app middleware block reserved `lifecycle`/`session` bridges.
- **DO NOT** leak raw internal exception strings across the wire — sanitize via `onInternalError`.
