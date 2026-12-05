# Backend Authoring Guide — Bun / TypeScript (`@mrowr/desktop-common-ipc`)

This guide covers authoring a TypeScript backend (targeting **Bun** as the primary runtime, with full **Node.js** compatibility) so the **exact same contract and service logic** deploy across:

1. **Localhost development** (`Bun.serve` + `@mrowr/desktop-common-ipc-ws`)
2. **Hosted SaaS** (multi-tenant HTTPS/WSS + pluggable `SignalBroker` for horizontal replicas)
3. **Embedded desktop / mobile shell** (mounted directly in-process via the host shell — **zero TCP**)
4. **In-memory tests** (`bun test` — real router + real client, zero sockets)

---

## 1. Monorepo Layout (Zero Codegen Required)

Because both frontend and backend are TypeScript, they share one contract package directly — **zero codegen step, instant compile-time checking across both sides**:

```text
packages/
  contract/        # @my-app/contract — pure schema & service declarations (no runtime I/O)
  core/            # @my-app/core — pure domain services & router (no WS, no desktop shell)
apps/
  web/             # Vite frontend (imports @my-app/contract)
  server/          # Bun HTTP/WS entrypoint for localhost & SaaS (@mrowr/desktop-common-ipc-ws)
  desktop/         # Desktop/mobile shell entrypoint (mounts @my-app/core in-process; zero TCP)
```

Install dependencies:

```bash
# In packages/contract and packages/core
bun add @mrowr/desktop-common-ipc zod

# In apps/server ONLY (localhost & SaaS WebSocket host)
bun add @mrowr/desktop-common-ipc-ws
```

> **Never install or import a webview binding package** (`@mrowr/desktop-common-ipc-webview`) inside `@my-app/core` or `@my-app/contract`. Only the desktop/mobile shell host integrates with the native webview binding.

---

## 2. Defining the Contract (`packages/contract`)

Contracts use **Standard Schema** (Zod, Valibot, ArkType, or TypeBox) plus `@mrowr/desktop-common-ipc`'s `bytes()` helper for raw binary `Uint8Array` fields (never base64).

Every service declares four sections: `calls`, `streams`, `signals`, and `clientCalls` (reverse host→client RPCs), plus optional custom domain error codes:

```ts
// packages/contract/src/todos.ts
import { defineService } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const TodoList = z.object({
  id: z.string(),
  name: z.string(),
  itemCount: z.number().int(),
});

export const TodoItem = z.object({
  id: z.string(),
  listId: z.string(),
  text: z.string(),
  done: z.boolean(),
});

export const todosService = defineService('todos', {
  errors: ['LIST_LIMIT_REACHED'] as const,

  calls: {
    listLists: {
      output: z.array(TodoList),
    },
    createList: {
      input: z.object({ name: z.string().min(1).max(120) }),
      output: TodoList,
    },
    renameList: {
      input: z.object({ listId: z.string(), name: z.string().min(1).max(120) }),
      output: TodoList,
    },
    listItems: {
      input: z.object({ listId: z.string() }),
      output: z.array(TodoItem),
    },
    search: {
      input: z.object({ query: z.string(), limit: z.number().int().min(1).max(200).default(50) }),
      output: z.array(TodoItem),
    },
  },

  signals: {
    listAdded: TodoList,
    itemAdded: TodoItem,
    itemToggled: TodoItem,
  },
});
```

### Binary Streams & Reverse Calls in Contracts
```ts
// packages/contract/src/files.ts
import { defineService, bytes } from '@mrowr/desktop-common-ipc';
import { z } from 'zod';

export const filesService = defineService('files', {
  calls: {
    pickFile: {
      input: z.object({ accept: z.array(z.string()).optional(), multiple: z.boolean().default(false) }),
      output: z.object({ cancelled: z.boolean(), handles: z.array(z.string()) }),
    },
    readText: {
      input: z.object({ handle: z.string() }),
      output: z.object({ text: z.string() }),
    },
  },

  streams: {
    // Server -> Client binary stream (pull-backpressured Uint8Array chunks)
    readStream: {
      direction: 'server-to-client',
      input: z.object({ path: z.string() }),
      chunk: bytes(),
    },
    // Client -> Server upload stream
    writeStream: {
      direction: 'client-to-server',
      input: z.object({ path: z.string(), contentType: z.string().optional() }),
      chunk: bytes(),
      output: z.object({ bytesWritten: z.number().int(), sha256: z.string() }),
    },
  },
});

// packages/contract/src/shell.ts
export const shellService = defineService('shell', {
  calls: {
    openView: {
      input: z.object({ route: z.string(), target: z.enum(['tab', 'window', 'dialog']) }),
      output: z.object({ viewId: z.string() }),
    },
  },
  // Host/Server -> Client reverse RPCs (expecting a typed reply from a view)
  clientCalls: {
    saveRequested: {
      output: z.object({ handled: z.boolean() }),
    },
    beforeClose: {
      output: z.object({ allow: z.boolean(), reason: z.string().optional() }),
    },
  },
});
```

Combine services into a single versioned `appContract`:

```ts
// packages/contract/src/index.ts
import { defineContract } from '@mrowr/desktop-common-ipc';
import { todosService } from './todos';
import { filesService } from './files';
import { shellService } from './shell';

export const appContract = defineContract({
  version: 1,
  services: {
    todos: todosService,
    files: filesService,
    shell: shellService,
  },
});

export type AppContract = typeof appContract;
```

---

## 3. Implementing Pure Domain Services (`packages/core`)

Services are implemented against `appContract` with full type inference. Every handler receives `(input, ctx)` — zero WebSocket or desktop-shell imports:

```ts
// packages/core/src/services/todos.ts
import { createService, RpcError } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/contract';
import type { TodoRepo } from '../repos/todo-repo';

export function makeTodosService(repo: TodoRepo) {
  return createService(todosService, {
    calls: {
      async listLists(_input, ctx) {
        return repo.listLists(ctx.auth.tenantId, { signal: ctx.signal });
      },

      async createList({ name }, ctx) {
        const count = await repo.countLists(ctx.auth.tenantId);
        if (count >= 100) {
          throw new RpcError('LIST_LIMIT_REACHED', 'Maximum of 100 lists per workspace.', {
            retryable: false,
            details: { max: 100 },
          });
        }

        const list = await repo.createList(ctx.auth.tenantId, name);
        // Scoped to ctx.auth.scope automatically:
        // - Desktop: syncs all open windows, tabs, and dialogs of this user
        // - SaaS: syncs only this tenant/user's connected tabs (never leaks to other tenants)
        ctx.emit('listAdded', list);
        return list;
      },

      async renameList({ listId, name }, ctx) {
        if (await repo.nameExists(ctx.auth.tenantId, name)) {
          throw new RpcError('CONFLICT', `List "${name}" already exists.`);
        }
        return repo.renameList(ctx.auth.tenantId, listId, name);
      },

      async listItems({ listId }, ctx) {
        return repo.listItems(ctx.auth.tenantId, listId, { signal: ctx.signal });
      },

      async search({ query, limit }, ctx) {
        return repo.search(ctx.auth.tenantId, query, limit, { signal: ctx.signal });
      },
    },
  });
}
```

### Implementing Streams (Backpressure + Cancellation)
Use standard `async function*` generators for server→client streams and `for await` over the incoming `AsyncIterable<Uint8Array>` for client→server upload streams:

```ts
// packages/core/src/services/files.ts
import { createService, RpcError } from '@mrowr/desktop-common-ipc';
import { filesService } from '@my-app/contract';
import type { StorageDriver } from '../storage';

export function makeFilesService(storage: StorageDriver) {
  return createService(filesService, {
    calls: {
      // Optional capability: omit or throw CAPABILITY_UNAVAILABLE when no OS picker is attached
      pickFile: storage.pickFile
        ? (input, ctx) => storage.pickFile!(input, ctx)
        : undefined, // omitted methods automatically report capabilities.has('files', 'pickFile') === false

      async readText({ handle }, ctx) {
        return { text: await storage.readText(ctx.auth.tenantId, handle) };
      },
    },

    streams: {
      // Backpressure is automatic: `yield` pauses until the client sends Credit frames.
      // Client `break` or AbortSignal aborts `ctx.signal` and runs `finally`.
      async *readStream({ path }, ctx) {
        const reader = await storage.openReadStream(ctx.auth.tenantId, path);
        try {
          for await (const chunk of reader) {
            if (ctx.signal.aborted) return;
            yield chunk; // raw Uint8Array
          }
        } finally {
          await reader.close();
        }
      },

      async writeStream({ path, contentType }, chunks, ctx) {
        const writer = await storage.openWriteStream(ctx.auth.tenantId, path, contentType);
        const hasher = new Bun.CryptoHasher('sha256');
        let bytesWritten = 0;

        try {
          for await (const chunk of chunks) {
            if (ctx.signal.aborted) throw new RpcError('CANCELLED', 'Upload aborted');
            await writer.write(chunk);
            hasher.update(chunk);
            bytesWritten += chunk.byteLength;
          }
          await writer.commit();
          return { bytesWritten, sha256: hasher.digest('hex') };
        } catch (err) {
          await writer.abort();
          throw err;
        }
      },
    },
  });
}
```

> **Capability Derivation Rule:** Setting an optional method to `undefined` (or omitting an optional service when building the router) automatically excludes it from the `Welcome` capability map. `capabilities.has('files', 'pickFile')` returns `false` on the frontend with zero manual flags, and any direct call fails deterministically with `CAPABILITY_UNAVAILABLE`.

---

## 4. `Ctx`: Identity, Auth, Targeted Signals & Reverse Calls

Every handler receives the exact same `Ctx` across all transports:

```ts
interface Ctx {
  readonly endpoint: EndpointId & { readonly isActive: boolean };
  readonly auth: {
    readonly userId: string;
    readonly tenantId: string;
    readonly scope: string;        // default signal broadcast scope
    readonly roles: readonly string[];
  };
  readonly signal: AbortSignal;    // aborted on Cancel frame or disconnect

  emit<S>(signal: S, payload: PayloadOf<S>): void;
  emitTo<S>(target: Target, signal: S, payload: PayloadOf<S>): void;
  callClient: ClientCaller;        // invoke reverse RPCs on Target.active() / Target.caller() / Target.frame(id)
}
```

### Multi-Window / Tab / Iframe Routing & Reverse Calls
```ts
import { Target } from '@mrowr/desktop-common-ipc';

// Example: host menu "File -> Save" triggered outside a specific RPC
export async function onMenuSave(router: AppRouter) {
  // Ask ONLY the currently focused window+tab if its active view wants to handle Save
  const reply = await router.callClient(Target.active(), 'shell', 'saveRequested')
    .catch(() => ({ handled: false }));

  if (!reply.handled) {
    // Fall back to default host save-as flow
  }
}

// Example: closing a specific window or native tab
export async function canCloseTab(router: AppRouter, windowId: string, tabId: string): Promise<boolean> {
  const res = await router.callClient(Target.tab(windowId, tabId), 'shell', 'beforeClose')
    .catch(() => ({ allow: true }));
  return res.allow;
}
```

---

## 5. Composing the Router & Middleware (`packages/core/src/router.ts`)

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
      shell: deps.shellService, // optional: provided by desktop/mobile host or web shell adapter
    },

    // Pluggable signal broker:
    // - Defaults to in-process memory (desktop, localhost, single-node SaaS)
    // - Pass Redis/NATS broker in multi-replica SaaS for cross-instance signal fanout
    signalBroker: deps.signalBroker,

    // Lifecycle hooks — identical API on every host
    lifecycle: {
      onReady(ctx) {
        deps.onViewReady?.(ctx.endpoint);
      },
      onFatal(err, ctx) {
        deps.logger.error({ err, endpoint: ctx.endpoint }, 'Client fatal error');
        deps.onViewFatal?.(ctx.endpoint, err);
      },
      getLaunchContext(ctx) {
        return deps.getLaunchContext?.(ctx.endpoint) ?? {};
      },
    },

    // Cross-cutting middleware (validation already ran from contract schemas)
    middleware: [
      async (ctx, next) => {
        if (!ctx.auth.userId) throw new RpcError('UNAUTHENTICATED', 'Sign in required.');
        return next();
      },
      ...(deps.rateLimiter ? [deps.rateLimiter] : []),
    ],
  });
}
```

---

## 6. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Development (`apps/server/src/dev.ts` — Bun)
```ts
import { createBunWsHandler } from '@mrowr/desktop-common-ipc-ws/bun';
import { buildAppRouter } from '@my-app/core';

const router = buildAppRouter({
  todoRepo: createSqliteTodoRepo('./dev.db'),
  storage: createLocalStorage('./dev-files'),
  logger: console,
});

const wsHandler = createBunWsHandler(router, {
  authenticate: () => ({ userId: 'dev', tenantId: 'local', scope: 'local', roles: ['owner'] }),
});

Bun.serve({
  port: 3000,
  fetch(req, server) {
    if (new URL(req.url).pathname === '/_ipc') {
      return wsHandler.upgrade(req, server);
    }
    return new Response('Not found', { status: 404 });
  },
  websocket: wsHandler.websocket,
});
```

*(Node.js compatibility: replace `createBunWsHandler` with `mountNodeWsServer(router, { wss, authenticate })` from `@mrowr/desktop-common-ipc-ws/node`. Router and services are unchanged.)*

### Stage 2: Hosted SaaS (`apps/server/src/prod.ts` — Multi-Tenant, Multi-Replica)
```ts
import { createBunWsHandler, createRedisSignalBroker } from '@mrowr/desktop-common-ipc-ws/bun';
import { buildAppRouter } from '@my-app/core';

const router = buildAppRouter({
  todoRepo: createPostgresTodoRepo(process.env.DATABASE_URL!),
  storage: createS3Storage(process.env.S3_BUCKET!),
  signalBroker: createRedisSignalBroker(process.env.REDIS_URL!), // fanout across replicas
  rateLimiter: createTokenBucketMiddleware({ rpm: 600 }),
  logger: prodLogger,
});

const wsHandler = createBunWsHandler(router, {
  allowedOrigins: ['https://app.example.com'],
  async authenticate(req) {
    const session = await verifySessionCookie(req.headers.get('cookie'));
    if (!session) return null; // rejects upgrade with HTTP 401
    return {
      userId: session.userId,
      tenantId: session.orgId,
      scope: `org:${session.orgId}`,
      roles: session.roles,
    };
  },
});

Bun.serve({
  port: Number(process.env.PORT ?? 8080),
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === '/_ipc') return wsHandler.upgrade(req, server);
    return serveStaticFrontend(url);
  },
  websocket: wsHandler.websocket,
});
```

### Stage 3: Embedded Desktop / Mobile App (`apps/desktop/src/main.ts` — Zero TCP)
The desktop/mobile framework provides the native in-process binding (`shell.mountIpc(router)`). No WebSocket server is imported, started, or bound to any port:

```ts
import { createDesktopShell } from '@some-shell/runtime'; // brand-new desktop/mobile shell
import { buildAppRouter } from '@my-app/core';

const shell = createDesktopShell({
  appId: 'com.example.myapp',
  urlScheme: 'my-app', // registers my-app:// deep links + single-instance handoff
});

const router = buildAppRouter({
  todoRepo: createSqliteTodoRepo(shell.paths.appData('app.db')),
  storage: createLocalStorageWithNativePickers(shell.dialogs),
  shellService: createDesktopShellService(shell), // implements openView, etc.
  onViewReady: (ep) => shell.markViewReady(ep.clientId), // reveals window / dismisses splash
  onViewFatal: (ep, err) => shell.showFatalError(ep.clientId, err),
  getLaunchContext: () => ({ deepLink: shell.initialDeepLink, launchArgs: shell.launchArgs }),
  logger: shell.logger,
});

// Mounts router onto the shell's native in-process webview transport (zero TCP)
shell.mountIpc(router, {
  authenticate: () => ({ userId: 'local', tenantId: 'local', scope: 'local', roles: ['owner'] }),
});

// Warm deep links (second instance clicked my-app://workspace/42/doc/9#section-3)
shell.onDeepLink((deepLink) => {
  router.emitLifecycle(Target.active(), 'deepLink', deepLink);
});

shell.start();
```

---

## 7. Deep Links, Non-Blocking Dialogs & Iframe Scoping

- **Non-blocking modal dialogs:** Never block an RPC handler waiting synchronously on a UI-thread modal loop that prevents a newly opened webview dialog from completing its `Hello`/`Welcome` handshake. Either schedule modal creation asynchronously (returning `{ viewId }` immediately) or run host UI work off the IPC dispatch critical path.
- **Per-iframe authorization:** When a parent view attaches an iframe with `ipc.attachIframe(el, { frameId, allow })`, the client-side relay enforces the narrowed allowlist AND forwards `endpoint.frameId` + `endpoint.origin` to the backend so server middleware can also enforce defense-in-depth policies per `ctx.endpoint.frameId` / `ctx.endpoint.origin`.

---

## 8. Testing Backend Services (`bun test`)

### Layer 1 — In-Memory Contract & Router Tests (< 5ms, Zero Sockets)
```ts
import { describe, test, expect } from 'bun:test';
import { createClient } from '@mrowr/desktop-common-ipc';
import { createMemoryPair } from '@mrowr/desktop-common-ipc/testing';
import { appContract } from '@my-app/contract';
import { buildAppRouter } from '@my-app/core';

test('tenant isolation: Alice signals never reach Bob', async () => {
  const router = buildAppRouter({ todoRepo: createInMemoryTodoRepo(), storage: fakeStorage, logger: silentLogger });

  const alice = createMemoryPair({ auth: { userId: 'a', tenantId: 't1', scope: 't1', roles: ['owner'] } });
  const bob = createMemoryPair({ auth: { userId: 'b', tenantId: 't2', scope: 't2', roles: ['owner'] } });
  alice.mountServer(router);
  bob.mountServer(router);

  const aliceClient = createClient(appContract, { transport: alice.clientTransport });
  const bobClient = createClient(appContract, { transport: bob.clientTransport });

  const bobSeen: unknown[] = [];
  bobClient.todos.on.listAdded((l) => bobSeen.push(l));

  await aliceClient.todos.createList({ name: 'Private' });
  expect(bobSeen).toHaveLength(0);
});
```

### Layer 2 — WebSocket Protocol & E2E Tests
Boot `apps/server` on an ephemeral port (`port: 0`), connect with `@mrowr/desktop-common-ipc-ws` (or Playwright), await `router.waitForReady()`, and exercise real binary streams, cancellation, reconnects, and auth rejections.

---

## 9. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** keep `@my-app/contract` and `@my-app/core` 100% free of WebSocket, HTTP, and desktop-shell imports.
- **DO** scope all repository queries and `ctx.emit(...)` broadcasts to `ctx.auth.tenantId` / `ctx.auth.scope` from day one — localhost and desktop simply pass `tenantId: 'local'`.
- **DO** check `ctx.signal.aborted` inside long loops/streams and release file/DB handles in `finally`.
- **DO** throw `RpcError(code, message, { retryable, details })` with standard or declared domain codes; never rely on raw `Error` message parsing.
- **DO** pass `signalBroker` (Redis/NATS) in multi-replica SaaS deployments so `ctx.emit` and `Target.principal` work across replicas.
- **DO NOT** open a local TCP/WebSocket server inside the desktop/mobile entrypoint.
- **DO NOT** return base64 strings for binary files — use `bytes()` DTO fields or `readStream`/`writeStream`.
- **DO NOT** broadcast globally across all connected sockets when targeting a user or active view — use `ctx.emit` (principal-scoped) or `ctx.emitTo(Target.active(), ...)`.
- **DO NOT** hardcode desktop-only assumptions into core domain services — inject optional host drivers and let `capabilities.has(...)` reflect what is mounted.
