# Frontend Authoring Guide (`@mrowr/desktop-common-ipc`)

This guide covers building a web frontend against `@mrowr/desktop-common-ipc` so the **exact same UI codebase** runs unchanged:

- on `localhost` during development (via WebSockets),
- hosted as a public SaaS web app (via `wss://`),
- embedded inside a desktop or mobile webview shell (via native in-process bindings — **zero TCP**),
- inside nested/sandboxed iframes, and
- in headless unit/component tests (in-memory, zero sockets).

---

## 1. Installation & One-File Bootstrap

Install the core package and the WebSocket fallback transport in your frontend workspace:

```bash
bun add @mrowr/desktop-common-ipc @mrowr/desktop-common-ipc-ws
```

> **Never install or import a desktop/webview transport package** (such as `@mrowr/desktop-common-ipc-webview`). When your frontend runs inside a desktop or mobile app, the host shell injects its native transport automatically before your bundle executes.

Create **one** bootstrap module — `src/ipc.ts` — that wires your contract to `createIpc`. This is the **only** file in the entire frontend that mentions `@mrowr/desktop-common-ipc-ws`:

```ts
// src/ipc.ts
import { createIpc } from '@mrowr/desktop-common-ipc';
import { wsTransport } from '@mrowr/desktop-common-ipc-ws';
import { appContract } from '@my-app/contract'; // shared TS contract or Rust-generated contract

export const ipc = createIpc(appContract, {
  // Used ONLY when no host transport (desktop/mobile webview or parent iframe) was injected.
  // Relative URL resolves to ws://localhost:.../ in dev and wss://your-domain/... in SaaS.
  fallback: () => wsTransport({ url: '/_ipc' }),
});

// Export synchronous, typed domain proxies + reserved bridges
export const { todos, files, shell, lifecycle, capabilities } = ipc;
```

### How Transport Selection Works (Zero Conditionals in Your Code)
1. **Desktop / Mobile shell:** The shell pre-registers an in-process native `Transport` before your `<script>` executes. `createIpc` binds to it immediately; `fallback` is never called and no WebSocket or TCP connection is opened.
2. **Embedded iframe:** If a parent page attached this iframe via `ipc.attachIframe(...)`, `createIpc` binds to the transferred `MessagePort`; `fallback` is never called.
3. **Localhost / Hosted SaaS:** No host transport exists, so `createIpc` invokes `fallback()` and connects over WebSocket to `/_ipc`.
4. **Optional tree-shaken desktop-only build:** If you want `@mrowr/desktop-common-ipc-ws` completely excluded from a desktop bundle, pass no `fallback` in a 3-line target entrypoint (or swap a Vite alias for `./ipc-fallback`). Feature components never change.

### Localhost Dev Proxy (`vite.config.ts`)
Keep the relative `/_ipc` path working in local development by proxying WebSocket upgrades to your Bun or Rust backend:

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

Every domain service is exported as a **synchronous** typed object. You do **not** need top-level `await`, React Context providers, or `if (!todos) return` null guards — calls made before the `Welcome` handshake completes are queued automatically and flushed once connected.

```ts
import { todos } from '@/ipc';

// Always pass a single named request object (never positional arguments)
const list = await todos.createList({ name: 'Groceries' });
const items = await todos.listItems({ listId: list.id });

// Zero-argument methods take no argument
const allLists = await todos.listLists();
```

### Cancellation & Timeouts
Every RPC method accepts an optional second options object `{ signal?: AbortSignal, timeoutMs?: number }`:

```ts
const ac = new AbortController();

try {
  const results = await todos.search(
    { query: 'milk', limit: 50 },
    { signal: ac.signal, timeoutMs: 5_000 },
  );
} catch (err) {
  if (isRpcError(err) && err.code === 'CANCELLED') return;
  throw err;
}
```

Aborting `ac` sends a `Cancel` frame to the backend immediately so Bun (`ctx.signal`) or Rust (`ctx.cancel_token()`) stops in-flight DB queries or file scans.

---

## 3. Consuming & Sending Streams (Binary & Structured)

Streams replace polling loops, manual file-handle APIs, and base64 blobs with native `AsyncIterable` streams carrying built-in pull backpressure and cancellation.

### Server → Client Stream (`for await`)
```ts
import { files } from '@/ipc';

async function loadPreview(path: string, signal: AbortSignal): Promise<Blob> {
  const chunks: Uint8Array[] = [];

  for await (const chunk of files.readStream({ path }, { signal })) {
    // `chunk` is a real Uint8Array (raw binary frame — never base64)
    chunks.push(chunk);
  }

  return new Blob(chunks);
}
```

- Breaking out of `for await` or aborting `signal` sends a `Cancel` frame and closes the backend file/stream immediately.
- Backpressure is automatic: if your consumer pauses while rendering or writing to IndexedDB, the client stops issuing `Credit` frames and the backend pauses reading.

### Client → Server Upload Stream
```ts
import { files } from '@/ipc';

async function uploadBrowserFile(path: string, file: File, signal: AbortSignal) {
  // Pass any AsyncIterable<Uint8Array> (ReadableStream is async-iterable in modern browsers)
  const { bytesWritten, sha256 } = await files.writeStream(
    { path, contentType: file.type },
    file.stream(),
    { signal },
  );
  return { bytesWritten, sha256 };
}
```

---

## 4. Subscribing to Typed Signals (Server → Client Push)

Signals live under the `.on` namespace of each domain service so autocomplete cleanly separates callable methods (`todos.createList`) from subscriptions (`todos.on.itemAdded`).

```tsx
import { useEffect, useState } from 'react';
import { todos, type TodoItem } from '@/ipc';

export function TodoListView({ listId }: { listId: string }) {
  const [items, setItems] = useState<TodoItem[]>([]);

  useEffect(() => {
    const ac = new AbortController();

    todos.listItems({ listId }, { signal: ac.signal })
      .then(setItems)
      .catch((err) => {
        if (!isRpcError(err, 'CANCELLED')) console.error(err);
      });

    // Each subscription returns an unsubscribe cleanup function
    const unsubAdded = todos.on.itemAdded((item) => {
      if (item.listId === listId) setItems((prev) => [...prev, item]);
    });

    const unsubToggled = todos.on.itemToggled((item) => {
      if (item.listId === listId) {
        setItems((prev) => prev.map((x) => (x.id === item.id ? item : x)));
      }
    });

    return () => {
      ac.abort();
      unsubAdded();
      unsubToggled();
    };
  }, [listId]);

  // ...
}
```

### Subscription Semantics
- **Demand-driven:** Subscribing sends a `Subscribe` frame to the backend; unsubscribing the last listener for a signal sends `Unsubscribe`. Unsubscribed tabs receive zero traffic for that signal.
- **Auto-resubscribe on reconnect:** If the underlying transport drops and reconnects, `@mrowr/desktop-common-ipc` automatically re-subscribes all active `.on.*` listeners. Pair with `lifecycle.on.reconnected` to resync missed state:

```ts
useEffect(() => {
  return lifecycle.on.reconnected(() => {
    todos.listItems({ listId }).then(setItems);
  });
}, [listId]);
```

---

## 5. Handling Reverse Calls (Host / Server → Client)

Some user journeys require the host or backend to **ask a specific view a question and await its answer** — for example:
- Menu bar / OS shortcut `File → Save` asking the active view if an editor handled saving.
- Closing a window or native tab asking the view whether it has unsaved changes.

Register typed client handlers under `.handle`:

```tsx
import { useEffect } from 'react';
import { shell } from '@/ipc';

export function DocumentEditor({ isDirty, saveNow }: Props) {
  useEffect(() => {
    // Intercept native/menu Save only while this editor is mounted
    const offSave = shell.handle.saveRequested(async () => {
      await saveNow();
      return { handled: true };
    });

    // Guard tab/window close when dirty
    const offClose = shell.handle.beforeClose(async () => {
      if (!isDirty) return { allow: true };
      return { allow: false, reason: 'You have unsaved changes.' };
    });

    return () => {
      offSave();
      offClose();
    };
  }, [isDirty, saveNow]);

  // ...
}
```

If no handler is mounted for a reverse call, the client automatically replies with `{ code: 'NOT_FOUND' }` (or falls through cleanly on the host). Reverse calls work identically over native webview IPC, WebSockets, and iframe `MessagePort` relays.

---

## 6. Lifecycle, Boot Handshake & Deep Links

### Boot Readiness (`lifecycle.ready()`)
Call `lifecycle.ready()` once after your root view mounts. It is always sent as a real RPC on every transport — never omit it:

```tsx
// src/App.tsx
import { useEffect } from 'react';
import { lifecycle } from '@/ipc';

export function App() {
  useEffect(() => {
    lifecycle.ready();
  }, []);

  // ...
}
```

- In desktop/mobile shells, this dismisses the view's loading splash / reveals a hidden window and cancels the boot watchdog timer.
- In E2E tests, test runners can await `server.waitForReady()` instead of flaky sleeps.
- In SaaS, the server can record time-to-interactive or ignore it cleanly.

### Immediate Fatal Error Reporting
Wire global pre-mount errors to `lifecycle.reportFatal` in `src/main.tsx` so a broken bundle surfaces immediately instead of hanging until a watchdog timeout:

```ts
// src/main.tsx
import { lifecycle } from '@/ipc';

window.addEventListener('error', (e) => {
  lifecycle.reportFatal({ message: e.message, stack: e.error?.stack });
});
window.addEventListener('unhandledrejection', (e) => {
  lifecycle.reportFatal({ message: String(e.reason) });
});
```

### Deep Links (`my-app://some-deeply/nested#whatever`) & Custom Schemes
Deep links must work identically across **cold launch** (app started from clicking a link), **warm launch** (app already running, second instance hands off the link), and **normal browser URLs** in SaaS:

```tsx
// src/DeepLinkRouter.tsx
import { useEffect } from 'react';
import { useNavigate } from 'react-router';
import { lifecycle, type DeepLink } from '@/ipc';

function toAppRoute(link: DeepLink): string {
  // Example: my-app://workspace/42/doc/9?tab=comments#section-3
  //   -> host: 'workspace', path: '/42/doc/9', query: '?tab=comments', hash: '#section-3'
  const prefix = link.host ? `/${link.host}` : '';
  return `${prefix}${link.path}${link.query}${link.hash}`;
}

export function DeepLinkListener() {
  const navigate = useNavigate();

  useEffect(() => {
    // 1. Cold-launch deep link (race-free: buffered until queried)
    lifecycle.getLaunchContext().then(({ deepLink }) => {
      if (deepLink) navigate(toAppRoute(deepLink), { replace: true });
    });

    // 2. Warm-launch deep links while running (routed to active window/tab)
    return lifecycle.on.deepLink((deepLink) => {
      navigate(toAppRoute(deepLink));
    });
  }, [navigate]);

  return null;
}
```

> **Custom Asset Schemes Note:** Desktop/mobile shells often serve bundled UI over custom schemes (e.g. `app://main/`), where browser `fetch('app://...')` and `history.pushState` can behave differently from `https://`. Because `@mrowr/desktop-common-ipc` never depends on `fetch()` or `ws://` when host-injected, IPC calls and binary streams are unaffected by custom-scheme restrictions. Use **hash routing** (or the shell's configured router mode) if your desktop shell serves from a scheme-only origin, and load dynamic binary/JSON data via IPC streams/calls rather than `fetch()` to local custom URLs.

### Connection State Banner
```tsx
const [connState, setConnState] = useState(lifecycle.state);

useEffect(() => lifecycle.on.stateChange(setConnState), []);

// Works uniformly on every transport (reconnecting banner appears only when a transport actually drops)
if (connState === 'reconnecting') return <Banner>Reconnecting...</Banner>;
```

---

## 7. Capability Discovery (Graceful Degradation Without Transport Checks)

Never branch on "am I in a desktop app or a browser?" Instead, ask `capabilities.has(...)` — populated synchronously from the `Welcome` handshake based on what the connected server actually mounted and permitted for this endpoint:

```tsx
import { capabilities, files } from '@/ipc';

export function OpenFileButton({ onLoaded }: { onLoaded: (text: string) => void }) {
  const canUseNativePicker = capabilities.has('files', 'pickFile');

  const handleOpen = async () => {
    if (canUseNativePicker) {
      const picked = await files.pickFile({ accept: ['.md', '.txt'] });
      if (!picked.cancelled) {
        const { text } = await files.readText({ handle: picked.handles[0] });
        onLoaded(text);
      }
      return;
    }

    // Standard browser fallback when the server/iframe does not expose native pickers
    const file = await pickViaHtmlInput('.md,.txt');
    if (file) onLoaded(await file.text());
  };

  return <button onClick={handleOpen}>Open File</button>;
}
```

This single pattern handles:
- Desktop/mobile shells with native OS file pickers (`capabilities.has('files', 'pickFile') === true`)
- SaaS browsers without server-side OS pickers (`false`)
- Localhost dev servers running on the developer's machine (can opt in to `true` or `false`!)
- Sandboxed iframes where the parent page intentionally withheld `files` (`false`)

---

## 8. Multi-Window, Multi-Tab, Dialogs & Iframes

### Multiple Windows, Native Tabs & Webview Dialogs
Your frontend code requires **zero special handling** for multiple windows or native tabs:
- Each window, native tab, or dialog boots its own instance of the page, gets a unique `EndpointId`, calls `lifecycle.ready()`, and subscribes to signals normally.
- Opening a new view (window, tab, or dialog) is a standard agnostic RPC when supported:
  ```ts
  if (capabilities.has('shell', 'openView')) {
    await shell.openView({ route: '/settings', target: 'dialog' });
  } else {
    navigate('/settings');
  }
  ```
- Set `document.title` reactively — desktop shells use it for window/tab titles and browsers use it for tab titles.

### Embedding Iframes (Sandboxed Widgets, Plugins, Split Previews)
Parent pages expose a **narrowed capability subset** to any `<iframe>` using `ipc.attachIframe`. This works identically in desktop shells, mobile shells, localhost, and hosted SaaS:

```tsx
// Parent page
import { useEffect, useRef } from 'react';
import { ipc } from '@/ipc';

export function PluginFrame({ src, origin }: { src: string; origin: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const el = iframeRef.current;
    if (!el) return;

    // Transfers a MessagePort to the iframe and relays frames with a distinct frameId.
    // The iframe can ONLY access the explicitly allowed services/methods.
    const detach = ipc.attachIframe(el, {
      targetOrigin: origin,
      frameId: 'plugin-preview',
      allow: {
        todos: ['listLists', 'listItems', 'on.itemAdded'],
        theme: '*',
      },
    });

    return detach;
  }, [origin]);

  return <iframe ref={iframeRef} src={src} sandbox="allow-scripts allow-same-origin" />;
}
```

Inside the iframe, the plugin uses the **exact same `createIpc(contract)` API** — `capabilities.has('files')` returns `false`, calling any disallowed method fails with `FORBIDDEN`, and the backend sees `ctx.endpoint.frameId === 'plugin-preview'` and `ctx.endpoint.parentClientId`.

---

## 9. Structured Error Handling

Always narrow errors with `isRpcError` and switch on `err.code` (never parse error message strings):

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';

try {
  await todos.renameList({ listId, name });
} catch (err) {
  if (!isRpcError(err)) throw err;

  switch (err.code) {
    case 'CONFLICT':
      showInlineError('A list with that name already exists.');
      break;
    case 'FORBIDDEN':
    case 'UNAUTHENTICATED':
      redirectToLogin();
      break;
    case 'CAPABILITY_UNAVAILABLE':
      showFallbackUi();
      break;
    case 'CANCELLED':
      return;
    default:
      if (err.retryable) scheduleRetry();
      else showToast(err.message);
  }
}
```

---

## 10. Testing Frontend Code

### Unit & Component Tests (In-Memory, < 10ms, Zero Sockets)
Use `@mrowr/desktop-common-ipc/testing` to pair your real `ipc` client with either a mock router or your real Bun router in memory:

```ts
import { describe, test, expect, beforeEach } from 'bun:test';
import { createMemoryPair, createMockRouter } from '@mrowr/desktop-common-ipc/testing';
import { appContract } from '@my-app/contract';
import { ipc, todos } from '@/ipc';

beforeEach(() => {
  const router = createMockRouter(appContract, {
    todos: {
      listLists: () => [{ id: '1', name: 'Inbox', itemCount: 0 }],
      createList: ({ name }, ctx) => {
        const list = { id: '2', name, itemCount: 0 };
        ctx.emit('listAdded', list);
        return list;
      },
    },
  });

  const { clientTransport, mountServer } = createMemoryPair();
  mountServer(router);
  ipc.useTransport(clientTransport); // overrides transport cleanly — no module mocking
});

test('creates a list and receives signal', async () => {
  const seen: string[] = [];
  const off = todos.on.listAdded((l) => seen.push(l.name));

  const created = await todos.createList({ name: 'Groceries' });
  expect(created.name).toBe('Groceries');
  expect(seen).toEqual(['Groceries']);
  off();
});
```

### Browser & Desktop E2E Tests (Same Playwright Specs)
Because your UI calls `lifecycle.ready()` and has zero transport conditionals, the **exact same Playwright test suite** runs against:
1. `http://localhost:5173` backed by your real Bun or Rust server over WebSockets, and
2. your packaged desktop shell via CDP / WebDriver.

---

## 11. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** centralize `createIpc` in a single module (`src/ipc.ts`) and import domain proxies (`todos`, `files`, `lifecycle`, `capabilities`) everywhere else.
- **DO** call `lifecycle.ready()` once on root mount and wire `lifecycle.reportFatal()` in `main.tsx`.
- **DO** pass `AbortSignal` on effect-driven calls/streams and unsubscribe all `.on.*` and `.handle.*` listeners on cleanup.
- **DO** use `capabilities.has(service, feature)` for optional host capabilities.
- **DO** use binary streams (`readStream` / `writeStream`) for files and large payloads instead of base64 strings.
- **DO NOT** import `@mrowr/desktop-common-ipc-webview` or check window globals (`window.__...`, `navigator.userAgent`) anywhere in frontend code.
- **DO NOT** pass positional arguments to RPC calls — always pass the typed request object.
- **DO NOT** wrap calls in `if (!bridge) return` null checks or store bridge proxies inside React state.
- **DO NOT** call `fetch()` against custom desktop schemes (`app://...`) to read backend data; use IPC calls/streams.
- **DO NOT** swallow capability errors with blind `.catch(() => {})` — check `capabilities.has(...)` or inspect `err.code`.
