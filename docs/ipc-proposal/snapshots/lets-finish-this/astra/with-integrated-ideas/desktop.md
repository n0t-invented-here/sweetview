# Desktop integration

**One process can own zero windows, one window or many.** A window can own several webviews. Every live document has one connection to the local backend. Each panel gets a separate port through its parent. A packaged app can mount the entire backend without opening a TCP listener.

```text
 Window A · view 1 · doc 4          Window B · view 2 · doc 9
      top document                      top document
       ├─ panel 1                        ├─ panel 1
       ├─ panel 2                        ├─ panel 2
       └─ panel 3                        └─ panel 3
             │                                 │
             └───────────┬─────────────────────┘
                native UI thread
           C++ WebViews · Bun FFI · tray
                         │
             copied messages both ways
                         │
               shared Bun Worker
          router · profiles · files · jobs
```

## How I'd build the Sweetview adapter

The host needs an ordered path in each direction. Start with the text bridge. Keep the native work small enough to prove before tackling media playback.

| Direction | First implementation |
| --- | --- |
| Page → UI | Install a receiver with `webview_init` and bind one narrow post function per trusted view with `webview_bind`. The callback knows the view. Copy the incoming text and complete the binding callback immediately. |
| UI → Bun Worker | Forward an owned record by `worker.postMessage`. The Worker has a normal Bun event loop for storage, timers and application code. |
| Worker → UI | Queue a record in the shared ring without blocking. Wake a process-lifetime UI target. If the ring can't do this reliably, expose an owned, bounded C++ queue with a thread-safe post function instead. |
| UI → page | Recheck the exact target. Send text via the engine channel or call a fixed receiver using `webview_eval` with a safely JSON-encoded string argument. Never generate executable source from payload fragments. |

A view callback that cannot distinguish origins or frames is suitable only for a fully trusted bundled app with trusted contents. For untrusted frames or navigation, use the owned C++ bindings to expose source and top-frame information. Do this before granting native privileges. The example relies on cooperating app panels.

### Minimal additions worth owning in C++

The following are proposed responsibilities, not claims about existing exported functions.

1. **Application lifetime.** A dispatch target and native loop that survive destruction of any window, including the last one. Destroying A must never terminate B's event loop. The tray can open a new window from zero. The Worker must never wake a freed window handle.
2. **Document lifetime.** Report main-frame navigation commit, renderer failure and destruction. Associate inbound messages with the trusted view and current document binding. Assign a new opaque token on each attachment. Retire the old binding before accepting new work. For a trusted-page prototype a fresh bootstrap handshake can rotate the connection. To reliably revoke old traffic, use the native lifecycle hook.
3. **Optional byte delivery.** A file-backed scheme or resource handler able to serve authorized ranges when the host needs seekable media with no listener. This is independent of the JSON control bridge.

No backend code runs synchronously inside an engine callback. A modal dialog may reenter the native loop. Post window creation, close and modal work as UI tasks outside the drain. The UI never waits for a Worker promise. Check FFI error returns and unregister callbacks before freeing [Bun JSCallback resources](https://bun.sh/docs/runtime/ffi). Keep the application wake target alive until the Worker can no longer submit to it.

### What crosses the Worker boundary

```ts
type DocumentRef = { windowId: string, viewId: string, documentId: string }
type ToBackend =
  | { kind: "attach", ref: DocumentRef }
  | { kind: "message", ref: DocumentRef, text: string }
  | { kind: "retire", ref: DocumentRef }
type ToPage = { ref: DocumentRef, text: string }
```

The UI owns the live registry. On attach, the Worker creates a fresh `servePipe(pipe, bind({ kind: "view", ...ref }, "local"))`. Each pipe closure captures its own document reference. Route via the native association, never via a `windowId` field from a business request. Keep account identity separate from window identity.

On navigation, dispose the old pipe and cancel its reads, streams, grants and child relays. Compare the document reference on **both** inbound and outbound delivery, including after a queued UI wake. The page receiver also rejects envelopes addressed to an old token. A stale close for A/4 must leave A/5 alone. If an adapter can't establish that a message belongs to a live document, drop it.

Limit outstanding posts by count and bytes per document. For fire-and-forget engines with no drain signal, the adapter can cap unacknowledged batches and return credit when the bootstrap dequeues one. Account for replies as well as signals. Leave room for teardown. An acknowledgement here means the bridge received a batch. An application-level save or close still requires its own result.

The [Worker example](example/worker.ts) uses transferred ports in place of C++ and the ring. It runs the actual handlers. The [check](example/check.ts) applies a stale retirement after replacement and tests a second view that keeps working.

## Six panels, six independent request counters

The parent owns one fresh [MessageChannel](https://developer.mozilla.org/en-US/docs/Web/API/MessageChannel) per attachment. A small relay turns each allowed child request into a normal operation on the parent's existing client. The same code works if the parent has XHR alone. No new backend connection is needed for a panel.

```ts
const allow = [Profiles.get, Profiles.changed].filter(ipc.has)
const { port1, port2 } = new MessageChannel()
const detach = servePipe(portPipe(port1), ipc.relay("left", allow))
frame.contentWindow!.postMessage(
  { members: allow.map(op => op.id) }, panelOrigin, [port2],
)
// On unmount or observed navigation
detach()
port1.close()
```

The child verifies the parent window and origin, intersects the transmitted IDs with its local descriptors and binds `via(connectPipe(portPipe(port)).adapter).only(...allowed)`. The [browser test](example/windows.ts) knows the fixed allowlist on both ends. An actual embedder must install the load listener before assigning the URL, check the expected [target origin](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage), replace the old channel on reload and release it on unmount or account change.

| Request | Local ID | Parent allocates | Route back |
| --- | --- | --- | --- |
| A, panel 1, get | 1 | A/4, call 31 | Port A1, reply 1 |
| A, panel 2, get | 1 | A/4, call 32 | Port A2, reply 1 |
| B, panel 1, get | 1 | B/9, call 31 | Port B1, reply 1 |

The parent overwrites child-supplied labels and enforces the grant on dispatch. On a native or socket pipe, `ctx.caller.panel` is optional attribution for the parent-approved label. A web caller has no native window identity. The plain HTTP example does not transmit labels. For panel-specific pushes, attach a topic to that panel's subscription and deliver on the captured route. For a focused keyboard command, address the top window and let its focus manager choose the panel.

A parent can share one current-state subscription for identical authorized topics. Keep listeners independent and release the upstream subscription after the last listener leaves. Bound each child's pending replies, events and operations so a stalled panel doesn't consume the parent's queue. Same-origin panels are trusted app code. A deliberately hostile plugin requiring its own identity is a separate hosting problem.

## The shell is an optional ordinary service

The runtime can expose any subset of these. Applications can define their own.

```ts
const Shell = service("shell", {
  windows:       call<{}, { self: string, count: number }>(),
  inspect:       call<Key, { windowId: string }>(),
  pickFile:      call<{}, { handle: string } | null>(),
  pendingLaunch: signal<{}, Launch>(),
  acceptLaunch:  call<{ launchId: string }, null>(),
  pendingClose:  signal<{}, { requestId: string }>(),
  answerClose:   call<{ requestId: string, allow: boolean }, null>(),
})
```

**Windows and tabs.** Count live native windows from the registry, including hidden windows until destroyed. Webviews, HTML tabs and child frames don't change the count. `windows` resolves `self` from `ctx.caller`. `inspect` opens or focuses the matching profile in a detached window or selects a tab per shell policy. That window independently follows `Profiles.changed`. An edit from either window updates both without any direct window-to-window protocol.

**Single instance and tray.** Instance count, window count and last-window behavior are independent options. The primary installs a per-user, per-app activation receiver before creating the first window. A second process forwards `{ launchId, argv, cwd }` through a local named pipe or Unix socket and exits after acceptance. Preserve argument boundaries, resolve relative paths against the sender's directory and report forwarding failure explicitly. Serialize concurrent cold/warm launches and share a pending primary-window creation. Restore and focus the existing window for single-window mode. Tray actions can call app services or reopen the primary even with zero connected pages.

**Nothing ready yet.** Keep a bounded in-memory inbox for validated intents that need a renderer. The assigned logical window's `pendingLaunch` emits the current head on attach. Remove it only after `acceptLaunch` from the current recipient once opening the document succeeded. A reload can redeliver an unacknowledged entry, so deduplicate by launch ID. A process crash loses the inbox. Route deep links and native open-file events through the same dispatcher.

**Reverse calls.** Offer an ergonomic `host.handle.beforeClose(fn)` in the shell package. Internally the host intercepts native close synchronously, then publishes a pending request to that document. The helper calls `fn` and answers by request ID. Check the exact document and pending ID. A refusal keeps the window open. On a timeout or failed guard use a native “Close anyway?” confirmation. Coalesce repeated close requests and avoid waiting under a lock. For app quit, collect decisions before destroying windows. An explicit response can travel over XHR paired with SSE as well. A one-way page can't answer.

**Dialogs.** Register the opener's waiter before showing the dialog. Stage the result and resolve the opener on actual native destruction or dismissal. Closing the dialog never depends on proof that its JS processed its final message.

## Mapping to other shells

| Host | Smallest binding I'd use |
| --- | --- |
| Electron | Narrow preload methods over [invoke/handle](https://www.electronjs.org/docs/latest/tutorial/ipc), or a per-document [MessagePort](https://www.electronjs.org/docs/latest/tutorial/message-ports) for the full text pipe. Verify [senderFrame](https://www.electronjs.org/docs/latest/api/structures/ipc-main-invoke-event), bind the owning window, retire on navigation. Use [additionalData](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata) to preserve argv. |
| Tauri 2 | [Commands](https://v2.tauri.app/develop/calling-rust/) for calls, attach, pull and cancel. Return ordered items through a [Channel](https://v2.tauri.app/develop/calling-frontend/). Use the invoking webview identity, [Tauri permissions](https://v2.tauri.app/security/capabilities/) and [single-instance plugin](https://v2.tauri.app/plugin/single-instance/). |
| Rust + wry | Capture the view in [with_ipc_handler](https://docs.rs/wry/latest/wry/struct.WebViewBuilder.html#method.with_ipc_handler). Post a properly encoded reply to a fixed [page receiver](https://docs.rs/wry/latest/wry/struct.WebView.html#method.evaluate_script) on the UI thread. Deserialize operation inputs with Serde. |
| C++ Qt | Expose one page-scoped QObject. A request slot accepts text. A [QWebChannel signal](https://doc.qt.io/qt-6/qtwebchannel-javascript.html) delivers replies and events. Dispose with the page. |

An Electron backend can reuse portable TS handlers if storage is injected separately. A Rust or Qt backend implements the operations it actually owns. The frontend contract and behavior stay the same. These mappings are design targets. The runnable proof exercises browser and Worker boundaries.
