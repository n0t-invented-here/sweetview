# Hosts: what carries it where

A host gives the library **one thing**: a way to move text between a page and
the backend, in both directions, in order. That is a `Pipe`:

```ts
interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose?(cb: () => void): void;
}
```

The page's end is put at `window.__ipc__` before the page's own code runs (a
`Pipe`, or a `Promise` of one). The backend's end goes to
`backend.attach(pipe, { transport, window, files })`. Everything else (calls,
signals, streams, capabilities, errors, iframes) is the shared library on top,
identical on every host.

| Host | Page to host | Host to page | Window id | Status |
|---|---|---|---|---|
| [Bun + the C++ webview](#bun--the-c-webview-sweetview) | `webview_bind` | `webview_eval` | the shell's own | **run**, in real windows |
| [A web server](#a-web-server) | WebSocket, or HTTP `POST` | WebSocket, or an event stream | none: one client per tab | **run**, in Bun and in a real browser |
| [An iframe](#an-iframe) | `MessagePort` | `MessagePort` | its parent's, plus a frame name | **run**, in a real browser and in real windows |
| [Electron](#electron) | `ipcRenderer.send` | `webContents.send` | `BrowserWindow.id` | designed |
| [Tauri 2](#tauri-2) | `invoke` | a `Channel` | the webview label | designed |
| [Rust + wry](#rust--wry) | `window.ipc.postMessage` | `evaluate_script` | yours | designed |
| [Qt WebChannel](#qt-webchannel) | a slot | a signal | yours | designed |

## Bun + the C++ webview (sweetview)

This is the host that has to work, so it is the one that was run:
[proof/native.ts](proof/native.ts) opens two real windows with three iframes
each against one backend, navigates one window and closes the other.

**It needs no change to the C++ library.** `webview_bind`, `webview_eval` and
`webview_init`, as the library ships today, are the whole bridge:

```ts
// One window. `id` is assigned here, by the shell; a page can never claim to be another window.
function openWindow(id: string, url: string) {
  const webview = new Webview();
  let deliver = (_text: string) => {};
  const closers: (() => void)[] = [];

  // page -> backend: one bound function per window
  webview.bindRaw("__ipc_post", (seq, req) => {
    webview.return(seq, 0, "null");
    deliver((JSON.parse(req) as [string])[0]);
  });
  // the page's end of the pipe, installed before the page's own code on every load, top document only
  webview.init(`
    if (window === window.top) {
      let deliver = () => {};
      window.__ipc_recv = (text) => deliver(text);
      window.__ipc__ = { send: (text) => void window.__ipc_post(text), onMessage: (cb) => { deliver = cb; } };
    }`);
  // backend -> page
  backend.attach(
    { send: (text) => webview.eval(`__ipc_recv(${JSON.stringify(text)})`), onMessage: (cb) => (deliver = cb), onClose: (cb) => closers.push(cb) },
    { transport: "native", window: id, files },
  );
  webview.navigate(url);
  return { close: () => (closers.forEach((cb) => cb()), webview.destroy(), discardQuit()) };
}
```

```text
 window "w1"                   one process                         window "w2"
┌──────────────────┐  bind   ┌───────────────────────┐   bind   ┌──────────────────┐
│ page             │────────▶│ pipe "w1" ─┐          │◀─────────│ page             │
│  ├ iframe a ─┐   │◀────────│            ├ backend  │─────────▶│  ├ iframe a ─┐   │
│  ├ iframe b ─┼ relay  eval │ pipe "w2" ─┘          │   eval   │  ├ iframe b ─┼ relay
│  └ iframe c ─┘   │         │ file server (loopback)│          │  └ iframe c ─┘   │
└──────────────────┘         └───────────────────────┘          └──────────────────┘
```

What the run showed, on Windows with WebView2:

| Claim | Observed |
|---|---|
| N windows, one backend | Two windows and their six iframes all followed one shared profile and saw the same edit. The backend held exactly two clients, one per window. |
| The backend knows which window and which iframe asked | `ctx.client` was `native:w1` for a top document and `native:w1:a` for its iframe `a`. |
| A reload needs no native hook | Navigating a window to a new document made the page say `hello` again; the backend dropped the old document with its listeners and streams, and the new one ran clean. |
| Closing one window leaves the others working | After `w1` was destroyed, `w2` navigated, relayed for an iframe and ran everything again. |
| Iframes need nothing native | Each iframe connected through its parent page; the bridge is installed in the top document only. |
| A big file reaches the page | A page at `http://webview.localhost` read bytes 2 to 11 of a 1 MiB file from the loopback file URL: `206`, ten bytes, the right ones. |
| The shell's own service is for the window, not for a relayed iframe | The top document could list windows; an iframe relayed with `only: [Profiles]` could not. |

### Where the backend runs

The bridge is the same in all three. What differs is which thread owns Bun's
event loop.

| Layout | UI thread | Backend | Trade-off |
|---|---|---|---|
| **A** | `runEventLoop`: the OS loop pumped from a Bun timer | the same thread | The smallest, and what the proof runs. A page-to-backend message waits for the next pump (16 ms by default, configurable). A native modal (a file dialog, a menu) pauses the backend while it is open. |
| **B** | `runEventLoop` | a Worker, `postMessage` both ways | The backend keeps running during a modal; what it sends waits until the modal closes. Not run here. |
| **C** | `run()`: blocked in the OS loop, as `createWebviewApp` is today | a Worker, with the shared ring and its wake-up | No pump delay. Needs one worker for all windows, and a wake-up target that outlives any one window. Not run here. |

Start with A or B. Go to C when a measurement says the pump delay matters.

What changes in this repository, whichever layout:

- **One backend for all windows.** Today each `createWebviewApp` call starts
  its own worker and its own service. The shell needs an app object that owns
  the backend once and opens windows many times.
- `src/page.ts`: the injected `__ipc__` pipe replaces `__sweetview_rpc` and
  `__sweetview_emit`.
- `src/app.ts`: one bound function and one id per window, as above.
- `src/worker.ts`, `src/messages.ts` (layouts B and C): records carry a
  window id and the frame text.
- `src/ipc/` and `src/ipc-ws/`: replaced by the shared core and
  `backend.web()`.

An app written against today's `defineService<Methods, Events>` moves over
mechanically. Its `Methods` map becomes calls, its `Events` map becomes
signals without a key; `bridge.rpc("greet", x)` becomes `app.greet(x)`,
`bridge.on("tick", cb)` becomes `app.on.tick(cb)`, and `emit("tick", payload,
to)` becomes `emitTo(to).tick(payload)`.

Optional later, because the bindings are yours, and none of it needed first:
the engines' own message channels in place of bind and eval; a file-backed
asset so big files need no port; an app-level dispatch target for layout C.

## A web server

`backend.web()` in [backend.md](backend.md#a-web-server-bun). Notes for
whoever writes the real Bun carrier:

- **Event streams and idle timeouts.** `Bun.serve` closes a request that is
  silent for ten seconds. The first run of the browser proof lost its streams
  that way. The events route now exempts its own request with
  `server.timeout(req, 0)` and still writes a `: ping` comment every 15 s for
  proxies in between.
- **One event stream per page.** Every signal a page listens to, and those of
  the iframes it relays for, ride that page's single event stream; listening
  is a `POST`. A browser allows about six HTTP/1.1 connections per origin
  across all tabs, so one event stream per signal would run out quickly. One
  per page still means the seventh tab waits, and each stream that is running
  over HTTP holds a connection of its own. That is the practical reason a
  page prefers the WebSocket when the server mounts it.
- **A stream over HTTP is paced by the socket.** The response body is written
  from a `ReadableStream` whose `pull` asks the handler's generator for the
  next item, so a reader that stops reading stops the generator. On a
  WebSocket the same job is done by the `pull` frame
  ([wire.md](wire.md#rules), rule 5).
- **The page reads the stream with `fetch`**, not `EventSource`, so `auth()`
  headers work and the reconnect loop is the WebSocket's. The format is
  standard SSE; `curl -N` reads it.
- Not in the sketch: an `origins` allow-list for pages on another origin
  (the default should be the page's own origin, as `wsHost` does today,
  because browsers do not apply the same-origin rule to WebSockets).

## An iframe

Described from the page's side in [frontend.md](frontend.md#9-iframes). The
mechanics, complete, as they run in [proof/ipc.ts](proof/ipc.ts):

```ts
// child: inside createIpc, when there is no shell bridge and window.parent !== window
const { port1, port2 } = new MessageChannel();
window.parent.postMessage({ ipc: "connect" }, "*", [port2]);
// port1 is the pipe. No `hello` back within 300 ms means nobody relays: fall through to `url`.
```

```ts
// parent: ipc.relay(iframe, { name, only })
window.addEventListener("message", (event) => {
  if (event.source !== iframe.contentWindow || event.data?.ipc !== "connect") return;
  stopOld();                                         // the iframe reloaded: forget its old document
  stopOld = relayOverPipe(event.ports[0], options);  // answer the frame protocol on that port
});
```

The relay answers the child as a backend would, and re-issues each call,
stream and listener through the parent's own client, tagged with the frame's
name. So:

- the backend, the wire and every host are unaware of iframes;
- it works over whatever the parent has, including plain HTTP;
- a window's iframes add no connections;
- a stream's pacing holds end to end: the relay reads the parent's stream
  only as fast as the child has room;
- a child can relay for children of its own.

## Big files on the desktop

`ctx.fileUrl(path)` has to return something a `<video>` in a webview can load
with `Range` requests. The asset table sweetview has today
(`webview_set_asset`) copies bytes into the library: right for the page's own
files, wrong for a 40 GB video.

**Day one, no native work: a loopback file server.** This is what the proof
runs, in full:

```ts
const fileServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => backend.fileResponse(req) });
backend.attach(pipe, { transport: "native", window: id, files: `http://127.0.0.1:${fileServer.port}/files` });
```

`backend.fileResponse` serves exactly the files a handler registered with
`ctx.fileUrl`, by their token, with `Range`, and answers the preflight a
cross-origin ranged `fetch` sends. The guard is the token: 122 random bits,
one file each, on a port only this machine can reach.

**Later, when "no listening port at all" matters:** one C addition that
answers `Range` requests for a URL path straight from a file on disk, through
the request filter (WebView2) and scheme handler (WKWebView) that serve the
page's assets today. `files` then points at the page's own origin and the
server above is not started. Pages do not change: they only ever see a URL.

## Electron

The backend runs in the main process. The library uses only Web APIs
(`Request`, `Response`, `ReadableStream`, `AbortSignal`), so the same
`createBackend` runs there.

```ts
// preload.ts
contextBridge.exposeInMainWorld("__ipc__", {
  send: (text: string) => ipcRenderer.send("ipc", text),
  onMessage: (cb: (text: string) => void) => void ipcRenderer.on("ipc", (_event, text: string) => cb(text)),
});
```

```ts
// main.ts
const delivers = new Map<number, (text: string) => void>();

ipcMain.on("ipc", (event, text: string) => {
  if (event.senderFrame !== event.sender.mainFrame) return; // iframes go through their parent page
  const contents = event.sender;
  let deliver = delivers.get(contents.id);
  if (!deliver) {
    let onMessage = (_: string) => {};
    const closers: (() => void)[] = [];
    backend.attach(
      { send: (t) => void (contents.isDestroyed() || contents.send("ipc", t)), onMessage: (cb) => (onMessage = cb), onClose: (cb) => closers.push(cb) },
      { transport: "electron", window: String(BrowserWindow.fromWebContents(contents)?.id), files: "app-file://f" },
    );
    deliver = (t) => onMessage(t);
    delivers.set(contents.id, deliver);
    contents.once("destroyed", () => (delivers.delete(contents.id), closers.forEach((cb) => cb())));
  }
  deliver(text);
});
```

Files: register a scheme with `protocol.handle` and answer it with
`backend.fileResponse(request)`.

## Tauri 2

Tauri's page-to-host primitive is `invoke`; its ordered host-to-page
primitive is a `Channel`. One of each makes a pipe. A small plugin ships this
as its init script, bundled, so the app's own code imports nothing:

```ts
import { Channel, invoke } from "@tauri-apps/api/core";

let deliver = (_: string) => {};
const down = new Channel<string>();
down.onmessage = (text) => deliver(text);

window.__ipc__ = invoke("plugin:ipc|open", { down }).then(() => ({
  send: (text: string) => void invoke("plugin:ipc|post", { text }),
  onMessage: (cb: (text: string) => void) => { deliver = cb; },
}));
```

```rust
#[tauri::command]
fn open(webview: tauri::Webview, down: tauri::ipc::Channel<String>, ipc: tauri::State<Ipc>) {
    ipc.attach(webview.label(), down);   // one client per webview; a second `open` replaces it
}

#[tauri::command]
fn post(webview: tauri::Webview, text: String, ipc: tauri::State<Ipc>) {
    ipc.receive(webview.label(), text);  // parse the frame, run the handler, answer on that webview's channel
}
```

`Ipc` is the Rust backend of [backend.md](backend.md#a-backend-that-is-not-typescript).
Where the app's backend is a Bun sidecar instead, there is no adapter at all:
the sidecar is a web server and the page reaches it with `createIpc({ url })`.

Tauri's own capability files still decide what a window may invoke. They and
`ipc.has()` answer different questions: one is permission, the other tells
the page what exists.

## Rust + wry

The same shape as sweetview, with wry's names:

| Need | wry |
|---|---|
| install the pipe before page code | `WebViewBuilder::with_initialization_script` |
| page to host | `window.ipc.postMessage(text)`, received by `with_ipc_handler` |
| host to page | `webview.evaluate_script("__ipc_recv(<text>)")` |
| big files | `with_asynchronous_custom_protocol` |

## Qt WebChannel

One `QObject` with one slot and one signal is a pipe:

```cpp
class IpcBridge : public QObject {
    Q_OBJECT
public slots:
    void post(const QString &text);      // page to host
signals:
    void message(const QString &text);   // host to page
};
```

```js
window.__ipc__ = new Promise((resolve) =>
  new QWebChannel(qt.webChannelTransport, ({ objects }) =>
    resolve({ send: (text) => objects.ipc.post(text), onMessage: (cb) => objects.ipc.message.connect(cb) })));
```

The C++ side then implements the frames itself or forwards them to whatever
process holds the backend. Qt's own exposed objects, signals and properties
stay available beside it.

## What was run, and what was not

| | |
|---|---|
| **Run, in real WebView2 windows on Windows** | The sweetview bridge, two windows, six iframes, navigation, closing a window, a ranged file read from the loopback server. |
| **Run, in headless Edge** | Plain HTTP, an event stream alone, HTTP + an event stream, a WebSocket, HTTP calls with WebSocket signals; two windows with three real iframes each. |
| **Run, in Bun** | The same five, an in-memory pipe, a relayed iframe, a hand-wrapped REST API with and without an event stream, a dropped WebSocket, the auth hook, and a million-item stream read slowly over a WebSocket, a pipe and a relayed iframe. |
| **Not run: macOS** | The same proof should run there unchanged (`WKWebView`, the `webview://localhost` origin). The one thing to watch is the page loading `http://127.0.0.1` file URLs from that origin. |
| **Not run: layouts B and C** | The backend in a Worker. The bridge code is the same; the thread hop is the shell's existing machinery. |
| **Not run: Electron, Tauri, wry, Qt** | Written from their documentation. Each is one pipe. |
