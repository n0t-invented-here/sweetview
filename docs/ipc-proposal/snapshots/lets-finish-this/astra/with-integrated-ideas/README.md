# Sweet IPC · one feature, web and desktop

**Build three operations. Route each member exactly once.** A call returns one answer. A signal connects a listener to a topic. A stream runs one operation that yields a sequence to its caller.

This is a standalone proposal for a TypeScript frontend, a Bun backend and a desktop shell built around a C++ WebView. The [runnable example](example/README.md) includes a typed client and router, real browser transports, a two-window iframe test and a Bun Worker. No installation of an IPC package is required.

## What I'd want to write

A mod manager edits profiles. An inspector can detach into another window. A panel might only be allowed to watch one profile.

```ts
export const Profiles = service("profiles", {
  get:     call<Key, Profile>(),
  rename:  call<Edit, Profile>({ input: edit }),
  changed: signal<Key, Profile>(),
  scan:    stream<Key, Progress>(),
})
```

`edit` is an optional runtime validator. [This contract](example/contract.ts) runs in the example. It belongs to the feature and can live in its own package.

```ts
const profiles = ipc.use(Profiles)
const key = { profileId: "skyrim" }

const current = await profiles.get(key)
const saved = await profiles.rename({ ...key, title: "Survival", ifRev: current.rev })

const sub = profiles.on.changed(key, render)
for await (const { pct } of profiles.scan(key)) showProgress(pct)
sub.unsubscribe()
```

That screen uses all four members. A smaller screen can run on a smaller deployment. A **JSON-only** editor calls `get` and `rename` and renders the reply. A **read-only SSE** inspector needs only `changed` because this particular signal sends the current snapshot on attach. Optional native commands work the same way.

```ts
function pickFile() {
  if (ipc.has(Shell.pickFile)) return ipc.use(Shell).pickFile({})
  return pickWithHtmlInput()
}
```

The capability check is synchronous. The browser picker can run in the click handler.

## The whole port is a change of bindings

```ts
// Existing JSON deployment. No discovery endpoint, open connection or stream required.
const basic = [via(xhr("/rpc")).calls(Profiles)]

// Same server plus live updates
const live = [...basic, via(sse("/events")).signals(Profiles)]

// An application that only exposes a WebSocket
const link = await socket("/live")
const socketOnly = [via(link.adapter).all(Profiles)]

// Incremental migration. Two calls on the same service use different transports.
const mixed = [
  via(xhr("/rpc")).only(Profiles.get),
  via(link.adapter).only(Profiles.rename, Profiles.scan),
  via(sse("/events")).only(Profiles.changed),
]

// A packaged offline build, or a hosted app that adds local shell features
const local = [via(bridge).all(Profiles, Shell)]
const hybrid = [...live, via(bridge).all(Shell)]
```

These are alternatives. A build constructs only its selected adapters and calls `createIpc(plan)` once per document. `bridge` is the adapter from the shell's document connection. Keep remote data remote when that works. For an offline product, mount the same Bun handlers in a Worker and swap in the local plan. No localhost listener is required.

Group selectors pick up new members automatically. Explicit `.only(...)` lists stay narrow. Two owners for the same member fail at setup instead of silently choosing a backend by array order. The library never sends a failed mutation through a second route.

## What the UI can count on

| Deployment | Read | Write | Live profile | Scan progress |
| --- | --- | --- | --- | --- |
| XHR JSON only | XHR | XHR | Manual refresh | — |
| SSE only | First event | — | SSE | — |
| XHR + SSE | XHR or first event | XHR | SSE | — |
| XHR + optional streaming HTTP | XHR | XHR | Manual refresh | NDJSON |
| WS only | WS | WS | WS | WS |
| XHR + WS | XHR | XHR | WS | WS |
| SSE + WS | WS or first event | WS | SSE | WS |
| All three | XHR | WS | SSE | WS |
| Local desktop | Bridge | Bridge | Bridge | Bridge |

These are the route choices in the example. The first eight ran in Chrome against Bun. The last uses the same text protocol in a Worker test with transferred ports. Native engine hooks are specified separately.

## What stays small

- `ipc.has(Profiles.changed)` answers whether this member is configured. A temporary outage doesn't change the contract. A route can still refuse a particular user or profile.
- Use the same named requests, optional parsers and ordinary handlers everywhere. Bind existing REST URLs once. Use a shared text protocol only for hosts that need one.
- A window has an identity and a lifetime. A panel gets a scoped port through its parent. Closing one document releases only its work. The process may outlive every window.
- Request bytes by handle. Seek media by URL. Keep launch forwarding, tray behavior, close prompts and file policies in the shell service.

## Reading order

| For | Guide |
| --- | --- |
| Writing features and live state | [Authoring in TypeScript](authoring.md) |
| Existing APIs, partial deployments and new hosts | [Routing, HTTP, SSE and the message protocol](transports.md) |
| Bun + C++, window identity, iframe relays, singleton and other shells | [Desktop integration](desktop.md) |
| Huge files, uploads and binary data | [Files and media](files.md) |
| Running it and understanding the evidence | [Executable example and checks](example/README.md) |

**Where I'd stop for v1.** Port one existing screen and add one feature after the port. A new command in a service covered by group selectors should require a contract, a handler and the feature UI. If it requires changes to the generic HTTP, socket or desktop adapters, the design has failed its primary test.
