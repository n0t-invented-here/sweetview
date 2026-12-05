# Frontend Authoring Guide (`@mrowr/desktop-common-ipc`)

This guide covers building a web frontend against `@mrowr/desktop-common-ipc` so the **exact same UI codebase** runs unchanged:

- on `localhost` during development (via WebSockets),
- hosted as a public multi-tenant SaaS web app (via `wss://`),
- embedded inside a desktop or mobile webview shell (via native in-process bindings — **zero TCP**),
- inside sandboxed/isolated iframes, and
- in parallel in-memory unit/component tests (zero sockets, zero shell).

For normative wire framing, error codes, and security invariants, see [Protocol & Contract IR Spec](./protocol-and-ir-spec.md).

---

## 1. Installation & One-File Bootstrap

Install the core package and the WebSocket fallback transport in your frontend workspace:

```bash
bun add @mrowr/desktop-common-ipc @mrowr/desktop-common-ipc-ws
```

> **Never install or import a desktop/webview transport package** (such as `@mrowr/desktop-common-ipc-webview`). Desktop and mobile shells inject their native transport strictly into the top-level main frame for allowlisted app origins before your bundle executes.

Create **one** bootstrap module — `src/ipc.ts` — that creates your lazy-connecting IPC client. This is the **only** file in the frontend that mentions `@mrowr/desktop-common-ipc-ws`:

```ts
// src/ipc.ts
import { createIpc } from '@mrowr/desktop-common-ipc';
import { wsTransport } from '@mrowr/desktop-common-ipc-ws';
import { appContract } from '@my-app/contract'; // shared TS contract or Rust-generated Contract IR

export const ipc = createIpc(appContract, {
  // Used ONLY when no host-injected transport is present.
  // Connection is lazy: importing this module in unit tests does not open a socket.
  fallback: () => wsTransport({ url: '/_ipc' }),
});

// Synchronous, typed domain proxies + reserved system bridges
export const { todos, files, host, lifecycle, capabilities, session, endpoint } = ipc;
```

### How Transport Selection Works (Zero Framework Sniffing)
1. **Desktop / Mobile shell (main frame, allowlisted origin):** The shell pre-registers the native in-process `Transport` before `<script>` runs. `createIpc` binds to it immediately; `fallback` is never invoked and zero TCP connections are opened.
2. **Localhost / Hosted SaaS (browser):** No host transport is present; `createIpc` invokes `fallback()` and opens `ws://localhost:.../ _ipc` or `wss://app.example.com/_ipc`.
3. **Delegated iframe:** Child plugins explicitly declare `mode: 'iframe'` (see [§8 Embedding Iframes](#8-multi-window-multi-tab-dialogs--iframes)) so they never race into an unrestricted WebSocket fallback.
4. **Optional tree-shaken desktop-only build:** Pass no `fallback` (or swap a 3-line Vite alias) to exclude `@mrowr/desktop-common-ipc-ws` completely from a desktop bundle. Feature components never change.

### Localhost Dev Proxy (`vite.config.ts`)
Proxy `/_ipc` through Vite so browser `Origin` stays same-origin with your dev backend (matching the backend's default-deny origin check):

```ts
// vite.config.ts
export default defineConfig({
  server: {
    proxy: {
      '/_ipc': { target: 'http://localhost:3000', ws: true },
    },
  },
});
```

---

## 2. Calling RPCs (Request / Response)

Every domain service is exported as a **synchronous** typed proxy. Calls made before `Welcome` completes are queued (bounded queue + TTL; see [Protocol Spec §3](./protocol-and-ir-spec.md#3-frame-catalogue-16-frame-types)) and flushed automatically.

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';
import { todos } from '@/ipc';

// Always pass a single named request object (never positional arguments)
const list = await todos.createList({
  name: 'Groceries',
  idempotencyKey: crypto.randomUUID(), // makes retries safe on network drop
});

// Zero-input calls: omit args for the common case, or pass `{}` before options
const allLists = await todos.listLists();
const allListsAbortable = await todos.listLists({}, { signal: ac.signal, timeoutMs: 5_000 });
```

### Cancellation & Timeouts
Every RPC call accepts `{ signal?: AbortSignal, timeoutMs?: number }` as its final argument:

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

- Aborting while still queued pre-`Welcome` cancels locally immediately.
- Aborting in flight sends a high-priority `Cancel` frame immediately so the backend aborts `ctx.signal` / `ctx.cancel_token()`.

---

## 3. Streams (Download, Upload & Duplex)

All streams are 8-bit clean (`Uint8Array` chunks — never base64), pull-backpressured with symmetric byte-denominated `Credit` frames, and explicitly terminated (`StreamEnd { ok: true }` vs abort).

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
    // Streams with O(chunk) memory — never buffers the full file in JS RAM
    for await (const chunk of files.readStream({ handle }, { signal })) {
      await writer.write(chunk); // backpressures Credit frames automatically if sink slows down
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

> **Large Media (`<video>`, `<audio>`, `<img>`, PDFs):** Do **not** buffer large media into RAM via `new Blob(chunks)`. Use `files.getResourceUrl({ handle })` to obtain an authorized, Range-seekable URL (signed HTTPS URL in SaaS, scoped host scheme URL in desktop/mobile):
> ```tsx
> const { url } = await files.getResourceUrl({ handle });
> return <video src={url} controls />;
> ```

### Client → Server Upload Stream
Client-streaming methods take `(metaInput, byteSource, options?)`. Any `AsyncIterable<Uint8Array>` or `ReadableStream<Uint8Array>` works (including a portable `ReadableStream` reader helper for WebKit engines without `ReadableStream[Symbol.asyncIterator]`):

```ts
import { fromReadableStream } from '@mrowr/desktop-common-ipc';
import { files } from '@/ipc';
import type { ResourceHandle } from '@my-app/contract';

async function uploadToHandle(handle: ResourceHandle, file: File, signal: AbortSignal) {
  // Server commits ONLY when the stream sends an explicit clean StreamEnd { ok: true }.
  // Aborting `signal` or dropping the connection aborts the staged upload cleanly.
  return files.writeStream(
    { handle, contentType: file.type },
    fromReadableStream(file.stream()),
    { signal },
  );
}
```

### Full-Duplex Streams (PTY, LSP, Interactive Sessions)
Any service declaring `direction: 'duplex'` (e.g. a `terminal` service) returns a handle with both a backpressured `send(chunk)` / `close()` sink and an `AsyncIterable` reader:

```ts
// Example using an optional duplex `terminal` service
const term = terminal.attach({ cols: 120, rows: 40 }, { signal: ac.signal });
await term.send(new TextEncoder().encode('ls -la\n'));

for await (const bytes of term) {
  xterm.write(bytes);
}
```

---

## 4. Parameterized Signals & Revisioned Snapshot Sync

Signals live under `.on`, accept a **server-authorized topic object**, and return a `Subscription` handle with both `ready: Promise<void>` (resolves on `SubscribeAck`) and `unsubscribe()`. To avoid missed updates or stale snapshot overwrites while a snapshot is in flight, subscribe first, buffer events during the snapshot fetch, then drain events newer than `snap.rev`:

```tsx
import { useEffect, useState } from 'react';
import { isRpcError } from '@mrowr/desktop-common-ipc';
import type { ItemEvent, TodoItem } from '@my-app/contract';
import { lifecycle, todos } from '@/ipc';

export function TodoListView({ listId }: { listId: string }) {
  const [items, setItems] = useState<TodoItem[]>([]);

  useEffect(() => {
    const ac = new AbortController();
    let loadGen = 0;
    let appliedRev = 0;
    let loading = true;
    let buffered: Array<{ kind: 'added' | 'toggled'; ev: ItemEvent }> = [];

    const applyEvent = (kind: 'added' | 'toggled', { rev, item }: ItemEvent) => {
      if (rev <= appliedRev) return;
      appliedRev = rev;
      setItems((prev) =>
        kind === 'added'
          ? (prev.some((x) => x.id === item.id) ? prev : [...prev, item])
          : prev.map((x) => (x.id === item.id ? item : x)),
      );
    };

    const onEvent = (kind: 'added' | 'toggled', ev: ItemEvent) => {
      if (loading) buffered.push({ kind, ev });
      else applyEvent(kind, ev);
    };

    // 1. Subscribe FIRST so no events can slip between snapshot and stream
    const subAdded = todos.on.itemAdded({ listId }, (ev) => onEvent('added', ev));
    const subToggled = todos.on.itemToggled({ listId }, (ev) => onEvent('toggled', ev));

    const loadSnapshot = async () => {
      const gen = ++loadGen;
      loading = true;
      buffered = [];

      // 2. Await SubscribeAck before reading snapshot
      await Promise.all([subAdded.ready, subToggled.ready]);
      const snap = await todos.listItems({ listId }, { signal: ac.signal });
      if (gen !== loadGen) return; // superseded by newer resync

      appliedRev = snap.rev;
      setItems(snap.items);
      loading = false;
      for (const entry of buffered) applyEvent(entry.kind, entry.ev);
      buffered = [];
    };

    const resync = () => {
      loadSnapshot().catch((err) => {
        if (!isRpcError(err, 'CANCELLED')) console.error(err);
      });
    };

    resync();

    // 3. Re-sync deterministically on reconnect or sequence gap
    const offReconnect = lifecycle.on.reconnected(resync);
    const offGap = subAdded.onGap(resync);

    return () => {
      ac.abort();
      offReconnect();
      offGap();
      subAdded.unsubscribe();
      subToggled.unsubscribe();
    };
  }, [listId]);

  // ...
}
```

---

## 5. Handling Reverse Calls (Host / Server → Client)

Register client handlers under `.handle`. Composition mode is declared in the contract so multiple mounted editors/panes never silently overwrite each other:
- **`mode: 'single'`** (default): throws on duplicate registration within one document.
- **`mode: 'stack'`** (e.g. `host.handle.saveRequested`, `host.handle.backRequested`): LIFO stack — the most recently focused/registered handler runs first; stops at the first `{ handled: true }`.
- **`mode: 'all'`** (e.g. `host.handle.beforeClose`): invokes all registered guards and aggregates `{ allow, reasons }` — **any** `{ allow: false }` vetoes close.

Use a stable ref in React so handlers never unregister/re-register on every keystroke:

```tsx
import { useEffect, useRef } from 'react';
import { host } from '@/ipc';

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

    // In standard web browsers, bridge Cmd/Ctrl+S and synchronous `beforeunload`
    // locally when the host does not own native menu/window-close interception:
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (stateRef.current.isDirty) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      offSave();
      offClose();
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []); // registered once for component lifetime — zero churn gap

  // ...
}
```

---

## 6. Lifecycle, Boot Handshake, Deep Links & Auth Session

### Boot Readiness (`lifecycle.ready()`)
Call `lifecycle.ready()` once on root mount. It is **idempotent per `docId`** (safe under React `StrictMode` double-mount) and sent as a real RPC on every transport:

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

### Boot Fatal Errors vs. Runtime Telemetry
Never wire all `window` `error` / `unhandledrejection` events to kill a healthy window:
- **Pre-mount fatal crashes** (including module parse/import failures before `main.tsx` executes) are captured by the shell's bootstrap script (or a tiny inline `<script>` in `index.html`) calling `lifecycle.reportBootFatal(...)` **only while `!isReady`**.
- **Post-ready errors** use `lifecycle.reportError(...)` (non-fatal telemetry) and React Error Boundaries.

### Unified, Acknowledged Deep Links (`my-app://...` & Universal/App Links)
Both cold-start and warm-start deep links arrive through **one ordered, acknowledged queue** — never replayed on secondary windows, dialogs, or reloads, and never lost during boot:

```tsx
// src/DeepLinkListener.tsx
import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { lifecycle } from '@/ipc';

const ALLOWED_PREFIXES = ['/workspace/', '/settings', '/auth/callback'];

export function DeepLinkListener() {
  const navigate = useNavigate();

  useEffect(() => {
    const sub = lifecycle.on.deepLink(({ deliveryId, route }) => {
      // `route` is already normalized across my-app://..., Universal/App Links, and SaaS URLs.
      // Validate untrusted external links against an allowlist before navigating.
      if (ALLOWED_PREFIXES.some((p) => route.path.startsWith(p))) {
        navigate(`${route.path}${route.query}${route.hash}`);
      }
      void lifecycle.ackDeepLink({ deliveryId });
    });

    return () => sub.unsubscribe();
  }, [navigate]);

  return null;
}
```

> **Path Routing Parity:** Desktop and mobile shells register bundled custom schemes (e.g. `app://main/`) as standard, secure origins with SPA fallback ([Protocol Spec §6](./protocol-and-ir-spec.md#6-trust-model--security-boundaries)). Use standard **HTML5 path routing (`BrowserRouter`)** identically on desktop, mobile, and SaaS — preserving `#section-3` document fragments cleanly without hash-routing collisions.

### Mobile App State & Android Back
```ts
// Pause expensive animations / flush drafts on mobile backgrounding
lifecycle.on.appStateChange((state) => {
  if (state === 'background') flushDrafts();
});

// Intercept Android hardware back button via stack-mode reverse call
host.handle.backRequested(async () => {
  if (!drawerOpen) return { handled: false };
  setDrawerOpen(false);
  return { handled: true };
});
```

### Protocol-Level Auth & Session Lifecycle (Zero 401 Reconnect Loops)
Unauthenticated SaaS visitors connect cleanly with an **anonymous principal** (`session.current.userId === null`) — never hitting HTTP 401 close-code `1006` loops:

```tsx
import { useEffect, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router';
import { session, lifecycle } from '@/ipc';

export function AuthGate({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const principal = useSyncExternalStore(session.on.change, () => session.current);
  const connState = useSyncExternalStore(lifecycle.on.stateChange, () => lifecycle.state);

  // Mid-session logout or org removal pushes an immediate revocation event
  useEffect(() => session.on.revoked(() => navigate('/login')), [navigate]);

  if (connState === 'version_mismatch') {
    return <Banner>New version available. <button onClick={() => location.reload()}>Reload</button></Banner>;
  }
  if (connState === 'reconnecting') return <Banner>Reconnecting...</Banner>;
  if (!principal?.userId) return <LoginScreen onSuccess={(token) => session.reauthenticate({ token })} />;

  return <>{children}</>;
}
```

---

## 7. Reactive Capabilities & Browser User-Activation Parity

Because `Welcome` is asynchronous and capabilities can change on `session.reauthenticate()` or reconnect, **always read capabilities reactively** via `capabilities.on.change` (never a one-shot render read):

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
import { files } from '@/ipc';

export function OpenFileButton({ onLoaded }: { onLoaded: (text: string) => void }) {
  const canUseNativePicker = useCapability('files', 'pickFile');

  // Check capability synchronously inside the click handler BEFORE any `await`
  // so standard browser APIs (<input type="file">, window.open, navigator.clipboard)
  // preserve browser transient user activation!
  const handleOpen = async () => {
    if (canUseNativePicker) {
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

### Drag-and-Drop Parity
On desktop/mobile hosts, native OS drops deliver server-scoped `ResourceHandle`s strictly to the drop-target view (`Target.view(scope, viewId)` — never broadcast to other windows):

```ts
host.on.filesDropped({}, ({ handles }) => openHandles(handles));
```

In standard browsers without native path hooks, HTML5 `onDrop` yields DOM `File` objects uploaded directly via `files.writeStream(...)`.

---

## 8. Multi-Window, Multi-Tab, Dialogs & Iframes

### Reactive Endpoint Identity & Modal Dialog Results
Inspect `endpoint.current` (`viewKind: 'window' | 'tab' | 'dialog' | 'iframe'`, `viewId`, `windowId`, `tabId`) reactively to adapt dialog chrome or track tab tear-off:

```ts
import { capabilities, host } from '@/ipc';

// Opener view: open a dialog and await its typed close result without blocking any thread
async function openQuickAdd(): Promise<{ createdListId?: string } | undefined> {
  if (!capabilities.has('host', 'openView')) {
    return openInPageModal();
  }

  const { viewId } = await host.openView({ route: '/quick-add', target: 'dialog' });

  return new Promise((resolve) => {
    const sub = host.on.viewClosed({ viewId }, ({ result }) => {
      sub.unsubscribe();
      resolve(result as { createdListId?: string } | undefined);
    });
  });
}

// Inside the /quick-add dialog view:
await host.closeView({ result: { createdListId: list.id } });
```

### Embedding Iframes Safely (Server-Minted Grants, Zero Sandbox Escape)
Never combine `sandbox="allow-scripts allow-same-origin"` with a same-origin plugin URL. Host untrusted plugins either on a **distinct origin** (`https://plugins.example.com` or `app-plugin-<id>://`) or in an **opaque sandbox** (`sandbox="allow-scripts"`, `allowOpaqueOrigin: true`).

```tsx
// Parent page
import { useEffect, useRef } from 'react';
import { ipc } from '@/ipc';

export function PluginFrame({ src, pluginOrigin }: { src: string; pluginOrigin: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const el = iframeRef.current;
    if (!el) return;
    if (pluginOrigin === window.location.origin || new URL(src).origin !== pluginOrigin) {
      throw new Error('Plugin iframe must run on a distinct origin from the parent app');
    }

    // 1. Mints a server-verified attenuated grant bound to parent sessionId.
    // 2. Waits for child's `@mrowr/ipc:frame-ready` beacon (re-runs on every navigation/load,
    //    revoking the prior sub-session automatically).
    // 3. Transfers a MessagePort and runs heartbeat liveness checks.
    // `lifecycle.*` and `.handle.*` are denied by default unless explicitly listed.
    const detach = ipc.attachIframe(el, {
      targetOrigin: pluginOrigin, // distinct origin (or omit allow-same-origin + pass allowOpaqueOrigin: true)
      frameLabel: 'plugin-preview',
      allow: {
        todos: { calls: ['listLists', 'listItems'], signals: ['itemAdded'] },
      },
    });

    return detach;
  }, [src, pluginOrigin]); // reattaches & revokes on any src or origin change

  return <iframe ref={iframeRef} src={src} sandbox="allow-scripts allow-same-origin" />;
}
```

Inside the plugin iframe, declare `mode: 'iframe'` explicitly so it waits for the parent `MessagePort` and never races into a WebSocket fallback:

```ts
// Plugin iframe bootstrap
import { createIpc } from '@mrowr/desktop-common-ipc';
import { appContract } from '@my-app/contract';

export const pluginIpc = createIpc(appContract, {
  mode: 'iframe',
  parentOrigin: 'https://app.example.com', // or parent's expected origin
});
```

---

## 9. Hybrid Desktop + Cloud SaaS Mode (Two Peers)

A desktop/mobile app that uses **local OS services** (files, menus, tray, SQLite cache) alongside a **remote SaaS cloud backend** simply instantiates two typed clients — zero hacks, zero local TCP:

```ts
// src/ipc.ts (hybrid desktop + cloud app)
export const hostIpc = createIpc(hostContract); // native in-process webview transport (zero TCP)
export const cloudIpc = createIpc(cloudContract, {
  transport: wsTransport({ url: 'wss://api.example.com/_ipc' }),
});
```

For OAuth / SSO login inside desktop/mobile custom-scheme shells: open the system browser for PKCE sign-in → OS routes `my-app://auth/callback?code=...` via `hostIpc.lifecycle.on.deepLink` → exchange code and call `cloudIpc.session.reauthenticate({ token })`.

---

## 10. Structured Error Handling

`isRpcError` supports both narrowing (`isRpcError(err)`) and code matching (`isRpcError(err, 'CONFLICT')`):

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';
import { todos } from '@/ipc';

try {
  await todos.createList({ name });
} catch (err) {
  if (!isRpcError(err)) throw err;

  switch (err.code) {
    case 'LIST_LIMIT_REACHED': // typed service error from contract (`err.details.max`)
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
      // Retry ONLY idempotent operations or calls carrying an idempotencyKey
      showToast(err.message);
  }
}
```

---

## 11. Testing Frontend Code

### Parallel Unit & Component Tests (Scoped Clients, < 10ms, Zero Sockets)
Prefer scoped `createIpc(appContract, { transport })` instances in parallel tests (or call `ipc.reset()` in `afterEach` if testing the module singleton):

```ts
import { describe, test, expect } from 'bun:test';
import { createIpc } from '@mrowr/desktop-common-ipc';
import { createMemoryPair, createMockRouter } from '@mrowr/desktop-common-ipc/testing';
import { appContract } from '@my-app/contract';

test('creates a list and receives subscribed signal deterministically', async () => {
  const router = createMockRouter(appContract, {
    todos: {
      createList: ({ name }, ctx) => {
        const list = { id: '2', name, itemCount: 0 };
        ctx.emit('listAdded', { rev: 1, list });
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
  expect(created.name).toBe('Groceries');
  expect(seen).toEqual(['Groceries']);

  sub.unsubscribe();
  pair.close();
});
```

### Browser & Desktop E2E Tests
Run your Playwright suite against `http://localhost:5173` backed by your real Bun or Rust WS server (awaiting `router.waitForReady()` instead of sleeps). For Chromium-based desktop shells, the same Playwright specs run over CDP; on WKWebView platforms (macOS/iOS), run native WebDriver / host UI tests alongside the shared browser E2E suite.

---

## 12. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** isolate `createIpc` + `wsTransport` in `src/ipc.ts` and import domain proxies (`todos`, `files`, `host`, `lifecycle`, `capabilities`, `session`, `endpoint`) everywhere else.
- **DO** read capabilities reactively (`useCapability` / `capabilities.on.change`) and check them synchronously before any `await` in browser click handlers.
- **DO** subscribe first (`await sub.ready`) and track `rev` when combining snapshots with live signals.
- **DO** call `lifecycle.ready()` on root mount, keep `.handle.*` callbacks behind stable refs, and validate deep-link routes before `navigate()`.
- **DO** use `files.getResourceUrl({ handle })` for large `<video>`/`<img>` media and binary streams for data transfer.
- **DO NOT** import `@mrowr/desktop-common-ipc-webview` or sniff shell globals (`window.__...`, `navigator.userAgent`).
- **DO NOT** combine `sandbox="allow-scripts allow-same-origin"` with same-origin plugin content.
- **DO NOT** wire post-ready `window` `error`/`unhandledrejection` events to `lifecycle.reportBootFatal`.
- **DO NOT** redirect `FORBIDDEN` to `/login`, or blindly retry non-idempotent mutations on `TIMEOUT`/`DISCONNECTED`.
- **DO NOT** pass raw filesystem paths to `files.*` — always operate on server-issued `ResourceHandle`s.
