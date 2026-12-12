import { createIpc, via, type Client } from "./core.ts"
import { Profiles } from "./contract.ts"
import { connectPipe, portPipe, servePipe } from "./pipe.ts"
import { socket } from "./web.ts"

// Each child starts its own request counter at 1. Only the parent can choose its label.
const allow = [Profiles.get, Profiles.changed]

export function child() {
  window.addEventListener("message", async event => {
    if (event.source !== parent || event.origin !== location.origin || !event.ports[0]) return
    const link = connectPipe(portPipe(event.ports[0]))
    const ipc = createIpc([via(link.adapter).only(...allow)])
    const profiles = ipc.use(Profiles)
    const { name, last } = event.data
    try {
      if (ipc.has(Profiles.rename)) throw new Error("Unexpected edit grant")
      const mine = await profiles.get({ profileId: name })
      if (mine.profileId !== name) throw new Error("Reply went to the wrong panel")
      let rev = 6
      const done = Promise.withResolvers<void>()
      const sub = profiles.on.changed({ profileId: "shared" }, value => {
        if (value.profileId !== "shared" || value.rev !== ++rev) done.reject(new Error("Wrong update"))
        if (rev === last) done.resolve()
      })
      await Promise.race([done.promise, sub.closed.then(e => { throw e ?? new Error("Lost signal") })])
      sub.unsubscribe()
      parent.postMessage({ name, rev }, location.origin)
    } catch (e) { parent.postMessage({ name, error: String(e) }, location.origin) }
    finally { link.close() }
  })
}

function mount(ipc: Client, name: string, last: number) {
  const frame = document.createElement("iframe")
  const done = Promise.withResolvers<void>()
  const channel = new MessageChannel()
  const detach = servePipe(portPipe(channel.port1), ipc.relay(name, allow))
  function receive(e: MessageEvent) {
    if (e.source !== frame.contentWindow || e.origin !== location.origin || e.data?.name !== name) return
    if (e.data.rev === last) done.resolve()
    else done.reject(new Error(e.data.error || "Panel failed"))
  }
  window.addEventListener("message", receive)
  frame.hidden = true
  frame.onload = () => frame.contentWindow!.postMessage({ name, last }, location.origin, [channel.port2])
  frame.src = "?child=" + name
  document.body.append(frame)
  return {
    done: done.promise,
    dispose() {
      window.removeEventListener("message", receive)
      detach()
      channel.port1.close()
      frame.remove()
    },
  }
}

export async function windows(name: string) {
  const socketLink = await socket("live")
  const ipc = createIpc([via(socketLink.adapter).all(Profiles)])
  const frames = [1, 2, 3].map(i => mount(ipc, name + i, name === "A" ? 8 : 9))
  try {
    await Promise.all(frames.map(f => f.done))
    if (name === "B") {
      const value = await ipc.use(Profiles).get({ profileId: "shared" })
      if (value.rev !== 9) throw new Error("B could not read after A closed")
    }
    return name
  } finally {
    for (const f of frames) f.dispose()
    socketLink.close()
  }
}
