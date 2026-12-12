// Executed by a real browser. This is a test fixture for three members, not an SDK.
const Profiles = {
  get: "profiles/1/get",
  setEnabled: "profiles/1/setEnabled",
  changed: "profiles/1/changed",
}

const plans = [
  // deployment       get    set     changed
  ["JSON only",       "xhr", "xhr",  null],
  ["SSE only",        null,  null,   "sse"],
  ["JSON + SSE",      "xhr", "xhr",  "sse"],
  ["socket only",     "ws",  "ws",   "ws"],
  ["JSON + socket",   "xhr", "xhr",  "ws"],
  ["SSE + socket",    "ws",  "ws",   "sse"],
  ["all three",       "xhr", "ws",   "sse"],
]

function check(value, message) {
  if (!value) throw new Error(message)
}

function xhr(op, input) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open("POST", "rpc/" + op)
    request.setRequestHeader("Content-Type", "application/json")
    request.responseType = "json"
    request.onload = () => request.status === 200 ? resolve(request.response) : reject(request.response)
    request.onerror = () => reject(new Error("XHR failed"))
    request.send(JSON.stringify(input))
  })
}

function sse(op, input, next, fail) {
  const source = new EventSource("events/" + op + "?q=" + encodeURIComponent(JSON.stringify(input)))
  source.onmessage = event => next(JSON.parse(event.data))
  source.onerror = () => { source.close(); fail(new Error("SSE disconnected")) }
  return () => source.close()
}

async function connectSocket() {
  const url = new URL("live", location.href)
  url.protocol = "ws:"
  const ws = new WebSocket(url)
  const pending = new Map()
  let id = 0
  const send = message => ws.send(JSON.stringify(message))
  ws.onmessage = event => {
    const msg = JSON.parse(event.data)
    const target = pending.get(msg.id)
    if (!target) return
    if (msg.t !== "next") pending.delete(msg.id)
    if (msg.t === "error") target.fail(msg.error)
    else target.next(msg.value)
  }
  ws.onclose = () => {
    for (const target of pending.values()) target.fail(new Error("Socket closed"))
    pending.clear()
  }
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error("WS connect failed"))
  })
  return {
    call(op, input) {
      return new Promise((next, fail) => {
        pending.set(++id, { next, fail })
        send({ t: "call", id, op, input })
      })
    },
    on(op, input, next, fail) {
      const key = ++id
      pending.set(key, { next, fail })
      send({ t: "sub", id: key, op, input })
      return () => { if (pending.delete(key)) send({ t: "cancel", id: key }) }
    },
    close() { ws.close() },
  }
}

async function clientFor([, get, set, changed]) {
  const table = new Map([[Profiles.get, get], [Profiles.setEnabled, set], [Profiles.changed, changed]])
  const socket = [get, set, changed].includes("ws") ? await connectSocket() : null
  const call = op => async input => {
    if (!table.get(op)) throw { code: "UNSUPPORTED" }
    return table.get(op) === "xhr" ? xhr(op, input) : socket.call(op, input)
  }
  return {
    has: op => Boolean(table.get(op)),
    use: service => ({
      get: call(service.get),
      setEnabled: call(service.setEnabled),
      on: {
        changed(key, next) {
          const { promise: closed, resolve } = Promise.withResolvers()
          if (!changed) {
            resolve({ code: "UNSUPPORTED" })
            return { closed, unsubscribe() {} }
          }
          const listen = changed === "sse" ? sse : socket.on
          const stop = listen(service.changed, key, next, resolve)
          return { closed, unsubscribe() { stop(); resolve() } }
        },
      },
    }),
    close: () => socket?.close(),
  }
}

// This function has no transport knowledge. Each case starts with revision 7.
async function exercise(ipc, profileId) {
  const profiles = ipc.use(Profiles)
  const key = { profileId }
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  let sub
  try {
    if (ipc.has(Profiles.changed)) {
      sub = profiles.on.changed(key, snapshot => {
        if (snapshot.rev === 7) first.resolve(snapshot)
        else second.resolve(snapshot)
      })
      sub.closed.then(error => { if (error) { first.reject(error); second.reject(error) } })
    }
    const current = sub ? await first.promise : await profiles.get(key)
    check(current.profileId === profileId && current.rev === 7, "initial snapshot")
    if (ipc.has(Profiles.get) && sub) {
      check((await profiles.get(key)).rev === current.rev, "read and subscription disagree")
    }
    const edit = { profileId, ifRev: current.rev, modId: "skyui", enabled: true }
    if (ipc.has(Profiles.setEnabled)) {
      const saved = await profiles.setEnabled(edit)
      check(saved.rev === 8 && saved.enabled[0] === "skyui", "write reply")
      const stale = await profiles.setEnabled(edit).catch(error => error)
      check(stale.code === "CONFLICT", "stale write")
    } else {
      const unsupported = await profiles.setEnabled(edit).catch(error => error)
      check(unsupported.code === "UNSUPPORTED", "read-only capability")
    }
    const latest = sub ? await second.promise : await profiles.get(key)
    check(latest.profileId === profileId && latest.rev === 8 && latest.enabled[0] === "skyui", "update")
  } finally {
    sub?.unsubscribe()
    if (sub) check(await sub.closed === undefined, "clean unsubscribe")
    ipc.close()
  }
}

async function run() {
  const windowName = new URL(location.href).searchParams.get("window")
  if (windowName) {
    const { exercisePanels } = await import("./panels.mjs")
    const ipc = await clientFor(["panels", "ws", "ws", "ws"])
    try {
      await exercisePanels(ipc.use(Profiles), windowName)
      return { windowName }
    } finally {
      ipc.close()
    }
  }
  const passed = []
  for (const plan of plans) {
    await exercise(await clientFor(plan), plan[0])
    passed.push(plan[0])
  }
  return { passed }
}

const result = await run().catch(e => ({ error: e?.stack || String(e) }))
document.querySelector("pre").textContent = JSON.stringify(result, null, 2)
await fetch("report", { method: "POST", body: JSON.stringify(result) })
