// Executable API sketch. Run with Node 24 or Bun. No packages, network or files.
// The links below are fixtures. This tests the shape an app sees, not a transport.

type Schema<T> = { parse(value: unknown): T }
type Opts = { signal?: AbortSignal }
type Pipe<Up, Down> = {
  send(value: Up): Promise<void>
  incoming: AsyncIterable<Down>
  close(): void
}

const call = <I, O>(input: Schema<I>, output: Schema<O>) =>
  ({ kind: "call", input, output } as const)
const feed = <I, O>(input: Schema<I>, output: Schema<O>) =>
  ({ kind: "feed", input, output } as const)
const channel = <I, U, O>(input: Schema<I>, up: Schema<U>, output: Schema<O>) =>
  ({ kind: "channel", input, up, output } as const)

type Shape = { kind: "call" | "feed" | "channel", input: Schema<unknown>, output: Schema<unknown> }
type Operation = Shape & { name: string }
type Value<S> = S extends Schema<infer T> ? T : never
type Method<D extends Shape> = (input: Value<D["input"]>, opts?: Opts) =>
  D extends { kind: "call" } ? Promise<Value<D["output"]>> :
  D extends { kind: "feed" } ? AsyncIterable<Value<D["output"]>> :
  D extends { up: Schema<infer U> } ? Promise<Pipe<U, Value<D["output"]>>> : never

function service<S extends Record<string, Shape>>(name: string, shapes: S) {
  return Object.fromEntries(Object.entries(shapes).map(([key, d]) =>
    [key, { ...d, name: name + "." + key }]
  )) as { [K in keyof S]: S[K] & { name: string } }
}

// For this lab, bindings supply already-decoded, typed methods. Only inputs are
// parsed here. Real adapters must also validate replies, feed items and frames.
type Route = { op: Operation, via: string, run: unknown }
function route<D extends Operation>(op: D, via: string, run: Method<NoInfer<D>>): Route {
  return { op, via, run }
}

function connect(routes: Route[]) {
  const table = new Map<string, Route>()
  for (const r of routes) {
    if (table.has(r.op.name)) throw Error("AMBIGUOUS " + r.op.name)
    table.set(r.op.name, r)
  }
  function find(op: Operation) {
    const route = table.get(op.name)
    return route?.op.kind === op.kind ? route : undefined
  }
  function bind<S extends Record<string, Operation>>(spec: S) {
    const entries = Object.entries(spec).map(([key, op]) => {
      function start(input: unknown, opts: Opts = {}) {
        opts.signal?.throwIfAborted()
        const r = find(op)
        if (!r) throw Error("UNSUPPORTED " + op.name)
        const run = r.run as (input: unknown, opts: Opts) => unknown
        return run(op.input.parse(input), opts)
      }
      const method = op.kind === "feed"
        ? async function* (input: unknown, opts?: Opts) {
            yield* start(input, opts) as AsyncIterable<unknown>
          }
        : async (input: unknown, opts?: Opts) => start(input, opts)
      return [key, method]
    })
    return Object.fromEntries(entries) as { [K in keyof S]: Method<S[K]> }
  }
  return {
    bind,
    has: (op: Operation) => !!find(op),
    via: (op: Operation) => find(op)?.via ?? "—", // diagnostics only
  }
}

// Stand-ins for the app's usual schema library.
function object<S extends Record<string, Schema<unknown>>>(fields: S) {
  return {
    parse(raw: unknown) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("INVALID")
      const obj = raw as Record<string, unknown>
      const entries = Object.entries(fields).map(([k, s]) => [k, s.parse(obj[k])])
      return Object.fromEntries(entries) as { [K in keyof S]: Value<S[K]> }
    }
  }
}
const str = { parse(x: unknown) {
  if (typeof x !== "string" || !x) throw Error("INVALID")
  return x
} }
const uint = { parse(x: unknown) {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 0) throw Error("INVALID")
  return x
} }
const Key = object({ id: str })
const Clip = object({ id: str, title: str, rev: uint })
const Edit = object({ id: str, title: str, ifRev: uint })
const Seek = object({ seq: uint, atMs: uint })
const Frame = object({ seq: uint, previewId: str })

const Library = service("library", {
  get:    call(Key, Clip),
  rename: call(Edit, Clip),
  watch:  feed(Key, Clip),
  scrub:  channel(Key, Seek, Frame),
})

type Session = ReturnType<typeof connect>

// Product policy. This inspector is fine with a single snapshot on plain HTTP.
async function* follow(session: Session, id: string, signal: AbortSignal) {
  const library = session.bind(Library)
  if (session.has(Library.watch)) {
    yield* library.watch({ id }, { signal })
  } else {
    yield await library.get({ id }, { signal })
  }
}

// This is the only inspector. No platform checks or transport imports.
async function inspect(session: Session, signal: AbortSignal) {
  const seen: string[] = []
  for await (const clip of follow(session, "a", signal)) {
    seen.push(clip.title)
    if (seen.length === 2) break
  }
  return { seen, editable: session.has(Library.rename), scrubbing: session.has(Library.scrub) }
}

function check(condition: boolean, message: string) {
  if (!condition) throw Error("FAILED " + message)
}
async function rejects(f: () => unknown, code: string) {
  try { await f() }
  catch (e) {
    if (e instanceof Error && e.message.startsWith(code)) return
    throw e
  }
  throw Error("Expected " + code)
}

let stopped = 0
let reads = 0
function readsAndWrites(via: string) {
  return [
    route(Library.get, via, async ({ id }) => {
      reads++
      return { id, rev: 1, title: "Cut" }
    }),
    route(Library.rename, via, async ({ id, title, ifRev }) => ({ id, title, rev: ifRev + 1 })),
  ]
}
function updates(via: string) {
  return route(Library.watch, via, async function* ({ id }) {
    try {
      yield { id, rev: 1, title: "Cut" }
      yield { id, rev: 2, title: "Final" }  // another window renamed it
      throw Error("inspector should have detached")
    } finally { stopped++ }
  })
}
function scrubbing(via: string) {
  // A scripted send-then-read exchange, no buffering or flow control implementation.
  return route(Library.scrub, via, async ({ id }) => {
    let last: Value<typeof Seek> | undefined
    let closed = false
    return {
      async send(seek: Value<typeof Seek>) {
        if (closed) throw Error("CLOSED")
        last = seek
      },
      incoming: (async function* () {
        if (last && !closed) yield { seq: last.seq, previewId: id + "-" + last.atMs }
      })(),
      close() { closed = true },
    }
  })
}

const rest = readsAndWrites("HTTP")
const sse = updates("SSE")
const ws = [...readsAndWrites("WS"), updates("WS"), scrubbing("WS")]
const bridge = [...readsAndWrites("native"), updates("native"), scrubbing("native")]
const cases: [string, Route[], number, boolean, boolean][] = [
  ["plain JSON", rest, 1, true, false],
  ["JSON + SSE", [...rest, sse], 2, true, false],
  ["SSE only", [sse], 2, false, false],
  ["WS only", ws, 2, true, true],
  ["read-only WS", [updates("WS")], 2, false, false],
  ["mixed", [...rest, sse, scrubbing("WS")], 2, true, true],
  ["native", bridge, 2, true, true],
]

const signal = new AbortController().signal
for (const [label, routes, count, editable, scrubs] of cases) {
  const session = connect(routes)
  const view = await inspect(session, signal)
  const expected = count === 1 ? "Cut" : "Cut,Final"
  check(view.seen.join() === expected, label + " snapshots")
  check(view.editable === editable && view.scrubbing === scrubs, label + " capabilities")
  console.log(label.padEnd(13), Object.values(Library).map(op => session.via(op)).join("/"),
    "=>", view.seen.join(" → "), editable ? "edit" : "view", scrubs ? "scrub" : "")
}
check(reads === 1 && stopped === 6, "no extra GET before watch, break releases subscriptions")

const library = connect(ws).bind(Library)
const pipe = await library.scrub({ id: "a" })
await pipe.send({ seq: 4, atMs: 300 })
let frames = 0
for await (const frame of pipe.incoming) {
  frames++
  check(frame.seq === 4 && frame.previewId === "a-300", "correlated preview")
}
check(frames === 1, "one frame arrived")
pipe.close()
await rejects(() => pipe.send({ seq: 5, atMs: 350 }), "CLOSED")
await rejects(() => connect([...rest, ...ws]), "AMBIGUOUS")
await rejects(() => connect([sse]).bind(Library).get({ id: "a" }), "UNSUPPORTED")
await rejects(() => library.get({ id: "" }), "INVALID")
const aborted = new AbortController()
aborted.abort(Error("CANCELLED"))
await rejects(() => library.get({ id: "a" }, { signal: aborted.signal }), "CANCELLED")
check(reads === 1, "preflight failures do not dispatch")

// Idle push source. The adapter must interrupt a pending next() on abort.
// A generator's finally block alone cannot wake an unfinished await.
const scope = new AbortController()
let waiting = false
let released = false
const idle = route(Library.watch, "idle", async function* ({ id }, opts) {
  const signal = opts?.signal
  if (!signal) throw Error("fixture requires a signal")
  try {
    yield { id, rev: 1, title: "Cut" }
    await new Promise<never>((_, reject) => {
      signal.throwIfAborted()
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      waiting = true
    })
  } finally { released = true }
})
const watching = follow(connect([idle]), "a", scope.signal)
await watching.next()
const pending = watching.next()
check(waiting && !released, "subscription waiting for its next push")
scope.abort(Error("CANCELLED"))
await rejects(() => pending, "CANCELLED")
check(released, "abort releases a blocked subscription")

let attempts = 0
const flaky = connect([route(Library.rename, "WS", async () => {
  attempts++
  throw Error("OUTCOME_UNKNOWN")
})])
await rejects(() => flaky.bind(Library).rename({ id: "a", title: "Cut", ifRev: 1 }), "OUTCOME_UNKNOWN")
check(attempts === 1, "no implicit write replay")
console.log("OK — routing, cleanup, channel, failure cases and no write replay")

// These must fail static checking. They never execute.
if (false) {
  // @ts-expect-error -- optimistic write precondition required
  await library.rename({ id: "a", title: "Final" })
  // @ts-expect-error -- a feed isn't a promise
  library.watch({ id: "a" }).then(console.log)
  // @ts-expect-error -- the outbound type is Seek, not Frame
  await pipe.send({ seq: 3, previewId: "x" })
}
