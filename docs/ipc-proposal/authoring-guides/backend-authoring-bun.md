# Backend Authoring Guide — Bun / TypeScript (`@mrowr/desktop-common-ipc`)

This guide covers authoring a TypeScript backend (**Bun** primary runtime; **Node.js** compatible) so the **exact same contract and service logic** deploy across:

1. **Localhost development** (`Bun.serve` on `127.0.0.1` + `@mrowr/desktop-common-ipc-ws` with default-deny origin checks)
2. **Hosted SaaS** (multi-tenant, multi-replica HTTPS/WSS + `ClusterBroker`)
3. **Embedded desktop shell** (mounted directly in-process via the host shell — **zero TCP**)
4. **In-memory tests** (`bun test` — real router + real client over CBOR frames, zero sockets)

> **Runtime Portability Note:** Keep `@my-app/core` on standard Web APIs (`crypto.subtle`, `TextEncoder`, `AbortSignal`) rather than Bun-only APIs (`Bun.CryptoHasher`, `Bun.file`) so the core runs identically under Bun, Node.js, and embedded JS runtimes. For embedded **mobile (iOS/Android)** backends where Bun is not natively embeddable, use the [Rust Backend Authoring Guide](./backend-authoring-rust.md) (or a mobile-embeddable runtime implementing the [Protocol & Contract IR Spec](./protocol-and-ir-spec.md)).

---

## 1. Monorepo Layout & Packages

Because frontend and backend share TypeScript, they import `@my-app/contract` directly — zero codegen required, with automatic compilation to the same portable Contract IR ([Protocol Spec §7](./protocol-and-ir-spec.md#7-portable-contract-ir-contractirjson)):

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

Contracts use the **portable schema subset** (Zod 4 / Standard Schema primitives plus `t.bytes()`, `t.int53()`, `t.int64()`, `t.uint64()`, `t.dynamic()`, `t.trimmedString({ minChars, maxChars })`). `defineService` compiles all request objects as **strict/closed** in the Contract IR, enforces string `.min()`/`.max()` as **Unicode scalar counts** (matching Rust `min_chars`/`max_chars`), and **throws at contract-definition time** if non-portable Zod constructs (`.refine()`, `.transform()`, `z.date()`) are used, guaranteeing 100% validation parity with Rust, Python, and C++:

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

// Single ordered change feed per list (eliminates cross-topic revision races)
export const ListChangeEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('added'), rev: t.int53({ min: 1 }), item: TodoItem }),
  z.object({ kind: z.literal('toggled'), rev: t.int53({ min: 1 }), item: TodoItem }),
  z.object({ kind: z.literal('removed'), rev: t.int53({ min: 1 }), item: TodoItem }),
]);
export type ListChangeEvent = z.infer<typeof ListChangeEvent>;

export const todosService = defineService({
  errors: {
    LIST_LIMIT_REACHED: z.object({ max: t.int53({ min: 1 }) }),
  },

  calls: {
    listLists: {
      idempotent: true,
      output: z.array(TodoList),
    },
    createList: {
      idempotencyKey: true, // retry-safe ONLY with stable Call.idempotencyKey option
      input: z.object({ name: t.trimmedString({ minChars: 1, maxChars: 120 }) }),
      output: TodoList,
    },
    renameList: {
      idempotent: true,
      input: z.object({
        listId: z.string(),
        name: t.trimmedString({ minChars: 1, maxChars: 120 }),
      }),
      output: TodoList,
    },
    listItems: {
      idempotent: true,
      input: z.object({ listId: z.string() }),
      output: z.object({ rev: t.int53({ min: 0 }), items: z.array(TodoItem) }),
    },
    search: {
      idempotent: true,
      input: z.object({
        query: z.string(),
        limit: t.int53({ min: 1, max: 200, default: 50 }),
      }),
      output: z.array(TodoItem),
    },
  },

  signals: {
    listAdded: {
      topic: z.object({}),
      payload: z.object({ rev: t.int53({ min: 1 }), list: TodoList }),
      slowConsumer: 'disconnect_slow',
    },
    listChanged: {
      topic: z.object({ listId: z.string() }),
      payload: ListChangeEvent,
      slowConsumer: 'disconnect_slow',
    },
  },
});
```

### Handle-Based Files, Auth & Framework-Owned Optional `hostService`
```ts
// packages/contract/src/files.ts
import { defineService, t } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const ResourceHandle = z.string().brand<'ResourceHandle'>();
export type ResourceHandle = z.infer<typeof ResourceHandle>;

export const filesService = defineService({
  calls: {
    pickFile: {
      optionalCapability: true, // explicitly optional; required methods are compile-time exhaustive
      input: z.object({
        accept: z.array(z.string()).optional(),
        multiple: z.boolean().default(false),
      }),
      output: z.object({ cancelled: z.boolean(), handles: z.array(ResourceHandle) }),
    },
    createUploadHandle: {
      input: z.object({ filename: z.string().min(1), contentType: z.string().optional() }),
      output: z.object({ handle: ResourceHandle }),
    },
    readText: {
      idempotent: true,
      input: z.object({ handle: ResourceHandle }),
      output: z.object({ text: z.string() }),
    },
    getResourceUrl: {
      idempotent: true,
      input: z.object({ handle: ResourceHandle }),
      output: z.object({ url: z.string(), expiresAt: t.int53({ min: 0 }).optional() }),
    },
  },

  streams: {
    readStream: {
      direction: 'server-to-client',
      input: z.object({ handle: ResourceHandle }),
      chunk: t.bytes(),
    },
    writeStream: {
      direction: 'client-to-server',
      input: z.object({ handle: ResourceHandle, contentType: z.string().optional() }),
      chunk: t.bytes(),
      output: z.object({ bytesWritten: t.int53({ min: 0 }), sha256: z.string() }),
    },
  },
});

// packages/contract/src/auth.ts
export const authService = defineService({
  calls: {
    signIn: {
      input: z.object({ email: z.string().min(3), password: z.string().min(8) }),
      output: z.object({ token: z.string() }),
    },
    signOut: {
      idempotent: true,
    },
  },
});
```

Compose your services with the **framework-owned optional `hostService`** exported from `@mrowr/desktop-common-ipc` (which declares `optionalCapability: true` at service level and includes `openView`, `closeView`, `awaitViewClosed`, `filesDropped`, `saveRequested` [`mode: 'stack'`], `beforeClose` [`mode: 'all'` → `BeforeCloseRes[]`], and `backRequested` [`mode: 'stack'`]; `@mrowr/desktop-common-ipc` also exports standalone `hostContract` for hybrid two-peer apps):

```ts
// packages/contract/src/index.ts
import { defineContract, hostService } from '@mrowr/desktop-common-ipc';
import { authService } from './auth';
import { todosService } from './todos';
import { filesService } from './files';

export const appContract = defineContract({
  version: '1.0',
  services: {
    auth: authService,
    todos: todosService,
    files: filesService,
    host: hostService, // optionalCapability: true -> cleanly omitted in SaaS
  },
});

export type AppContract = typeof appContract;
export * from './auth';
export * from './todos';
export * from './files';
```

*(Full-duplex streams declare `direction: 'duplex'` with `input`, `clientChunk`, and `serverChunk`. Maps use Zod 4's two-argument `z.record(z.string(), t.dynamic())`.)*

---

## 3. Implementing Pure Domain Services (`packages/core`)

Required methods are compile-time exhaustive; only methods marked `optionalCapability: true` may be omitted. Every handler enforces consistent entity-level ACLs (`tenantId` + `userId`) matching `onSubscribe`:

```ts
// packages/core/src/services/todos.ts
import { createService, RpcError, Target } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/contract';
import type { TodoRepo } from '../repos/todo-repo';

export function makeTodosService(repo: TodoRepo, logger: Logger) {
  return createService(todosService, {
    // Server-side per-topic authorization (re-checked on authEpoch changes; revoke mid-session
    // on entity ACL changes via `router.revokeSubscriptions({ service: 'todos', signal: 'listChanged', topic, userId })`)
    onSubscribe: {
      async listAdded(_topic, ctx) {
        return ctx.auth.userId !== null;
      },
      async listChanged({ listId }, ctx) {
        if (!ctx.auth.tenantId || !ctx.auth.userId) return false;
        return repo.canAccessList(ctx.auth.tenantId, ctx.auth.userId, listId);
      },
    },

    calls: {
      async listLists(_input, ctx) {
        return repo.listLists(ctx.auth.tenantId!, ctx.auth.userId!, { signal: ctx.signal });
      },

      async createList({ name }, ctx) {
        // Atomic transaction: limit check + protocol ctx.idempotencyKey deduplication
        const result = await repo.createListAtomic({
          tenantId: ctx.auth.tenantId!,
          userId: ctx.auth.userId!,
          name,
          maxLists: 100,
          idempotencyKey: ctx.idempotencyKey,
        });

        if (result.kind === 'limit_reached') {
          throw new RpcError('LIST_LIMIT_REACHED', 'Maximum of 100 lists per workspace.', {
            retryable: false,
            details: { max: 100 },
          });
        }

        // Emit ONLY after DB commit, scoped to authorized user(s) so private lists never leak
        // to unauthorized same-tenant members. Log broker errors best-effort (or use an outbox).
        if (result.created) {
          await ctx
            .emitTo(Target.user(ctx.auth.userId!), 'listAdded', {}, { rev: result.rev, list: result.list })
            .catch((err) => logger.warn({ err, listId: result.list.id }, 'Signal publish failed'));
        }
        return result.list;
      },

      async renameList({ listId, name }, ctx) {
        // Atomic ACL + mutation inside one transaction (no check-then-act race)
        const res = await repo.renameListAtomic(ctx.auth.tenantId!, ctx.auth.userId!, listId, name);
        if (res.kind === 'forbidden') throw new RpcError('FORBIDDEN', 'No access to this list.');
        if (res.kind === 'conflict') throw new RpcError('CONFLICT', `List "${name}" already exists.`);
        return res.list;
      },

      async listItems({ listId }, ctx) {
        // Atomic ACL + snapshot read inside one transaction
        const res = await repo.listItemsWithRev(ctx.auth.tenantId!, ctx.auth.userId!, listId, { signal: ctx.signal });
        if (!res) throw new RpcError('FORBIDDEN', 'No access to this list.');
        return res;
      },

      async search({ query, limit }, ctx) {
        return repo.search(ctx.auth.tenantId!, ctx.auth.userId!, query, limit, { signal: ctx.signal });
      },
    },
  });
}
```

### Safe Streams, Handle Acquisition & Dispatch-Enforced Capability Policy
```ts
// packages/core/src/services/files.ts
import { createService, abortable } from '@mrowr/desktop-common-ipc';
import { filesService } from '@my-app/contract';
import type { StorageDriver } from '../storage';

export function makeFilesService(storage: StorageDriver) {
  return createService(filesService, {
    // BOTH advertised in Welcome/SessionUpdate AND enforced at dispatch time (returns CAPABILITY_UNAVAILABLE)
    canAccess(member, session) {
      if (member === 'pickFile') return Boolean(storage.pickFile) && session.endpoint.frameId === 'main';
      return session.auth.userId !== null;
    },

    calls: {
      pickFile: storage.pickFile ? (input, ctx) => storage.pickFile!(input, ctx) : undefined,

      async createUploadHandle({ filename, contentType }, ctx) {
        const handle = await storage.createUploadHandle(ctx.auth, filename, contentType);
        return { handle };
      },

      async readText({ handle }, ctx) {
        return { text: await storage.readText(ctx.auth, handle, { signal: ctx.signal }) };
      },

      async getResourceUrl({ handle }, ctx) {
        // Issues URL on a separate unprivileged media origin with X-Content-Type-Options: nosniff
        return storage.issueIsolatedResourceUrl(ctx.auth, handle);
      },
    },

    streams: {
      async *readStream({ handle }, ctx) {
        const reader = await storage.openReadStream(ctx.auth, handle, { signal: ctx.signal });
        try {
          // `abortable()` wakes immediately when `ctx.signal` fires, even if parked on I/O
          for await (const chunk of abortable(reader, ctx.signal)) {
            yield chunk; // paused automatically by byte Credit frames
          }
        } finally {
          await reader.close();
        }
      },

      async writeStream({ handle, contentType }, chunks, ctx) {
        // Protocol guarantees: `chunks` finishes cleanly ONLY on explicit `StreamEnd { ok: true }`.
        // Disconnect, abort, or error throws RpcError so `commit()` NEVER runs on a partial transfer!
        const writer = await storage.openStagedWrite(ctx.auth, handle, contentType);
        let bytesWritten = 0;

        try {
          for await (const chunk of chunks) {
            await writer.write(chunk);
            bytesWritten += chunk.byteLength;
          }
          // Re-check cancellation & authEpoch right before durable commit
          if (ctx.signal.aborted) throw new RpcError('CANCELLED', 'Upload cancelled before commit.');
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

## 4. `Ctx`, User-Scoped Targeting & Fail-Closed Reverse Calls

Every handler receives `(input, ctx)` with:
- `ctx.endpoint` (`EndpointId` + `isActive`)
- `ctx.auth` (`Principal { userId: string | null, tenantId: string | null, roles: string[] }`)
- `ctx.idempotencyKey` (`string | undefined`, from wire `Call.idempotencyKey`)
- `ctx.signal` (`AbortSignal` with `reason: 'user' | 'timeout' | 'disconnect' | 'teardown'`)
- `ctx.emit(signal, topic, payload)` & `ctx.emitTo(target, signal, topic, payload)`
- `ctx.callClient(singleTarget, service, call, input, opts)` & `ctx.callClients(multiTarget, service, call, input, opts)`

### Fail-Closed Window Close (Authoritative Cohort + `NO_HANDLER` + `BeforeCloseRes[]`)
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
    if (isRpcError(err, 'NO_HANDLER')) return false; // no view registered a Save handler
    throw err; // do NOT silently double-save on TIMEOUT / DISCONNECTED / NOT_FOUND!
  }
}

// Closing an OS window with an authoritative cohort of top-level `(viewId, docId)` pairs.
// Matching `docId` prevents a freshly navigated replacement document from masking an outgoing dirty doc.
// `Target.window` excludes nested untrusted iframes by default so hung plugins cannot veto close.
export async function canCloseWindow(
  router: AppRouter,
  userId: string,
  windowId: string,
  expectedDocs: ReadonlyArray<{ viewId: string; docId: string }>,
): Promise<{ allow: boolean; reasons: string[] }> {
  const results = await router.callClients(
    Target.window(userId, windowId),
    'host',
    'beforeClose',
    undefined,
    { timeoutMs: 3_000 },
  );

  const reasons: string[] = [];
  const respondedDocs = new Set<string>();

  for (const entry of results) {
    respondedDocs.add(`${entry.endpoint.viewId}:${entry.endpoint.docId}`);
    if (entry.ok) {
      // mode: 'all' returns BeforeCloseRes[] — every dirty pane's reason is preserved
      for (const guard of entry.value) {
        if (!guard.allow) reasons.push(guard.reason ?? 'Unsaved changes');
      }
    } else if (entry.error.code !== 'NO_HANDLER') {
      // TIMEOUT / DISCONNECTED / NOT_FOUND / INTERNAL -> fail CLOSED!
      reasons.push(`View ${entry.endpoint.viewId} did not respond safely (${entry.error.code})`);
    }
  }

  for (const { viewId, docId } of expectedDocs) {
    if (!respondedDocs.has(`${viewId}:${docId}`)) {
      reasons.push(`Tab ${viewId} (${docId}) is unresponsive, crashed, or navigated mid-close`);
    }
  }

  return { allow: reasons.length === 0, reasons };
}
```

---

## 5. Composing the Router (`packages/core/src/router.ts`)

`authenticate` is configured **on the router** so `Hello`, `session.reauthenticate({ token })`, WebSockets, desktop shells, and `MemoryPair` tests all share one uniform auth pipeline (`Principal | null`: `null` rejects `Hello` with `HelloErr`; `Principal.anonymous()` accepts an anonymous session):

```ts
// packages/core/src/router.ts
import { createRouter, RpcError } from '@mrowr/desktop-common-ipc';
import { appContract } from '@my-app/contract';
import { makeAuthService } from './services/auth';
import { makeTodosService } from './services/todos';
import { makeFilesService } from './services/files';

export function buildAppRouter(deps: AppDeps) {
  return createRouter(appContract, {
    authenticate: deps.authenticate, // runs on Hello AND session.reauthenticate

    services: {
      auth: makeAuthService(deps.authDriver),
      todos: makeTodosService(deps.todoRepo, deps.logger),
      files: makeFilesService(deps.storage),
      host: deps.hostService, // optionalCapability: true -> safely undefined in SaaS
    },

    // Pluggable ClusterBroker (in-process default; Redis/NATS in multi-replica SaaS for
    // BOTH signal fanout and cross-replica reverse calls)
    clusterBroker: deps.clusterBroker,

    lifecycle: {
      onReady: (ctx) => deps.onViewReady?.(ctx.endpoint),
      onBootFatal: (err, ctx) => deps.onViewBootFatal?.(ctx.endpoint, err),
      onError: (err, ctx) => deps.logger.error({ err, endpoint: ctx.endpoint }, 'Client error'),
    },

    onInternalError(err, meta, ctx) {
      const traceId = crypto.randomUUID();
      deps.logger.error({ err, meta, traceId, endpoint: ctx.endpoint }, 'Unhandled IPC error');
      return new RpcError('INTERNAL', `Internal error (ref: ${traceId})`);
    },

    // Runs on application calls, streams, and subscriptions — NOT reserved lifecycle/session bridges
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

### Stage 1: Localhost Development (`apps/server/src/dev.ts` — Bun on `127.0.0.1`)
```ts
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { buildAppRouter } from '@my-app/core';

const router = buildAppRouter({
  authenticate: async () => ({ userId: 'dev', tenantId: 'local', roles: ['owner'] }),
  authDriver: createDevAuthDriver(),
  todoRepo: createSqliteTodoRepo('./dev.db'),
  storage: createScopedLocalStorage('./dev-workspace'),
  logger: console,
});

const wsHandler = createBunWsHandler(router, {
  allowedOrigins: ['http://localhost:5173'], // default-deny CSWSH protection even in dev
});

Bun.serve({
  hostname: '127.0.0.1', // loopback only — never bind 0.0.0.0 with a dev owner principal!
  port: 3000,
  fetch(req, server) {
    if (new URL(req.url).pathname === '/_ipc') return wsHandler.upgrade(req, server);
    return new Response('Not found', { status: 404 });
  },
  websocket: wsHandler.websocket,
});
```

*(Node.js compatibility: swap `createBunWsHandler` for `mountNodeWsServer(router, { wss, allowedOrigins })` from `@mrowr/desktop-common-ipc-ws/node` bound to `127.0.0.1`.)*

### Stage 2: Hosted SaaS (`apps/server/src/prod.ts` — Multi-Tenant, Multi-Replica)
```ts
import { Principal } from '@mrowr/desktop-common-ipc';
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { createRedisClusterBroker } from '@mrowr/desktop-common-ipc-redis';
import { buildAppRouter } from '@my-app/core';

const router = buildAppRouter({
  async authenticate(authCtx) {
    const session = await verifySession(authCtx.cookies, authCtx.helloAuth);
    // Return Principal.anonymous() so /login works without HTTP 401 reconnect loops
    if (!session) return Principal.anonymous();
    return { userId: session.userId, tenantId: session.orgId, roles: session.roles };
  },
  authDriver: createProdAuthDriver(),
  todoRepo: createPostgresTodoRepo(process.env.DATABASE_URL!),
  storage: createS3Storage(process.env.S3_BUCKET!, 'https://media.example.com'),
  clusterBroker: createRedisClusterBroker(process.env.REDIS_URL!),
  rateLimiter: createTokenBucketMiddleware({ rpm: 600 }),
  logger: prodLogger,
});

const wsHandler = createBunWsHandler(router, {
  allowedOrigins: ['https://app.example.com'],
});

// Immediately fences authEpoch, purges unauthorized subscriptions, and tears down iframes across all replicas
onSessionRevoked((userId, reason) => router.revokeSessions({ userId }, reason));
```

### Stage 3: Embedded Desktop Shell (`apps/desktop/src/main.ts` — Zero TCP)
```ts
import { createDesktopShell } from '@some-shell/runtime';
import { Target } from '@mrowr/desktop-common-ipc';
import { buildAppRouter } from '@my-app/core';

const shell = createDesktopShell({
  appId: 'com.example.myapp',
  urlScheme: 'my-app', // my-app:// custom links (Universal/App Links configured separately in OS manifest)
});

const router = buildAppRouter({
  // Verify engine-asserted origin against shell.appOrigin (never hardcode 'app://main')
  authenticate: async (authCtx) =>
    authCtx.origin === shell.appOrigin
      ? { userId: 'local', tenantId: 'local', roles: ['owner'] }
      : null, // rejects with HelloErr(UNAUTHENTICATED)
  authDriver: createLocalAuthDriver(),
  todoRepo: createSqliteTodoRepo(shell.paths.appData('app.db')),
  storage: createLocalStorageWithNativePickers(shell.dialogs, shell.mediaOrigin),
  hostService: shell.createHostService(), // framework-provided implementation of `hostService`
  onViewReady: (ep) => shell.markViewReady(ep.viewId, ep.docId),
  onViewBootFatal: (ep, err) => shell.showBootFatalScreen(ep.viewId, err),
  logger: shell.logger,
});

// Native in-process webview transport injected ONLY into main frame of shell.appOrigin (zero TCP)
shell.mountIpc(router);

// Cold & warm deep links -> at-least-once acknowledged per-view queue
shell.onDeepLink((rawLink) => {
  const route = shell.normalizeDeepLink(rawLink);
  const targetViewId = shell.resolveOrCreatePrimaryView(); // spawns window if macOS has 0 open
  router.enqueueDeepLink(Target.view('local', targetViewId), route);
});

shell.start();
```

---

## 7. Testing Backend Services (`bun test`)

### Non-Vacuous Tenant + Intra-Tenant ACL Isolation Test
```ts
import { describe, test, expect } from 'bun:test';
import { createIpc } from '@mrowr/desktop-common-ipc';
import { createMemoryPair } from '@mrowr/desktop-common-ipc/testing';
import { appContract } from '@my-app/contract';
import { buildAppRouter } from '@my-app/core';

test('isolation: Alice Window 2 receives signal; unauthorized same-tenant Charlie & cross-tenant Bob do not', async () => {
  const repo = createInMemoryTodoRepo();
  const router = buildAppRouter({
    authenticate: async (ctx) => ctx.testPrincipal!,
    authDriver: fakeAuthDriver,
    todoRepo: repo,
    storage: fakeStorage,
    logger: silentLogger,
  });

  const alice1 = createMemoryPair({ auth: { userId: 'alice', tenantId: 't1', roles: ['owner'] } });
  const alice2 = createMemoryPair({ auth: { userId: 'alice', tenantId: 't1', roles: ['owner'] } });
  const charlie = createMemoryPair({ auth: { userId: 'charlie', tenantId: 't1', roles: ['guest'] } }); // same tenant, no list ACL
  const bob = createMemoryPair({ auth: { userId: 'bob', tenantId: 't2', roles: ['owner'] } });
  for (const p of [alice1, alice2, charlie, bob]) p.mountServer(router);

  const cA1 = createIpc(appContract, { transport: alice1.clientTransport });
  const cA2 = createIpc(appContract, { transport: alice2.clientTransport });
  const cCharlie = createIpc(appContract, { transport: charlie.clientTransport });
  const cBob = createIpc(appContract, { transport: bob.clientTransport });

  const alice2Lists: string[] = [];
  const charlieLists: string[] = [];
  const subA2Lists = cA2.todos.on.listAdded({}, ({ list }) => alice2Lists.push(list.name));
  const subChLists = cCharlie.todos.on.listAdded({}, ({ list }) => charlieLists.push(list.name));
  await Promise.all([subA2Lists.ready, subChLists.ready]);

  const privateList = await cA1.todos.createList({ name: 'Private' });
  await router.flushSignals();
  expect(alice2Lists).toEqual(['Private']); // Alice Window 2 receives her new list
  expect(charlieLists).toEqual([]);         // Same-tenant Charlie never sees Alice's private list

  const alice2Seen: string[] = [];
  const subA2 = cA2.todos.on.listChanged({ listId: privateList.id }, (ev) => alice2Seen.push(ev.item.text));
  await subA2.ready;

  // Same-tenant Charlie and cross-tenant Bob MUST both be rejected on SubscribeAck
  const subCharlie = cCharlie.todos.on.listChanged({ listId: privateList.id }, () => {});
  const subBob = cBob.todos.on.listChanged({ listId: privateList.id }, () => {});
  await expect(subCharlie.ready).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(subBob.ready).rejects.toMatchObject({ code: 'FORBIDDEN' });

  await repo.addItemAndEmit(router, 't1', privateList.id, 'Secret task');
  await router.flushSignals();

  expect(alice2Seen).toEqual(['Secret task']); // positive control
});
```

---

## 8. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** keep `@my-app/contract` and `@my-app/core` free of WebSocket, HTTP, desktop-shell, and Bun-only APIs (`Bun.CryptoHasher`, `Bun.file`).
- **DO** bind localhost dev servers to `127.0.0.1` with default-deny `allowedOrigins`, and check `authCtx.origin === shell.appOrigin` on desktop.
- **DO** enforce identical entity ACLs (`tenantId` + `userId`) in both RPC handlers and `onSubscribe`, and rely on `authEpoch` fencing for revocations.
- **DO** use protocol `ctx.idempotencyKey` (not DTO fields) for atomic replay-safe mutations, and treat post-commit broker emit errors as logged best-effort or transactional outbox.
- **DO** fail closed on `beforeClose` (only `NO_HANDLER` means unguarded; missing expected views or `NOT_FOUND`/`TIMEOUT` veto).
- **DO NOT** open a TCP/WebSocket server inside `apps/desktop`.
- **DO NOT** serve user-uploaded files from `shell.appOrigin` — isolate `getResourceUrl` onto an unprivileged media origin with `nosniff`.
- **DO NOT** use non-portable Zod constructs (`.refine()`, `.transform()`, `z.date()`) in portable contracts.
