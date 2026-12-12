# Authoring a feature once

The [overview](README.md) shows the finished call sites. Here is the part that decides whether a new feature will have to be ported again.

## 1. Publish one small contract

```ts
import { z } from "zod"
import { defineService, call, signal } from "@mrowr/desktop-common-ipc"

const Id = z.string().min(1)
const Rev = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

const Key = z.strictObject({ profileId: Id })
const Edit = z.strictObject({
  profileId: Id, modId: Id, enabled: z.boolean(), ifRev: Rev,
})
const Profile = z.object({
  profileId: Id, rev: Rev, enabled: z.array(Id),
})
export type ProfileValue = z.infer<typeof Profile>

export const Profiles = defineService("profiles", 1, {
  get:        call(Key, Profile),
  setEnabled: call(Edit, Profile),
  changed:    signal(Key, Profile),
})
```

Use plain JSON values. Omit an optional field or declare it nullable. Use strings for 64-bit IDs, finite numbers for measurements and safe integers for revisions. `{}` is empty input and `null` is a successful empty reply. Keep dates, classes, bytes and resource objects on their own side of the boundary.

A schema here just has `parse(unknown): T`. Use the library you already have. Require JSON in and out with no type-changing transforms. Validate inputs at the host and outputs/events at the client, even for the native bridge. Encode only the declared result fields at the host. An extra result field is fine. Changing what `changed` sends, or requiring a new input field, calls for a new major or a new member.

Write three sentences the type checker can't infer.

1. `get` returns a complete committed snapshot. A profile ID names the same logical record over its lifetime and revisions increase on change.
2. `setEnabled` checks `ifRev` and writes in one transaction. It returns the saved snapshot or throws `CONFLICT` without changing the record. It sets an explicit value so a retry can be reconciled.
3. `changed` sends a full current snapshot on each attachment, then newer full snapshots. It may skip intermediate revisions. Deletion terminates with `NOT_FOUND`.

Service names and member names are stable identifiers. `Profiles.get` is a descriptor. `ipc.use(Profiles).get` is a typed function. Feature packages own their contracts and bindings. No global `AppContract`, decorators, schema walker or code generation.

## 2. Write the handler once in Bun

```ts
const profiles = implement(Profiles, {
  get(key, ctx) {
    return repo.read(ctx.principal, key.profileId, ctx.signal)
  },

  async setEnabled(edit, ctx) {
    const saved = await repo.setEnabledIfCurrent(ctx.principal, edit, ctx.signal)
    // Local invalidation after commit. No network or renderer waits here.
    changes.mark(ctx.principal.tenantId, edit.profileId)
    return saved
  },

  changed(key, ctx, out) {
    const { tenantId } = ctx.principal
    return current<ProfileValue>({
      listen: dirty => changes.on(tenantId, key.profileId, dirty),
      read: () => repo.read(ctx.principal, key.profileId, ctx.signal),
      out,
      signal: ctx.signal,
    })
  },
})

const router = createRouter().register(profiles)
```

`implement` checks the keys and infers the handler types. Use `implement(Profiles, { ... })` for a complete service or explicitly select a subset for a read-only server. A call handler returns a value or a promise. A signal handler receives a sink and returns a disposer. A handler can also subscribe directly to a store that already supplies its current value.

`ctx` contains a verified principal, an `AbortSignal` and a caller supplied by the adapter. A local installation can use a fixed local principal. Repository functions check the principal's access to that profile on every read and write. The change bus carries a dirty bit, so marking a key doesn't itself distribute private data. Only an authorized read produces a snapshot. Invalidate on ACL changes too. End active subscriptions on logout or revocation. A plain event source carrying private payloads must authorize before attaching and stop delivery when access ends.

This small example has one backend process and one invalidation source. Every writer, including imports and tray actions, must mark affected keys. If other processes write the database, use its change feed or an application outbox. A successful write stays successful if a viewer goes away.

### The one helper I'd actually extract

The naive sequence `await get()`, then `listen()` loses edits. Subscribe first and remember only whether another read is needed. This works with a normal async repository and without keeping every event while the read runs.

```ts
function current<T extends { rev: number }>({ listen, read, out, signal }: {
  listen: (dirty: () => void) => () => void
  read: () => Promise<T>
  out: { next(value: T): void, fail(error: unknown): void }
  signal: AbortSignal
}) {
  let running = false
  let dirty = false
  let stopped = false
  let latest = -1

  function mark() {
    dirty = true
    if (!running && !stopped) void drain()
  }

  async function drain() {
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
    } finally {
      running = false
    }
  }

  const off = listen(mark)
  mark()
  return () => { stopped = true; off() }
}
```

Here `listen` installs a local listener synchronously. The router owns cleanup on `out.fail`, `out.end`, cancellation or detach, including termination during setup. It aborts `ctx.signal` and invokes the disposer once, immediately on return if already closed. Sink methods never throw into the producer. A remote change bus with asynchronous registration must first establish a real subscription barrier. A cursor or replay log is only useful when the underlying data source has one.

The helper may read the same revision twice. It filters non-increasing revisions before publishing. The UI does the same where save replies race notifications. Full snapshots allow this. An append-only log, text deltas or LLM tokens require ordered delivery or an explicit gap/error. Never coalesce those as if they were state.

## 3. Connect the UI

```ts
// One instance per top document and data authority. Bootstrap imports adapters.
export const ipc = createIpc(webPlan)

// A feature or reusable UI package receives the client it should use.
export function bindProfile(ipc: IpcClient) {
  return ipc.use(Profiles)
}
```

`use` binds synchronously and performs no I/O. Unavailable members still type-check, so a feature can be shared across deployments. A required screen checks its prerequisites on mount. Optional controls can be gated synchronously, including inside a click handler that might need a browser picker.

```ts
const canView = ipc.has(Profiles.get) || ipc.has(Profiles.changed)
const canEdit = ipc.has(Profiles.setEnabled)
const canFollow = ipc.has(Profiles.changed)
```

The [overview's `followProfile`](README.md) is the only point that decides whether the inspector needs a one-shot read. A real editor has one more concern. It can receive revision 9 from another window before its own revision 8 save reply.

```ts
// Create per mounted selection. Keep the user's draft separate.
let latest = -1
function accept(snapshot: ProfileValue) {
  if (scope.signal.aborted || snapshot.profileId !== profileId || snapshot.rev <= latest) return
  latest = snapshot.rev
  ui.showCommitted(snapshot)
}

const stop = followProfile(ipc, profileId, accept, ui.showError)
const profiles = bindProfile(ipc)

async function setEnabled(modId: string, enabled: boolean, baseRev: number) {
  try {
    const saved = await profiles.setEnabled(
      { profileId, modId, enabled, ifRev: baseRev },
      { signal: scope.signal, timeoutMs: 10_000 },
    )
    accept(saved)
  } catch (e) {
    if (scope.signal.aborted) return
    if (isRpcError(e, "CONFLICT")) return ui.keepDraftAndRefresh()
    if (isRpcError(e) && e.outcome === "unknown") return ui.reconcileBeforeRetry()
    ui.showError(e)
  }
}

// Dispose on unmount, profile switch or account change.
function dispose() { scope.abort(); stop() }
```

`baseRev` belongs to the snapshot the edit started from. Using the latest seen revision at Save time would silently bless someone else's intervening edit. When the selection changes, discard late completions from the old scope. If a live view disconnects, mark stale, then reopen the signal on Retry. Its first snapshot repairs the gap. Clear private data on lost access. No automatic mutation retries or offline write queue.

### A signal's lifetime

```ts
const sub = profiles.on.changed({ profileId }, accept, { signal })
sub.closed.then(error => { if (error) report(error) })
sub.unsubscribe()
```

- Register the callback before asking the peer to subscribe. Return immediately. `closed` resolves once with `undefined` for normal completion or local unsubscribe, otherwise with an `RpcError`. It never rejects. After unsubscribe no new callbacks start.
- An unsupported call rejects locally. An unsupported subscription returns a closed subscription with the same `UNSUPPORTED` error. Denied access is `FORBIDDEN`. A dead route is `DISCONNECTED`. The UI can distinguish a feature it never had from one it just lost.
- Ordinary callbacks are synchronous. A thrown callback ends that subscription. For sequential asynchronous consumption, an optional `for await` wrapper must bound its queue, interrupt a blocked read on abort and unsubscribe on `break`. Merely returning an async iterator supplies no remote flow control.
- The lower level is `ipc.call(Profiles.get, key, opts)` and `ipc.on(Profiles.changed, key, fn, opts)`. These take the same descriptors as `use`. They are useful for adapters, command palettes and fixtures.

## 4. Make a two-way feature without a third primitive

An export has its own lifetime. The progress bar can disappear without killing it.

```ts
const { jobId } = await jobs.start({ profileId })
const progress = jobs.on.progress({ jobId }, drawProgress)
cancelButton.onclick = () => jobs.cancel({ jobId }).catch(report)
```

`progress` starts with current job state, including the terminal result if the job already finished. A plain JSON client can call `jobs.get` on demand. A terminal status can end the signal. Operation cancellation and cancelling a job are separate actions.

For a host asking whether it may close a dirty window, expose `host.handle.beforeClose(fn)` as sugar in the shell package. Underneath, a targeted pending request signal and a reply call are enough. The same pattern works over SSE + XHR. A one-way display can't answer.

A continuously steered decoder is where I'd consider a real duplex channel. Start with `openPreview` returning a short-lived ID, `seek({ id, seq, atMs })`, `on.frame({ id }, ...)` and `closePreview`. Discard obsolete results by sequence. If a real workload needs sustained ordered writes with flow control, let that adapter add a channel. Avoid charging the other apps for a speculative duplex protocol.

## 5. The next feature is the payoff

Add `rename: call(Rename, Profile)` to `Profiles`. Implement `rename` beside `setEnabled`, mark the same profile dirty after commit and call `profiles.rename(...)` from the UI. Generic `.calls(Profiles)` and `.all(Profiles)` pick it up across deployments built from that contract. A deliberately restricted `.only(...)` list stays restricted. Keep privileged shell and child grants explicit.

A legacy REST API with its own URL and body shape still needs one mapping. An independently written Rust backend still needs its own handler. Those are the two places where someone must know the protocol or domain semantics. The component never has to know either transport.
