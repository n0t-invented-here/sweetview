# SweetIPC · Consumer contract

**[Read the specification](SPECIFICATION.md) · [Open the TypeScript API](api.d.ts)**

This directory contains a standalone v1 draft for people writing applications and for independent library authors. The shared contract consists of the numbered behavioral rules and TypeScript declarations. No prototype is required to interpret it.

| I need to know… | Where to look |
| --- | --- |
| What TypeScript code a consumer can write | [Public declarations](api.d.ts) |
| What every conforming provider must do for the facilities it offers | [Shared guarantees](SPECIFICATION.md) |
| How to name and operate optional desktop features | [Shell declarations](shell.d.ts) and [desktop guarantees](SHELL.md) |
| Which calls TypeScript must accept and reject | [Compile-only examples](contract-checks.ts) |

### One service across deployments

This example uses the declarations as its import target. A running app imports its chosen implementation.

```ts
import { call, defineService, signal, stream, type IpcClient } from "./api.js"

type Profile = { id: string; rev: number; enabled: string[] }
type Key = { id: string }

const Profiles = defineService("profiles", {
  get: call<Key, Profile>(),
  changed: signal<Key, Profile>(),
  scan: stream<Key, { percent: number }>(),
})

// This service promises a current profile first on every changed subscription.
export async function showProfile(ipc: IpcClient, key: Key, render: (p: Profile) => void) {
  await ipc.ready
  const profiles = ipc.use(Profiles)
  if (ipc.has(Profiles.changed)) {
    const sub = profiles.on.changed(key, render)
    await sub.ready
    return sub
  }
  if (ipc.has(Profiles.get)) {
    render(await profiles.get(key))
    return
  }
  throw new Error("This deployment cannot display profiles")
}
```

A JSON-only deployment reads once. An SSE-only viewer receives the initial snapshot through the signal. A desktop window can use the same signal. The returned handle belongs to the caller, who releases it on unmount. Registration may finish before the first render.

### Acceptance cases for independent providers

These are observable examples of the numbered rules. They add no requirements and report no runtime test results.

| Exercise | Expected observation | Rules |
| --- | --- | --- |
| Reverse explicitly assigned HTTP, socket and SSE routes, then assign one write twice | Same destination in either order. The duplicate fails before connecting. | R2–R4 |
| Send `{ timeoutMs: 1, signal: "tag" }` as data with a separate 5-second timeout | Handler receives both original properties. | A3 |
| Subscribe to a quiet event, then trigger it over another transport after `ready` | Readiness resolves without a first event. The targeted event reaches exactly that client. | S2, I1, I4 |
| Stage an initial value and subsequently refuse registration | Zero callbacks. Readiness rejects and closure carries the same failure. | S3–S4 |
| Unsubscribe during topic validation, then finish validation | No active listener. Any late disposer runs once. | S5, E5 |
| Lose a subscription control POST with a healthy event channel, then restore connectivity | Retry or explicit failure. No permanently pending listener waiting for the channel to break. | S6, P4 |
| Drop a connection mid-write and mid-stream, then reconnect and subscribe inside the open callback | No repeated write or stream. One registration per active listener, including the new one. | E6, S6, T3 |
| Finish a state read after a newer change occurred | Current state converges without waiting for another change. | S7–S8 |
| Iterate a schema-validated stream once with slow consumption alongside a second stream | One producer per invocation. Both eligible readers progress after pressure clears. | T1, T4 |
| Cut an NDJSON response after one valid item | The iteration reports a disconnection. | T2 |
| Close an old SSE connection after its replacement has registered | New subscriptions continue receiving events. | I2 |
| Relay an allowlisted signal and stream alongside a wildcard call transport | The child retains both kinds and can use them. | I5 |
| Open two windows with three panels each. Navigate one, then close it while context setup is pending. | No ghost client. The other window and its three panels continue working. | I2, I7, D1 |
| Close during startup, then attempt a write and emit on a former GET-only listener | No reopening, outgoing write or callback. | R9, S4 |

### Checking the declarations

With TypeScript 5.4 or later available, run `tsc -p .` in this directory. [The local configuration](tsconfig.json) emits nothing and imports no implementation. A newly accepted negative example fails the check through an unused `@ts-expect-error` directive. Runtime behavior requires independent tests against a provider.

### Scope of this draft

The consumer contract defines behavior across transports. It leaves the byte-level interoperability protocol, npm package layout, host code and deployment choices outside its scope. The [earlier sizing note](spec-thoughts-etc.md) is background only.
