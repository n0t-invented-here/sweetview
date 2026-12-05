# Frontend Authoring Guide (`@mrowr/desktop-common-ipc`)

Build your web UI once against `@mrowr/desktop-common-ipc`. The exact same components and feature packages run unchanged on `localhost`, hosted SaaS, embedded desktop/mobile shells (native in-process bindings — **zero TCP**), sandboxed iframes, and in-memory unit tests — with **zero transport imports** and **no monolithic app contract**.

---

## 1. Connection Bootstrap & Composable Service Contracts

Install **one** package on the frontend:

```bash
bun add @mrowr/desktop-common-ipc
```

> Never install or import a transport or webview package (`@mrowr/desktop-common-ipc-ws`, `@mrowr/desktop-common-ipc-webview`) in frontend code. Desktop/mobile shells inject their native transport automatically before your bundle runs, and the core client uses the browser's built-in `WebSocket` automatically when running standalone in a browser.

### Connection Only (`src/ipc.ts`)
`src/ipc.ts` configures only the connection — it does **not** import or couple to any app service contracts:

```ts
// src/ipc.ts
import { createIpc, hostService } from '@mrowr/desktop-common-ipc';

export const ipc = createIpc({
  authProvider: () => ({ token: getInMemoryAccessToken() }), // return {} for HttpOnly cookies
  // Used ONLY in standalone browsers (dev/SaaS); ignored when a desktop/mobile shell injects native IPC.
  // Desktop-only apps can omit `fallbackUrl` entirely so `createIpc()` fails closed outside a shell.
  fallbackUrl: '/_ipc',
});

export const host = ipc.use(hostService); // framework-owned optional host bridge (no app-contract coupling)
export const { lifecycle, capabilities, session, endpoint } = ipc;
```

- **Desktop / mobile:** Shell pre-registers the native in-process binding on `shell.appOrigin` → `fallbackUrl` is ignored, zero TCP ports.
- **Standalone browser (localhost / SaaS):** Connects to `/_ipc` automatically (`ws://` via Vite proxy in dev; `wss://` in prod). Proxy `/_ipc` in `vite.config.ts` (`server.proxy['/_ipc'] = { target: 'http://127.0.0.1:3000', ws: true }`).
- **Lazy connect:** Importing `@/ipc` in tests never opens a connection; the first call, subscription, `lifecycle.ready()`, or `session.on.change` subscription initiates the handshake automatically.

### Bind Services Per Feature, Package, or Plugin (`ipc.use(...)`)
Any feature module, reusable UI library, or lazy-loaded plugin binds only the service contract(s) it owns. `ipc.use(service)` is synchronous, cached, and idempotent — no central `appContract` bag, no React Context providers, no `if (!todos) return` null guards:

```ts
// features/todos/ipc.ts (or inside a standalone @my-org/todos-ui package)
import { todosService } from '@my-app/todos-contract';
import { ipc } from '@/ipc';

export const todos = ipc.use(todosService);
```

```ts
// features/files/ipc.ts
import { filesService } from '@my-app/files-contract';
import { ipc } from '@/ipc';

export const files = ipc.use(filesService);
```

```ts
// features/auth/ipc.ts
import { authService } from '@my-app/auth-contract';
import { ipc } from '@/ipc';

export const auth = ipc.use(authService);
```

---

## 2. RPC Calls (Request / Response)

Early calls queue briefly until the handshake completes:

```ts
import { todos } from '@/features/todos/ipc';

// Always pass a single named request object (never positional args)
const list = await todos.createList({ name: 'Groceries' });

// Zero-input calls: omit args, or pass `{}` before call options
const allLists = await todos.listLists();
const results = await todos.search({ query: 'milk', limit: 50 }, { signal: ac.signal, timeoutMs: 5_000 });
```

Aborting `ac` cancels in-flight work on the backend immediately (`ctx.signal` in Bun / `ctx.cancel_token()` in Rust).

---

## 3. Binary Streams & Media URLs

Streams deliver raw `Uint8Array` chunks (never base64) with automatic pull backpressure and cancellation.

### Download & Upload Streams
```ts
import { fromReadableStream } from '@mrowr/desktop-common-ipc';
import { files } from '@/features/files/ipc';

// Server -> Client download (O(chunk) memory)
for await (const chunk of files.readStream({ handle }, { signal })) {
  await writer.write(chunk);
}

// Client -> Server upload (acquires scoped handle; server commits ONLY on clean EOF)
async function uploadBrowserFile(file: File, signal: AbortSignal) {
  const { handle } = await files.createUploadHandle({
    filename: file.name,
    contentType: file.type || undefined,
  });
  return files.writeStream({ handle, contentType: file.type || undefined }, fromReadableStream(file.stream()), { signal });
}
```

*(Services needing full-duplex I/O like a PTY or interactive session declare `direction: 'duplex'`, exposing both `send(chunk)`/`close()` and `for await`.)*

### Large Media (`<video>`, `<audio>`, `<img>`, PDFs)
Never buffer large media into RAM via `new Blob(chunks)`. Ask for an authorized, Range-seekable URL (served from an isolated media origin):

```tsx
const { url } = await files.getResourceUrl({ handle });
return <video src={url} controls />;
```

---

## 4. Signals & Live Sync

Parameterized server signals return a `Subscription` (`{ ready, onError, unsubscribe }`). Local/reserved `.on.*` hooks (`lifecycle.on.*`, `capabilities.on.change`, `session.on.*`, `endpoint.on.change`) return `() => void`.

### Simple Subscription
```ts
const sub = todos.on.listAdded({}, ({ list }) => toast(`Created ${list.name}`));
// later:
sub.unsubscribe();
```

### Snapshot + Live Feed (Zero Boilerplate with `useSyncedResource`)
For live-synced lists/documents, use the SDK's built-in `useSyncedResource` helper — it handles subscribe-first (`await sub.ready`), buffering events during fetch, revision-gap resyncs, reconnect resyncs, and revocation errors automatically:

```tsx
import { useSyncedResource } from '@mrowr/desktop-common-ipc/react';
import type { ListChangeEvent, TodoItem } from '@my-app/todos-contract';
import { todos } from '@/features/todos/ipc';

function applyListChange(items: TodoItem[], ev: ListChangeEvent): TodoItem[] {
  switch (ev.kind) {
    case 'added':   return items.some((x) => x.id === ev.item.id) ? items : [...items, ev.item];
    case 'toggled': return items.map((x) => (x.id === ev.item.id ? ev.item : x));
    case 'removed': return items.filter((x) => x.id !== ev.item.id);
  }
}

export function TodoListView({ listId }: { listId: string }) {
  const { data: items = [], error } = useSyncedResource({
    key: listId,
    load: async (signal) => {
      const { rev, items } = await todos.listItems({ listId }, { signal });
      return { rev, data: items }; // normalized `{ rev, data }` snapshot contract
    },
    subscribe: (onEvent) => todos.on.listChanged({ listId }, onEvent),
    apply: applyListChange,
  });

  if (error?.code === 'FORBIDDEN') return <AccessDenied />;
  // render items...
}
```

---

## 5. Reverse Calls (Host / Server → Client)

Register client handlers under `.handle`. Multi-handler behavior is defined by the service contract (`single`, LIFO `stack` for `saveRequested`/`backRequested`, or `all` returning `Output[]` for `beforeClose`). Keep React callbacks behind a ref so handlers don't churn on keystrokes:

```tsx
import { useEffect, useRef } from 'react';
import { hostService } from '@mrowr/desktop-common-ipc';
import { capabilities, host } from '@/ipc';

export function DocumentEditor({ isDirty, saveNow }: { isDirty: boolean; saveNow: () => Promise<void> }) {
  const ref = useRef({ isDirty, saveNow });
  ref.current = { isDirty, saveNow };

  useEffect(() => {
    const offSave = host.handle.saveRequested(async () => {
      await ref.current.saveNow();
      return { handled: true };
    });

    const offClose = host.handle.beforeClose(async () =>
      ref.current.isDirty ? { allow: false, reason: 'Unsaved changes.' } : { allow: true },
    );

    // Browser-only fallback when the host doesn't advertise native `host.beforeClose`
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!capabilities.has(hostService, 'beforeClose') && ref.current.isDirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      offSave();
      offClose();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  // ...
}
```

---

## 6. Lifecycle, Deep Links & Auth Session

### Boot Ready & Fatal Boot Errors
```tsx
// src/App.tsx — idempotent per document load; reveals hidden desktop window / dismisses splash
useEffect(() => { void lifecycle.ready(); }, []);
```
Pre-mount crashes are captured by the shell (or a tiny inline boot script) calling `lifecycle.reportBootFatal(...)` only before `lifecycle.ready()` completes; post-ready errors use `lifecycle.reportError(...)` telemetry so benign warnings never kill a running window.

### Deep Links (`my-app://workspace/42/doc/9#section-3` & Universal/App Links)
Cold-start and warm-start links arrive through one acknowledged per-view queue, already normalized into `{ path, query, hash }`:

```tsx
const ALLOWED_ROUTES = [/^\/workspace\/[\w-]+\/doc\/[\w-]+$/, /^\/settings$/, /^\/auth\/callback$/];

useEffect(() => {
  return lifecycle.on.deepLink(({ deliveryId, route }) => {
    if (ALLOWED_ROUTES.some((re) => re.test(route.path))) {
      // Note: `/auth/callback` route handler validates OAuth PKCE `state` before exchanging codes
      navigate(`${route.path}${route.query}${route.hash}`, { replace: true });
    } else {
      console.warn('Ignored disallowed deep link:', route.path);
    }
    // Ack both handled and ignored deliveries so unknown links never wedge the queue
    lifecycle.ackDeepLink({ deliveryId }).catch(console.error);
  });
}, [navigate]);
```

> Desktop/mobile shells serve bundled UI from a standard platform origin (`shell.appOrigin`) with SPA fallback — use standard HTML5 path routing (`BrowserRouter`) identically on desktop, mobile, and SaaS so `#section-3` fragments never collide with hash routes.

### Mobile Hooks
```ts
lifecycle.on.appStateChange((s) => { if (s === 'background') flushDrafts(); });
host.handle.backRequested(async () => (drawerOpen ? (setDrawerOpen(false), { handled: true }) : { handled: false }));
```

### Auth & Anonymous Pre-Login Sessions (Zero 401 Reconnect Loops)
Unauthenticated SaaS users connect cleanly as anonymous (`session.current.userId === null`). Wait for `session.ready` before rendering login UI so desktop and signed-in users never flash a login screen:

```tsx
import { useEffect, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router';
import { lifecycle, session } from '@/ipc';
import { auth } from '@/features/auth/ipc';

export function AuthGate({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const principal = useSyncExternalStore(session.on.change, () => session.current);
  const connState = useSyncExternalStore(lifecycle.on.stateChange, () => lifecycle.state);

  useEffect(
    () =>
      session.on.revoked(() => {
        setInMemoryAccessToken(null);
        navigate('/login');
      }),
    [navigate],
  );

  if (connState === 'version_mismatch') return <ReloadBanner />;
  if (connState === 'closed' && !session.ready) return <ConnectionErrorScreen />;
  if (!session.ready || connState === 'connecting') return <Splash />;

  if (!principal?.userId) {
    return (
      <LoginScreen
        onLogin={async (email, password) => {
          const { token } = await auth.signIn({ email, password });
          setInMemoryAccessToken(token);
          await session.reauthenticate({ token });
          // Or after a cookie-setting POST /login: await session.reauthenticate({ reconnect: true });
        }}
      />
    );
  }
  // Keep `{children}` mounted during transient reconnects so local state & subscriptions survive!
  return (
    <>
      {connState === 'reconnecting' && <Banner>Reconnecting...</Banner>}
      {children}
    </>
  );
}
```

---

## 7. Reactive Capabilities & Browser User Activation

Pass the service contract directly to `useCapability` and `capabilities.has` for full member autocomplete without a central app contract. Check `capabilities.has(...)` synchronously **before any `await`** in click handlers so browser `<input type="file">`, `window.open`, and `navigator.clipboard` keep transient user activation:

```tsx
import { useCapability } from '@mrowr/desktop-common-ipc/react';
import { filesService } from '@my-app/files-contract';
import { capabilities, ipc } from '@/ipc';
import { files } from '@/features/files/ipc';

export function OpenFileButton({ onLoaded }: { onLoaded: (text: string) => void }) {
  const canUseNativePicker = useCapability(ipc, filesService, 'pickFile');

  const handleOpen = async () => {
    // Check live capability synchronously BEFORE any `await` to preserve browser user activation
    if (capabilities.has(filesService, 'pickFile')) {
      const picked = await files.pickFile({ accept: ['.md', '.txt'] });
      if (!picked.cancelled && picked.handles[0]) {
        onLoaded((await files.readText({ handle: picked.handles[0] })).text);
      }
      return;
    }
    const file = await pickViaHtmlInput('.md,.txt');
    if (file) onLoaded(await file.text());
  };

  return (
    <button onClick={handleOpen} title={canUseNativePicker ? 'Open from disk' : 'Upload file'}>
      Open File
    </button>
  );
}
```

For native OS drag-and-drop, gate on `useCapability(ipc, hostService, 'filesDropped')` and subscribe to `host.on.filesDropped({}, ({ handles }) => ...)` (routed only to the drop-target view); otherwise handle HTML5 `onDrop` via `uploadBrowserFile(...)`.

---

## 8. Windows, Tabs, Dialogs, Iframes & Hybrid Mode

### Reactive `endpoint` & Race-Free Modal Dialog Results
Read `endpoint.current` reactively (`useSyncExternalStore(endpoint.on.change, () => endpoint.current)`). To open a dialog and await its result without lost-wakeup races:

```ts
import { hostService } from '@mrowr/desktop-common-ipc';
import { capabilities, host } from '@/ipc';

async function openQuickAdd(signal: AbortSignal) {
  if (!capabilities.has(hostService, 'openView')) return openInPageModal();
  const { viewId } = await host.openView({ route: '/quick-add', target: 'dialog' });
  return (await host.awaitViewClosed({ viewId }, { signal })).result;
}

// Inside /quick-add dialog:
await host.closeView({ result: { createdListId: list.id } });
```

### Safe Iframe Embedding
Validate distinct origin during render (before mounting `<iframe>`) and omit `allow-same-origin` by default (`allowOpaqueOrigin: true` matches `sandbox="allow-scripts"`'s `'null'` origin) so plugins cannot touch `window.parent` or parent cookies. `ipc.attachIframe` verifies `event.source === el.contentWindow`, binds the grant to the initial loaded document, permanently revokes it on any iframe navigation/redirect (never silently re-granting an unverified opaque-origin document — remount/re-verify to grant again), and enforces the allowlist server-side:

```tsx
import { useEffect, useRef } from 'react';
import { allowService } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';
import { ipc } from '@/ipc';

export function PluginFrame({ src, pluginOrigin }: { src: string; pluginOrigin: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const resolved = new URL(src, window.location.href);
  if (resolved.origin === window.location.origin || resolved.origin !== pluginOrigin) {
    throw new Error('Plugin iframe must use an approved distinct origin.');
  }

  useEffect(() => {
    if (!iframeRef.current) return;
    return ipc.attachIframe(iframeRef.current, {
      allowOpaqueOrigin: true,
      frameLabel: 'plugin-preview',
      allow: [allowService(todosService, { calls: ['listLists', 'listItems'], signals: ['listChanged'] })],
    });
  }, [src, pluginOrigin]);

  return <iframe ref={iframeRef} src={resolved.href} sandbox="allow-scripts" />;
}
```

Inside the plugin iframe, declare `mode: 'iframe'` so it waits for the parent `MessagePort` and binds only the services it needs:

```ts
import { createIpc } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';

export const pluginIpc = createIpc({
  mode: 'iframe',
  parentOrigins: [import.meta.env.VITE_HOST_ORIGIN, 'https://app.example.com'].filter(Boolean),
});
export const todos = pluginIpc.use(todosService);
```

### Hybrid Desktop + Cloud SaaS (Two Peers)
A desktop/mobile app talking to local native services AND a remote cloud backend creates two independent clients — zero local TCP, zero transport imports. Passing an explicit `url` overrides any host-injected native binding, and the cloud server explicitly allowlists the desktop `shell.appOrigin` alongside token auth:

```ts
import { createIpc, hostService } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';

export const hostIpc = createIpc(); // native webview only; fails closed if absent
export const cloudIpc = createIpc({
  url: 'wss://api.example.com/_ipc', // explicit remote peer (overrides injected native binding)
  authProvider: () => ({ token: getInMemoryAccessToken() }),
});

export const host = hostIpc.use(hostService);
export const cloudTodos = cloudIpc.use(todosService);
```

---

## 9. Errors & In-Memory Tests

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';

try {
  await todos.createList({ name });
} catch (err) {
  if (!isRpcError(err, todosService)) throw err; // narrows standard + todosService domain error codes & details
  if (err.code === 'LIST_LIMIT_REACHED') showInline(`Limit: ${err.details.max}`);
  else if (err.code === 'UNAUTHENTICATED') navigate('/login');
  else if (err.code === 'FORBIDDEN') showPermissionDenied(err.message); // never redirect to /login
  else if (err.code !== 'CANCELLED') showToast(err.message);
}
```

```ts
// Parallel unit tests — `createMockRouter().register(contract, partialStubs)` is a test-only shorthand (< 10ms, zero sockets)
import { test, expect } from 'bun:test';
import { createIpc } from '@mrowr/desktop-common-ipc';
import { createMemoryPair, createMockRouter } from '@mrowr/desktop-common-ipc/testing';
import { todosService } from '@my-app/todos-contract';

test('creates a list and receives signal', async () => {
  const router = createMockRouter().register(todosService, {
    calls: {
      async createList({ name }, ctx) {
        const list = { id: '2', name, itemCount: 0 };
        // In real services, use ctx.emitTo(Target.user(ctx.auth.userId!), ...) for private lists
        await ctx.emit('listAdded', {}, { rev: 1, list });
        return list;
      },
    },
  });

  const pair = createMemoryPair();
  pair.mountServer(router);
  const client = createIpc({ transport: pair.clientTransport });
  const todos = client.use(todosService);

  const seen: string[] = [];
  const sub = todos.on.listAdded({}, ({ list }) => seen.push(list.name));
  await sub.ready;

  expect((await todos.createList({ name: 'Groceries' })).name).toBe('Groceries');
  await router.flushSignals();
  expect(seen).toEqual(['Groceries']);

  sub.unsubscribe();
  pair.close();
});
```

---

## 10. Rules & Anti-Patterns

- **DO** keep `createIpc(...)` in `src/ipc.ts` and bind services per feature/package via `ipc.use(serviceContract)`.
- **DO** use `useSyncedResource` for live snapshot+signal views, `useCapability(ipc, serviceContract, member)` for reactive capabilities, and `host.awaitViewClosed` for modal dialog results.
- **DO** call `lifecycle.ready()` on root mount, wait for `session.ready` before showing login UI, and validate deep-link routes before `navigate()`.
- **DO NOT** install or import transport/webview packages (`@mrowr/desktop-common-ipc-ws`, `@mrowr/desktop-common-ipc-webview`) in frontend code, or sniff shell globals (`window.__...`, `navigator.userAgent`).
- **DO NOT** combine `sandbox="allow-scripts allow-same-origin"` with same-origin plugins.
- **DO NOT** redirect `FORBIDDEN` to `/login`, or register `beforeunload` unconditionally when `capabilities.has(hostService, 'beforeClose')` is `true`.
