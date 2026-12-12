// One trusted same-origin frame per panel. Every child deliberately reuses IDs 1 and 2.
const html = `<!doctype html><script>
  addEventListener("message", event => {
    if (event.source !== parent || event.origin !== window.origin) return
    const port = event.ports[0]
    const { name, lastRev } = event.data
    let gotMine = false
    let rev = 6
    port.onmessage = ({ data: { id, value } }) => {
      if (id === 1 && value.profileId === name && !gotMine) {
        gotMine = true
      } else if (id === 2 && value.profileId === "shared" && value.rev === rev + 1) {
        rev = value.rev
      } else {
        port.postMessage({ error: "Incorrect reply or revision in " + name })
        return
      }
      if (gotMine && rev === lastRev) port.postMessage({ done: true })
    }
    port.postMessage({ id: 1, op: "get" })
    port.postMessage({ id: 2, op: "changed" })
  })
</script>`

function attach(profiles, name, lastRev) {
  const frame = document.createElement("iframe")
  const { port1: port, port2 } = new MessageChannel()
  const { promise, resolve, reject } = Promise.withResolvers()
  let sub
  port.onmessage = ({ data }) => {
    const reply = value => port.postMessage({ id: data.id, value })
    if (data.op === "get") {
      profiles.get({ profileId: name }).then(reply, reject)
    } else if (data.op === "changed") {
      sub = profiles.on.changed({ profileId: "shared" }, reply)
      sub.closed.then(error => { if (error) reject(error) })
    } else if (data.done) resolve()
    else reject(new Error(data.error || "Unexpected panel message"))
  }
  frame.onload = () => frame.contentWindow.postMessage({ name, lastRev }, location.origin, [port2])
  frame.srcdoc = html
  frame.hidden = true
  document.body.append(frame)
  return {
    done: promise,
    close() {
      sub?.unsubscribe()
      port.close()
      frame.remove()
    },
  }
}

export async function exercisePanels(profiles, windowName) {
  const frames = [1, 2, 3].map(i => attach(profiles, windowName + i, windowName === "A" ? 8 : 9))
  try {
    await Promise.all(frames.map(frame => frame.done))
    if (windowName === "B") {
      const state = await profiles.get({ profileId: "shared" })
      if (state.rev !== 9 || state.enabled.length) throw new Error("B lost the last edit")
    }
  } finally {
    for (const frame of frames) frame.close()
  }
}
