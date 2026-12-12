import { fault, RpcError, type Adapter, type Sink } from "./core.ts"

// Ordered text in each direction. The owner closes the socket or port.
export type Pipe = {
  send(text: string): void
  listen(deliver: (text: string) => void, closed: () => void): () => void
}

export function portPipe(port: MessagePort): Pipe {
  return {
    send: text => port.postMessage(text),
    listen(deliver, closed) {
      port.onmessage = e => deliver(e.data)
      port.onmessageerror = closed
      port.start()
      return () => { port.onmessage = null; port.onmessageerror = null }
    },
  }
}

type Request =
  | { t: "call" | "sub" | "stream", id: number, op: string, input: unknown, panel?: string }
  | { t: "cancel", id: number }
  | { t: "pull", id: number }
type Response =
  | { t: "result" | "next", id: number, value: unknown }
  | { t: "end", id: number }
  | { t: "error", id: number, code: string, message: string, outcome?: RpcError["outcome"] }
const cancelled = () => new RpcError("CANCELLED", "Cancelled", "unknown")
const dropped = () => new RpcError("DISCONNECTED", "Connection lost", "unknown")

// This example uses trusted, paired endpoints. A public adapter needs envelope validation and limits.
export function connectPipe(pipe: Pipe) {
  let serial = 0
  let closed = false
  const pending = new Map<number, { receive(r: Response): void, abort(e: RpcError): void }>()
  const unlisten = pipe.listen(text => {
    const r = JSON.parse(text) as Response
    pending.get(r.id)?.receive(r)
  }, close)
  function close() {
    if (closed) return
    closed = true
    unlisten()
    for (const entry of pending.values()) entry.abort(dropped())
    pending.clear()
  }
  function open(t: "call" | "sub" | "stream", op: string, input: unknown,
                scope: { signal: AbortSignal, panel?: string }, sink: Sink<unknown>) {
    if (closed) throw new RpcError("DISCONNECTED", op, "not-sent")
    if (scope.signal.aborted) throw new RpcError("CANCELLED", op, "not-sent")
    const id = ++serial
    function send(message: Request) {
      try { pipe.send(JSON.stringify(message)) } catch { close() }
    }
    function remove() {
      scope.signal.removeEventListener("abort", cancel)
      return pending.delete(id)
    }
    function cancel() {
      if (!remove()) return
      send({ t: "cancel", id })
      sink.fail(cancelled())
    }
    pending.set(id, {
      receive(r) {
        if (r.t !== "next") remove()
        if (r.t === "error") sink.fail(new RpcError(r.code, r.message, r.outcome))
        else if (r.t === "end") sink.end()
        else sink.next(r.value)
      },
      abort(error) { if (remove()) sink.fail(error) },
    })
    scope.signal.addEventListener("abort", cancel, { once: true })
    send({ t, id, op, input, panel: scope.panel })
    return { cancel, pull() { if (pending.has(id)) send({ t: "pull", id }) } }
  }

  const adapter: Required<Adapter> = {
    call(op, input, scope) {
      return new Promise((resolve, reject) => open("call", op, input, scope, {
        next: resolve, fail: reject, end: () => reject(dropped()),
      }))
    },
    signal(op, input, scope, out) { return open("sub", op, input, scope, out).cancel },
    async *stream(op, input, scope) {
      type Step = { t: "next", value: unknown } | { t: "end" } | { t: "error", error: unknown }
      let step = Promise.withResolvers<Step>()
      const request = open("stream", op, input, scope, {
        next: value => step.resolve({ t: "next", value }),
        end: () => step.resolve({ t: "end" }),
        fail: error => step.resolve({ t: "error", error }),
      })
      try {
        for (;;) {
          const r = await step.promise
          if (r.t === "error") throw r.error
          if (r.t === "end") return
          if (scope.signal.aborted) throw cancelled()
          step = Promise.withResolvers<Step>()
          yield r.value
          request.pull()
        }
      } finally { request.cancel() }
    },
  }
  return { adapter, close }
}

export function servePipe(pipe: Pipe, endpoint: Required<Adapter>) {
  type Active = { controller: AbortController, stop?: () => void, pull?: () => void }
  const active = new Map<number, Active>()
  let closed = false
  let lastId = 0
  function retire(id: number) {
    const task = active.get(id)
    if (!task) return
    active.delete(id)
    task.controller.abort()
    task.stop?.()
  }
  function close() {
    if (closed) return
    closed = true
    unlisten()
    for (const id of active.keys()) retire(id)
  }
  const unlisten = pipe.listen(text => {
    const r = JSON.parse(text) as Request
    const { id } = r
    if (r.t === "cancel") return retire(id)
    if (r.t === "pull") return active.get(id)?.pull?.()
    if (!Number.isSafeInteger(id) || id <= lastId) return close()
    lastId = id
    const task: Active = { controller: new AbortController() }
    active.set(id, task)
    const scope = { signal: task.controller.signal, panel: r.panel }
    function reply(message: Response) {
      if (!active.has(id)) return
      if (message.t !== "next") retire(id)
      try { pipe.send(JSON.stringify(message)) } catch { close() }
    }
    function fail(e: unknown) {
      const { code, message, outcome } = fault(e)
      reply({ t: "error", id, code, message, outcome })
    }
    const sink: Sink<unknown> = {
      next: value => reply({ t: "next", id, value }),
      end: () => reply({ t: "end", id }), fail,
    }
    try {
      if (r.t === "call") {
        endpoint.call(r.op, r.input, scope).then(value => reply({ t: "result", id, value }), fail)
      } else if (r.t === "sub") {
        const stop = endpoint.signal(r.op, r.input, scope, sink)
        if (active.has(id)) task.stop = stop
        else stop()
      } else if (r.t === "stream") {
        const it = endpoint.stream(r.op, r.input, scope)[Symbol.asyncIterator]()
        task.stop = () => { void it.return?.().catch(() => {}) }
        // Exactly one next() per request. Never drain the generator into a send queue.
        const pull = () => {
          task.pull = undefined
          void it.next().then(item => {
            if (item.done) sink.end()
            else { task.pull = pull; sink.next(item.value) }
          }, fail)
        }
        pull()
      } else close()
    } catch (e) { fail(e) }
  }, close)
  return close
}
