# Portable IPC for web apps that become desktop apps

**Recommendation.** Give the frontend ordinary TypeScript methods. Describe each operation once at runtime. At startup, bind each operation to an existing endpoint or a native handler. An app can have several transports at the same time. Most apps need two shapes, a promise and an async iterable.

The best port is the one where the packaged app keeps its working API and adds a small local shell service. If the product needs to run without a server, swap in a native adapter. The feature code stays put either way.

This folder is a design exercise. [The executable sketch](sketch.mts) tests the developer experience with in-memory fixtures. All other snippets describe a proposed API.

## The first minute

```ts
// Shared. Each capitalized argument is a runtime schema.
const Library = service("library", {
  get:    call(Key, Clip),
  rename: call(Edit, Clip),
  watch:  feed(Key, Clip),           // current clip, then newer snapshots
  scrub:  channel(Key, Seek, Frame), // optional, one decoder per open
})

// Startup. This is where the app knows how to reach things.
const session = connect([libraryRest, librarySse, previewSocket])
const library = session.bind(Library)

// Feature code.
const saved = await library.rename({ id, title, ifRev })
for await (const clip of library.watch({ id }, { signal })) render(clip)
```

A plain HTTP build can expose only `get` and `rename`. An SSE-only display might have only `watch`. A socket-only build can implement all four without a separate HTTP API. The inspector can work on every one.

```ts
async function* follow(session: Session, id: string, signal: AbortSignal) {
  const library = session.bind(Library)
  if (session.has(Library.watch)) yield* library.watch({ id }, { signal })
  else yield await library.get({ id }, { signal })
}
```

This is product policy, written once. Plain HTTP gets a snapshot. Another product might refresh every few seconds or decline to run without a live feed. A broken feed surfaces an error. It doesn't silently turn into an endless polling loop.

## Pick a reading path

| If you're deciding… | Start here |
| --- | --- |
| “Which syntax would I enjoy using?” | [Three alternatives for the same inspector](alternatives.md) |
| “What do I tell an agent implementing a feature?” | [Authoring guide](authoring.md), including TypeScript handlers and a Rust fixture |
| “Can it wrap my existing protocol?” | [Routes, SSE, a complete WebSocket exchange and Bun mounting](transports.md) |
| “What belongs in my shell?” | [Windows, launch forwarding, tray, byte ranges, Electron and Tauri 2](desktop.md) |
| “Do the types and fallback actually work?” | [Dependency-free TypeScript sketch](sketch.mts) |

## Four decisions that carry most of the design

1. **Ask about specific operations.** `session.has(Library.watch)` answers a useful question. “Bidirectional” could mean that the UI can save and observe independently, that a server can initiate a prompt, or that one long-lived conversation can carry messages both ways. Those are different requirements.
2. **Make state easy to recover.** `watch` starts with a snapshot, then yields newer revisions. A progress bar can rejoin a running job. A one-time launch has different loss requirements and may need a host inbox and acknowledgment.
3. **Keep identity at the host.** A host can know the requesting view and count real windows. A socket ID or renderer-provided window ID can't establish that identity. One process can own many windows and keep running with zero.
4. **Keep large bytes out of ordinary messages.** Return an opaque reference, then read bounded ranges, issue a scoped media URL or run the work next to the file. Only advertise what the chosen binding supports.

## What I'd build in order

| Milestone | Smallest useful result | Proof before expanding |
| --- | --- | --- |
| First app | Descriptors, `bind`, `has`, calls, feeds, validation, cancellation and structured faults. Wrap its current API. | The old web app keeps its backend. No component imports a transport. |
| First port | A native binding for those same operations, plus separate optional shell services. | Two windows follow the same item. Closing one releases only its handlers. A launch during startup reaches the intended window. |
| First large file | A grant and one bounded reader for that host. | Read the final 64 KiB of a large file. Cancel midway. Reject stale grants on reload. |
| First real conversation | `channel`, bounded queues and close semantics. | Demonstrate a real feature whose caller and worker need one shared session. |

Leave caching, polling, durable replay, automatic retries, universal pub/sub, remote object proxies, a schema compiler and docking out of the core. A service may implement the particular semantics it needs. Keep a failed write with unknown outcome visible.

## A migration that doesn't require a rewrite

Pick one existing screen with a read, a write and live updates.

1. Extract its TypeScript shapes and define the three operations. Put the existing fetch and socket code behind them. Preserve URL paths, auth and server payloads.
2. Replace transport calls in that screen. If the feed only reports invalidations, describe it honestly. Use an app helper to refresh rather than claiming every notification is a full snapshot.
3. Package the screen unchanged. Reuse the existing routes where appropriate. Give native-only actions their own optional service.
4. If a listener-free build matters, bind the three operations to the host. Remove the old paths only when the product no longer uses them.

**Success criterion.** The second port should change startup wiring and host bindings. A diff across every component that reads data means the boundary is in the wrong place.

## Try the sketch

From this directory with [Node 24](https://nodejs.org/docs/latest-v24.x/api/typescript.html), run `node sketch.mts`. No install, server or credentials. The four route columns in the output are get, rename, watch and scrub.

```text
plain JSON    HTTP/HTTP/—/— => Cut edit
JSON + SSE    HTTP/HTTP/SSE/— => Cut → Final edit
SSE only      —/—/SSE/— => Cut → Final view
WS only       WS/WS/WS/WS => Cut → Final edit scrub
read-only WS  —/—/WS/— => Cut → Final view
mixed         HTTP/HTTP/SSE/WS => Cut → Final edit scrub
native        native/native/native/native => Cut → Final edit scrub
```

The sketch exercises typed binding, method availability, one-shot fallback, cleanup on loop exit and cancellation while waiting for a push, a scripted channel exchange, duplicate-route rejection, pre-dispatch errors and no automatic write replay. The labels are fixtures. It doesn't implement transports, native windows, storage, full message validation or end-to-end backpressure. Those are explicit design and acceptance-test targets.
