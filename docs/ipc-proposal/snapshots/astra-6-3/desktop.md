# Desktop host · windows, launches and huge files

A desktop shell has two separate jobs. It can carry ordinary application operations, and it owns resources that only exist on this machine. Give the second job its own small contract. Keep the host alive when all windows are closed if the product is a tray app.

## Choose the cheapest deployment first

1. **Already shipping a remote API?** Keep it. The webview can be another client. Expose a narrowly scoped local service for file picking, windows and tray behavior. Don't give an arbitrary remote page native access.
2. **Bun already serves the UI and API locally?** Consider keeping both on the same local origin. Bind to loopback, authenticate the UI, validate the host and origin where applicable, defend against cross-site writes and authenticate socket upgrades. A random port and CORS alone don't establish window identity.
3. **No listener wanted?** Load bundled assets and send typed operations through the embedded webview's bridge. Route directly to the same Bun handlers or to equivalent Rust handlers. Use the [message trace](transports.md#websocket-only--carry-calls-over-the-socket-too) where the bridge supplies only message passing.

Even in case 1, a local picker can't magically make a remote server read a local file. The app must explicitly import, upload or process it locally. Treat local and cloud handles as different authorities.

## Who called?

The native host owns the registry. A common hierarchy is application → native window → webview → current document. Tabs within one HTML document are ordinary UI state. Give tabs independent host identities only if they are separate views.

```ts
type Caller =
  | { kind: "web", sessionId: string }
  | { kind: "view", windowId: string, viewId: string, generation: number }
  | { kind: "host", source: "tray" | "launch" | "menu" }

type HandlerContext = {
  caller: Caller
  principal: Principal
  signal: AbortSignal
  require(action: string, resource: string): Promise<void>
}
```

For each incoming request the adapter resolves a **trusted source**. Validate the frame and document, then map the native sender to the registry. Resolve authorization separately. A renderer can ask to focus another window by ID if allowed. It cannot assert `fromWindowId`.

A local HTTP route is a web request unless the host explicitly binds it to a particular view. One possible mechanism is a short-lived, single-use pairing grant injected into an approved top-level document and redeemed on a specific connection. A shared cookie can't distinguish windows. Avoid pairing entirely for sensitive operations by keeping them on the native bridge. If a webview binding gives you only anonymous callbacks and no per-view closure or trusted sender, it can't safely expose caller-dependent methods.

```ts
const Shell = service("shell", {
  windows:        call(Empty, WindowSummary),
  openInspector:  call(Key, WindowRef),
  pickFile:       call(PickerOptions, MaybeFileRef),
  activations:    feed(Empty, Activation),
  acknowledge:    call(ActivationId, Ack),
})

const shellHandlers = implement(Shell, {
  async windows(ctx) {
    const me = host.requireCurrentView(ctx.caller)
    const visibleToMe = host.windows.accessibleTo(me)
    return { self: me.windowId, count: visibleToMe.length }
  },
  async openInspector(ctx, { id }) {
    const me = host.requireCurrentView(ctx.caller)
    await ctx.require("read", id)
    return host.windows.openOrFocus({ role: "inspector", clipId: id, owner: me.windowId })
  },
  // Picker and activation handlers omitted here.
})
```

The host can always ask its registry for all live windows, including hidden ones. The frontend gets the permitted subset. Define whether utility windows count. Count **native windows**, independently of the number of socket connections, tabs or subscriptions.

On navigation, revoke the outgoing document's generation. Abort its requests, close subscriptions, release byte grants and reject old replies. A reload can keep the same native window ID and must not inherit a stale reply. On destruction, remove the registry entry and clean all its views.

### What a minimal Bun binding could look like

Imagine the native layer gives Bun one scoped send function, a callback for messages, and a trustworthy document lifetime. Reuse the same `rpc` dispatcher as the socket adapter. This is pseudocode for the binding I'd want, independent of any particular webview library.

```ts
host.onTrustedDocument(document => {
  const caller = registry.attach(document) // host assigns window, view and generation
  const session = rpc.attach({
    send: frame => document.post(frame),
  }, { caller, principal: document.principal })

  const off = document.onMessage((originatingFrame, raw) => {
    if (!document.isCurrentTopFrame(originatingFrame)) return
    if (!registry.isCurrent(caller)) return
    session.receive(raw) // validate size, schema, allowed operation and resource
  })

  document.onDisposed(() => {
    off()
    registry.revoke(caller)
    session.close()
  })
})
```

The adapter's send function must target the **same document**, never a successor that reused the window. If callbacks are asynchronous, have the native dispatch path recheck the generation at delivery. A host that already has request/reply primitives can implement calls directly and reserve these messages for feeds.

### Two windows that cooperate

The main editor asks `shell.openInspector({ id })`. The host creates or focuses the right inspector, giving it an initial clip ID. Each window independently follows `library.watch({ id })`. A rename goes to the data owner once and updates both windows through the normal feed. Neither view knows the other's transport or address.

For transient shared selection, use a workspace-scoped `selection.set` and `selection.watch`. Include a host-assigned revision. Publish only on local input to avoid echo loops. For a private one-window prompt, target a specific view in the host registry. Don't broadcast it and ask other windows to ignore it.

Tray actions are host actions. “Show library” can restore the primary window even with zero connected renderers. “Pause indexing” can call the same authorized application service the toolbar uses. Neither needs a hidden frontend to relay the command.

## One process, one window, or both?

These are separate knobs. A single process can own twenty windows. A single-window app can still accept every subsequent invocation.

```ts
const app = createHost({
  instance: "single",          // alternatively "independent"
  windows: "multiple",         // alternatively "single"
  lastWindowClosed: "tray",   // alternatively "quit"
})

app.onLaunch(async ({ argv, cwd, launchId }) => {
  const intent = parseLaunch(argv, cwd)
  const target = await app.ensurePrimary()
  await target.restoreAndFocus()
  if (intent.kind !== "focus") app.inbox.enqueue(target, { launchId, intent })
})
```

Proposed host API. With single-window policy, `openInspector` can select a tab in the existing window or be omitted from the exposed operations. The raw launch arrives at trusted application code, once for the primary start and again for forwarded invocations. Preserve the argument array and the **launching process's** working directory. Don't reconstruct a command line with string concatenation. Resolve relative paths against that directory. Parse supported flags, validate inputs and convert paths to scoped resources before involving the UI. Forward validated intents to an inspector instead if that's the app's policy.

### The race to design for

1. The primary wins the instance lock. Install the activation receiver early. Put cold and warm launches through one serialized dispatcher. Ensure concurrent `ensurePrimary()` calls share an in-flight creation.
2. A second invocation supplies `["--open", ".\\takes\\one.mp4"]` plus its own `cwd`. The secondary forwards that data to the primary and exits. A custom launcher should wait for acceptance and report failure if forwarding fails.
3. The target is still loading. Put the parsed intent in a **host-owned inbox** keyed by logical target. A transient `window.emit("open")` would vanish here.
4. The target consumes `shell.activations({})`. Register for new entries and drain pending entries as one ordered operation. Verify the view's assignment before delivery and acknowledgement.
5. If the renderer reloads before ack, redeliver to the replacement. Deduplicate by `launchId` or make “open this document” idempotent. Remove on ack. Decide whether closing the last window retargets pending intents to a replacement or cancels them.

```ts
for await (const activation of shell.activations({}, { signal })) {
  await openOrFocusDocument(activation.intent, activation.launchId)
  await shell.acknowledge({ launchId: activation.launchId })
}
```

For v1, bound the inbox, make overflow visible, and keep it in memory. Delivery can repeat after receipt by the host. An app crash loses unacknowledged entries. If the host can open the document itself and expose current state, skip the inbox entirely. Use it for work that really must reach a renderer.

### What about a server asking the UI a question?

For “may I close this dirty window?”, the host can intercept a close, hold a pending request, and publish `shell.pendingClose` only to that view. It carries a request ID. The UI calls `shell.resolveClose({ requestId, decision })`. Verify the owning view and generation, reject stale answers and expire unanswered requests with a safe default such as keeping the window open. Avoid holding a host lock while waiting for the UI. This covers a useful reverse-RPC pattern with a feed and a call.

## The 40 GB video test

Ask what the frontend will **do** with the bytes.

| Need | First choice |
| --- | --- |
| Show a thumbnail | Ask the host to decode and resize. Return a preview reference. |
| Seek in a video element | Give the media element a scoped, streamable URL with range support if the adapter has one. |
| Parse an index or waveform in JavaScript | Read only the necessary byte ranges. |
| Copy, export, hash or save a file | Run the job near the file. Send progress and a result. |
| Upload an existing local file | Let the host stream it to the selected destination after authorization, or use a browser upload route. |

A JSON call can return an opaque reference. Validate ownership, read permission, range and lifetime on **every** access. Pin the underlying content or a version so a changed file can't silently mix old and new bytes. Never hand the webview an arbitrary filesystem read primitive.

```ts
type FileRef = {
  id: string
  size: number                    // nonnegative safe integer, in bytes
  mediaType: string
  access: ("sequential" | "range" | "mediaUrl")[]
}

// The UI really needs to parse the last 64 KiB of this file.
const file = await files.describe({ id }, { signal })
if (!file.access.includes("range")) return showMetadataOnly(file)
const start = Math.max(0, file.size - 65_536)
const parser = makeIndexParser()
for await (const bytes of session.bytes.read(file, {
  start, endExclusive: file.size, signal,
})) {
  parser.push(bytes)
}
return parser.finish()
```

`files.describe` is an app method. `session.bytes` is an optional extension paired with the owner of the reference. It can be disabled in a JSON-only build. A reference grants no power on its own. Bind it to the authorized user and, when appropriate, the issuing view. Revoke on expiry, view disposal or explicit release. To open the same file in a different window, have the host issue a fresh grant.

**Useful first implementation.** Read at most one bounded binary chunk at a time, for example 256 KiB. Pull the next only on demand. Validate `0 ≤ start ≤ endExclusive ≤ size`. An empty range yields nothing. Reject unexpected EOF or excess data. Cancellation or iterator exit releases the active reader. Restrict simultaneous reads too. One chunk at a time bounds the application's in-flight data, without promising zero copies in the native bridge.

- **HTTP.** For the interval `[1024, 2048)` send `Range: bytes=1024-2047`. Verify `206` and the exact `Content-Range` and version against an untransformed representation. If the server replies `200` to a partial request, cancel the body and report lack of range support. Don't accidentally buffer the entire file. See [HTTP range requests](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Range_requests).
- **Socket only.** If binary reads are required, define a bounded pull request and binary reply with an unambiguous request ID, or add a dedicated byte endpoint. Stop requesting chunks on abort. Avoid blocking interactive messages behind a giant frame.
- **Native.** Prefer the host's binary response or stream facility. A binding limited to JS strings can keep an existing authorized HTTP byte route, issue a scoped media URL or perform work host-side. Expose only the modes the binding can deliver. Don't make whole-file base64 a portable requirement.

For a URL, restrict scheme, origin, target and lifetime, and keep secrets out of logs. A media element may need multiple range requests, so a one-use URL can be the wrong lifetime. For a bulk upload in the other direction, a separate upload operation with progress, limits and explicit cancellation is sufficient until multiple apps need a shared writer.

## How I'd map it to existing shells

These are design mappings against documented primitives. No native adapter was implemented or benchmarked.

| Host | Call | Feed or channel | Caller and activation |
| --- | --- | --- | --- |
| Bun + custom webview | Bind a request callback per trusted view | Scoped host-to-view push with cancellation, plus a return path when available | Registry closure per view, host-owned instance lock and forwarding |
| Electron | Narrow preload methods over `ipcRenderer.invoke` and `ipcMain.handle` | Targeted sends for low-volume updates, optional MessagePort for a conversation | Verify sender frame, map to window, use app instance API |
| Tauri 2 | Rust command via `invoke` | Ordered `Channel<T>` for host-to-JS items. Separate commands for send and cancel | Inject invoking webview/window, use single-instance plugin |

**Electron.** Follow the [IPC guide](https://www.electronjs.org/docs/latest/tutorial/ipc) and [sender validation guidance](https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages). Avoid exposing raw IPC or event objects. Transfer [MessagePorts](https://www.electronjs.org/docs/latest/tutorial/message-ports) through the supported `postMessage` path. For exact argument ordering, use `additionalData` with [requestSingleInstanceLock](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata). The `second-instance` argument list can be altered. Also funnel platform open-file and open-url events through the launch dispatcher. [Custom protocol streaming](https://www.electronjs.org/docs/latest/api/protocol) is worth testing with real media.

**Tauri 2.** [Commands](https://v2.tauri.app/develop/calling-rust/) can receive the invoking `WebviewWindow` and can return a binary `tauri::ipc::Response` for bounded reads. [Channels](https://v2.tauri.app/develop/calling-frontend/#channels) are a good fit for ordered data. A frontend-to-host command still needs explicit routing to the correct active conversation. The [single-instance plugin](https://v2.tauri.app/plugin/single-instance/) provides arguments and working directory. Configure [Tauri capabilities](https://v2.tauri.app/security/capabilities/) independently of `session.has`. One enforces a security policy and the other tells the UI what it can attempt.

For either shell, expose only the authorized operation set. A single generic dispatch command needs its own per-operation checks. Registering one privileged bridge and accepting arbitrary operation names from every document defeats the point of host permissions.
