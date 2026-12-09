# Frontend Authoring Guide (`@mrowr/desktop-common-ipc`)

Build your web UI once against `@mrowr/desktop-common-ipc`. The exact same components and feature packages run unchanged on `localhost`, hosted SaaS, embedded desktop/mobile shells (native in-process bindings — **zero TCP**), sandboxed iframes, and in-memory unit tests — with **zero transport imports** and **no monolithic app contract**.

---

## 1. Connection Bootstrap & Composable Service Contracts

Install **one** IPC package on the frontend, plus its `zod` peer dependency:

```bash
bun add @mrowr/desktop-common-ipc zod
```

**Toolchain floors:** TypeScript **≥ 7.0**, `zod` **`^4.6`** (the peer range) and, for the `/react` hooks, React **≥ 19** (`^19`). The desktop shell's own floors (the WebView2 Evergreen Runtime on Windows, macOS 12 or later, Bun ≥ 1.4.2 with `@n1h/sweetview-webview-bun`) are the backend guide's concern; frontend code never depends on them.

> Never install or import a transport or webview package (`@mrowr/desktop-common-ipc-ws`, `@mrowr/desktop-common-ipc-webview`) in frontend code. Desktop/mobile shells inject their native transport automatically before your bundle runs, and the core client uses the browser's built-in `WebSocket` automatically when running standalone in a browser.

### Connection Only (`src/ipc.ts`)
`src/ipc.ts` configures only the connection — it does **not** import or couple to any app service contracts:

```ts
// src/ipc.ts
import { createIpc, hostService, type IpcClient } from '@mrowr/desktop-common-ipc';

// Vite HMR re-runs this module: keep the live client (and its connection) instead of opening a second one.
// Changing the options below takes a full page reload.
export const ipc: IpcClient =
  import.meta.hot?.data.ipc ??
  createIpc({
    authProvider: () => ({ token: getInMemoryAccessToken() }), // return {} for HttpOnly cookies
    // Used ONLY in standalone browsers (dev/SaaS); ignored when a desktop/mobile shell injects native IPC.
    // Desktop-only apps omit `fallbackUrl` entirely so `createIpc()` fails closed outside a shell.
    fallbackUrl: '/_ipc',
  });
if (import.meta.hot) import.meta.hot.data.ipc = ipc;

export const host = ipc.use(hostService); // framework-owned optional host bridge (zero app-contract coupling)
export const { lifecycle, capabilities, session, endpoint } = ipc;
```

- **Desktop / mobile:** Shell pre-registers the native in-process binding in the top frame of `shell.appOrigin` → `fallbackUrl` is ignored, zero TCP ports. Create the client in the top-level document only: a same-origin `<iframe>` or a Web Worker of a packaged desktop page gets no binding, and there `fallbackUrl` is skipped as well, so such a client stays `closed` instead of opening a socket.
- **Standalone browser (localhost / SaaS):** Connects to `/_ipc` automatically (`ws://` via Vite proxy in dev; `wss://` in prod). Proxy `/_ipc` in `vite.config.ts` (`server.proxy['/_ipc'] = { target: 'http://127.0.0.1:3000', ws: true }`). With cookie sign-in (§6), proxy `/login` and `/logout` to the same server too (`server.proxy['/login'] = 'http://127.0.0.1:3000'`, likewise `/logout`), so the session cookie is set on the page's own origin and the next WebSocket carries it.
- **Lazy connect:** Importing `@/ipc` in tests never opens a connection; the first call, stream, subscription, `lifecycle.ready()`, bridge listener (any `.on.*` of `lifecycle`, `capabilities`, `session` or `endpoint`), or mounted React hook (`useSession`, `useSyncedResource`, …) initiates the handshake automatically.
- **Bridges are stable:** `lifecycle`, `capabilities`, `session` and `endpoint` are the same objects for the client's lifetime, and `state`, `current` and `ready` are live getters, so destructuring them above is safe.

### Bind Services Per Feature, Package, or Plugin (`ipc.use(...)`)
Any app feature, standalone npm UI package, or lazy-loaded plugin binds only the service contract(s) it owns. `ipc.use(service)` is synchronous, cached, and idempotent — no central `appContract` bag, no React Context providers, no `if (!todos) return` null guards:

```ts
// src/features/todos/ipc.ts
import { todosService } from '@my-app/todos-contract';
import { ipc } from '@/ipc';

export const todos = ipc.use(todosService);
```

```ts
// Inside a standalone reusable UI package (@my-org/todos-ui) — accepts any IpcClient (no `@/ipc` singleton import):
import type { IpcClient } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';

export const bindTodos = (client: IpcClient) => client.use(todosService);
```

```ts
// src/features/files/ipc.ts
import { filesService } from '@my-app/files-contract';
import { ipc } from '@/ipc';

export const files = ipc.use(filesService);
```

```ts
// src/features/auth/ipc.ts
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

// Defaulted fields (`limit` defaults to 50) may be omitted
const ac = new AbortController();
const results = await todos.search({ query: 'milk' }, { signal: ac.signal, timeoutMs: 5_000 });
```

Aborting `ac` propagates cancellation to the backend (`ctx.signal` in Bun / `ctx.cancel_token()` in Rust); already-committed mutations still finish cleanly. Calls made while the client is offline or reconnecting wait in a queue (like Socket.IO's send buffer) and are sent once it reconnects; without `timeoutMs` they wait indefinitely, so pass `timeoutMs` or a `signal` to bound them. A call already in flight when the connection drops rejects with retryable `DISCONNECTED`. Each client runs at most 128 calls, 16 streams and 256 subscriptions at once; anything beyond that simply waits in its queue, so you never see `RATE_LIMITED` for being busy, and a slow network never disconnects you for having many large replies in flight (the server holds them, and starts new work once your side catches up). Calls, events and stream data share one ordered connection, so while a large upload or download is running on a slow link a call can take longer: its request or reply waits behind at most about 2 MiB of that transfer's data in the sender's queue plus whatever the socket and the operating system's network buffers already hold (typically a few MiB in all, a few seconds at 10 Mbps), and never behind the whole transfer.

---

## 3. Binary Streams & Media URLs

Streams deliver raw `Uint8Array` chunks (never base64) with automatic pull backpressure and cancellation.

### Download & Upload Streams
```ts
import { fromReadableStream, type ResourceHandle } from '@mrowr/desktop-common-ipc';
import { files } from '@/features/files/ipc';

// Server -> Client download (O(chunk) memory) into any WritableStream, e.g. a File System Access file
async function downloadTo(handle: ResourceHandle, sink: WritableStream<Uint8Array>, signal: AbortSignal) {
  const writer = sink.getWriter();
  try {
    for await (const chunk of files.readStream({ handle }, { signal })) await writer.write(chunk);
    await writer.close();
  } catch (err) {
    await writer.abort(err).catch(() => {});
    throw err;
  }
}

// Client -> Server upload (acquires scoped handle; server commits ONLY on clean EOF)
async function uploadBrowserFile(file: File, signal: AbortSignal, onProgress?: (fraction: number) => void) {
  const { handle } = await files.createUploadHandle(
    { filename: file.name, contentType: file.type || undefined },
    { signal },
  );
  // Progress: count bytes as the library pulls them. It pulls only within the server's credit, so this runs at most
  // one window (1 MiB) plus one source chunk ahead of what the server has received.
  let sent = 0;
  const counted = async function* () { for await (const c of fromReadableStream(file.stream())) { sent += c.byteLength; onProgress?.(sent / (file.size || 1)); yield c; } };
  return files.writeStream({ handle }, counted(), { signal });
}
```

A stream moves at most 1 MiB per round trip (its fixed window), so over a WAN an upload or download runs at roughly 0.5–1 MiB per RTT: about 5–10 MiB/s at 100 ms, half that at 200 ms. That is plenty for documents and media; for multi-gigabyte transfers to a cloud server, have the backend hand out a presigned object-storage URL and upload to it directly.

### Large Media (`<video>`, `<audio>`, `<img>`, PDFs)
Never buffer large media into RAM via `new Blob(chunks)`. Request an authorized, Range-seekable URL (served from an isolated media origin) and, if the element reports an error, fetch a fresh URL and resume where it stopped (a signed URL can expire during a long session, which shows up as an `error` on the next seek):

```tsx
import { useEffect, useRef, useState } from 'react';
import { isRpcError, type ResourceHandle } from '@mrowr/desktop-common-ipc';
import { files } from '@/features/files/ipc';

// Keyed by handle, so a new file starts with fresh state (no stale URL, position or retry count)
export const VideoPlayer = ({ handle }: { handle: ResourceHandle }) => <HandleVideo key={handle} handle={handle} />;

function HandleVideo({ handle }: { handle: ResourceHandle }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; retryable: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0); // bumped to fetch a fresh signed URL
  const resume = useRef({ at: 0, failures: 0, playing: false });

  useEffect(() => {
    const ac = new AbortController();
    files
      .getResourceUrl({ handle }, { signal: ac.signal, timeoutMs: 15_000 }) // offline: a retryable TIMEOUT, not a silent wait
      .then((r) => { if (!ac.signal.aborted) setUrl(r.url); })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setError({ message: isRpcError(err) ? err.message : 'Could not load the video.', retryable: isRpcError(err) && err.retryable });
      });
    return () => ac.abort();
  }, [handle, attempt]);

  const reload = () => { setUrl(null); setError(null); setAttempt((n) => n + 1); };
  if (error) {
    const retry = () => { resume.current.failures = 0; reload(); }; // a manual retry starts a fresh budget
    return <p role="alert">{error.message} {error.retryable && <button onClick={retry}>Retry</button>}</p>;
  }
  if (!url) return null;
  return (
    <video
      key={attempt} // a fresh element per URL, even when a grant URL re-signs to the identical string
      src={url}
      controls
      onLoadedMetadata={(e) => {
        const v = e.currentTarget;
        v.currentTime = resume.current.at;
        // Keep playing if it was playing when the old URL failed (a refused autoplay just leaves it paused)
        if (resume.current.playing) v.play().catch(() => {});
      }}
      // Playback got past the point where it last failed, so the fresh URL works: give the next expiry a fresh budget
      // (a session of many hours refreshes as often as it needs; a truncated file never gets past that point)
      onTimeUpdate={(e) => { if (e.currentTarget.currentTime > resume.current.at + 1) resume.current.failures = 0; }}
      onError={(e) => {
        const v = e.currentTarget;
        if (v.error?.code === MediaError.MEDIA_ERR_DECODE) {
          setError({ message: 'This video file is damaged.', retryable: false }); // a fresh URL serves the same bytes
        } else if (++resume.current.failures > 3) {
          setError({ message: 'This video stopped loading.', retryable: true }); // e.g. a truncated file: stop refreshing
        } else {
          resume.current.at = v.currentTime || resume.current.at; // an element that failed before loading reports 0
          // The user had not paused it: keep playing on the fresh URL. A fresh element that fails before its metadata
          // loads is always paused, so it keeps the state of the element that was actually playing.
          if (v.readyState >= HTMLMediaElement.HAVE_METADATA) resume.current.playing = !v.paused;
          reload(); // the URL may have expired: fetch a fresh one and resume here
        }
      }}
    />
  );
}
```

For canvas or WebGL (`drawImage`), pdf.js, or a `fetch` with a `Range` header, the media origin must send CORS headers for your page: the desktop shell does this for its own origin (and its default CSP already allows `img-src`, `media-src` and `connect-src` to its media origin), and a server lists your app origin in `allowOrigins` (`startDevMediaServer` in the backend guide's §5 Stage 1, or `createMediaRouter`; it also answers the preflight that a suffix `Range: bytes=-n` needs). Then set `crossOrigin="anonymous"` on the `<img>` or `<video>`. Show an inline PDF in an `<iframe src={url}>`, which the desktop shell's default CSP allows for its media origin (`<object>`/`<embed>` additionally need `ui.csp.objectSrc`, backend guide §5 Stage 3); fullscreen on a `<video>` works in the shell out of the box.

### Typed Progress & Token Feeds (NDJSON over a Stream)
A request-scoped typed feed, such as one summary's LLM tokens or one job's progress, is a server-to-client byte stream of UTF-8 **NDJSON** lines (the backend guide §3 shows the server side). It inherits everything a stream has: the caller's auth, credit (a slow reader pauses the server's generator), and cancellation (breaking out or aborting stops it). Use signals for feeds that many views share (presence, list changes; the server emits presence departures from its router's `onConnectionClosed` hook):

```ts
// src/features/assistant/summarize.ts
import { AssistantEvent, assistantService } from '@my-app/assistant-contract';
import { ipc } from '@/ipc';

const assistant = ipc.use(assistantService);

/** Yields typed events; breaking out of `for await` (or aborting `signal`) cancels the server's generator. */
export async function* summarizeList(listId: string, signal: AbortSignal): AsyncGenerator<AssistantEvent> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const bytes of assistant.summarize({ listId }, { signal })) {
    pending += decoder.decode(bytes, { stream: true }); // a chunk may end mid-character or mid-line
    let nl: number;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      yield AssistantEvent.parse(JSON.parse(line));
    }
  }
  pending += decoder.decode(); // flush: a truncated trailing character becomes U+FFFD instead of vanishing
  if (pending) yield AssistantEvent.parse(JSON.parse(pending)); // a last line without '\n' (a truncated one throws)
}

// Usage: for await (const ev of summarizeList(listId, ac.signal)) if (ev.kind === 'token') setText((t) => t + ev.text);
```

For large **non-media** downloads (`.zip`, `.docx`), let the storage driver's `getResourceUrl` return a download URL (`signUrl(target, { download: { filename } })` on the host, served as an `attachment`) and open it with `<a href={url} download>`, or stream `files.readStream` into a `WritableStream` with `downloadTo` above. The same `<a download>` works in the desktop shell, which saves a media-origin download URL through the native Save dialog instead of navigating to it. A `blob:` or `data:` URL in `<a download>` does nothing there (the shell only saves media-origin URLs), so for content your page generates, save through the files service instead (`files.pickSaveFile` + `writeStream`, §5, or `createUploadHandle` + `writeStream` and then its `getResourceUrl`).

---

## 4. Signals & Live Sync

Parameterized server signals return a `Subscription` (`{ ready, closed, isClosed, closeError, unsubscribe }`; `ready` and `closed` are pre-handled so ignoring them never triggers unhandled rejections, and `isClosed` / `closeError` are their synchronous mirror, like `AbortSignal.aborted` / `reason`). Local/reserved `.on.*` hooks (`lifecycle.on.*`, `capabilities.on.change`, `session.on.*`, `endpoint.on.change`) return `() => void`.

### Simple Subscription
```ts
import { todos } from '@/features/todos/ipc';

const sub = todos.on.listAdded({}, ({ list }) => toast(`Created ${list.name}`));
// later:
sub.unsubscribe();
```

Subscriptions survive transient reconnects (they are replayed automatically), but never an **account switch**: when the connection comes back as a different `(tenantId, userId)` (Alice → Bob, signed-in ↔ anonymous, `reauthenticate()` into another account), every plain subscription closes with `UNAUTHENTICATED` and is not replayed. Re-subscribe under the new principal, in React by keying the effect on the account (outside React, from a `session.on.change` listener that compares `(tenantId, userId)`), or use `useSyncedResource` below, which does it for you:

```tsx
import { useEffect } from 'react';
import { useSession } from '@mrowr/desktop-common-ipc/react';
import { ipc } from '@/ipc';
import { todos } from '@/features/todos/ipc';

export function ListAddedToasts() {
  const { ready, current } = useSession(ipc);
  useEffect(() => {
    if (!ready) return;
    const sub = todos.on.listAdded({}, ({ list }) => toast(`Created ${list.name}`));
    return () => sub.unsubscribe();
  }, [ready, current?.tenantId, current?.userId]); // a roles-only change keeps the subscription
  return null;
}
```

### Snapshot + Live Feed (Zero Boilerplate with `useSyncedResource`)
For live-synced lists/documents whose events carry a `rev: number` that is **contiguous per topic** (`Event extends { rev: number }`; each emitted event is `+1`, and the snapshot's `rev` is the last event it includes), use `useSyncedResource(ipc, { ... })`, passing the client explicitly like `useSession(ipc)`. It handles:
- subscribing first (`await sub.ready`) and buffering events during the fetch;
- resyncing after a revision gap, a reconnect, or an account switch;
- post-`ready` revocation and other closures (`sub.closed`).

It returns `{ data, error, loading, refresh }`, where `loading` is `true` only until the first snapshot arrives (later resyncs keep the current `data` on screen), `error` is an `RpcError | null`, and `refresh()` also reopens a closed subscription. Lost access (`FORBIDDEN`, `UNAUTHENTICATED`), whether the subscription is revoked or the snapshot `load` is refused, clears `data`, closes the live feed and waits for `refresh()` or an account switch; any other failure (including a server-side subscribe `TIMEOUT`) keeps the last `data` on screen, sets `error`, and retries on the next reconnect or `refresh()`. The snapshot is one call reply, so it must fit the 1 MiB frame limit: page larger resources (one `useSyncedResource` per page or section), or `load` them from a stream.

> The backend must publish these topics with `ctx.emit` / `router.emit`, which reach every authorized subscriber, **never `emitTo`**: a targeted subset would leave `rev` gaps for every other subscriber, forcing a reload on each event.

```tsx
import { useSyncedResource } from '@mrowr/desktop-common-ipc/react';
import type { ListChangeEvent, TodoItem } from '@my-app/todos-contract';
import { ipc } from '@/ipc';
import { todos } from '@/features/todos/ipc';

function applyListChange(items: TodoItem[], ev: ListChangeEvent): TodoItem[] {
  switch (ev.kind) {
    case 'added':   return items.some((x) => x.id === ev.item.id) ? items : [...items, ev.item];
    case 'toggled': return items.map((x) => (x.id === ev.item.id ? ev.item : x));
    case 'removed': return items.filter((x) => x.id !== ev.item.id);
  }
}

export function TodoListView({ listId }: { listId: string }) {
  const { data: items, error, loading, refresh } = useSyncedResource(ipc, {
    key: listId,
    load: async (signal) => {
      const { rev, items } = await todos.listItems({ listId }, { signal });
      return { rev, data: items }; // normalized `{ rev, data }` snapshot contract
    },
    subscribe: (onEvent) => todos.on.listChanged({ listId }, onEvent),
    apply: applyListChange,
  });

  if (error?.code === 'FORBIDDEN') return <AccessDenied />;
  if (loading) return <Spinner />;
  return (
    <>
      {error && (
        <p role="alert">
          Could not sync this list: {error.message} <button onClick={refresh}>Retry</button>
        </p>
      )}
      {/* `items` is undefined when nothing has loaded yet: never render a failed load as an empty list */}
      {items && (
        <ul>
          {items.map((item) => <li key={item.id}>{item.done ? '✓ ' : ''}{item.text}</li>)}
        </ul>
      )}
    </>
  );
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
    // (the reference desktop shell always advertises it; browsers never do)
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

  return <div className="document-editor">{/* your editor UI */}</div>;
}
```

On the desktop the guard above covers closing the window and quitting the app (a quit asks every window's guard in turn and closes none of them until all have agreed, so one window's "Cancel" keeps them all open), and the packaged shell has no Reload: no menu item, F5, CmdOrCtrl+R, the back/forward keys and the mouse's back/forward buttons do nothing, and the context menu has no Reload, Back or Forward item (a reload is not a window close, so it would skip `beforeClose`; a `ui: { devUrl }` development build keeps Reload). Your client-side router's own Back keeps working. On Windows the same lock-down also removes WebView2's browser shortcuts (Ctrl+F find, Ctrl+P print, Ctrl+plus / Ctrl+minus zoom, F12 DevTools): an app that needs find, print or zoom implements it in the page or as a menu command. A full-page navigation that your own page makes also replaces the document without closing the window, so it skips the guard too: in a desktop app navigate **client-side only** (your router's `navigate` and links), never with `location.href = …`, a plain `<a href>` that bypasses the router or `location.reload()` (if you really must, save first).

`saveNow` writes through the same `writeStream` as an upload. On the desktop, the files service's optional `pickSaveFile` opens the native Save dialog and returns a writable handle for the chosen path (Save As, or the first save of a new document); in a browser, where it is not advertised, a new document is saved to server storage instead. A handle dies with the server process, and a web page outlives every deploy and `bun --watch` restart of its server, so a server-storage save keeps the durable `docId` from `createUploadHandle` and reopens it with `files.openDocument` on each later Save (a desktop handle lives as long as the app, which also runs the router):

```ts
// src/features/files/save.ts
import type { ResourceHandle } from '@mrowr/desktop-common-ipc';
import { filesService } from '@my-app/files-contract';
import { capabilities } from '@/ipc';
import { files } from '@/features/files/ipc';

/** Where a document was saved; keep it for the next Save. `docId` is set for server storage, where it outlives the handle. */
export interface SavedFile { handle: ResourceHandle; docId?: string }

/** Saves `text` to `target`, or first asks where (pass `undefined` for Save As or a new document).
 *  Returns where it saved, or `undefined` if the user cancelled the dialog. */
export async function saveText(text: string, target: SavedFile | undefined, name: string): Promise<SavedFile | undefined> {
  let saved: SavedFile;
  if (target?.docId) {
    // A fresh handle every time: the previous one is gone if the server restarted since the last save
    saved = { handle: (await files.openDocument({ docId: target.docId })).handle, docId: target.docId };
  } else if (target) {
    saved = target;
  } else if (capabilities.has(filesService, 'pickSaveFile')) {
    const picked = await files.pickSaveFile({ suggestedName: name }); // native Save dialog, modal to this window
    if (picked.cancelled || !picked.handle) return undefined;
    saved = { handle: picked.handle };
  } else {
    saved = await files.createUploadHandle({ filename: name, contentType: 'text/markdown' }); // { handle, docId }
  }
  await files.writeStream({ handle: saved.handle }, [new TextEncoder().encode(text)]); // committed only on clean EOF
  return saved;
}
```

---

## 6. Lifecycle, Deep Links & Auth Session

### Boot Ready & Pre-Mount Crashes
```tsx
// In your root component, ABOVE <AuthGate> (so a window that shows the login screen or the splash is revealed too):
// idempotent per client; reveals the hidden desktop window / dismisses the splash
useEffect(() => { void lifecycle.ready(); }, []);
```
A packaged desktop window is created hidden and shown on this document's first `ready` (as a Tauri app shows its hidden window), so users never see a half-rendered page. A window whose app never gets that far (it threw during boot, or its client ended `closed`) is shown with the shell's error screen after 15 s rather than staying hidden, and the error itself is in DevTools; a window whose web content process later crashes shows the same screen with a Reload link (zero error wiring in app code). Call `lifecycle.ready()` once your first screen has rendered, never from a `requestAnimationFrame` or `IntersectionObserver` callback: until it is shown, a hidden window may report `document.visibilityState === 'hidden'` (or `'visible'`: engines differ, and the shell does not promise either) and the engine may not run those callbacks, so gating `ready()` on them would keep the window hidden until the error screen. `ready()` itself waits across transient reconnects and rejects only if the client ends `closed` or `version_mismatch`; that rejection is pre-handled (like `Subscription.ready`), so `void lifecycle.ready()` never raises an unhandled rejection, and `AuthGate` below renders those states.

### Deep Links (`my-app://workspace/42/doc/9#section-3` & Universal/App Links)
Links that launch the app (cold start) are held until the first (non-dialog) view calls `lifecycle.ready()`, and then on the client until the first `lifecycle.on.deepLink` listener attaches; links that arrive while it runs are delivered at once to the focused view (or, when the app has no focused window, the one focused last). Dialog views never receive deep links. The shell normalizes each into `{ path, query, hash }`, folding the link's host into the path as its first segment (`my-app://<host><path>` → `path: '/<host><path>'`; e.g. `my-app://workspace/42/doc/9#section-3` → `{ path: '/workspace/42/doc/9', query: '', hash: '#section-3' }`, and a query keeps its `?`). Listeners run one at a time; there is nothing to acknowledge, as with Tauri's `onOpenUrl`. Mount the listener **above `<AuthGate>`**, next to `lifecycle.ready()`: a link such as `/auth/callback` must be handled while the user is still signed out, when `AuthGate` renders only `<LoginScreen />` and nothing below it is mounted:

```tsx
const ALLOWED_ROUTES = [/^\/workspace\/[\w-]+\/doc\/[\w-]+$/, /^\/settings$/, /^\/auth\/callback$/];

// In your root component, ABOVE <AuthGate> (with your router's `navigate`), so it also runs while signed out:
useEffect(() => {
  return lifecycle.on.deepLink(async (route) => {
    if (!ALLOWED_ROUTES.some((re) => re.test(route.path))) {
      console.warn('Ignored disallowed deep link:', route.path);
      return; // intentionally ignored
    }
    // Note: `/auth/callback` route handler validates OAuth PKCE `state` before exchanging codes
    await navigate(`${route.path}${route.query}${route.hash}`, { replace: true });
  });
}, [navigate]);
```

> Desktop/mobile shells serve bundled UI from a standard platform origin (`shell.appOrigin`) with SPA fallback — use standard HTML5 path routing (`BrowserRouter`) identically on desktop, mobile, and SaaS so `#section-3` fragments never collide with hash routes. The shell's fallback skips a missing path whose last segment contains a dot (the "dot rule" of `connect-history-api-fallback`: it is treated as a missing file and gets `404`), so spell routes like `/docs/v1-2`, not `/docs/v1.2`.

### Mobile Hooks
```tsx
const drawerRef = useRef(drawerOpen);
drawerRef.current = drawerOpen;

useEffect(() => {
  const offState = lifecycle.on.appStateChange((s) => { if (s === 'background') flushDrafts(); });
  const offBack = host.handle.backRequested(async () =>
    drawerRef.current ? (setDrawerOpen(false), { handled: true }) : { handled: false },
  );
  return () => { offState(); offBack(); };
}, []);
```

### Auth & Anonymous Pre-Login Sessions (Zero 401 Reconnect Loops)
Unauthenticated SaaS users connect cleanly as anonymous (`principal.userId === null`). Use the SDK's React hooks (`useSession`, `useLifecycleState`, `useCapability`, `useEndpoint`) and wait for `session.ready` before rendering login UI so desktop and signed-in users never flash a login screen:

```tsx
import { type ReactNode, useEffect, useState } from 'react';
import { useLifecycleState, useSession } from '@mrowr/desktop-common-ipc/react';
import { ipc, session } from '@/ipc';
import { auth } from '@/features/auth/ipc';

export function AuthGate({ children }: { children: ReactNode }) {
  const { ready, current: principal } = useSession(ipc);
  const connState = useLifecycleState(ipc);

  // A revoked or expired session is published as signed-out first, so the gate below already renders
  // <LoginScreen />; just drop the stale token (synchronously: the reconnect starts after this returns).
  useEffect(() => session.on.revoked(() => setInMemoryAccessToken(null)), []);

  // An unreachable server on first load is retried forever (with backoff) and the state stays 'connecting', so after
  // 10 s say so over the splash instead of showing it silently forever; it goes away once the first welcome arrives.
  const waiting = !ready || connState === 'connecting';
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), 10_000);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [waiting]);

  if (connState === 'version_mismatch') return <ReloadBanner />;
  if (connState === 'closed') return <ConnectionErrorScreen />;
  if (waiting) return <>{slow && <Banner>Still trying to reach the server...</Banner>}<Splash /></>;

  if (!principal?.userId) {
    return (
      <LoginScreen
        onLogin={async (email, password) => {
          // Wrong password → RpcError 'INVALID_CREDENTIALS' (a domain error of authService); show it in the form
          const { token } = await auth.signIn({ email, password });
          setInMemoryAccessToken(token);
          await session.reauthenticate(); // re-runs `authProvider` (or refreshes cookies after POST /login)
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

`onLogin` above is the token flow. An in-memory token is gone after a page reload, so to keep users signed in across reloads make `authProvider` async and, when memory holds no token, fetch a fresh short-lived one from your server's refresh endpoint (which reads an `HttpOnly` refresh cookie) before returning it; `authProvider` runs on every connect attempt, reloads included. With an `HttpOnly` session cookie instead, sign in through the server's `POST /login` route (backend guide §5 Stage 2) and reconnect so the new WebSocket carries the cookie (`authProvider` then returns `{}`). A cookie change fires no event in the browser's other tabs, so `signInWithCookie` below also tells them over a `BroadcastChannel` to reconnect with it (cookie sign-out needs nothing: the server revokes every tab's connection). `reauthenticate()` always connects with the credential current at its **latest** call: calling it again while an earlier attempt is still connecting restarts that attempt, so a token stored just before the call is never lost.

With a token, sign out with **`session.signOut()`**. In the same turn it publishes the signed-out state (`AuthGate` shows `<LoginScreen />` at once, even offline), fails queued work with `UNAUTHENTICATED` and closes subscriptions (`useSyncedResource` restarts itself); then it reconnects anonymous, re-running `authProvider`, so drop the token first. A sign-in typed meanwhile simply waits for that connection, and `session.on.revoked` does not fire (you asked for it). Each flow has its own module, so a token app never installs the cookie flow's cross-tab listener:

```ts
// src/features/auth/session.ts
import { session } from '@/ipc';
import { auth } from '@/features/auth/ipc';

// Token flow: sign out locally at once (works offline), then end the token's session on the server.
export function signOut() {
  const token = getInMemoryAccessToken();
  setInMemoryAccessToken(null); // first: the reconnect below re-runs `authProvider`
  session.signOut(); // AuthGate shows <LoginScreen /> now; the client reconnects anonymous
  // Sent on that anonymous connection once it is up (like an OAuth token revocation). If the network stays away
  // longer than 30 s, the server-side session simply runs out at its own expiry.
  if (token) void auth.signOut({ token }, { timeoutMs: 30_000 }).catch(() => {});
}
```

With an `HttpOnly` cookie, the server owns the session: sign out with `signOutWithCookie()` (`POST /logout`), never `session.signOut()`, which would leave the cookie, and its server session, alive. Import this module once from your entry file (`main.tsx`), so every tab listens for the others' sign-ins whether it is signed in or not:

```ts
// src/features/auth/cookie-session.ts
import { session } from '@/ipc';

// Other tabs: a cookie change fires no event, so this browser's tabs tell each other to reconnect with it.
const authTabs = new BroadcastChannel('auth');
authTabs.onmessage = () => void session.reauthenticate().catch(() => {}); // a failure shows in AuthGate's state

// POST /login sets the HttpOnly session cookie; reconnect so the new WebSocket carries it.
export async function signInWithCookie(email: string, password: string) {
  const res = await fetch('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(res.status === 401 ? 'Wrong email or password.' : `Sign-in failed (${res.status})`);
  await session.reauthenticate(); // the next welcome is signed in; AuthGate renders the app
  authTabs.postMessage('signedIn'); // the other tabs reauthenticate too (a channel never receives its own messages)
}

// POST /logout clears the HttpOnly cookie, ends that session, and revokes its live connections
// (every tab of this browser), which reconnect anonymous on their own: no `reauthenticate()` needed.
export async function signOutWithCookie() {
  const res = await fetch('/logout', { method: 'POST' });
  if (!res.ok) throw new Error(`Sign-out failed (${res.status})`);
}
```

---

## 7. Reactive Capabilities & Browser User Activation

Pass the service contract directly to `useCapability` and `capabilities.has` for full member autocomplete without a central app contract. In click handlers, read `capabilities.has(...)` synchronously **before any `await`** so browser `<input type="file">`, `window.open`, and `navigator.clipboard` preserve transient user activation:

```tsx
import { useCapability } from '@mrowr/desktop-common-ipc/react';
import { filesService } from '@my-app/files-contract';
import { capabilities, ipc } from '@/ipc';
import { files } from '@/features/files/ipc';

export function OpenFileButton({ onLoaded }: { onLoaded: (text: string) => void }) {
  const canUseNativePicker = useCapability(ipc, filesService, 'pickFile');

  const handleOpen = async () => {
    // Synchronous live check BEFORE any `await` preserves browser user activation
    if (capabilities.has(filesService, 'pickFile')) {
      const picked = await files.pickFile({ accept: ['.md', '.txt'] });
      const handle = picked.cancelled ? undefined : picked.handles[0];
      if (handle) {
        // `readText` is for small files (the server caps it at 128 KiB); stream anything that may be larger
        const decoder = new TextDecoder();
        let text = '';
        for await (const chunk of files.readStream({ handle })) text += decoder.decode(chunk, { stream: true });
        onLoaded(text + decoder.decode());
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

**In the desktop shell, native dialogs are one at a time across the whole app.** While a native picker, Save dialog or "Close anyway?" confirm is open in any window (on macOS also a page's own `<input type="file">` sheet), the other windows keep running and receiving data, but another picker, a new window from `host.openView` and the close of another window wait until the user dismisses it; closing the picker's own window, or quitting the app, cancels it, and `files.pickFile` then resolves `{ cancelled: true }`. So `await files.pickFile(...)` may take as long as the user does: show no spinner that blocks other work while it waits, and treat `cancelled` as an ordinary outcome.

For native OS drag-and-drop, gate on `useCapability(ipc, hostService, 'filesDropped')` and subscribe to `host.on.filesDropped({}, ({ handles, position }) => ...)` (routed only to the drop-target view; `position` is the drop point in CSS pixels, so `document.elementFromPoint(position.x, position.y)` finds the drop zone); otherwise handle HTML5 `onDrop` via `uploadBrowserFile(...)`.

A `ResourceHandle` (picked, dropped or uploaded) is valid only for the user who got it and only until the host process exits: never persist one in `localStorage` or a database. A host also keeps at most 16,384 handles and forgets the oldest beyond that, so a handle from much earlier in a very long session can come back `NOT_FOUND`. To reopen a file later, keep something durable instead: on server storage, the `docId` from `createUploadHandle` (`files.openDocument({ docId })` mints a fresh handle, as `saveText` does in §5); on the desktop (Open Recent), its path on the host side, which mints a fresh handle with `shell.dialogs.mint` (backend guide §5 Stage 3).

---

## 8. Windows, Dialogs, Iframes & Hybrid Mode

### Reactive `endpoint` & Race-Free Modal Dialog Results
`openQuickAdd` below opens a dialog view and awaits its result, falling back to an in-page modal where the host cannot open views (a browser). There is no lost-wakeup race: the host keeps the dialog's result for the view that opened it until that view closes, so a dialog that closes before `awaitViewClosed` is even sent is never missed, and calling `awaitViewClosed` again (for example after a reconnect dropped the first reply) returns the same result. Inside the dialog, `useEndpoint(ipc)?.viewKind === 'dialog'` tells the page it is running as one:

```ts
import { hostService, isRpcError } from '@mrowr/desktop-common-ipc';
import { capabilities, host, lifecycle } from '@/ipc';

async function openQuickAdd(signal: AbortSignal) {
  if (!capabilities.has(hostService, 'openView')) return openInPageModal();
  // width/height (CSS pixels) and title are optional hints; a shell without native tabs opens target 'tab' as a window
  const { viewId } = await host.openView({ route: '/quick-add', target: 'dialog', width: 480, height: 320, title: 'Quick add' });
  // The host keeps the result until this view closes, so a dialog that closes instantly is never missed, and asking
  // again after a dropped connection returns the same result (the retry waits in the queue until the client reconnects)
  for (;;) {
    try {
      return (await host.awaitViewClosed({ viewId }, { signal })).result;
    } catch (err) {
      if (!isRpcError(err, 'DISCONNECTED') || lifecycle.state === 'closed') throw err;
    }
  }
}

// Inside /quick-add dialog:
await host.closeView({ result: { createdListId: list.id } });
```

### Safe Iframe Embedding
Embed a plugin with **`<IpcIframe>`** from `@mrowr/desktop-common-ipc/react` (the low-level `ipc.attachIframe(el, { allow, onDetached })` is still there if you need it). It does all the bookkeeping:
- **Checks during render,** before any `<iframe>` exists: it throws unless `origin` is a concrete `https:` origin (or `http:` when your page is on plain `http:` or the plugin is on `localhost`, `127.0.0.1` or `[::1]`, for development; an `https:` page cannot embed a remote `http:` plugin anyway) distinct from your page's, `src` resolves to it, and the `sandbox` prop is valid (below). So `origin="null"` with a `data:` or `blob:` URL can never pass.
- **Principal:** it renders nothing until `session.ready`, so the plugin's first mount already runs under the real principal, and it mounts a fresh plugin (fresh document, fresh grant, no stopped state) whenever `src` or the signed-in account changes.
- **Reloads:** a plugin that reloads itself or navigates to another page gets a fresh session in place, as a VS Code webview does, so plugins may use full-page navigation like any web app.
- **Detach reasons** (`IframeDetachReason`): `'sessionChanged'` means the account switched or the session was revoked (it mounts a fresh plugin under the new account); `'stopped'` means it cannot continue (your app's connection ended for good, or the plugin broke the protocol), so it shows a stopped state with a reload button (replace it with `renderStopped`).

The sandbox defaults to `sandbox="allow-scripts"`. Add `allow-forms`, `allow-popups`, `allow-modals` or `allow-downloads` through the `sandbox` prop if the plugin needs them, but never `allow-same-origin` or any `allow-top-navigation*` token, which `<IpcIframe>` and `ipc.attachIframe` reject. **List exactly your plugin origins in your page's CSP `frame-src`, on the web and in the desktop shell** (on the web, the server that serves your page sets it: backend guide §5 Stage 2's `pageCsp`; the shell's default CSP blocks other frames: `ui: { dir, csp: { frameSrc: ['https://plugins.example.com'] } }`, backend guide §5 Stage 3). It is required, not optional: a sandboxed plugin's messages always come from origin `'null'`, so the library can only check that they come from your `<iframe>`, and `frame-src` is what stops a redirect or a compromised plugin host from putting another origin's page in that frame. `frame-src` applies to the whole page, not to one `<iframe>`: with several plugin origins listed, a redirect could still put one approved plugin into another's frame (with that frame's grant), so embed plugins that must stay apart from each other on separate pages, each listing only its own origin.

The library accepts the plugin's one-time `MessagePort` only from that `<iframe>`, checks every message the plugin sends as a server would (a broken or hostile plugin only ever ends its own session, never your app's connection), enforces the allowlist in the parent as VS Code webviews do, and re-issues allowed operations through your app's own connection (`hostService` is never grantable). All plugins together get at most 32 calls, 4 streams and 64 subscriptions at once (more simply wait), so busy plugins never starve your app, which always keeps at least 96 calls, 12 streams and 192 subscriptions. **Grants are member-level, not per-topic:** an allowed signal can be subscribed with any topic your server's `onSubscribe` accepts for the *parent's* signed-in user (and an allowed call takes any input), so a plugin can reach everything that user can reach through those members. Grant only members whose full scope you are willing to share. Inside the desktop shell, links and `window.open` (including a plugin's, with `allow-popups`) never open app windows or navigate the app away: `https:` targets open in the system browser, and app views open only through `host.openView`:

```tsx
import { allowService } from '@mrowr/desktop-common-ipc';
import { IpcIframe } from '@mrowr/desktop-common-ipc/react';
import { todosService } from '@my-app/todos-contract';
import { ipc } from '@/ipc';

const todoGrant = [allowService(todosService, { calls: ['listLists', 'listItems'], signals: ['listChanged'] })];

export function TodoPlugin({ src }: { src: string }) {
  return <IpcIframe ipc={ipc} src={src} origin="https://plugins.example.com" allow={todoGrant} title="Todo plugin" />;
}
```

Inside the plugin iframe, declare `mode: 'iframe'` so it waits for the parent `MessagePort` and binds only the services it needs:

```ts
import { createIpc } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';

export const pluginIpc = createIpc({
  mode: 'iframe',
  parentOrigins: [
    ...(import.meta.env.VITE_HOST_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    'https://app.example.com',
    // The packaged desktop app, one origin per OS, both fixed by its appId (backend guide §5 Stage 3):
    'https://com.example.myapp.app.localhost', // Windows (WebView2)
    'app://com.example.myapp',                 // macOS (WKWebView)
  ],
});
export const todos = pluginIpc.use(todosService);
```

> Opaque-origin (sandboxed) iframes fetch `type="module"` scripts in CORS mode with `Origin: null`, so the plugin host must serve its scripts with `Access-Control-Allow-Origin: *`. That includes the plugin's **Vite dev server**: Vite's default `server.cors` admits only loopback origins (`localhost`, `127.0.0.1`, `[::1]`), so `Origin: null` module requests fail and the plugin never starts; set `server: { cors: { origin: '*' } }` in the plugin's `vite.config.ts` (development only: it lets any page read the plugin's dev sources). An opaque origin also has **no `localStorage`, `sessionStorage`, IndexedDB, cookies or service workers** (they throw or are missing), so a plugin keeps its state in memory, or in your app through a granted service.

### Hybrid Desktop + Cloud SaaS (Two Peers)
A desktop/mobile app talking to local native services AND a remote cloud backend creates two independent clients — zero local TCP, zero transport imports. Only `hostIpc` reveals the window and receives deep links, so its `lifecycle` is the one your root component uses for `ready()` and `on.deepLink`. Passing an explicit `url` overrides any host-injected native binding, and the cloud server explicitly allowlists the packaged desktop `shell.appOrigin` in both of its forms (`https://<appId>.app.localhost` on Windows, `app://<appId>` on macOS) alongside token auth. The desktop shell's default CSP connects only to its own origins, so the shell entrypoint adds the cloud peer to it (`ui: { dir, csp: { connectSrc: ['wss://api.example.com'] } }`, which extends the defaults rather than replacing them; backend guide §5 Stage 3):

```ts
import { createIpc, hostService, type IpcClient } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';

// As in `src/ipc.ts` (§1): Vite HMR re-runs this module, so keep both live clients instead of opening two more connections.
export const hostIpc: IpcClient = import.meta.hot?.data.hostIpc ?? createIpc(); // native webview only; fails closed if absent
export const cloudIpc: IpcClient =
  import.meta.hot?.data.cloudIpc ??
  createIpc({
    url: 'wss://api.example.com/_ipc', // explicit remote peer (overrides injected native binding)
    authProvider: () => ({ token: getInMemoryAccessToken() }),
  });
if (import.meta.hot) {
  import.meta.hot.data.hostIpc = hostIpc;
  import.meta.hot.data.cloudIpc = cloudIpc;
}

// The window's lifecycle belongs to the host client: call `lifecycle.ready()` and attach `lifecycle.on.deepLink` here
// (§6), never on cloudIpc, whose server neither reveals the window nor delivers the app's deep links.
export const { lifecycle } = hostIpc;
export const host = hostIpc.use(hostService);
export const cloudTodos = cloudIpc.use(todosService);
```

> **Secure-context APIs on the desktop:** the packaged Windows origin is `https:` and a secure context; whether the macOS `app://` origin is one depends on the WebKit version. Feature-detect secure-context-only APIs (`navigator.clipboard`, `crypto.subtle`, `window.isSecureContext`) instead of assuming them. The library itself needs none: it draws its IDs from `crypto.getRandomValues`.

---

## 9. Errors & In-Memory Tests

```ts
import { isRpcError } from '@mrowr/desktop-common-ipc';
import { todosService } from '@my-app/todos-contract';
import { todos } from '@/features/todos/ipc';

export async function createListWithFeedback(listName: string) {
  try {
    return await todos.createList({ name: listName });
  } catch (err) {
    if (!isRpcError(err, todosService)) throw err; // narrows standard + todosService domain error codes & details
    if (err.code === 'LIST_LIMIT_REACHED') showInline(`Limit: ${err.details.max}`);
    else if (err.code === 'UNAUTHENTICATED') navigate('/login');
    else if (err.code === 'FORBIDDEN') showPermissionDenied(err.message); // never redirect to /login
    else if (err.code !== 'CANCELLED') showToast(err.message);
    return undefined;
  }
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
        // In real services, use ctx.emitTo(Target.user(userId), ...) for private lists
        await ctx.emit('listAdded', {}, { list });
        return list;
      },
    },
  });

  const pair = createMemoryPair({ auth: { userId: 'alice', tenantId: 't1', roles: ['owner'] } });
  pair.mountServer(router);
  const client = createIpc({ transport: pair.clientTransport });
  const todos = client.use(todosService);

  const seen: string[] = [];
  const sub = todos.on.listAdded({}, ({ list }) => seen.push(list.name));
  await sub.ready;

  expect((await todos.createList({ name: 'Groceries' })).name).toBe('Groceries');
  await pair.flush(); // every frame sent so far is delivered and its subscription callbacks have run
  expect(seen).toEqual(['Groceries']);

  sub.unsubscribe();
  pair.close();
});
```

Components and feature modules import the `@/ipc` singleton, so test them by pointing `@/ipc` at an in-memory client with Bun's `mock.module` **before** anything imports it (Bun does not hoist `mock.module`, so import the code under test dynamically afterwards). The same applies to a component rendered under `happy-dom`:

```ts
// Component / feature-module tests: replace `@/ipc` with a client on a MemoryPair
import { test, expect, mock } from 'bun:test';
import { createIpc, hostService } from '@mrowr/desktop-common-ipc';
import { createMemoryPair, createMockRouter } from '@mrowr/desktop-common-ipc/testing';
import { todosService } from '@my-app/todos-contract';

const pair = createMemoryPair({ auth: { userId: 'alice', tenantId: 't1', roles: ['owner'] } });
pair.mountServer(createMockRouter().register(todosService, { calls: { listLists: async () => [] } }));
const testIpc = createIpc({ transport: pair.connect });
mock.module('@/ipc', () => ({
  ipc: testIpc,
  host: testIpc.use(hostService),
  lifecycle: testIpc.lifecycle,
  capabilities: testIpc.capabilities,
  session: testIpc.session,
  endpoint: testIpc.endpoint,
}));

test('feature bindings run against the in-memory router', async () => {
  const { todos } = await import('@/features/todos/ipc'); // binds `testIpc`, as any component importing `@/ipc` would
  expect(await todos.listLists()).toEqual([]);
  testIpc.close();
  pair.close();
});
```

---

## 10. Rules & Anti-Patterns

- **DO** keep `createIpc(...)` in `src/ipc.ts` and bind services per feature/package via `ipc.use(serviceContract)`.
- **DO** use `useSyncedResource(ipc, …)` for live snapshot+signal views (render its `loading` and `error`, never a failed load as empty data), `useCapability` / `useSession` / `useLifecycleState` / `useEndpoint` for reactive state, and `host.awaitViewClosed` for modal dialog results.
- **DO** re-subscribe plain `.on.*` subscriptions on an account switch (they close with `UNAUTHENTICATED`); `useSyncedResource` does this itself.
- **DO** call `lifecycle.ready()` and attach the `lifecycle.on.deepLink` listener on root mount (above `AuthGate`), wait for `session.ready` before showing login UI, and validate deep-link routes before `navigate()`.
- **DO** keep a durable ID (a server-storage `docId`, or a host-side path on the desktop) to reopen a file, never a `ResourceHandle`.
- **DO** sign out of a **token** session with `session.signOut()` (after dropping the token) instead of keeping your own "signing out" state; it shows the signed-out UI at once, even offline. Sign out of a **cookie** session with `POST /logout` (`signOutWithCookie()`), which ends the session on the server and revokes every tab's connection.
- **DO NOT** install or import transport/webview packages (`@mrowr/desktop-common-ipc-ws`, `@mrowr/desktop-common-ipc-webview`) in frontend code, or sniff shell globals (`window.__...`, `navigator.userAgent`).
- **DO** embed plugins with `<IpcIframe>` (it handles the origin and sandbox checks, `session.ready`, account switches and the stopped state) and list exactly your plugin origins in your CSP `frame-src`, on the web too.
- **DO NOT** pass `allow-same-origin` or `allow-top-navigation*` on plugin `<iframe>` sandboxes (`ipc.attachIframe` requires `allow-scripts` and rejects both), and never grant `hostService` to a plugin.
- **DO NOT** redirect `FORBIDDEN` to `/login`, or call `e.preventDefault()` in `beforeunload` when `capabilities.has(hostService, 'beforeClose')` is `true`.
