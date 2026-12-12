# Keep the service when the window changes

I'd build two things into the common IPC library. **A call returns one answer. A signal delivers values until you unsubscribe.** Both take a named input object. Keep the Qt-like TypeScript API from the Bun proposal. Move the choice of how to carry each member out of the feature, as in the earlier Astra sketch.

The smallest working app has one method and an existing JSON endpoint. It opens zero persistent connections. A desktop app can run the exact same method against a Bun Worker through C++ with zero listening ports.

This is a proposal. The API names below are illustrative. Two [executable checks](proof/README.md) passed against Bun in Chrome, including six simultaneous iframe clients. The native mappings are design work.

| To review | Start here |
| --- | --- |
| The API a feature author would use | [Contract, Bun handlers, React-independent UI and two-way workflows](authoring.md) |
| The web port | [Existing XHR, SSE-only, WS-only and mixed routes with wire examples](adapters.md) |
| Runnable checks | [Seven real web transport combinations and two windows with three iframes each](proof/README.md) |
| The native port | [Bun + C++ FFI, windows, iframes, launch forwarding, close guards and other shells](desktop.md) |
| Files larger than RAM | [Bounded reads, media and uploads](files.md) |
| What changed from the previous proposals | [Decisions, review findings and where to stop](decisions.md) |

## The code I'd want in app number eleven

A mod manager has a profile editor and a detached load order inspector. Each can have several embedded panels. Toggling a mod should update every open copy of that profile.

```ts
// Shared contract. The capitalized values are runtime schemas.
export const Profiles = defineService("profiles", 1, {
  get:        call(Key, Profile),
  setEnabled: call(Edit, Profile),
  changed:    signal(Key, Profile), // current profile on attach, then newer snapshots
})
```

```ts
// In the editor
const profiles = ipc.use(Profiles)
const saved = await profiles.setEnabled({
  profileId: "skyrim", modId: "skyui", enabled: true, ifRev: 7,
})
```

```ts
// In the inspector
const sub = profiles.on.changed({ profileId: "skyrim" }, render)
sub.closed.then(error => { if (error) showStale(error) })
// On unmount
sub.unsubscribe()
```

The inspector above requires live updates. For an inspector that also works over plain XHR, make the decision **once in the profile feature**. All its components use the same function.

```ts
function followProfile(ipc: IpcClient, profileId: string, render: Render, fail: Fail) {
  const profiles = ipc.use(Profiles)
  const key = { profileId }
  if (ipc.has(Profiles.changed)) {
    let active = true
    const sub = profiles.on.changed(key, render)
    sub.closed.then(error => { if (active && error) fail(error) })
    return () => { active = false; sub.unsubscribe() }
  }

  const ac = new AbortController()
  profiles.get(key, { signal: ac.signal }).then(
    value => { if (!ac.signal.aborted) render(value) },
    error => { if (!ac.signal.aborted) fail(error) },
  )
  return () => ac.abort()
}
```

A JSON-only build reads once, offers Refresh and uses the reply to update the editor immediately. With live updates the first signal already contains the current profile. That works even on an SSE-only dashboard. There is no gap between reading state and starting to listen. An ordinary signal such as `filesDropped` promises no initial value.

## The whole port

These are alternative startup configurations. The same contract drives the client and generic Bun endpoints. `.calls` and `.signals` select by kind, `.all` selects both, and `.only` selects particular members. They expand into a table keyed by service, major version and member. An existing API can supply a handwritten binding instead.

```ts
// Pick one plan for this build.
const existing = existingProfilesApi

// Browser, new Bun API with XHR + SSE
const web = [xhr("/rpc").calls(Profiles), sse("/events").signals(Profiles)]

// Browser, one WebSocket, no HTTP JSON endpoints
const socket = [ws("/live").all(Profiles)]

// Packaged, no local server
const desktop = [native().all(Profiles, Shell)]

// Packaged, keep the hosted API and add local windows and file pickers
const hybrid = [...existing, native().all(Shell)]

export const ipc = createIpc(web) // swap just this choice for the port
```

Use **one owner per member**. A failing save never gets replayed on another route. The cheapest desktop port of a hosted product usually keeps its data where it already lives. A local product can share its TypeScript handlers between the web server and the Worker.

## What the same UI can do

| Configured routes | Load | Save | Follow other windows | UI policy |
| --- | --- | --- | --- | --- |
| XHR JSON only | GET or POST via XHR | XHR | — | Edit, refresh on demand |
| SSE only | First event | — | SSE | Live viewer |
| XHR + SSE | XHR or first event | XHR | SSE | Live editor |
| WS only | WS call or first event | WS call | WS subscription | Live editor |
| XHR + WS | XHR | XHR | WS subscription | Keep existing REST writes |
| SSE + WS | First event | WS call | SSE | Keep existing event source |
| All three | XHR | WS call | SSE | Split even within one service |
| Bun + C++ WebView | Native call or first event | Native call | Native subscription | Offline, multiple windows |

These rows are examples of configured capabilities. A socket that only publishes telemetry gives the UI no save method. The editor asks `ipc.has(Profiles.setEnabled)`. An inspector requires `get` **or** snapshot-first `changed`. A disconnected live route reports a failure. It doesn't turn into polling.

## The boundary worth keeping

- **App code** owns what a profile means, which actions are optional and what the UI does after a conflict.
- **Common IPC** binds and validates members, reports capabilities, normalizes errors and cancels work. The reusable message dispatcher lives *inside* the adapters that need it. Plain XHR gets to be plain XHR.
- **Shell** owns windows, tabs, tray, instance policy, launch arguments, close decisions and file grants. One trusted top document per webview proxies its child panels. Two windows with three iframes apiece need two native connections to one backend.
- **Large files** travel by handle and bounded reads or a suitable media URL. Ordinary RPC never needs a 40 GB message.

I'd ship this with one real screen before designing a generator, a universal stream protocol or a second backend runtime. The acceptance test is a diff. Adding a command to a shared Bun service should change its contract, handler and UI, with **zero edits** to the XHR, socket and native adapters.
