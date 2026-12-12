# Hosts: what carries it where

A host needs to give the library **one thing**: a way to move text between a
page and the backend, in both directions, in order. That is a `Pipe`:

```ts
interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose?(cb: () => void): void;
}
```

The page side puts its end at `window.__sweetipc__` before the page's code
runs (a `Pipe`, or a `Promise` of one). The backend side hands its end to
`backend.attach(pipe, { transport, window })`. Everything else (calls,
streams, events, capabilities, errors, iframes) is the shared library on top,
identical on every host.

| Host | Page to host | Host to page | Window id | Big files |
|---|---|---|---|---|
| [Bun + the C++ webview](#bun--the-c-webview-sweetview) | `webview_bind` | `webview_eval` | the shell's own | loopback URL, later a native file asset |
| [Web server](#a-web-server) | WebSocket, or HTTP `POST` | WebSocket, or SSE | none (one client per tab) | `/ipc/r/<token>` |
| [Electron](#electron) | `ipcRenderer.send` | `webContents.send` | `BrowserWindow.id` | `protocol.handle` |
| [Tauri 2](#tauri-2) | `invoke` | a `Channel` | the webview label | `convertFileSrc` |
| [Rust + wry](#rust--wry) | `window.ipc.postMessage` | `evaluate_script` | yours | a custom protocol |
| [Qt WebChannel](#qt-webchannel) | a slot | a signal | yours | a URL scheme handler |
| [An iframe](#an-iframe) | `MessagePort` | `MessagePort` | its parent's, plus a frame name | its parent's |

## Bun + the C++ webview (sweetview)

This is the host that has to work, so it is the one spelled out. **It needs
no change to the C++ library**: `webview_bind`, `webview_eval` and
`webview_init` from stock webview are enough.

```text
 window "main"            UI thread (OS loop)                 Worker (Bun loop)
┌────────────────┐ bind  ┌──────────────────────┐ postMessage ┌───────────────────────────┐
│ page           │──────▶│ { window, text }     │────────────▶│ pipe "main" ───┐          │
│ __sweetipc__   │◀──────│ webview_eval         │◀────────────│ pipe "inspector"┼ backend  │
└────────────────┘ eval  │ on that window       │ Ring + wake │ pipe "w3" ─────┘          │
 window "inspector" …    └──────────────────────┘             └───────────────────────────┘
```

Compared with what sweetview does today ([the Transport section of
`docs/app.md`](../../../../app.md#transport)), the five paths stay and what
travels on them gets simpler: text frames tagged with a window id, in place
of call, reply and event frames with their own bookkeeping.

| Path | Today | With this |
|---|---|---|
| page to UI thread | `__sweetview_rpc(method, params)`, a bound function returning a Promise | `__sweetipc_post(text)`, a bound function per window. The UI thread answers `webview_return` at once; the Promise is unused. |
| UI thread to worker | one call frame per call, `worker.postMessage` | `{ window, text }`, `worker.postMessage` |
| worker to UI thread | reply and event frames in the `Ring`, woken by `webview_dispatch` | `{ window, text }` in the same `Ring`, same wake-up |
| UI thread to page | `webview_return` for replies, `webview_eval("__sweetview_emit(…)")` for events | `webview_eval("__sweetipc_recv(<text>)")` on the window named in the record, for everything |
| which window | one fixed session | the bound callback of each webview knows its window: the shell assigns the id at creation |

The script the shell installs with `webview_init`, so it runs before the
page's own code on every load:

```js
(() => {
  let deliver = () => {};
  window.__sweetipc_recv = (text) => deliver(text);
  window.__sweetipc__ = {
    send: (text) => void window.__sweetipc_post(text),
    onMessage: (cb) => { deliver = cb; },
  };
})();
```

The worker side, in full:

```ts
// @n1h/sweetview/worker
export function hostBackend(backend: Backend) {
  const windows = new Map<string, { deliver(text: string): void; close(): void }>();

  self.onmessage = ({ data }) => {
    if (data.kind === "closed") return void windows.get(data.window)?.close();
    let w = windows.get(data.window);
    if (!w) {
      let deliver = (_: string) => {};
      const closers: (() => void)[] = [];
      backend.attach(
        { send: (text) => writeToRing({ window: data.window, text }), onMessage: (cb) => (deliver = cb), onClose: (cb) => closers.push(cb) },
        { transport: "native", window: data.window },
      );
      w = { deliver: (text) => deliver(text), close: () => (windows.delete(data.window), closers.forEach((cb) => cb())) };
      windows.set(data.window, w);
    }
    w.deliver(data.text);
  };
}
```

What follows from that:

- **N windows, one backend.** Each window is one pipe and one client. An
  `emit` to everyone is one `Ring` record per window.
- **A reload needs no native hook.** The new document says `hello` on the
  same pipe and the backend drops the old document
  ([rule 2](wire.md#rules)).
- **Dialogs and window creation stay on the UI thread** as they do today,
  as the shell's private business between its two threads: the page only
  ever talks to the backend in the worker, and a `Shell` handler there asks
  the UI thread to open the picker.
- **An app with no worker** (`runEventLoop`, where Bun's loop runs on the UI
  thread) attaches each window's pipe to the backend directly. No ring.
- **The wake-up needs a target that outlives any one window.** Today the
  worker wakes the UI thread through the one window's webview handle. With
  several windows that handle can be the first to close. An app-level
  dispatch target is the one small C addition multi-window wants; until it
  exists, wake through any window that is still open.
- **Iframes need nothing native.** They go through the page that embeds them.

Where it would land in this repository: `src/page.ts` (the injected pipe
replaces `__sweetview_rpc` and `__sweetview_emit`), `src/app.ts` (a bound
callback and an id per window), `src/worker.ts` (`hostBackend`, above),
`src/messages.ts` (records carry a window id and text), `src/ipc/` (replaced
by the shared core), `src/ipc-ws/` (replaced by `backend.web` and the `ws`
transport). `src/ring.ts` is untouched.

An app written against today's `defineService<Methods, Events>` moves over
mechanically: its `Methods` and `Events` maps become one service;
`bridge.rpc("greet", x)` becomes `app.greet(x)`, `bridge.on("tick", cb)`
becomes `app.on.tick(cb)`, and `emit("tick", payload, to)` becomes
`emit.tick(payload, { to })`.

Optional later, because the bindings are yours: the engines' own message
channels (`chrome.webview.postMessage` and `PostWebMessageAsString` on
WebView2, a script message handler on WKWebView) in place of bind and eval.
It saves a Promise per frame and nothing else, so it can wait for a
measurement that says it matters.

## A web server

`backend.web()` in [backend.md](backend.md#a-web-server-bun). Notes for
whoever implements the Bun carrier:

- **SSE and idle timeouts.** `Bun.serve` closes a connection that is silent
  for `idleTimeout` seconds. The events route turns that off for its own
  request (`server.timeout(req, 0)`) and still writes a `: ping` comment
  every 15 s so proxies in between keep it open.
- **SSE and the six-connection limit.** A browser allows about six HTTP/1.1
  connections per origin, across all tabs, and an event stream holds one for
  as long as the tab lives. So does a long-lived stream over HTTP. Seven tabs
  on SSE means one that hangs. A WebSocket does not count against that limit,
  which is the practical reason the page prefers it when the server offers
  it. Over HTTP/2 the limit does not apply.
- **WebSocket backpressure.** `ws.send()` reports when the socket's buffer is
  full. The carrier waits for Bun's `drain` before taking the next item from
  a stream's generator. Events are not held back.
- **Origin.** The upgrade and the routes accept the page's own origin unless
  `origins` lists more, as `wsHost` does today, because browsers do not apply
  the same-origin rule to WebSockets.
- **The page reads SSE with `fetch`**, not `EventSource`, so `auth()` headers
  work and the reconnect loop is the same one the WebSocket uses. The wire
  format is standard SSE; `EventSource` and `curl -N` read it too.

## Electron

The backend runs in the main process, which is Node: the library uses only
Web APIs (`Request`, `Response`, `ReadableStream`, `AbortSignal`), so the
same `createBackend` runs there.

```ts
// preload.ts
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("__sweetipc__", {
  send: (text: string) => ipcRenderer.send("sweetipc", text),
  onMessage: (cb: (text: string) => void) => void ipcRenderer.on("sweetipc", (_event, text: string) => cb(text)),
});
```

```ts
// main.ts
const delivers = new Map<number, (text: string) => void>();

ipcMain.on("sweetipc", (event, text: string) => {
  if (event.senderFrame !== event.sender.mainFrame) return; // iframes go through their parent page
  const contents = event.sender;
  let deliver = delivers.get(contents.id);
  if (!deliver) {
    let onMessage = (_: string) => {};
    const closers: (() => void)[] = [];
    backend.attach(
      { send: (t) => void (contents.isDestroyed() || contents.send("sweetipc", t)), onMessage: (cb) => (onMessage = cb), onClose: (cb) => closers.push(cb) },
      { transport: "electron", window: String(BrowserWindow.fromWebContents(contents)?.id) },
    );
    deliver = (t) => onMessage(t);
    delivers.set(contents.id, deliver);
    contents.once("destroyed", () => (delivers.delete(contents.id), closers.forEach((cb) => cb())));
  }
  deliver(text);
});
```

That is the whole adapter. Big files: register a scheme with
`protocol.handle` that looks the token up and answers with
`net.fetch(pathToFileURL(path))`, and return its URLs from `ctx.fileUrl`.

## Tauri 2

Tauri's page-to-host primitive is `invoke`; its ordered host-to-page
primitive is a `Channel`. One of each makes a pipe. A small Tauri plugin
ships this as its init script, bundled, so the app's own code imports
nothing:

```ts
// the plugin's page-side script, run before the page's code
import { Channel, invoke } from "@tauri-apps/api/core";

let deliver = (_: string) => {};
const down = new Channel<string>();
down.onmessage = (text) => deliver(text);

window.__sweetipc__ = invoke("plugin:sweetipc|open", { down }).then(() => ({
  send: (text: string) => void invoke("plugin:sweetipc|post", { text }),
  onMessage: (cb: (text: string) => void) => { deliver = cb; },
}));
```

```rust
#[tauri::command]
fn open(webview: tauri::Webview, down: tauri::ipc::Channel<String>, ipc: tauri::State<Ipc>) {
    ipc.attach(webview.label(), down); // one client per webview; a second `open` replaces it
}

#[tauri::command]
fn post(webview: tauri::Webview, text: String, ipc: tauri::State<Ipc>) {
    ipc.receive(webview.label(), text); // parse the frame, run the handler, answer on that webview's channel
}
```

`Ipc` is the Rust backend of [backend.md](backend.md#a-backend-that-is-not-typescript):
the frames of [wire.md](wire.md) over that channel. Where the app's backend
is a Bun sidecar instead of Rust, there is no adapter at all: the sidecar is
a web server and the page reaches it with `createIpc({ url })`.

Tauri's own capability files still decide what a window may invoke. They and
`ipc.has()` answer different questions: one is permission, the other tells
the page what exists.

## Rust + wry

The same shape as sweetview, with wry's names:

| Need | wry |
|---|---|
| install the pipe before page code | `WebViewBuilder::with_initialization_script` |
| page to host | `window.ipc.postMessage(text)`, received by `with_ipc_handler` |
| host to page | `webview.evaluate_script("__sweetipc_recv(<text>)")` |
| big files | `with_asynchronous_custom_protocol` |

## Qt WebChannel

One `QObject` with one slot and one signal is a pipe:

```cpp
class IpcBridge : public QObject {
    Q_OBJECT
public slots:
    void post(const QString &text);        // page to host
signals:
    void message(const QString &text);     // host to page
};
```

```js
window.__sweetipc__ = new Promise((resolve) =>
  new QWebChannel(qt.webChannelTransport, ({ objects }) =>
    resolve({ send: (text) => objects.ipc.post(text), onMessage: (cb) => objects.ipc.message.connect(cb) })));
```

The C++ side then either implements the frames itself or forwards them to
whatever process holds the backend. Qt's own exposed objects, signals and
properties remain available beside it for anything that wants them.

## An iframe

Described from the page's point of view in
[frontend.md](frontend.md#9-iframes). The mechanics, complete:

```ts
// child, inside createIpc's bootstrap, when window.parent !== window and there is no shell pipe
const { port1, port2 } = new MessageChannel();
window.parent.postMessage({ sweetipc: "connect" }, "*", [port2]);
// port1 is the pipe. No `hello` back within 300 ms means no relay: fall through to `url`.
```

```ts
// parent: ipc.relay(iframe, options)
addEventListener("message", (event) => {
  if (event.source !== iframe.contentWindow || event.data?.sweetipc !== "connect") return;
  const port = event.ports[0];
  current?.stop();                       // the iframe reloaded: forget its old document
  current = { stop: relayOverPipe(portAsPipe(port), options) };   // `relay` in sketch.ts
});
```

The relay answers the child as a backend would and re-issues each operation
through the parent's own client. So the backend, the wire and every host are
unaware of iframes, a child can relay to children of its own, and an event
addressed to a window reaches that window's frames too.

## Big files on the desktop

`ctx.fileUrl(path)` has to return something a `<video>` in a webview can
load with `Range` requests. The static asset table sweetview has today
(`webview_set_asset`) copies bytes into the library, so it is right for the
page's own files and wrong for a 40 GB video.

**Day one, no native work: a loopback file server.** The worker starts
`Bun.serve({ hostname: "127.0.0.1", port: 0 })` the first time a handler
asks for a URL, and serves exactly the registered files:

```ts
function fileServer() {
  const files = new Map<string, { path: string; type?: string }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const entry = files.get(new URL(req.url).pathname.split("/")[1] ?? "");
      if (!entry) return new Response(null, { status: 404 });
      const file = Bun.file(entry.path);
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
      const headers = { "content-type": entry.type ?? file.type, "accept-ranges": "bytes", "access-control-allow-origin": "*" };
      if (!range) return new Response(file, { headers });
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) + 1 : file.size;
      return new Response(file.slice(start, end), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end - 1}/${file.size}` } });
    },
  });
  return (path: string, type?: string) => {
    const token = crypto.randomUUID();
    files.set(token, { path, type });
    return `http://127.0.0.1:${server.port}/${token}/${encodeURIComponent(basename(path))}`;
  };
}
```

The guard is the token: 122 random bits, one file each, on a port only this
machine can reach. That is the same trust as the file itself being readable
by the user's other programs.

**Later, when "no listening port at all" matters:** one C addition,
`webview_set_asset_file(w, url_path, mime, file_path)`, that answers `Range`
requests for a URL path straight from the file on disk, through the same
request filter (WebView2) and scheme handler (WKWebView) that serve the
page's assets today. Then `ctx.fileUrl` returns a URL on the page's own
origin and the server above is not started.

## Not verified

Written from documentation and memory, not run. Each is one small experiment
to settle before depending on it.

| Claim | Where |
|---|---|
| A `<video>` on the macOS `webview://localhost` page can load `http://127.0.0.1:<port>/…`. Apple's transport security exempts IP-literal hosts, so it should; it has not been tried. | Big files, day one |
| `server.timeout(req, 0)` is the right call to exempt one request from Bun's `idleTimeout`. | Web server |
| `contextBridge` passes the page's `cb` function to the preload intact (Electron proxies functions across the bridge). | Electron |
| A Tauri plugin's init script runs early enough, in every window, for `window.__sweetipc__` to exist before the app's bundle. If not, the app's `src/ipc.ts` imports the adapter instead. | Tauri 2 |

What *was* run: [sketch.ts](sketch.ts) carries the same frontend over plain
HTTP, SSE, HTTP + SSE, a real WebSocket, a mixed HTTP + WebSocket setup, an
in-memory pipe standing in for the webview bridge, an iframe-style relay
through that pipe, and a hand-wrapped REST API, against one backend.
