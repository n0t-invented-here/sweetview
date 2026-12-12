# One Bun backend, many windows

Keep the desktop host independent of how an app normally reaches its data. A hosted editor can keep its entire remote plan and add `native().all(Shell)`. A self-contained editor can mount the same profile handlers inside the shell, with no HTTP listener, loopback WebSocket or dev server.

## The binding I'd build first

```text
Window A                         Window B
 main + 3 child ports             main + 3 child ports
          │                                │
          └──────── one bridge per view ───┘
                           │
        Native UI thread · C++ WebView + Bun FFI
        window registry, event loop, origin and lifecycle
                           │
         copied input ↓         ↑ queued replies + UI wake
                           │
                 One Bun backend Worker
         router · profile store · subscriptions · jobs
```

A window may contain several real webviews. Each gets its own document connection. HTML tabs inside one page are just app state. A native window can outlive many documents. A tray app can have no windows at all.

These are proposed interfaces. The [Bun snapshot's thread model](../../bun-cpp-webview/implementation/runtime-ts-bun.md) is the starting point. The native hook names below describe what the binding needs to provide.

```ts
// UI entry. Configure and start the worker before entering the native loop.
runDesktop({
  appId: "dev.example.modmanager",
  ui: { dir: "./ui" },
  backend: "./backend.ts",
  instance: "single",
  windows: "multiple",
  lastWindowClosed: "tray",
})

// Worker entry
const shell = connectDesktop()
const router = createRouter()
  .register(makeProfiles(openLocalStore()))
  .register(makeShellService(shell))
shell.mount(router, [native().all(Profiles, Shell)])
```

`runDesktop` and `connectDesktop` are shell helpers. The common client doesn't own these policies. The same web build can use different composition roots, or the packaging step can select a plan before loading the app. A failed native bridge initialization in a packaged offline build is a boot error. Never switch to an unrelated network backend.

### Four responsibilities at the C++ boundary

| Responsibility | What crosses the boundary |
| --- | --- |
| Attach | UI installs a bootstrap before app scripts, validates top-level sender and app origin, and opens a document-scoped channel. |
| Receive | Native callback supplies the source view, current document binding and message bytes. Copy them before returning. Deliver owned data to the Worker. |
| Post | Worker queues a bounded record addressed to an exact view and document. Wake the **application** event loop. The UI thread checks the target again before delivery. |
| Retire | Navigation, renderer crash, view destruction and shutdown invalidate the endpoint and notify the Worker. Retiring an endpoint twice is harmless. |

Use one ordered text path and the [socket message dispatcher](adapters.md) for the first bridge. Keep window routing outside the JSON operation payload. If the engine only posts to the current page, include a fresh per-document token in the bridge envelope and have the receiving bootstrap reject older tokens too. This prevents accidentally resolving a new document's matching request ID. A token supplied by arbitrary page JS cannot authenticate a native sender.

```ts
// Sketch of the host adapter, with one captured identity per attachment.
shell.onDocument(doc => {
  const peer = router.attachMessages({
    caller: doc.caller,             // resolved by the UI registry
    principal: shell.localUser,
    send: frame => doc.tryPost(frame),
  })
  const off = doc.onMessage(frame => peer.receive(frame))
  doc.onDisposed(() => {
    off()
    peer.close()
  })
})
```

`doc.tryPost` reports `accepted`, `full` or `gone`. Full means this record wasn't queued. Stop producing until the queue drains or fail the affected connection on overflow. Gone closes that peer. Accepted means the bridge owns a copy. No delivery receipt is implied.

### The native details I would keep from the longer design

- When the main thread is inside a blocking native event loop, its callbacks finish synchronously. Do I/O, timers, storage and app handlers in the Bun Worker. Never block the UI waiting for a promise or a reply from a renderer.
- Reuse the existing Worker → UI ring if it can do nonblocking writes with an application-lifetime wake target. An equally valid C++ binding copies records to a bounded queue and posts a UI task. The wake target must survive the first window closing. Carry bytes or stable IDs across threads, never a borrowed webview pointer. Schedule native window creation and teardown outside reentrant callbacks.
- Bound the queue in both directions. A stopped renderer can stall only its own posts. If the engine exposes no drain, the bootstrap acknowledges bounded batches when received. Reserve space for retirement. Send short FFI callbacks on the owning thread, check native error returns, and unregister callbacks before freeing [Bun JSCallback resources](https://bun.sh/docs/runtime/ffi). On Worker failure, terminate the affected sessions and show a native error/recovery path.
- The UI hook must distinguish main-frame activity from a child. Register a fresh binding on a trusted document commit. On replacement, reject inbound messages from the old binding, invalidate queued posts and close that document's subscriptions, file grants and children. A late result from document 4 can never complete a call in document 5.

A real probe needs to show all four, including the callback ordering during reload. The C++ binding is under our control, so only this adapter needs to know how WebView2 and WKWebView deliver those callbacks.

## Two windows, three frames each, same backend

The host counts native windows. The adapter supplies the identity. The backend never counts connections to guess the number of windows.

```ts
type Caller =
  | { kind: "web" }
  | { kind: "view", windowId: string, viewId: string, documentId: string,
      panel?: string }
  | { kind: "host", source: "tray" | "launch" | "menu" }

const Shell = defineService("shell", 1, {
  windows: call(Empty, WindowSummary),
  inspect: call(Key, WindowRef),
  // Other host features are optional independent members.
})

// In an implementation of Shell.windows
function windows(_: {}, ctx: Context) {
  const me = shell.requireView(ctx.caller)
  return { count: shell.windows().length, self: me.windowId }
}
```

The count here includes hidden and dialog windows until native destruction. The shell can expose a filtered list if useful. A normal authenticated web request knows a principal, with no claim to native window identity. The cloud side of a hybrid keeps that distinction.

### Use the parent as the adapter

Give each cooperating iframe a dedicated [MessageChannel](https://developer.mozilla.org/en-US/docs/Web/API/MessageChannel). The parent reissues allowed calls and signals through its existing client. It owns the mapping from each child's local request ID to an actual parent operation or disposer. This works even if the parent has only XHR.

```ts
// Owner of one embedded load order inspector
const detach = ipc.attachFrame(element, {
  origin: "https://panels.example.test",
  allow: [Profiles.get, Profiles.changed],
  panel: "load-order",
})

// Child entry, instead of the web/native startup plan
const panel = await connectToParent({ origin: "https://app.example.test" })
const profiles = panel.use(Profiles)
const sub = profiles.on.changed({ profileId: "skyrim" }, draw)
```

1. Install the parent's load handler before assigning `src`. The child installs its message listener during bootstrap. On each load the parent retires the previous attachment, creates a fresh channel, and transfers one end to that frame using an [exact target origin](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage). The child checks the parent window and expected origin. A child that can't initialize fails that panel visibly. No retry handshake or permanent global message router.
2. The child's available members are the intersection of the parent's plan and the explicit allowlist. Validate and enforce it in the parent for every operation. Optionally restrict inputs to the profile being inspected. A child never receives the native bridge, a file grant or a general-purpose dispatch function. Treat same-origin children as trusted app code since they can reach the parent.
3. Each attachment gets independent IDs, cancellation, byte and operation limits. Cap outstanding posts **including completed replies** until consumed. If one child stops reading, detach that child. On unmount, observed reload, account change or parent shutdown close its port, cancel outstanding work and discard late results. No claim that a port proves the identity of a new document or that unobserved navigation revokes it instantaneously.
4. On native calls the host still sees the trusted top-level view. If needed, the parent adds its assigned panel label as **routing metadata** outside the business input. It is useful in logs or to address a particular panel through its parent. Never use it as authority. To require a separate security principal, use a separately authenticated view.

This baseline covers first-party panels with concrete origins. Opaque-origin third-party plugin sandboxes need a different grant design. They get no IPC by default. If a framework also injects privileged APIs into subframes, constrain that independently before embedding untrusted content.

### A collision test

The [runnable browser check](proof/README.md#two-windows-six-iframes) exercises the mapping with two top documents and six real iframes. The document replacement and native teardown cases below are the follow-up test for the C++ adapter.

| Sender | Child request | Parent mapping | What the backend sees |
| --- | --- | --- | --- |
| A, frame 1 | `1` | A/doc4, call 31 | Window A |
| A, frame 2 | `1` | A/doc4, call 32 | Window A |
| B, frame 1 | `1` | B/doc9, call 31 | Window B |

Replies travel back through the captured mapping. Reload A's frame 2 while its read runs. Discard only its old reply. Close A while B has a pending read. The app's UI wakeup remains valid and B receives its reply. A and B can both follow `skyrim` without knowing about one another. A save from B marks the shared profile dirty, and all remaining authorized viewers converge.

For six copies of the same inspector, a parent can own a single current-value subscription keyed by member and profile, deliver its latest snapshot to each new panel and release it when the last consumer leaves. Don't share event histories, and don't share caches across users.

## The shell features that actually need replies

### Single instance, tabs and tray

Instance policy, window policy and last-window behavior are independent. A second invocation should focus the existing window in single-window mode. A single process can also own several detached inspectors. Opening a tab in the existing primary is a shell choice. Group by document or workspace if useful. Tray commands can call application services directly even when there are no windows.

```ts
shell.onLaunch(async ({ launchId, argv, cwd }) => {
  const intent = parseLaunch(argv, cwd)
  const target = await shell.ensurePrimary()
  await target.restoreAndFocus()
  if (intent.kind !== "focus") target.inbox.put({ launchId, intent })
})
```

Install the single-instance receiver before opening windows. Route cold start, second launch and platform open-file/deep-link events through the same serialized handler. Preserve the argument array and the launching directory. Resolve relative paths there. A custom second process exits after the primary accepts the handoff, with an explicit error if forwarding fails.

If the host can open a document itself, reflect the resulting state in the UI. Otherwise retain validated intents in a bounded in-memory inbox keyed by logical target. `shell.on.pendingLaunch` sends the current head on attach. `shell.acceptLaunch({ launchId })` removes it only for the assigned target **after** the app has accepted the work. Navigation dispatch alone doesn't prove that. A reload can see the same entry again, so open/focus idempotently. Overflow is visible and process loss ends this guarantee.

### Reverse calls without a general callback registry

```ts
const off = host.handle.beforeClose(async () => {
  if (!editor.dirty) return { allow: true }
  return { allow: await editor.confirmDiscardOrSave() }
})
```

A shell helper implements this with `on.pendingClose` and `answerClose({ requestId, allow })`. Bind one handler per top document. The editor can aggregate its tabs locally. The native close event is intercepted synchronously, then handled asynchronously. Coalesce repeated requests. Match the answer to the exact document and pending request. A refusal keeps the window open. A timeout, error or disappearance while waiting keeps it open with a native “Close anyway?” escape. Release the guard once for a confirmed close. On app quit collect decisions before tearing down any participating window.

For dialogs, install the result waiter before opening the dialog. The dialog submits a proposed result. The opener's `await host.pickProfile({ ... })` completes on **native destruction**, with that result or dismissal. A failed close leaves the dialog open and the waiter pending. The dialog being destroyed never needs a promise that says it received its final reply. No `afterReply` transport primitive.

## Other shells pay for one adapter each

| Host | Calls | Signals and disposal | Caller |
| --- | --- | --- | --- |
| Electron | Narrow preload bridge using [invoke/handle](https://www.electronjs.org/docs/latest/tutorial/ipc) | Per-document [MessagePort](https://www.electronjs.org/docs/latest/tutorial/message-ports) or targeted sends, cancel by subscription ID | Verify [senderFrame](https://www.electronjs.org/docs/latest/api/structures/ipc-main-invoke-event) and its origin, map to the owning window |
| Tauri 2 | [Rust command](https://v2.tauri.app/develop/calling-rust/) decodes the operation and input | Pass a [Channel](https://v2.tauri.app/develop/calling-frontend/) for output. Use another command to cancel or answer. | Inject invoking webview/window. Apply [Tauri permissions](https://v2.tauri.app/security/capabilities/) and the same operation checks. |
| Rust + wry | [IPC handler](https://docs.rs/wry/latest/wry/struct.WebViewBuilder.html#method.with_ipc_handler) for requests | Deliver encoded results and events through a fixed [page receiver](https://docs.rs/wry/latest/wry/struct.WebView.html#method.evaluate_script) on the UI thread | Capture the view at construction. Require a reliable document binding for privileged actions. |
| C++ Qt | One small QObject exposing a request slot | [QWebChannel signals](https://doc.qt.io/qt-6/qtwebchannel-javascript.html) for replies/events and a cancel slot | Bind the channel object to its page lifetime |

For Electron, keep raw IPC and event objects behind the preload. A main-process implementation can share portable TS handlers, with Bun-specific storage injected separately. Preserve launch data in [additionalData](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata). Tauri's [single-instance plugin](https://v2.tauri.app/plugin/single-instance/) supplies arguments and working directory.

A Rust host can match `"profiles/1/setEnabled"`, deserialize a Serde struct with `rename_all = "camelCase"`, check the safe integer range and serialize the same profile or error. Start by running the [JSON fixtures](adapters.md) against that handler. A second language needs an implementation of the operations it actually serves. It needn't reproduce the TypeScript router, a macro system or Bun's queue.
