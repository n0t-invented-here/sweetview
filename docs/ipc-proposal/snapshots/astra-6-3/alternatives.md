# Three ways to write the same inspector

Imagine a library of very large videos. Two windows can open the same clip. Rename it in one and the other should update. Drag the playhead and the host should discard obsolete preview work. The same inspector runs in a browser.

Read just the code blocks first. Pick the one you'd be happiest to find in your tenth app. Names are illustrative.

## A. Inject a TypeScript interface

```ts
interface Library {
  get(id: string, signal?: AbortSignal): Promise<Clip>
  rename(id: string, title: string, rev: number): Promise<Clip>
  changes?(id: string, signal: AbortSignal): AsyncIterable<Clip>
}

async function show(library: Library, id: string, signal: AbortSignal) {
  if (library.changes) {
    for await (const clip of library.changes(id, signal)) paint(clip)
  } else {
    paint(await library.get(id, signal))
  }
}

const library = new ExistingRestLibrary(http)
const nativeLibrary = new WebviewLibrary(bridge)
```

**Why I'd choose it.** If the job this week is to ship one existing app, this can be the whole design. Wrap the working API client. A fake is a plain object. There's no wire format to sell anyone on.

**Where it wears out.** Each new adapter has to know what `get`, `rename` and `changes` mean. Streaming cleanup, error mapping, validation and capability checks repeat. Now add a Rust host and make the fifth adapter support the eleventh service. The TypeScript interface disappeared at compilation.

**Keep this idea.** Let a feature depend on a small structural interface, even when a bigger library provides the implementation. Binding B should give you an ordinary object that you can destructure or fake.

## B. Describe operations once, bind them into methods

```ts
const Library = service("library", {
  get:    call(Key, Clip),
  rename: call(Edit, Clip),
  watch:  feed(Key, Clip),
  scrub:  channel(Key, Seek, Frame),
})

const library = session.bind(Library)

await library.rename({ id, title, ifRev: rev })
for await (const clip of library.watch({ id }, { signal })) paint(clip)
```

**Why I'd choose it for a family of apps.** A method has a stable name, a shape and codecs at runtime. A generic adapter can route it. A handwritten REST adapter can translate it. A Rust handler can implement the same operation by name. The call site is still a method.

**The cost.** You need a small runtime, explicit schemas and rules for disconnects. A generic adapter cannot infer an existing REST URL, how to subscribe to a particular socket or how to recover missed events. Somebody writes those bindings once.

**Keep it small.** Three shapes in the vocabulary. Implement calls and feeds first. Add channels when a real endpoint needs a conversation. [Read the guide](authoring.md) or [try the sketch](sketch.mts).

## C. Give the UI live values and actions

```ts
const clip = clips.byId(id)
const stop = clip.subscribe(render)       // loading | ready | stale | error
await clip.rename("Opening sequence")
stop()
```

One owner per key can choose a snapshot feed, an initial read plus invalidations, or a slow refresh. Sibling components share a subscription. After a reconnect, fetch current state and replace it. The UI need never see an event.

**Why I'd choose it.** This is my favorite component API for inspectors, lists, progress bars and preferences. It's also where the biggest UX decisions hide. Is a failed save rolled back? Does losing focus pause refresh? Can a late read overwrite the renamed clip? What does the cache key include when the user switches projects?

**Where I'd stop.** A folder picker, a one-time launch request and the byte range of a video don't have obvious cached-value semantics. Use C for features where state has an owner. Let the app's existing state library own caching. [The small version of C](authoring.md#5-give-a-component-one-way-to-follow-state) is a function over B.

## A fourth choice hides underneath all three

**Can the desktop app keep talking to its existing server?** Often, yes. The code you get to delete is the code that used to port a working API to native IPC.

```ts
// Composition root of an existing app
const session = connect([
  existingApi({ base: appOrigin }),    // library.get, library.rename
  existingEvents({ base: appOrigin }), // library.watch
  ...trustedHostBindings,              // shell.*, optionally library.scrub
])
```

For a hosted product, keep the remote API. For a local-first product whose Bun process already serves the frontend, consider keeping that local origin. For an offline native build with no listener, bind the same operations straight to handlers through the bridge.

Make the choice once at startup. A native service should never silently replace a remote write because a network request timed out. The local library and the cloud library might be different libraries. Only compose operations that agree on identity, data ownership and revisions.

## Why I wouldn't start with a universal socket

It's tempting to make `send(frame)` and `onFrame(cb)` the two primitives and implement everything above them. This is excellent **inside** a WebSocket or postMessage adapter. It forces a REST-only app to pretend it has a server session, and an SSE-only app to invent an upstream route.

I'd put the public boundary one level higher. An adapter can supply **one** operation kind. A call adapter can just return a promise. A source can just produce an async iterable. A true channel gets a writer and a reader. Underneath, adapters are free to reuse a message multiplexer.

## How much of gRPC would I borrow?

Borrow the distinction between one result, many results and a conversation, plus cancellation and explicit errors. Skip a mandatory schema compiler, client-streaming RPC, reflection, service discovery and a new browser gateway. File upload alone wouldn't make me add client-streaming RPC. A dedicated upload endpoint or native file grant can have its own limits and progress.

If independently released Rust and TypeScript clients become the majority of the work, try generating the contracts from a shared schema. Until then, one cross-language fixture per shape is a better early test than a generator.
