// One real Bun Worker. The test supplies one transferred port per simulated document.
// Only the host control path supplies the window, view and document identity.
import { makeBackend } from "./backend.ts"
import { portPipe, servePipe } from "./pipe.ts"

const app = makeBackend()
const views = new Map<string, { documentId: string, close(): void }>()
self.onmessage = ({ data }) => {
  const { viewId, documentId } = data
  const old = views.get(viewId)
  if (data.kind === "attach") {
    old?.close()
    const endpoint = app.bind({ kind: "view", windowId: data.windowId, viewId, documentId }, "local")
    const detach = servePipe(portPipe(data.port), endpoint)
    views.set(viewId, { documentId, close() { detach(); data.port.close() } })
  } else if (data.kind === "retire" && old && old.documentId === documentId) {
    old.close()
    views.delete(viewId)
  }
  self.postMessage({
    documents: views.size, scans: app.stoppedScans,
    readers: app.observed, subscriptions: app.subscribers("demo"),
  })
}
