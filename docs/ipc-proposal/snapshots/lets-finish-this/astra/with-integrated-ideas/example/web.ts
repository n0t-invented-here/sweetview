import { RpcError, type Adapter } from "./core.ts"
import { connectPipe, type Pipe } from "./pipe.ts"

function lost() { return new RpcError("DISCONNECTED", "Connection lost", "unknown") }
function decodeFailure(data: unknown) {
  const e = data as { code?: string, message?: string, outcome?: RpcError["outcome"] } | null
  return e?.code ? new RpcError(e.code, e.message, e.outcome) : new RpcError("BAD_REPLY", "Invalid reply", "unknown")
}

export function xhr(base: string): Adapter {
  return {
    call(op, input, { signal }) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new RpcError("CANCELLED", op, "not-sent"))
        const req = new XMLHttpRequest()
        const abort = () => req.abort()
        req.open("POST", base + "/" + encodeURIComponent(op))
        req.setRequestHeader("Content-Type", "application/json")
        req.onload = () => {
          try {
            const data = JSON.parse(req.responseText)
            if (req.status === 200) resolve(data)
            else reject(decodeFailure(data))
          } catch { reject(new RpcError("BAD_REPLY", op, "unknown")) }
        }
        req.onerror = () => reject(lost())
        req.onabort = () => reject(new RpcError("CANCELLED", op, "unknown"))
        req.onloadend = () => signal.removeEventListener("abort", abort)
        const body = JSON.stringify(input)
        signal.addEventListener("abort", abort, { once: true })
        req.send(body)
      })
    },
  }
}

export function sse(base: string): Adapter {
  return {
    signal(op, topic, { signal }, sink) {
      const url = base + "/" + encodeURIComponent(op) + "?q=" + encodeURIComponent(JSON.stringify(topic))
      const events = new EventSource(url)
      function stop() {
        signal.removeEventListener("abort", stop)
        events.close()
      }
      events.onmessage = e => {
        try { sink.next(JSON.parse(e.data)) } catch { stop(); sink.fail(new RpcError("BAD_REPLY")) }
      }
      events.addEventListener("end", () => { stop(); sink.end() })
      events.addEventListener("fault", e => {
        stop()
        try { sink.fail(decodeFailure(JSON.parse(e.data))) } catch { sink.fail(lost()) }
      })
      events.onerror = () => { stop(); sink.fail(lost()) }
      signal.addEventListener("abort", stop, { once: true })
      return stop
    },
  }
}

// A separate opt-in endpoint. An ordinary JSON server never gets credited with streaming.
export function ndjson(base: string): Adapter {
  return {
    async *stream(op, input, { signal }) {
      const res = await fetch(base + "/" + encodeURIComponent(op), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
      })
      if (!res.ok) throw decodeFailure(await res.json())
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      let tail = ""
      try {
        for (;;) {
          const part = await reader.read()
          if (part.done) throw lost() // clean completion requires an explicit end record
          tail += part.value
          let newline: number
          while ((newline = tail.indexOf("\n")) >= 0) {
            const line = JSON.parse(tail.slice(0, newline))
            tail = tail.slice(newline + 1)
            if (line.t === "end") return
            if (line.t === "error") throw decodeFailure(line)
            if (line.t !== "next") throw new RpcError("BAD_REPLY")
            yield line.value
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    },
  }
}

export async function socket(path: string) {
  const url = new URL(path, location.href)
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(lost())
  })
  const pipe: Pipe = {
    send(text) {
      if (ws.readyState !== WebSocket.OPEN) throw lost()
      ws.send(text)
    },
    listen(deliver, closed) {
      ws.onmessage = event => deliver(event.data)
      ws.onclose = closed
      return () => { ws.onmessage = null; ws.onclose = null }
    },
  }
  const link = connectPipe(pipe)
  return { adapter: link.adapter, close() { link.close(); ws.close() } }
}
