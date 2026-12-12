# Authoring guide · a portable TypeScript inspector

This is the API I'd want to *use*. Names like `service`, `implement` and `connect` describe a proposed library. [sketch.mts](sketch.mts) runs a subset. The example app owns everything to do with clips, permissions, revisions and preview rendering.

## 1. Decide what crosses the boundary

Start with a sentence about the caller's lifetime.

| I want to… | Declare | The caller gets |
| --- | --- | --- |
| Fetch one clip, rename it, pick a directory | `call(Input, Output)` | `Promise<Output>` |
| Follow a clip, tail a log, track progress | `feed(Input, Item)` | `AsyncIterable<Item>` |
| Steer a running preview session | `channel(Open, Up, Down)` | `Promise<Pipe<Up, Down>>` |
| Read 64 KiB from a 40 GB video | Get a reference by call, then read bytes | A separately bounded byte reader |

A command can return `null`. The reply tells you the handler finished. If it only *scheduled* work, return a job ID. Let the job survive the component that started it. Follow progress with `jobs.watch({ id })` and stop the job with `jobs.cancel({ id })`. Unsubscribing a progress bar must not kill an export.

## 2. Publish the contract

Put this in a module both frontend and backend can import without executing host code. Each codec here takes JSON data and either returns a checked value or throws. The example uses [Zod's parse API](https://zod.dev/basics). No requirement to ship Zod or generate clients.

```ts
import { z } from "zod"

const Id = z.string().min(1)
const UInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const Key = z.object({ id: Id })
const Clip = z.object({ id: Id, title: z.string(), rev: UInt })
const Edit = z.object({ id: Id, title: z.string().min(1), ifRev: UInt })
const Seek = z.object({ seq: UInt, atMs: UInt })
const Frame = z.object({ seq: UInt, previewId: Id })

export const Library = service("library", {
  get:    call(Key, Clip),
  rename: call(Edit, Clip),
  watch:  feed(Key, Clip),
  scrub:  channel(Key, Seek, Frame),
})
```

`Library.rename` describes `library.rename`. Use the descriptor for a capability check, a route or a direct call. Bind it to a session and `library.rename` becomes a function. No decorators, class inheritance, global client, or runtime reflection on parameter names.

The portable values are JSON objects, arrays, strings, booleans, null and finite numbers. Integers must be safe in JS. Give larger integers a specified decimal-string representation. Agree on strings for time and IDs. Keep defaulting or transformations symmetric. Never assume that a TS type checks incoming messages.

Write down the semantics that the types can't express.

- `get` returns the current committed clip. `rev` increases for that clip. IDs aren't reused.
- `rename` tests `ifRev` atomically with the write, returns the committed clip or fails with `CONFLICT`. It can also fail with `FORBIDDEN`.
- `watch` sends the current full clip first, then newer full clips. Intermediate revisions may be skipped. A fresh subscription recovers current state. Deletion ends this example with `NOT_FOUND`.
- `scrub` starts one decoder for this clip. The client can send newer seeks while a preview is in flight. Superseded seeks need no answer. Every delivered preview identifies its seek, and the host expires unused previews.

## 3. Bind at startup

```ts
// Pick bindings at the composition root. Only this layer imports adapters.
const session = connect([libraryRest, librarySse, previewSocket])
const library = session.bind(Library)

// In a socket-only build the first line could be connect([librarySocket]).
// In a packaged build it could be connect([webviewBridge]).
```

An app can require a small subset at startup. This inspector requires **either** `watch` or `get`. An editor might additionally require `rename`. Show an incompatible-client screen early if neither read operation exists.

```ts
const canDisplay = session.has(Library.watch) || session.has(Library.get)
const canEdit = session.has(Library.rename)
const canDragPreview = session.has(Library.scrub)
```

`has(op)` means there's a compatible binding and the operation is exposed to this session. It never tries a request. A binding can be static for a known REST deployment or come from the peer's advertised subset. A socket outage doesn't make a feature disappear. Use `session.status(op)` for `"unsupported" | "offline" | "ready"`. For stateless HTTP, ready means dispatchable, with no promise the next request will succeed.

At sign-in, sign-out or a change of backend authority, dispose the old session and bind a new one. Drop its cached state and references. A method can still deny access to a particular clip. UI hints confer no authority.

## 4. Use the methods in a feature

```ts
const clip = await library.get({ id }, { signal })

async function save(title: string) {
  try {
    const saved = await library.rename({ id, title, ifRev: clip.rev })
    accept(saved)
  } catch (error) {
    if (isFault(error, "CONFLICT")) return showConflict()
    if (isFault(error, "OUTCOME_UNKNOWN")) return reconcileBeforeRetrying()
    throw error
  }
}
```

This example captures the base revision of **one edit**. Start the next edit from the accepted result. A conflict should preserve the user's draft. Don't silently overwrite someone else's rename. If the UI supports a read-only deployment, only wire up the editor where the required operations exist.

The lower level has the same semantics. Useful for a command palette, test harness or adapter.

```ts
await session.call(Library.get, { id }, { signal })
const items = session.feed(Library.watch, { id }, { signal })
const pipe = await session.open(Library.scrub, { id }, { signal })
```

## 5. Give a component one way to follow state

```ts
async function* follow(session: Session, id: string, signal: AbortSignal) {
  const library = session.bind(Library)
  if (session.has(Library.watch)) {
    yield* library.watch({ id }, { signal })
  } else {
    yield await library.get({ id }, { signal })
  }
}
```

**One snapshot on plain JSON** is an explicit product decision. A Refresh button can run the same function again. If an app needs polling, replace that last branch with a loop that awaits the read, sleeps with cancellation, and pauses while hidden. Don't quietly poll every API. If freshness is essential, require the feed.

```ts
function mountInspector(session: Session, id: string) {
  const scope = new AbortController()
  const { signal } = scope
  let latest = -1

  // Use this same function for successful saves and feed items.
  function accept(clip: ClipValue) {
    if (signal.aborted || clip.id !== id || clip.rev <= latest) return
    latest = clip.rev
    render(clip)
  }

  async function run() {
    for await (const clip of follow(session, id, signal)) accept(clip)
  }
  void run().catch(error => {
    if (!signal.aborted) showStaleWithRetry(error)
  })
  return () => scope.abort()
}
```

Here `ClipValue` is `z.infer<typeof Clip>`. Keep `latest` scoped to this selection. If a save reply at revision 12 beats the feed's revision 11, the display never goes backwards. Retry remounts the selection, disposing the old scope first. In a real editor keep the draft separate from committed state.

**Why the first item matters.** The usual `await get()` followed by `subscribe()` loses a rename in between. Make the host establish a current-state subscription atomically, or register a bounded change listener first, read the current state, then drain only newer revisions. A database snapshot plus a resumable cursor is another valid implementation. A plain “something changed” notification has a different contract.

**Feed lifetime.** First iteration starts it. One consumer per iteration. `break`, `return()` or an abort releases the subscription. Abort must also interrupt a blocked `next()`. A remote failure throws from the iterator. Clean completion ends it. For a component that prefers Qt-style signals, provide a tiny convenience wrapper.

```ts
const disconnect = listen(library.watch, { id }, {
  next: accept,
  error: showStaleWithRetry,
})
// On unmount
disconnect()
```

`listen` just owns an AbortController and drains the iterator. No global event bus. A feed of one-shot notifications such as `shell.focusChanged` should document loss on disconnect. Never pretend those notifications are replayable state.

## 6. Open a conversation only when you need one

Most two-way features are **a call in one direction and a feed in the other**. Chat can be `sendMessage` plus `watchRoom`. A client does not need the same connection for both. A preview decoder has a different lifetime. It holds resources, accepts a stream of input and emits independent results until closed.

```ts
const preview = await library.scrub({ id }, { signal })
let wanted = 0

// The UI helper keeps at most one pending position while send is busy.
// On failure it calls failAndAbort, which aborts this preview's scope.
const detach = onLatestDrag(async atMs => {
  await preview.send({ seq: ++wanted, atMs })
}, failAndAbort)

try {
  for await (const frame of preview.incoming) {
    if (frame.seq === wanted) displayPreview(frame.previewId)
  }
} finally {
  detach()
  preview.close()
}
```

`onLatestDrag` is application code. `send` resolving means the adapter accepted the message within its bound. It doesn't acknowledge decoding. If displaying a preview is asynchronous, check `seq` again before painting. `close()` is idempotent and ends both halves. Abort and leaving the incoming loop close it too. A dropped channel is over. Open a fresh one if the UI still wants it.

An app without `scrub` can offer a single still on release, or no preview. A channel only makes sense where the host implements the session. [See adapter mechanics](transports.md#conversations).

## 7. Write the handler once in TypeScript

```ts
const libraryHandlers = implement(Library, {
  async get(ctx, { id }) {
    await ctx.require("read", id)
    return clips.current(id, ctx.signal)
  },

  async rename(ctx, { id, title, ifRev }) {
    await ctx.require("edit", id)
    return clips.renameIfCurrent({ id, title, ifRev }, ctx.signal)
  },

  async *watch(ctx, { id }) {
    await ctx.require("read", id)
    // Store owns snapshot + subscription, coalescing and deregistration.
    yield* clips.followCurrent(id, ctx.signal)
  },

  async scrub(ctx, { id }, peer) {
    await ctx.require("read", id)
    const decoder = await previews.open(id, ctx.signal)
    try {
      for await (const seek of peer.incoming) {
        const previewId = await decoder.preview(seek.atMs, ctx.signal)
        await peer.send({ seq: seek.seq, previewId })
      }
    } finally {
      decoder.close()
    }
  },
})
```

The peer receives `Seek` and sends `Frame`. This simple worker decodes sequentially. A real scrubber can keep the newest pending seek and cancel obsolete work. Neither optimization changes the contract. Revoke long-lived handlers when their authorization expires.

Mount the same handlers on a Bun router, a Node router or the host side of a webview. Handlers receive a verified principal, cancellation and an optional native caller. They don't receive the web server's request object. Keep auth extraction, transport details and [native window identity](desktop.md#who-called) in adapters.

## 8. Write the same boundary in Rust

Name the operation explicitly. Capture one shared request, reply and failure as JSON fixtures before building a generator. Example for `library.rename` using Serde.

```rust
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edit {
    id: String,
    title: String,
    if_rev: u64,
}

#[derive(serde::Serialize)]
struct Clip {
    id: String,
    title: String,
    rev: u64,
}
```

```json
{
  "op": "library.rename",
  "input": { "id": "a", "title": "Final", "ifRev": 7 },
  "expected": { "id": "a", "title": "Final", "rev": 8 },
  "staleWrite": { "code": "CONFLICT", "message": "Clip changed" }
}
```

This is a **fixture**, independent of the transport envelope. Check the same string and integer bounds in Rust. `u64` alone accepts numbers beyond JS precision. Test both directions with real serialized values. An older client should tolerate extra result fields. Renaming a field or changing a feed from full clips to patches warrants a new operation or a coordinated deployment.

## Checklist for an agent adding a feature

1. Name the operation and choose the smallest shape. Document what constitutes success.
2. Define codecs. Write one valid request, one response and one expected failure.
3. For a feed, specify first item, ordering, acceptable loss, recovery and cleanup.
4. Add the handler and authorization, or map an existing endpoint. Advertise only what works.
5. Decide what a deployment without the operation should show. Keep transport imports out of features.
6. Test unmount while waiting, duplicate or stale updates, and a failure after a write may have committed. Verify the app doesn't silently resend it.
