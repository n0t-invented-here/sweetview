// Type-check only. This imports declarations, never a particular implementation.
import {
  call, createBackend, createIpc, customRoutes, defineService, httpTransport,
  implement, onCall, signal, sseTransport, stream, via, wsTransport,
  type IpcClient, type IpcError, type Unsubscribe,
} from "./api.js"
import { Shell, type WindowInfo } from "./shell.js"

type Key = { id: string }
type Note = Key & { rev: number; title: string }
const Notes = defineService("notes", {
  get: call<Key, Note>(),
  configure: call<{ timeoutMs: number; signal: string }>(),
  refresh: call(),
  changed: signal<Key, Note>(),
  notice: signal<{ to: string }>(),
  scan: stream<Key, number>(),
  checked: call({ parse: (v: unknown): Key => {
    if (typeof v === "object" && v !== null && "id" in v && typeof v.id === "string") return { id: v.id }
    throw new Error("Missing id")
  } }, { parse: (v: unknown) => String(v) }),
})

const key = { id: "a" }
const value: Note = { ...key, title: "Hello", rev: 1 }
const impl = implement(Notes, ({ emit, emitTo }) => ({
  get: ({ id }) => ({ ...value, id }),
  configure(input, ctx) {
    emit.notice({ to: input.signal })
    emitTo(ctx.client.id).changed(key, value)
    // @ts-expect-error a stream cannot be emitted
    emit.scan(1)
    // @ts-expect-error keyed signal requires a key and a payload
    emit.changed(value)
    // @ts-expect-error targeting is separate from the payload
    emit.notice({ to: "reader" }, { to: "window" })
  },
  refresh() {},
  changed(topic, ctx, out) {
    if (!ctx.signal.aborted) out.next({ ...value, id: topic.id })
    // @ts-expect-error wrong payload type
    out.next(topic)
    return () => {}
  },
  async *scan({ id }) { yield id.length },
  checked: input => input.id.toUpperCase(),
}))
const backend = createBackend([impl])
backend.emit(Notes.changed, key, value)
backend.emitTo(c => c.frame === "panel", Notes.notice, { to: "reader" })
// @ts-expect-error a call is not a notification
backend.emit(Notes.get, key)
// @ts-expect-error wrong payload type through a backend emitter
backend.emit(Notes.changed, key, key)
// @ts-expect-error full implementation needs all calls and streams
implement(Notes, () => ({}))
implement.partial(Notes, () => ({ changed: true, get: () => value }))
// @ts-expect-error wrong call result
implement.partial(Notes, () => ({ get: () => 1 }))
// @ts-expect-error generators implement streams, not signals
implement.partial(Notes, () => ({ async *changed() { yield value } }))
// @ts-expect-error wrong stream item
implement.partial(Notes, () => ({ async *scan() { yield "bad" } }))

const legacy = customRoutes("existing", [
  onCall(Notes.get, async ({ id }) => ({ ...value, id })),
])
// @ts-expect-error a legacy call must produce the declared result
onCall(Notes.get, async () => 1)
const http = httpTransport({ baseUrl: "/ipc", streams: false })
const client: IpcClient = createIpc({ transports: [
  legacy,
  via(http).only(Notes.configure, Notes.refresh, Notes.checked),
  via(wsTransport("wss://example.invalid/ipc/ws")).streams(Notes),
  via(sseTransport({ baseUrl: "/ipc" })).signals(Notes),
] })

export async function consume(ipc: IpcClient = client) {
  await ipc.ready
  const notes = ipc.use(Notes)
  await notes.configure({ timeoutMs: 1, signal: "app" }, { timeoutMs: 5_000 })
  await notes.refresh()
  await notes.refresh(undefined, { timeoutMs: 200 })
  const n: Note = await notes.get(key)
  const s: string = await notes.checked(key)
  const sub: Unsubscribe = notes.on.changed(key, v => v.rev.toFixed())
  await sub.ready
  const stop = notes.on.notice(v => v.to.toUpperCase())
  stop()
  sub()
  const failure: IpcError | undefined = await sub.closed
  for await (const v of notes.scan(key)) v.toFixed()
  if (ipc.has(Shell.thisWindow)) {
    const info: WindowInfo = await ipc.use(Shell).thisWindow()
    await ipc.use(Shell).focusWindow({ id: info.id })
  }
  // @ts-expect-error options are never the first argument of a void call
  await notes.refresh({ timeoutMs: 1 })
  // @ts-expect-error missing input
  await notes.get()
  // @ts-expect-error wrong payload type
  await notes.get({ id: 1 })
  // @ts-expect-error schema inference
  await notes.checked("1")
  // @ts-expect-error a signal cannot be invoked as a method
  notes.changed(key)
  // @ts-expect-error a keyed signal requires a topic
  notes.on.changed(() => {})
  // @ts-expect-error callback must accept a Note
  notes.on.changed(key, (v: string) => v)
  // @ts-expect-error a stream cannot subscribe or restart on reconnect
  notes.on.scan(key, () => {})
  // @ts-expect-error an iterator is not a promise of one value
  const bad: Promise<number> = notes.scan(key)
  return { n, s, failure, bad }
}
