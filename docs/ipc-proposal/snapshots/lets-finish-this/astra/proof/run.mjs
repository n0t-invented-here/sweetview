// Run with Bun. One ephemeral loopback fixture, synthetic data, no project imports.
import assert from "node:assert/strict"

const profiles = new Map()
const trace = new Map()
const token = "/" + crypto.randomUUID() + "/"
const report = Promise.withResolvers()
const hold = Promise.withResolvers()
const panels = Bun.argv.includes("--panels")
const results = new Set()
let openedSockets = 0
let liveSubscriptions = 0

function profile(id) {
  if (!profiles.has(id)) {
    profiles.set(id, { value: { profileId: id, rev: 7, enabled: [] }, listeners: new Set() })
    trace.set(id, [])
  }
  return profiles.get(id)
}

function call(via, op, input) {
  const state = profile(input.profileId)
  trace.get(input.profileId).push(via + " " + op)
  if (op === "profiles/1/get") return state.value
  if (op !== "profiles/1/setEnabled") throw { code: "UNSUPPORTED" }
  if (input.ifRev !== state.value.rev) throw { code: "CONFLICT", message: "Profile changed" }
  state.value = {
    profileId: input.profileId, rev: input.ifRev + 1,
    enabled: input.enabled ? [input.modId] : [],
  }
  for (const next of state.listeners) next(state.value)
  return state.value
}

function subscribe(via, op, key, next) {
  assert.equal(op, "profiles/1/changed")
  const state = profile(key.profileId)
  trace.get(key.profileId).push(via + " " + op)
  state.listeners.add(next)
  liveSubscriptions++
  next(state.value)
  if (key.profileId === "SSE only" || (panels && state.listeners.size === 6)) {
    // Simulate a different writer. The browser has no command route here.
    call("host", "profiles/1/setEnabled", { ...key, ifRev: 7, modId: "skyui", enabled: true })
  }
  return () => { if (state.listeners.delete(next)) liveSubscriptions-- }
}

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 65,
  async fetch(req, server) {
    const url = new URL(req.url)
    if (url.host !== server.url.host || !url.pathname.startsWith(token)) {
      return new Response(null, { status: 404 })
    }
    if (req.headers.has("Origin") && req.headers.get("Origin") !== url.origin) {
      return new Response(null, { status: 403 })
    }
    const path = url.pathname.slice(token.length)
    if (!path) {
      return new Response(`<!doctype html><title>IPC smoke test</title><pre>Running…</pre>
        <img hidden src="hold" alt=""><script type="module" src="browser.mjs"></script>`,
        { headers: { "content-type": "text/html; charset=utf-8" } })
    }
    if (path === "browser.mjs") return new Response(Bun.file(import.meta.dir + "/browser.mjs"),
      { headers: { "content-type": "text/javascript" } })
    if (path === "panels.mjs") return new Response(Bun.file(import.meta.dir + "/panels.mjs"),
      { headers: { "content-type": "text/javascript" } })
    if (path === "hold") {
      // Keep the load event pending for headless browsers that exit on page load.
      await hold.promise
      return new Response(null, { status: 204 })
    }
    if (path === "report" && req.method === "POST") {
      const result = await req.json()
      if (panels && !result.error) {
        results.add(result.windowName)
        if (results.has("A") && results.has("B")) report.resolve(result)
      } else report.resolve(result)
      return new Response(null, { status: 204 })
    }
    if (path.startsWith("rpc/") && req.method === "POST") {
      try { return Response.json(call("xhr", path.slice(4), await req.json())) }
      catch (error) { return Response.json(error, { status: 409 }) }
    }
    if (path.startsWith("events/")) {
      const key = JSON.parse(url.searchParams.get("q"))
      let stop
      const body = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder()
          stop = subscribe("sse", path.slice(7), key, value => {
            controller.enqueue(encoder.encode("data: " + JSON.stringify(value) + "\n\n"))
          })
        },
        cancel() { stop() },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
    }
    if (path === "live" && server.upgrade(req, { data: new Map() })) return
    return new Response(null, { status: 404 })
  },
  websocket: {
    open() { openedSockets++ },
    message(ws, raw) {
      const { t, id, op, input } = JSON.parse(raw)
      const send = message => ws.send(JSON.stringify({ id, ...message }))
      if (t === "cancel") {
        ws.data.get(id)?.()
        ws.data.delete(id)
      } else if (t === "sub") {
        ws.data.set(id, subscribe("ws", op, input, value => send({ t: "next", value })))
      } else if (t === "call") {
        try { send({ t: "result", value: call("ws", op, input) }) }
        catch (error) { send({ t: "error", error }) }
      }
    },
    close(ws) {
      for (const stop of ws.data.values()) stop()
      if (panels && liveSubscriptions === 3) {
        // After A retired, B alone must receive one more host edit.
        call("host", "profiles/1/setEnabled", {
          profileId: "shared", ifRev: 8, modId: "skyui", enabled: false,
        })
      }
    },
  },
})

// Check actual traffic independently of the browser's capability checks.
const expected = {
  "JSON only":     "xhr xhr xhr xhr",
  "SSE only":      "sse host",
  "JSON + SSE":    "sse xhr xhr xhr",
  "socket only":   "ws ws ws ws",
  "JSON + socket": "ws xhr xhr xhr",
  "SSE + socket":  "sse ws ws ws",
  "all three":     "sse xhr ws ws",
}

function checkWebRoutes(result) {
  assert.deepEqual(result.passed, Object.keys(expected))
  for (const [name, routes] of Object.entries(expected)) {
    const actual = trace.get(name).map(entry => entry.split(" ")[0]).join(" ")
    assert.equal(actual, routes, name)
    console.log("PASS", name.padEnd(16), actual)
  }
  assert.equal(openedSockets, 4)
}

function checkPanels() {
  assert.equal(openedSockets, 2)
  for (const name of ["A", "B"]) {
    for (const i of [1, 2, 3]) {
      assert.deepEqual(trace.get(name + i), ["ws profiles/1/get"])
    }
  }
  assert.deepEqual(trace.get("shared"), [
    ...Array(6).fill("ws profiles/1/changed"),
    "host profiles/1/setEnabled", "host profiles/1/setEnabled", "ws profiles/1/get",
  ])
  console.log("PASS 2 top documents, 6 child ports, B updated and read after A disconnected")
}

for (const suffix of panels ? ["?window=A", "?window=B"] : [""]) {
  console.log(new URL(token + suffix, server.url).href)
}
const timeout = setTimeout(() => report.resolve({ error: "Browser did not finish in 60 seconds" }), 60_000)
try {
  const result = await report.promise
  if (result.error) throw new Error(result.error)
  if (panels) checkPanels()
  else checkWebRoutes(result)
  // Browser disconnect reaches the server asynchronously.
  for (let i = 0; i < 100 && liveSubscriptions; i++) await Bun.sleep(10)
  assert.equal(liveSubscriptions, 0, "subscription leak")
  console.log("PASS", openedSockets, "sockets total, all subscriptions released")
} finally {
  clearTimeout(timeout)
  hold.resolve()
  await server.stop(true)
}
