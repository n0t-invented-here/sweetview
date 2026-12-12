// Bun harness for a browser test. One private loopback URL, no external dependencies.
import assert from "node:assert/strict"
import { makeBackend } from "./backend.ts"
import { fault } from "./core.ts"
import { servePipe } from "./pipe.ts"

const build = await Bun.build({ entrypoints: [import.meta.dir + "/browser.ts"], target: "browser" })
if (!build.success) throw new AggregateError(build.logs)
const js = await build.outputs[0].text()
const root = "/" + crypto.randomUUID() + "/"
const two = Bun.argv.includes("--windows")
const backend = makeBackend()
const api = backend.bind({ kind: "web" }, "demo")
const result = Promise.withResolvers()
const release = Promise.withResolvers()
const windows = new Set()
const requests = new Map()
const sockets = new Set()
let upgrades = 0

function record(key, transport, id) {
  const log = requests.get(key.profileId) ?? []
  log.push(transport + "." + id.split(".")[1])
  requests.set(key.profileId, log)
}
function errorOf(error) {
  const { code, message, outcome } = fault(error)
  return { code, message, outcome }
}
function signalResponse(id, topic) {
  const ac = new AbortController()
  let stop
  return new Response(new ReadableStream({
    start(c) {
      const send = (event, data) => c.enqueue(new TextEncoder().encode(
        "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"))
      stop = api.signal(id, topic, { signal: ac.signal }, {
        next: value => send("message", value),
        end() { send("end", null); c.close() },
        fail(e) { send("fault", errorOf(e)); c.close() },
      })
      // This viewer never sends a service request. The edit comes from the host.
      if (topic.profileId === "SSE") backend.change("SSE", "Sky", 7)
    },
    cancel() { ac.abort(); stop?.() },
  }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } })
}
function streamResponse(id, input) {
  const ac = new AbortController()
  const it = api.stream(id, input, { signal: ac.signal })[Symbol.asyncIterator]()
  return new Response(new ReadableStream({
    async pull(c) {
      const write = value => c.enqueue(new TextEncoder().encode(JSON.stringify(value) + "\n"))
      try {
        const item = await it.next()
        if (item.done) { write({ t: "end" }); c.close() }
        else write({ t: "next", value: item.value })
      } catch (e) {
        if (!ac.signal.aborted) { write({ t: "error", ...errorOf(e) }); c.close() }
      }
    },
    async cancel() { ac.abort(); await it.return?.() },
  }), { headers: { "Content-Type": "application/x-ndjson" } })
}

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 90,
  async fetch(req, server) {
    const url = new URL(req.url)
    const origin = req.headers.get("Origin")
    if (url.host !== server.url.host || !url.pathname.startsWith(root) || (origin && origin !== url.origin)) {
      return new Response(null, { status: 403 })
    }
    const [path, id] = url.pathname.slice(root.length).split("/")
    if (!path) return new Response(
      '<!doctype html><title>IPC check</title><pre>Running...</pre>' +
      (url.searchParams.has("child") ? "" : '<img hidden alt="" src="hold">') +
      '<script type="module" src="client.js"></script>', { headers: { "Content-Type": "text/html" } })
    if (path === "client.js") return new Response(js, { headers: { "Content-Type": "text/javascript" } })
    if (path === "hold") { await release.promise; return new Response(null, { status: 204 }) }
    if (path === "report" && req.method === "POST") {
      const data = await req.json()
      if (two && !data.error) windows.add(data.passed)
      if (!two || data.error || windows.size === 2) result.resolve(data)
      return new Response(null, { status: 204 })
    }
    if (path === "live" && server.upgrade(req, { data: {} })) return
    if (path === "events" && req.method === "GET") {
      const key = JSON.parse(url.searchParams.get("q"))
      record(key, "sse", id)
      return signalResponse(id, key)
    }
    if (req.method === "POST" && (path === "rpc" || path === "lines")) {
      const input = await req.json()
      record(input, path, id)
      if (path === "lines") return streamResponse(id, input)
      try { return Response.json(await api.call(id, input, { signal: req.signal })) }
      catch (e) { return Response.json(errorOf(e), { status: e.code === "CONFLICT" ? 409 : 400 }) }
    }
    return new Response(null, { status: 404 })
  },
  websocket: {
    open(ws) {
      sockets.add(ws)
      upgrades++
      ws.data.detach = servePipe({
        send: text => ws.send(text),
        listen(deliver) {
          ws.data.deliver = deliver
          return () => { ws.data.deliver = undefined }
        },
      }, api)
    },
    message(ws, text) {
      const msg = JSON.parse(text)
      if (msg.op) record(msg.input, "ws", msg.op)
      ws.data.deliver?.(text)
      if (two && msg.t === "sub" && backend.subscribers("shared") === 6) {
        backend.change("shared", "Sky", 7)
      }
    },
    close(ws) {
      ws.data.detach()
      sockets.delete(ws)
      if (two && backend.subscribers("shared") === 3) backend.change("shared", "Dusk", 8)
    },
  },
})

const expected = {
  XHR: "rpc.get rpc.rename rpc.rename rpc.get",
  SSE: "sse.changed",
  "XHR+SSE": "sse.changed rpc.get rpc.rename rpc.rename",
  "XHR+NDJSON": "rpc.get rpc.rename rpc.rename rpc.get lines.scan",
  WS: "ws.changed ws.get ws.rename ws.rename ws.scan",
  "XHR+WS": "ws.changed rpc.get rpc.rename rpc.rename ws.scan",
  "SSE+WS": "sse.changed ws.get ws.rename ws.rename ws.scan",
  mixed: "sse.changed rpc.get ws.rename ws.rename ws.scan",
}

for (const suffix of two ? ["?window=A", "?window=B"] : [""]) {
  console.log(new URL(root + suffix, server.url).href)
}
const timer = setTimeout(() => result.resolve({ error: "Timed out waiting for browser" }), 80_000)
try {
  const report = await result.promise
  if (report.error) throw new Error(report.error)
  if (two) {
    assert.deepEqual(windows, new Set(["A", "B"]))
    assert.equal(upgrades, 2)
    const panels = backend.observed.map(c => c.panel).filter(Boolean).sort()
    assert.deepEqual(panels, ["A1", "A2", "A3", "B1", "B2", "B3"])
    assert.deepEqual(requests.get("shared"), [...Array(6).fill("ws.changed"), "ws.get"])
    console.log("PASS six concurrent panels on two connections, B updated and read after A detached")
  } else {
    assert.deepEqual(report.passed, Object.keys(expected))
    assert.equal(upgrades, 1)
    assert.equal(requests.size, 8)
    for (const [name, trace] of Object.entries(expected)) {
      assert.equal(requests.get(name)?.join(" "), trace, name)
      console.log("PASS", name.padEnd(12), trace)
    }
  }
  const drained = () => !sockets.size && [...requests.keys()].every(k => backend.subscribers(k) === 0)
  for (let i = 0; i < 150 && !drained(); i++) await Bun.sleep(10)
  assert.ok(drained(), "subscriptions or connections left open")
  console.log("PASS all sockets and subscriptions released")
} finally {
  clearTimeout(timer)
  release.resolve()
  await server.stop(true)
}
