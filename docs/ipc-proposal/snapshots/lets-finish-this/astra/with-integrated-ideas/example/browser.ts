import { createIpc, via, RpcError, type Client, type Subscription } from "./core.ts"
import { Profiles, Shell, type Profile } from "./contract.ts"
import { xhr, sse, socket, ndjson } from "./web.ts"
import { windows, child } from "./windows.ts"

function check(value: unknown, label: string): asserts value {
  if (!value) throw new Error(label)
}

// This is the whole feature. It never sees the deployment or transport.
async function editProfile(ipc: Client, profileId: string) {
  const profiles = ipc.use(Profiles)
  const key = { profileId }
  const first = Promise.withResolvers<Profile>()
  const updated = Promise.withResolvers<Profile>()
  let sub: Subscription | undefined
  try {
    if (ipc.has(Profiles.changed)) {
      sub = profiles.on.changed(key, value => {
        if (value.rev === 7) first.resolve(value)
        else updated.resolve(value)
      })
    }
    const failure = sub?.closed.then(e => { throw e ?? new Error("Signal ended early") })
    const current = failure ? await Promise.race([first.promise, failure]) : await profiles.get(key)
    check(current.profileId === profileId && current.rev === 7, "initial snapshot")
    if (sub && ipc.has(Profiles.get)) check((await profiles.get(key)).rev === 7, "read")
    if (ipc.has(Profiles.rename)) {
      const edit = { profileId, title: "Sky", ifRev: current.rev }
      check((await profiles.rename(edit)).rev === 8, "save")
      const stale = await profiles.rename(edit).catch(e => e)
      check(stale instanceof RpcError && stale.code === "CONFLICT", "error mapping")
    }
    const after = failure ? await Promise.race([updated.promise, failure]) : await profiles.get(key)
    check(after.rev === 8 && after.title === "Sky", "post-edit state")
    if (ipc.has(Profiles.scan)) {
      const values = []
      for await (const item of profiles.scan(key)) values.push(item.pct)
      check(values.join() === "0,50,100", "ordered scan")
    }
    check(!ipc.has(Shell.pickFile), "phantom file picker")
    const picker = await ipc.use(Shell).pickFile({}).catch(e => e)
    check(picker instanceof RpcError && picker.code === "UNSUPPORTED" && picker.outcome === "not-sent", "picker")
  } finally { sub?.unsubscribe() }
}

async function matrix() {
  const http = via(xhr("rpc"))
  const events = via(sse("events"))
  const scan = via(ndjson("lines"))
  const calls = http.calls(Profiles)
  const changes = events.signals(Profiles)
  const completed: string[] = []
  async function run(name: string, ipc: Client) {
    await editProfile(ipc, name)
    completed.push(name)
  }
  await run("XHR", createIpc([calls]))
  await run("SSE", createIpc([changes]))
  await run("XHR+SSE", createIpc([calls, changes]))
  await run("XHR+NDJSON", createIpc([calls, scan.streams(Profiles)]))

  const link = await socket("live")
  try {
    const ws = via(link.adapter)
    await run("WS", createIpc([ws.all(Profiles)]))
    await run("XHR+WS", createIpc([calls, ws.only(Profiles.changed, Profiles.scan)]))
    await run("SSE+WS", createIpc([changes, ws.only(Profiles.get, Profiles.rename, Profiles.scan)]))
    await run("mixed", createIpc([
      http.only(Profiles.get), ws.only(Profiles.rename, Profiles.scan), changes,
    ]))
  } finally { link.close() }
  return completed
}

const params = new URL(location.href).searchParams
if (params.has("child")) child()
else {
  const windowName = params.get("window")
  const outcome = await (windowName ? windows(windowName) : matrix())
    .then(passed => ({ passed }), error => ({ error: error?.stack ?? String(error) }))
  document.querySelector("pre")!.textContent = JSON.stringify(outcome, null, 2)
  // Harness reporting is independent of the service under test.
  await fetch("report", { method: "POST", body: JSON.stringify(outcome) })
}
