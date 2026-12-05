# Frontend Authoring Guide (`@mrowr/desktop-common-ipc`)

This guide covers building a web frontend against `@mrowr/desktop-common-ipc` so the **exact same UI codebase** runs unchanged:

- on `localhost` during development (via WebSockets),
- hosted as a public multi-tenant SaaS web app (via `wss://`),
- embedded inside a desktop or mobile webview shell (via native in-process bindings — **zero TCP**),
- inside isolated/sandboxed iframes, and
- in parallel in-memory unit/component tests (zero sockets, zero shell).

For normative CBOR wire framing, error codes, `Target` cardinality, and security invariants, see [Protocol & Contract IR Spec](./protocol-and-ir-spec.md).

---

## 1. Installation & One-File Bootstrap

Install the core package and the WebSocket fallback transport in your frontend workspace:

```bash
bun add @mrowr/desktop-common-ipc @mrowr/desktop-common-ipc-ws
```

> **Never install or import a desktop/webview transport package** (such as `@mrowr/desktop-common-ipc-webview`). Desktop and mobile shells inject their native transport strictly into the top-level main frame for `shell.appOrigin` before your bundle executes.

Create **one** bootstrap module — `src/ipc.ts` — that wires your contract to `createIpc`. This is the **only** file in the frontend that mentions `@mrowr/desktop-common-ipc-ws`:

```ts
// src/ipc.ts
import { createIpc } from '@mrowr/desktop-common-ipc';
import { wsTransport } from '@mrowr/desktop-common-ipc-ws';
import { appContract } from '@my-app/contract'; // shared TS contract or Rust-generated Contract IR

export const ipc = createIpc(appContract, {
  // Protocol-level auth provider replayed on every Hello / reconnect (return {} for HttpOnly cookies)
  authProvider: () => ({ token: getInMemoryAccessToken() }),
  // Used ONLY when no host-injected transport is present.
  // Connection is lazy: importing this module in unit tests never opens a socket.
  fallback: () => wsTransport({ url: '/_ipc' }),
});

// Synchronous, typed domain proxies + reserved system bridges
export const { auth, todos, files, host, lifecycle, capabilities, session, endpoint } = ipc;
```

### How Transport Selection Works (Zero Framework Sniffing)
1. **Desktop / Mobile shell (main frame, `shell.appOrigin`):** The shell pre-registers the native in-process `Transport` before `<script>` runs. `createIpc` binds to it immediately; `fallback` is never invoked and zero local TCP connections are opened.
2. **Localhost / Hosted SaaS (browser):** No host transport is present; `createIpc` invokes `fallback()` and connects over WebSocket to `/_ipc`.
3. **Delegated iframe:** Child plugins explicitly declare `mode: 'iframe'` (see [§8 Embedding Iframes](#8-multi-window-multi-tab-dialogs--iframes)) so they never race into a WebSocket fallback.
4. **Fail-closed desktop-only build (optional):** Pass no `fallback` (or swap a 3-line Vite alias) to tree-shake `@mrowr/desktop-common-ipc-ws` out of a desktop bundle and fail closed if native injection is absent. Feature components never change.

### Localhost Dev Proxy (`vite.config.ts`)
Proxy `/_ipc` through Vite so browser `Origin` stays same-origin with your loopback dev server:

```ts
// vite.config.ts
export default defineConfig({
  server: {
    proxy: {
      '/_ipc': { target: 'http://127.0.0.1:3000', ws: true },
    },
  },
});
```

---

## 2. Calling RPCs (Request / Response)

Every domain service is exported as a **synchronous** typed proxy. Calls issued pre-`Welcome` enter a bounded queue (default 64 items, 10 s TTL) and flush automatically once connected.

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';
import { todos } from '@/ipc';

// Always pass a single named request object (never positional arguments).
// Pass `idempotencyKey` via call options (protocol Call frame), never inside the DTO.
const list = await todos.createList(
  { name: 'Groceries' },
  { idempotencyKey: crypto.randomUUID() },
);

// Zero-input calls: omit args for the common case, or pass `{}` before options
const allLists = await todos.listLists();
const allListsAbortable = await todos.listLists({}, { signal: ac.signal, timeoutMs: 5_000 });
```

### Cancellation & Timeouts
```ts
const ac = new AbortController();

try {
  const results = await todos.search(
    { query: 'milk', limit: 50 },
    { signal: ac.signal, timeoutMs: 5_000 },
  );
} catch (err) {
  if (isRpcError(err, 'CANCELLED')) return;
  throw err;
}
```

- Aborting while queued pre-`Welcome` cancels locally immediately.
- Aborting in flight sends a high-priority `Cancel` frame immediately so Bun (`ctx.signal`) or Rust (`ctx.cancel_token()`) stops work.

---

## 3. Streams (Download, Upload & Duplex)

Streams are 8-bit clean (`Uint8Array` chunks — never base64), pull-backpressured with symmetric byte-denominated `Credit` frames, and explicitly terminated (`StreamEnd { ok: true }` directional half-close vs abort).

### Server → Client Download Stream
```ts
import { files } from '@/ipc';
import type { ResourceHandle } from '@my-app/contract';

async function pipeRemoteFile(
  handle: ResourceHandle,
  sink: WritableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<number> {
  const writer = sink.getWriter();
  let totalBytes = 0;

  try {
    // O(chunk) memory — never buffers the full file in JS RAM
    for await (const chunk of files.readStream({ handle }, { signal })) {
      await writer.write(chunk); // naturally pauses Credit frames if sink slows down
      totalBytes += chunk.byteLength;
    }
    await writer.close();
    return totalBytes;
  } catch (err) {
    await writer.abort(err);
    throw err;
  }
}
```

> **Large Media (`<video>`, `<audio>`, `<img>`, PDFs):** Never buffer media into RAM via `new Blob(chunks)`. Call `files.getResourceUrl({ handle })` to obtain an authorized, Range-seekable URL served from a **separate unprivileged origin** (signed HTTPS URL in SaaS, isolated media scheme in desktop/mobile):
> ```tsx
> const { url } = await files.getResourceUrl({ handle });
> return <video src={url} controls />;
> ```

### Client → Server Upload Stream
Client-streaming methods take `(metaInput, byteSource, options?)`. Acquire a writable handle via `files.createUploadHandle(...)` first (works identically for browser `<input type="file">`, HTML5 drag-drop, or desktop saves), and wrap browser `ReadableStream`s with `fromReadableStream` for WebKit portability:

```ts
import { fromReadableStream } from '@mrowr/desktop-common-ipc';
import { files } from '@/ipc';

async function uploadBrowserFile(file: File, signal: AbortSignal) {
  const { handle } = await files.createUploadHandle({
    filename: file.name,
    contentType: file.type || undefined,
  });

  // Server accepts via StreamOpenOk before upload bytes flow, and commits ONLY on
  // explicit StreamEnd { ok: true }, replying with StreamEnd { ok: true, output }.
  return files.writeStream(
    { handle, contentType: file.type || undefined },
    fromReadableStream(file.stream()),
    { signal },
  );
}
```

### Full-Duplex Streams (PTY, LSP, Interactive Sessions)
Any service declaring `direction: 'duplex'` returns a handle supporting concurrent `send(chunk)`/`close()` and `for await` reading (always run send and receive concurrently — never block waiting for all sends before draining incoming chunks):

```ts
// Example using an optional duplex `terminal` service
const term = terminal.attach({ cols: 120, rows: 40 }, { signal: ac.signal });
const readLoop = (async () => {
  for await (const bytes of term) xterm.write(bytes);
})();

await term.send(new TextEncoder().encode('ls -la\n'));
await term.close(); // sends directional StreamEnd { ok: true } on stdin; stdout drains cleanly
await readLoop;
```

---

## 4. Parameterized Signals & Revisioned Snapshot Sync

All parameterized server signals under `.on` return a **`Subscription`** (`{ ready: Promise<void>, onGap(cb): () => void, onError(cb): () => void, unsubscribe(): void }`). All local/reserved `.on.*` hooks (`lifecycle.on.*`, `capabilities.on.change`, `session.on.*`, `endpoint.on.change`) return **`() => void`**.

Use a **single ordered change feed per entity** (`todos.on.listChanged({ listId })`) with a dense per-list revision number `rev` (`appliedRev + 1` check detects any end-to-end missed event, while `onGap` catches edge delivery skips and `onError` surfaces `Control::subRevoked` or failed reconnect re-subscribes):

```tsx
import { useEffect, useState } from 'react';
import { isRpcError } from '@mrowr/desktop-common-ipc';
import type { ListChangeEvent, TodoItem } from '@my-app/contract';
import { lifecycle, todos } from '@/ipc';

export function TodoListView({ listId }: { listId: string }) {
  const [items, setItems] = useState<TodoItem[]>([]);
  const [accessLost, setAccessLost] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    let loadGen = 0;
    let appliedRev = 0;
    let loading = true;
    let buffered: ListChangeEvent[] = [];

    let resync: (awaitInitialAck?: boolean) => void = () => {};

    const applyChange = (ev: ListChangeEvent) => {
      if (ev.rev <= appliedRev) return;
      if (ev.rev > appliedRev + 1) {
        // Dense entity revision gap -> fetch authoritative snapshot immediately
        resync(false);
        return;
      }
      appliedRev = ev.rev;
      setItems((prev) => {
        switch (ev.kind) {
          case 'added':
            return prev.some((x) => x.id === ev.item.id) ? prev : [...prev, ev.item];
          case 'toggled':
            return prev.map((x) => (x.id === ev.item.id ? ev.item : x));
          case 'removed':
            return prev.filter((x) => x.id !== ev.item.id);
        }
      });
    };

    // 1. Subscribe FIRST to one ordered change feed for this list
    const sub = todos.on.listChanged({ listId }, (ev) => {
      if (loading) buffered.push(ev);
      else applyChange(ev);
    });

    const loadSnapshot = async (awaitInitialAck: boolean) => {
      const gen = ++loadGen;
      loading = true;
      buffered = [];

      if (awaitInitialAck) await sub.ready; // initial SubscribeAck barrier
      const snap = await todos.listItems({ listId }, { signal: ac.signal });
      if (gen !== loadGen) return; // superseded by a newer resync

      appliedRev = snap.rev;
      setItems(snap.items);
      loading = false;
      for (const ev of buffered) applyChange(ev);
      buffered = [];
    };

    resync = (awaitInitialAck = false) => {
      loadSnapshot(awaitInitialAck).catch((err) => {
        if (isRpcError(err, 'FORBIDDEN')) setAccessLost(true);
        else if (!isRpcError(err, 'CANCELLED')) console.error(err);
      });
    };

    resync(true);

    // 2. Normative protocol guarantee: `lifecycle.on.reconnected` fires ONLY AFTER
    //    all active subscriptions have received their new SubscribeAck (failures hit `sub.onError`).
    const offReconnect = lifecycle.on.reconnected(() => resync(false));
    const offGap = sub.onGap(() => resync(false));
    const offErr = sub.onError((err) => {
      if (err.code === 'FORBIDDEN' || err.code === 'UNAUTHENTICATED') setAccessLost(true);
    });

    return () => {
      ac.abort();
      offReconnect();
      offGap();
      offErr();
      sub.unsubscribe();
    };
  }, [listId]);

  if (accessLost) return <AccessRevokedBanner />;
  // ...
}
```

---

## 5. Handling Reverse Calls (Host / Server → Client)

Register client handlers under `.handle`. Composition mode is contract-declared so multiple panes/editors in one document never silently overwrite each other:
- **`mode: 'single'`** (default): throws on duplicate registration within one document.
- **`mode: 'stack'`** (e.g., `host.handle.saveRequested`, `host.handle.backRequested`): LIFO **registration order** — stops at the first handler returning `{ handled: true }`.
- **`mode: 'all'`** (e.g., `host.handle.beforeClose`): invokes all registered handlers on the document and returns `BeforeCloseRes[]` to the caller so every dirty pane's reason is preserved.

Keep callbacks behind a stable ref (zero registration churn on keystroke), and gate browser `beforeunload` on `!capabilities.has('host', 'beforeClose')` to avoid double prompts in desktop shells:

```tsx
import { useEffect, useRef } from 'react';
import { capabilities, host } from '@/ipc';

export function DocumentEditor({ isDirty, saveNow }: { isDirty: boolean; saveNow: () => Promise<void> }) {
  const stateRef = useRef({ isDirty, saveNow });
  stateRef.current = { isDirty, saveNow };

  useEffect(() => {
    const offSave = host.handle.saveRequested(async () => {
      await stateRef.current.saveNow();
      return { handled: true };
    });

    const offClose = host.handle.beforeClose(async () => {
      if (!stateRef.current.isDirty) return { allow: true };
      return { allow: false, reason: 'Unsaved changes in document.' };
    });

    // Browser-only synchronous fallback when the host does not advertise `host.beforeClose`
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!capabilities.has('host', 'beforeClose') && stateRef.current.isDirty) {
        e.preventDefault();
      }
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

## 6. Lifecycle, Boot Handshake, Deep Links & Auth Session

### Boot Readiness (`lifecycle.ready()`)
Call `lifecycle.ready()` once on root mount (idempotent per `docId`, safe under React `StrictMode`, sent as a real RPC on every transport):

```tsx
// src/App.tsx
import { useEffect } from 'react';
import { lifecycle } from '@/ipc';

export function App() {
  useEffect(() => {
    void lifecycle.ready();
  }, []);

  // ...
}
```

### Pre-Mount Fatal Errors vs. Post-Ready Telemetry
- **Pre-mount fatal crashes** (including ESM parse/import failures before `main.tsx` executes) are captured by the shell's bootstrap script (or a tiny inline `<script>` in `index.html`) calling `lifecycle.reportBootFatal(...)` **only while `!isReady`**.
- **Post-ready errors** go to `lifecycle.reportError(...)` telemetry and React Error Boundaries — never kill a healthy running window on benign `ResizeObserver` warnings or stray rejections.

### Unified At-Least-Once Deep Links (`my-app://...` & Universal/App Links)
Cold-start and warm-start deep links arrive over one ordered per-view queue with at-least-once delivery (`lifecycle.on.deepLink` returns `() => void`). Validate routes strictly (never loose `startsWith` on exact routes like `/auth/callback`), handle idempotently, and acknowledge:

```tsx
// src/DeepLinkListener.tsx
import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { lifecycle } from '@/ipc';

const ALLOWED_ROUTE_PATTERNS = [
  /^\/workspace\/[\w-]+\/doc\/[\w-]+$/,
  /^\/settings$/,
  /^\/auth\/callback$/,
];

export function DeepLinkListener() {
  const navigate = useNavigate();

  useEffect(() => {
    return lifecycle.on.deepLink(({ deliveryId, route }) => {
      if (ALLOWED_ROUTE_PATTERNS.some((re) => re.test(route.path))) {
        navigate(`${route.path}${route.query}${route.hash}`, { replace: true });
      }
      lifecycle.ackDeepLink({ deliveryId }).catch(console.error);
    });
  }, [navigate]);

  return null;
}
```

> **Path Routing Parity:** Desktop and mobile shells serve bundled UI from a platform-valid standard origin (`shell.appOrigin`, e.g., `app://localhost` on Chromium/WebView2 or `https://app.localhost` via Android `WebViewAssetLoader`) with SPA fallback ([Protocol Spec §1](./protocol-and-ir-spec.md#1-transport-pipe-contract--native-engine-rules)). Use standard HTML5 path routing (`BrowserRouter`) identically across desktop, mobile, and SaaS so `#section-3` fragments never collide with hash routes.

### Mobile App State & Android Hardware Back
```ts
lifecycle.on.appStateChange((state) => {
  if (state === 'background') flushDrafts();
});

host.handle.backRequested(async () => {
  if (!drawerOpen) return { handled: false };
  setDrawerOpen(false);
  return { handled: true };
});
```

### Protocol-Level Auth & Session Lifecycle (Zero 401 Loops, Zero Login Flash)
Wait for `session.ready` before rendering `LoginScreen` so desktop and already-signed-in SaaS users never flash a login page before `Welcome` arrives:

```tsx
import { useEffect, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router';
import { auth, lifecycle, session } from '@/ipc';

export function AuthGate({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const principal = useSyncExternalStore(session.on.change, () => session.current);
  const connState = useSyncExternalStore(lifecycle.on.stateChange, () => lifecycle.state);

  useEffect(() => session.on.revoked(() => navigate('/login')), [navigate]);

  if (connState === 'version_mismatch') {
    return <Banner>Update available. <button onClick={() => location.reload()}>Reload</button></Banner>;
  }
  if (!session.ready || connState === 'connecting') return <Splash />;
  if (connState === 'reconnecting') return <Banner>Reconnecting...</Banner>;

  if (!principal?.userId) {
    return (
      <LoginScreen
        onPasswordLogin={async (email, password) => {
          // Option A — Token auth in-place over the existing pipe:
          const { token } = await auth.signIn({ email, password });
          setInMemoryAccessToken(token);
          await session.reauthenticate({ token });
          // Option B — HttpOnly cookie set by POST /login:
          // await session.reauthenticate({ reconnect: true });
        }}
      />
    );
  }

  return <>{children}</>;
}
```

---

## 7. Reactive Capabilities & Browser User-Activation Parity

Because `Welcome` is asynchronous and capabilities update atomically on `session.reauthenticate()` or reconnect, subscribe via `capabilities.on.change`:

```tsx
// src/hooks/useCapability.ts
import { useSyncExternalStore } from 'react';
import { capabilities } from '@/ipc';
import type { AppContract } from '@my-app/contract';

export function useCapability<S extends keyof AppContract['services']>(
  service: S,
  member?: string,
): boolean {
  return useSyncExternalStore(
    capabilities.on.change,
    () => capabilities.has(service, member),
  );
}
```

```tsx
import { useCapability } from '@/hooks/useCapability';
import { capabilities, files } from '@/ipc';

export function OpenFileButton({ onLoaded }: { onLoaded: (text: string) => void }) {
  // Keeps UI reactive when Welcome arrives or session changes
  useCapability('files', 'pickFile');

  const handleOpen = async () => {
    // Check live snapshot synchronously BEFORE any `await` so browser `<input type="file">`
    // / `window.open` / `navigator.clipboard` preserve transient user activation!
    if (capabilities.has('files', 'pickFile')) {
      const picked = await files.pickFile({ accept: ['.md', '.txt'] });
      if (!picked.cancelled) {
        const { text } = await files.readText({ handle: picked.handles[0] });
        onLoaded(text);
      }
      return;
    }

    const file = await pickViaHtmlInput('.md,.txt');
    if (file) onLoaded(await file.text());
  };

  return <button onClick={handleOpen}>Open File</button>;
}
```

### Drag-and-Drop Parity (Gated by Capability)
```tsx
const hasNativeDrops = useCapability('host', 'filesDropped');

useEffect(() => {
  if (!hasNativeDrops) return;
  // Server routes drops strictly to Target.view(userId, viewId) — never broadcasts globally
  const sub = host.on.filesDropped({}, ({ handles }) => openHandles(handles));
  return () => sub.unsubscribe();
}, [hasNativeDrops]);
```

In browsers where `hasNativeDrops` is `false`, HTML5 `onDrop` passes dropped DOM `File` objects to `uploadBrowserFile(file, signal)` (via `files.createUploadHandle` + `files.writeStream`).

---

## 8. Multi-Window, Multi-Tab, Dialogs & Iframes

### Reactive `endpoint` & Race-Free Modal Dialog Results
Read `endpoint.current` reactively via `useSyncExternalStore(endpoint.on.change, () => endpoint.current)` (updates on tab tear-off via `Control::endpointUpdate`).

To open a modal dialog and await its result **without a subscribe-after-open lost-wakeup race**, call `host.awaitViewClosed({ viewId })` — backed by a completion record allocated atomically when `openView` runs:

```ts
import { capabilities, host } from '@/ipc';

async function openQuickAdd(signal: AbortSignal): Promise<{ createdListId?: string } | undefined> {
  if (!capabilities.has('host', 'openView')) {
    return openInPageModal();
  }

  const { viewId } = await host.openView({ route: '/quick-add', target: 'dialog' });
  // Safe even if the dialog closes in 1 ms before awaitViewClosed arrives; rejects on disconnect/abort
  const { result } = await host.awaitViewClosed({ viewId }, { signal });
  return result as { createdListId?: string } | undefined;
}

// Inside the /quick-add dialog view:
await host.closeView({ result: { createdListId: list.id } });
```

### Embedding Iframes Safely (Render-Time Origin Check, Server-Enforced `SubSession`)
- **Validate distinct origin during render** — never after the `<iframe>` has mounted and loaded.
- **Never** combine `sandbox="allow-scripts allow-same-origin"` with a same-origin URL. Default to opaque sandboxing (`sandbox="allow-scripts"`, `allowOpaqueOrigin: true`), or host plugins on a **distinct origin** (`https://plugins.example.com` or host-based `app-plugin://<plugin-id>/` — never dynamic per-plugin URL schemes).
- `ipc.attachIframe` verifies `event.source === iframeEl.contentWindow` on every handshake message and opens a server-enforced `SubSession` (every frame tagged with `subSession`, strict per-sub-session quotas and ID isolation).

```tsx
// Parent page (opaque-sandbox plugin example — zero same-origin escape surface)
import { useEffect, useRef } from 'react';
import { ipc } from '@/ipc';

export function PluginFrame({ src, pluginOrigin }: { src: string; pluginOrigin: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // Render-time guard: fail BEFORE mounting <iframe> if src shares parent origin
  const resolved = new URL(src, window.location.href);
  if (resolved.origin === window.location.origin || resolved.origin !== pluginOrigin) {
    throw new Error('Plugin iframe must load from an approved distinct origin.');
  }

  useEffect(() => {
    const el = iframeRef.current;
    if (!el) return;

    // Verifies `event.source === el.contentWindow`, responds to child's retryable
    // `@mrowr/ipc:frame-ready` beacon on every navigation, and opens server-enforced SubSession.
    return ipc.attachIframe(el, {
      allowOpaqueOrigin: true, // matches sandbox="allow-scripts" (origin === 'null')
      frameLabel: 'plugin-preview',
      allow: {
        todos: { calls: ['listLists', 'listItems'], signals: ['listChanged'] },
      },
    });
  }, [src, pluginOrigin]);

  // No `allow-same-origin` -> plugin cannot touch window.parent or parent storage/cookies
  return <iframe ref={iframeRef} src={resolved.href} sandbox="allow-scripts" />;
}
```

Inside the plugin iframe, declare `mode: 'iframe'` explicitly (retries `@mrowr/ipc:frame-ready` with backoff until the parent's `MessagePort` arrives; accepts an origin allowlist so the same plugin works across localhost, SaaS, and desktop):

```ts
// Plugin iframe bootstrap (using either full appContract or a narrowed pluginContract)
import { createIpc } from '@mrowr/desktop-common-ipc';
import { appContract } from '@my-app/contract';

export const pluginIpc = createIpc(appContract, {
  mode: 'iframe',
  parentOrigins: [import.meta.env.VITE_HOST_ORIGIN, 'https://app.example.com'].filter(Boolean),
});
```

---

## 9. Hybrid Desktop + Cloud SaaS Mode (Two Peers)

A desktop/mobile app that talks to **local native services** AND a **remote cloud SaaS backend** creates two typed clients — zero local TCP for desktop IPC, standard outbound `wss://` only to the remote cloud:

```ts
// src/ipc.ts (hybrid desktop + cloud app)
import { createIpc, hostContract } from '@mrowr/desktop-common-ipc';
import { wsTransport } from '@mrowr/desktop-common-ipc-ws';
import { cloudContract } from '@my-app/contract';

// Local native webview binding only — NO fallback, fails closed if native binding is absent
export const hostIpc = createIpc(hostContract);

// Remote cloud SaaS backend (cloud WS server explicitly allowlists the desktop
// shell origin in `allowedOrigins` alongside token/cookie authentication)
export const cloudIpc = createIpc(cloudContract, {
  authProvider: () => ({ token: getInMemoryAccessToken() }),
  transport: wsTransport({ url: 'wss://api.example.com/_ipc' }),
});
```

For OAuth / SSO PKCE in desktop/mobile: open system browser → OS routes `my-app://auth/callback?code=...` via `hostIpc.lifecycle.on.deepLink` → exchange code for token → `await cloudIpc.session.reauthenticate({ token })`.

---

## 10. Structured Error Handling

`isRpcError` supports both narrowing (`isRpcError(err)`) and exact code matching (`isRpcError(err, 'CONFLICT')`):

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';
import { todos } from '@/ipc';

try {
  await todos.createList({ name }, { idempotencyKey });
} catch (err) {
  if (!isRpcError(err)) throw err;

  switch (err.code) {
    case 'LIST_LIMIT_REACHED': // typed service domain error (`err.details.max`)
      showInlineError(`Workspace limit reached (${err.details?.max} lists).`);
      break;
    case 'CONFLICT':
      showInlineError('A list with that name already exists.');
      break;
    case 'UNAUTHENTICATED':
      navigate('/login');
      break;
    case 'FORBIDDEN':
      // Never redirect an authenticated user or restricted iframe to /login!
      showPermissionDenied(err.message);
      break;
    case 'CAPABILITY_UNAVAILABLE':
      showFallbackUi();
      break;
    case 'CANCELLED':
      return;
    default:
      showToast(err.message);
  }
}
```

---

## 11. Testing Frontend Code

### Parallel Unit & Component Tests (Scoped Clients, < 10ms, Zero Sockets)
Use scoped `createIpc(appContract, { transport })` instances per test (or `ipc.reset()` in `afterEach` if testing the singleton):

```ts
import { describe, test, expect } from 'bun:test';
import { createIpc } from '@mrowr/desktop-common-ipc';
import { createMemoryPair, createMockRouter } from '@mrowr/desktop-common-ipc/testing';
import { appContract } from '@my-app/contract';

test('creates a list and receives subscribed signal deterministically', async () => {
  const router = createMockRouter(appContract, {
    todos: {
      async createList({ name }, ctx) {
        const list = { id: '2', name, itemCount: 0 };
        await ctx.emit('listAdded', {}, { rev: 1, list });
        return list;
      },
    },
  });

  const pair = createMemoryPair();
  pair.mountServer(router);
  const client = createIpc(appContract, { transport: pair.clientTransport });

  const seen: string[] = [];
  const sub = client.todos.on.listAdded({}, ({ list }) => seen.push(list.name));
  await sub.ready; // deterministic SubscribeAck barrier

  const created = await client.todos.createList({ name: 'Groceries' });
  await router.flushSignals(); // deterministic signal flush barrier

  expect(created.name).toBe('Groceries');
  expect(seen).toEqual(['Groceries']);

  sub.unsubscribe();
  pair.close();
});
```

### Browser & Desktop E2E Tests
Start your Bun or Rust WS server on `127.0.0.1:0`, navigate Playwright to the app (so `lifecycle.ready()` fires), await `router.waitForReady({ viewKind: 'window' })`, and run your specs. For Chromium-based desktop shells, the same Playwright specs run over CDP; on WKWebView platforms (macOS/iOS), run native WebDriver / host UI tests alongside the browser E2E suite.

---

## 12. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** isolate `createIpc` + `wsTransport` in `src/ipc.ts` and import domain proxies everywhere else.
- **DO** read `capabilities`, `session`, and `endpoint` reactively (`useSyncExternalStore`), wait for `session.ready` before showing login UI, and check `capabilities.has(...)` synchronously before any `await` in click handlers.
- **DO** subscribe first (`await sub.ready`) to a single ordered change feed per entity and resync cleanly on `lifecycle.on.reconnected` and `sub.onGap`.
- **DO** use `files.createUploadHandle` + `files.writeStream` for uploads, `files.getResourceUrl` for `<video>`/`<img>` media, and `host.awaitViewClosed` for modal dialog results.
- **DO** validate iframe origins during render (before mounting `<iframe>`) and omit `allow-same-origin` by default.
- **DO NOT** import `@mrowr/desktop-common-ipc-webview` or sniff shell globals (`window.__...`, `navigator.userAgent`).
- **DO NOT** wire post-ready `window` `error`/`unhandledrejection` events to `lifecycle.reportBootFatal`.
- **DO NOT** redirect `FORBIDDEN` to `/login`, or blindly retry non-idempotent mutations without a stable `idempotencyKey`.
- **DO NOT** register browser `beforeunload` unconditionally when `capabilities.has('host', 'beforeClose')` is `true`.
