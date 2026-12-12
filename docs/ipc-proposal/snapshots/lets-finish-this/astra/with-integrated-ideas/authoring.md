# Authoring a feature

A feature depends on its contract and an IPC client. The application entry point owns the bindings. The server entry point owns authentication, storage and the host. The [example](example/README.md) has the code for both ends.

## 1 · Choose by lifetime

| Operation | Frontend | Backend | When the UI leaves |
| --- | --- | --- | --- |
| `call<I, O>` | `Promise<O>` | Return a value or promise | Cancel waiting. The effect may already have happened. |
| `signal<Topic, Value>` | `.on.name(topic, callback)` | Attach a listener and return its disposer | Remove this listener. The underlying thing continues. |
| `stream<I, Item>` | `for await` | Return an async iterable | Abort the work and close its iterator. |

Three ways to report progress illustrate the difference. `scan` computes a report for this panel and stops on unmount. `startExport` starts a durable job and returns its ID. `on.exportProgress({ jobId }, ...)` can follow that job from several windows. Leaving the progress screen doesn't kill the export. `cancelExport` is a separate command.

## 2 · Define just this service

```ts
import { call, service, signal, stream } from "./example/core.ts"

type Key = { profileId: string }
type Profile = Key & { title: string, rev: number }
type Edit = Key & { title: string, ifRev: number }
type Progress = { pct: number }

const Profiles = service("profiles", {
  get:     call<Key, Profile>(),
  rename:  call<Edit, Profile>(),
  changed: signal<Key, Profile>(),
  scan:    stream<Key, Progress>(),
})
```

For a packaged app that ships both ends together, these types are often enough to begin. At a public or independently deployed boundary use runtime checks. `call<Edit, Profile>({ input: edit, output: profile })` accepts ordinary objects with `parse(unknown): T`. The [runnable contract](example/contract.ts) checks the edit input. Pass a compatible schema directly or write a small parser. Don't introspect schema internals.

- The wire carries JSON. Named request objects keep optional additions straightforward. Use `{}` for empty requests and `null` for an empty success. No implicit dates, BigInts, classes or undefined values. Use strings for large IDs and safe integers for revisions and byte offsets.
- Keep validators idempotent. The host checks requests and projects replies to public fields. The client can check outputs too. TypeScript alone can't validate another process.
- Identity is `service.member`. Keep its kind and meaning stable. Add optional result fields freely. Use a new name such as `profilesV2` when old clients can't interpret a change. A separately shipped Rust implementation needs the same JSON fixtures and semantics, with no mandatory compiler.

## 3 · Implement once

```ts
const profiles = implement(Profiles, {
  get(key, ctx) {
    return store.read(ctx.principal, key.profileId, ctx.signal)
  },

  async rename(edit, ctx) {
    const saved = await store.renameIfCurrent(ctx.principal, edit, ctx.signal)
    changes.mark(edit.profileId)
    return saved
  },

  changed(key, ctx, out) {
    return watchCurrent(
      dirty => changes.listen(key.profileId, dirty),
      () => store.read(ctx.principal, key.profileId, ctx.signal),
      ctx.signal, out,
    )
  },

  async *scan(key, ctx) {
    for await (const pct of indexer.scan(ctx.principal, key.profileId, ctx.signal)) {
      yield { pct }
    }
  },
})

const bind = router(profiles)
```

`store`, `changes` and `indexer` belong to the app. `implement` checks the handler names and signatures. `bind(caller, principal)` produces an endpoint for the caller the host identified. A local install can pass `"local"`. A web server supplies its authenticated identity. The fixture uses a string for the principal. A multi-tenant product should include tenant and user in the identity and scope its store and change keys accordingly.

`renameIfCurrent` checks access and `ifRev` atomically with the write. On a mismatch, throw `new RpcError("CONFLICT", "Profile changed", "rejected")`. A successful reply is the committed snapshot. All writers, including imports, must invalidate the right profile after committing. Publishing a change never waits for a window to render it.

### The one live-state rule worth standardizing

Write down whether a signal reports **occurrences** or **state**. A file drop is an occurrence. An inspector needs state. For `changed` the first value is the current complete snapshot, followed by newer complete snapshots. Reconnecting obtains a fresh one. This is what makes an SSE-only inspector useful.

The [in-memory store](example/backend.ts) registers and reads synchronously. For an asynchronous store, install the listener first and remember changes that arrive while reading.

```ts
function watchCurrent<T extends { rev: number }>(
  listen: (dirty: () => void) => () => void,
  read: () => Promise<T>,
  signal: AbortSignal,
  out: Sink<T>,
) {
  let dirty = false
  let running = false
  let latest = -1
  let stopped = false

  function invalidate() {
    dirty = true
    if (!running && !stopped) void refresh()
  }

  async function refresh() {
    running = true
    try {
      while (dirty && !stopped && !signal.aborted) {
        dirty = false
        const value = await read()
        if (!stopped && !signal.aborted && value.rev > latest) {
          latest = value.rev
          out.next(value)
        }
      }
    } catch (error) {
      if (!stopped && !signal.aborted) out.fail(error)
    } finally { running = false }
  }

  const off = listen(invalidate)
  invalidate()
  return () => { stopped = true; off() }
}
```

`listen` registers synchronously here. An external bus must confirm attachment before the first read. If it cannot, the app needs a replay cursor or an explicit refresh policy. Each read checks access. Revoke pending subscriptions when access ends. For large lists, emit a small invalidation and refetch, or define a revisioned patch stream with gap recovery. Never discard ordered text fragments as if each contained a complete document.

## 4 · Give components one binding

```ts
// One per mounted selection. Recreate on a profile or account change.
function openInspector(ipc: Client, profileId: string, ui: Inspector) {
  const key = { profileId }
  const profiles = ipc.use(Profiles)
  const scope = new AbortController()
  const { signal } = scope
  let latest = -1

  function accept(value: Profile) {
    if (signal.aborted || value.profileId !== profileId || value.rev <= latest) return
    latest = value.rev
    ui.committed(value)
  }

  function fail(error: unknown) {
    if (!signal.aborted) ui.showError(error)
  }
  const refresh = () => profiles.get(key, { signal }).then(accept, fail)

  if (ipc.has(Profiles.changed)) {
    const sub = profiles.on.changed(key, accept, { signal })
    sub.closed.then(e => { if (e) fail(e) })
  } else if (ipc.has(Profiles.get)) {
    void refresh()
  } else {
    ui.unavailable()
  }

  async function rename(title: string, baseRev: number) {
    try {
      const saved = await profiles.rename({ ...key, title, ifRev: baseRev }, { signal })
      accept(saved)
    } catch (e) { fail(e) }
  }

  return {
    rename: ipc.has(Profiles.rename) ? rename : undefined,
    refresh: ipc.has(Profiles.get) ? refresh : undefined,
    dispose: () => scope.abort(),
  }
}
```

The component gets a single object. A React effect can return `inspector.dispose`. No React dependency is needed in the library. Keep the draft separate and capture its base revision when editing begins. A save reply at revision 8 can arrive after an update at revision 9. The revision check keeps the display current.

A signal registers immediately. `unsubscribe()` is idempotent. `closed` resolves with a fault on failure, or `undefined` on normal completion or local disposal. Abort cancels an idle listener too. A disconnected inspector should show stale state and reopen on Retry. A reconnect policy can reopen **state** signals automatically for the same identity. Recreate the client, drop grants and clear private data when the account changes.

## 5 · Keep the special cases local

- **Backend needs an answer.** Model pending work as state, and the answer as a call. A shell helper can expose `host.handle.beforeClose(fn)` over those two members. [Desktop integration](desktop.md) shows the ownership and timeout rules.
- **Real-time controls.** `startPreview` returns an ID. `seek({ id, seq, position })` and `on.frame({ id }, cb)` share it. Ignore superseded frame sequences. Release the decoder on close or expiry. Add a dedicated duplex channel only when measured message rates justify it.
- **Large objects.** Return a file reference. Use [ranges and media](files.md) for bytes. Keep the typed stream for structured items.
- **Failure after sending.** A timeout or disconnect can follow a committed write. Keep the draft and reconcile with a read. Retrying non-idempotent work requires an application operation ID and deduplication at the owner.

A new portable command normally changes the service descriptor, its handler and the UI. A legacy endpoint needs one mapping. An explicitly restricted route or plugin grant stays restricted until its owner adds that command.
