// The portable part. No imports from a browser client, server or native host.
type Kind = "call" | "signal" | "stream"
type Check<T> = { parse(value: unknown): T }
type Checks<I, O> = { input?: Check<I>, output?: Check<O> }
type Op<K extends Kind = Kind, I = unknown, O = unknown> =
  Checks<I, O> & { kind: K, id: string }
type Service = Record<string, Op>
type Input<M extends Op> = M extends Op<Kind, infer I, unknown> ? I : never
type Output<M extends Op> = M extends Op<Kind, unknown, infer O> ? O : never

export const call = <I, O>(checks: Checks<I, O> = {}): Op<"call", I, O> =>
  ({ ...checks, kind: "call", id: "" })
export const signal = <I, O>(checks: Checks<I, O> = {}): Op<"signal", I, O> =>
  ({ ...checks, kind: "signal", id: "" })
export const stream = <I, O>(checks: Checks<I, O> = {}): Op<"stream", I, O> =>
  ({ ...checks, kind: "stream", id: "" })

export function service<S extends Service>(name: string, members: S): Readonly<S> {
  const entries = Object.entries(members).map(([key, member]) => {
    if (!/^[a-zA-Z][\w-]*$/.test(name) || !/^[a-zA-Z][\w-]*$/.test(key) ||
        ["on", "then", "constructor"].includes(key)) throw new Error("Invalid service or member")
    return [key, Object.freeze({ ...member, id: name + "." + key })]
  })
  return Object.freeze(Object.fromEntries(entries)) as Readonly<S>
}

export class RpcError extends Error {
  constructor(public code: string, message = code, public outcome?: "not-sent" | "unknown" | "rejected") {
    super(message)
  }
}
export function fault(error: unknown) {
  return error instanceof RpcError ? error : new RpcError("INTERNAL")
}
function parse(check: Check<unknown> | undefined, value: unknown, code: string) {
  if (!check) return value
  try { return check.parse(value) }
  catch { throw new RpcError(code) }
}

export type Caller =
  | { kind: "web", panel?: string }
  | { kind: "view", windowId: string, viewId: string, documentId: string, panel?: string }
export type Context = { caller: Caller, principal: string, signal: AbortSignal }
export type Sink<T> = { next(value: T): void, fail(error: unknown): void, end(): void }
type Stop = () => void
type Scope = { signal: AbortSignal, panel?: string }
export interface Adapter {
  call?(id: string, input: unknown, scope: Scope): Promise<unknown>
  signal?(id: string, input: unknown, scope: Scope, sink: Sink<unknown>): Stop
  stream?(id: string, input: unknown, scope: Scope): AsyncIterable<unknown>
}

type Handler<M extends Op> =
  M["kind"] extends "signal" ? (input: Input<M>, ctx: Context, out: Sink<Output<M>>) => Stop :
  M["kind"] extends "stream" ? (input: Input<M>, ctx: Context) => AsyncIterable<Output<M>> :
  (input: Input<M>, ctx: Context) => Output<M> | Promise<Output<M>>
type Registration = { members: Service, handlers: Record<string, unknown> }

export function implement<S extends Service>(
  members: S, handlers: { [P in keyof S]: Handler<S[P]> },
): Registration { return { members, handlers } }

// Erase the types once, after implement() has matched each handler to its member.
export function router(...registrations: Registration[]) {
  const entries = new Map<string, { op: Op, fn: unknown }>()
  for (const { members, handlers } of registrations) {
    for (const [key, op] of Object.entries(members)) {
      if (entries.has(op.id) || typeof handlers[key] !== "function") throw new Error(op.id)
      entries.set(op.id, { op, fn: handlers[key] })
    }
  }
  function resolve<K extends Kind>(id: string, kind: K, input: unknown) {
    const entry = entries.get(id)
    if (entry?.op.kind !== kind) throw new RpcError("UNSUPPORTED")
    return {
      fn: entry.fn as Handler<Op<K>>,
      arg: parse(entry.op.input, input, "INVALID_INPUT"),
      encode: (value: unknown) => parse(entry.op.output, value, "INVALID_OUTPUT"),
    }
  }

  return function bind(caller: Caller, principal: string): Required<Adapter> {
    const context = ({ signal, panel }: Scope): Context =>
      ({ signal, principal, caller: panel ? { ...caller, panel } : caller })
    return {
      async call(id, input, scope) {
        const { fn, arg, encode } = resolve(id, "call", input)
        return encode(await fn(arg, context(scope)))
      },
      signal(id, input, scope, out) {
        const { fn, arg, encode } = resolve(id, "signal", input)
        return fn(arg, context(scope), {
          ...out,
          next(value) { try { out.next(encode(value)) } catch (e) { out.fail(e) } },
        })
      },
      async *stream(id, input, scope) {
        const { fn, arg, encode } = resolve(id, "stream", input)
        for await (const item of fn(arg, context(scope))) yield encode(item)
      },
    }
  }
}

type Route = { adapter: Adapter, ops: Op[] }
export function via(adapter: Adapter) {
  function select(kind: Kind | "all", services: Service[]): Route {
    const ops = services.flatMap(s => Object.values(s)).filter(m => kind === "all" || m.kind === kind)
    return { adapter, ops }
  }
  return {
    only: (...ops: Op[]): Route => ({ adapter, ops }),
    calls: (...services: Service[]) => select("call", services),
    signals: (...services: Service[]) => select("signal", services),
    streams: (...services: Service[]) => select("stream", services),
    all: (...services: Service[]) => select("all", services),
  }
}

export type Options = { signal?: AbortSignal }
export type Subscription = { unsubscribe(): void, closed: Promise<RpcError | undefined> }
type Bound<S extends Service> = {
  [P in keyof S as S[P]["kind"] extends "signal" ? never : P]:
    (input: Input<S[P]>, opts?: Options) => S[P]["kind"] extends "stream"
      ? AsyncIterable<Output<S[P]>> : Promise<Output<S[P]>>
} & {
  on: {
    [P in keyof S as S[P]["kind"] extends "signal" ? P : never]:
      (input: Input<S[P]>, next: (value: Output<S[P]>) => void, opts?: Options) => Subscription
  }
}

export function createIpc(plan: Route[]) {
  const routes = new Map<string, { op: Op, adapter: Adapter }>()
  for (const { adapter, ops } of plan) {
    for (const op of ops) {
      if (!op.id || routes.has(op.id) || !adapter[op.kind]) throw new Error("Invalid or duplicate route " + op.id)
      routes.set(op.id, { op, adapter })
    }
  }
  const has = (op: Op) => routes.get(op.id)?.op.kind === op.kind
  function route(op: Op, signal: AbortSignal) {
    if (signal.aborted) throw new RpcError("CANCELLED", "Cancelled", "not-sent")
    const entry = routes.get(op.id)
    if (entry?.op.kind !== op.kind) throw new RpcError("UNSUPPORTED", op.id, "not-sent")
    return entry.adapter
  }

  async function invoke(op: Op, input: unknown, opts: Options = {}) {
    const signal = opts.signal ?? new AbortController().signal
    const a = route(op, signal)
    const value = await a.call!(op.id, parse(op.input, input, "INVALID_INPUT"), { signal })
    return parse(op.output, value, "INVALID_OUTPUT")
  }
  async function* iterate(op: Op, input: unknown, opts: Options = {}) {
    const signal = opts.signal ?? new AbortController().signal
    const a = route(op, signal)
    const source = a.stream!(op.id, parse(op.input, input, "INVALID_INPUT"), { signal })
    for await (const value of source) yield parse(op.output, value, "INVALID_OUTPUT")
  }
  function listen(op: Op, topic: unknown, next: (v: unknown) => void, opts: Options = {}): Subscription {
    const ac = new AbortController()
    const done = Promise.withResolvers<RpcError | undefined>()
    let off: Stop | undefined
    const unsubscribe = () => finish()
    function finish(error?: RpcError) {
      if (ac.signal.aborted) return
      opts.signal?.removeEventListener("abort", unsubscribe)
      ac.abort()
      off?.()
      done.resolve(error)
    }
    if (opts.signal?.aborted) unsubscribe()
    else {
      opts.signal?.addEventListener("abort", unsubscribe, { once: true })
      try {
        const a = route(op, ac.signal)
        off = a.signal!(op.id, parse(op.input, topic, "INVALID_INPUT"), { signal: ac.signal }, {
          next(value) {
            if (ac.signal.aborted) return
            try { next(parse(op.output, value, "INVALID_OUTPUT")) } catch (e) { finish(fault(e)) }
          },
          fail: e => finish(fault(e)), end: unsubscribe,
        })
        if (ac.signal.aborted) off()
      } catch (e) { finish(fault(e)) }
    }
    return { unsubscribe, closed: done.promise }
  }

  function use<S extends Service>(members: S): Bound<S> {
    const on: Record<string, unknown> = Object.create(null)
    const bound: Record<string, unknown> = { on }
    for (const [name, op] of Object.entries(members)) {
      if (op.kind === "signal") on[name] = listen.bind(null, op)
      else bound[name] = op.kind === "stream" ? iterate.bind(null, op) : invoke.bind(null, op)
    }
    return bound as Bound<S>
  }

  // A parent calls this once per panel. Only the parent's attachment chooses the label.
  function relay(panel: string, allow: Op[]): Required<Adapter> {
    const grants = new Map(allow.filter(has).map(op => [op.id, op]))
    function allowed(id: string, kind: Kind, scope: Scope) {
      const op = grants.get(id)
      if (op?.kind !== kind) throw new RpcError("FORBIDDEN")
      return route(op, scope.signal)
    }
    return {
      async call(id, input, s) { return allowed(id, "call", s).call!(id, input, { signal: s.signal, panel }) },
      signal(id, input, s, out) { return allowed(id, "signal", s).signal!(id, input, { signal: s.signal, panel }, out) },
      stream(id, input, s) { return allowed(id, "stream", s).stream!(id, input, { signal: s.signal, panel }) },
    }
  }
  return { use, has, relay }
}
export type Client = ReturnType<typeof createIpc>
