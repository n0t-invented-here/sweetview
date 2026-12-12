import { makeBackend } from "./backend.ts"
import { createIpc, implement, RpcError, via, type Caller, type Client } from "./core.ts"
import { Profiles, Shell } from "./contract.ts"
import { connectPipe, portPipe, servePipe } from "./pipe.ts"

function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label)
}

function typeTests(ipc: Client) {
  const p = ipc.use(Profiles)
  // @ts-expect-error incomplete request
  void p.rename({ profileId: "demo" })
  // @ts-expect-error unknown operation
  void p.erase({})
  // @ts-expect-error wrong callback payload
  p.on.changed({ profileId: "demo" }, (rev: number) => console.log(rev))
  // @ts-expect-error missing handlers
  implement(Profiles, {})
}
void typeTests

const key = { profileId: "demo" }
const local = makeBackend().bind({ kind: "web" }, "demo")
const calls = via(local).calls(Profiles)
const ipc = createIpc([calls])
check(ipc.has(Profiles.rename) && !ipc.has(Profiles.scan) && !ipc.has(Shell.pickFile), "capabilities")
let rejected = false
try { createIpc([calls, via(local).only(Profiles.rename)]) } catch { rejected = true }
check(rejected, "duplicate routes")
const invalid = await ipc.use(Profiles).rename({ ...key, title: " ", ifRev: 7 }).catch(e => e)
check(invalid instanceof RpcError && invalid.code === "INVALID_INPUT", "input validation")
const closed = await ipc.use(Profiles).on.changed(key, () => {}).closed
check(closed?.code === "UNSUPPORTED", "missing signal")
const denied = await ipc.relay("readOnly", [Profiles.get]).call(
  Profiles.rename.id, {}, { signal: new AbortController().signal },
).catch(e => e)
check(denied instanceof RpcError && denied.code === "FORBIDDEN", "panel allowlist")
let attempts = 0
const lost = createIpc([via({ async call() { attempts++; throw new RpcError("DISCONNECTED", "Lost", "unknown") } })
  .only(Profiles.rename)])
const failed = await lost.use(Profiles).rename({ ...key, title: "Draft", ifRev: 7 }).catch(e => e)
check(failed.outcome === "unknown" && attempts === 1, "no replay")
console.log("PASS route ownership, capabilities, validation, restricted panel and one write attempt")

// Hold a write after dispatch and retire the connection before the answer.
const old = new MessageChannel()
const pending = Promise.withResolvers<unknown>()
const started = Promise.withResolvers<void>()
const detach = servePipe(portPipe(old.port1), {
  ...local, async call() { started.resolve(); return pending.promise },
})
const oldLink = connectPipe(portPipe(old.port2))
const obsolete = createIpc([via(oldLink.adapter).all(Profiles)]).use(Profiles)
const reply = obsolete.rename({ ...key, title: "After", ifRev: 7 }).catch(e => e)
await started.promise
oldLink.close()
detach()
pending.resolve({ ...key, title: "After", rev: 8 })
const err = await reply
check(err.code === "DISCONNECTED" && err.outcome === "unknown", "disconnect after dispatch")
old.port1.close()
old.port2.close()
console.log("PASS pending write rejected with unknown outcome on connection retirement")

type Report = { documents: number, scans: number, readers: Caller[], subscriptions: number }
const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })
const links: (() => void)[] = []
function control(data: object, transfer: Transferable[] = []) {
  return new Promise<Report>((resolve, reject) => {
    worker.onmessage = e => resolve(e.data)
    worker.onerror = reject
    worker.postMessage(data, transfer)
  })
}
async function attach(windowId: string, documentId: string) {
  const { port1, port2 } = new MessageChannel()
  await control({ kind: "attach", viewId: windowId, windowId, documentId, port: port2 }, [port2])
  const link = connectPipe(portPipe(port1))
  const close = () => { link.close(); port1.close() }
  links.push(close)
  return { close, ipc: createIpc([via(link.adapter).all(Profiles)]) }
}
const timeout = setTimeout(() => { throw new Error("Worker check timed out") }, 10_000)
try {
  const a = await attach("A", "one")
  const b = await attach("B", "two")
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const watching = b.ipc.use(Profiles).on.changed(key, p => {
    if (p.rev === 7) first.resolve()
    if (p.rev === 8) second.resolve()
  })
  await first.promise
  await a.ipc.use(Profiles).rename({ ...key, title: "Shared", ifRev: 7 })
  await second.promise
  const label = a.ipc.relay("left", [Profiles.get])
  await label.call(Profiles.get.id, key, { signal: new AbortController().signal })
  const progress = []
  for await (const p of b.ipc.use(Profiles).scan(key)) {
    progress.push(p.pct)
    break
  }
  // A subsequent call is a FIFO barrier after cancel on this pipe.
  await b.ipc.use(Profiles).get(key)
  const state = await control({ kind: "inspect" })
  check(state.scans === 1 && progress.join() === "0", "early break ran server cleanup")
  check(state.readers.some(r => r.kind === "view" && r.windowId === "A" && r.panel === "left"), "caller")
  a.close()
  const again = await attach("A", "three")
  const stale = await control({ kind: "retire", viewId: "A", documentId: "one" })
  check(stale.documents === 2 && (await again.ipc.use(Profiles).get(key)).rev === 8, "late retire")
  again.close()
  await control({ kind: "retire", viewId: "A", documentId: "three" })
  check((await b.ipc.use(Profiles).get(key)).title === "Shared", "B after A")
  watching.unsubscribe()
  await b.ipc.use(Profiles).get(key)
  b.close()
  const last = await control({ kind: "retire", viewId: "B", documentId: "two" })
  check(!last.documents && !last.subscriptions, "cleanup")
  console.log("PASS real Bun Worker, two document ports, caller labels, live edit, stream break, reload and teardown")
} finally {
  clearTimeout(timeout)
  for (const close of links) close()
  worker.terminate()
}
