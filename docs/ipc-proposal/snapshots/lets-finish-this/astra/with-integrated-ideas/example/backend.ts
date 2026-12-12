import { implement, router, RpcError, type Caller } from "./core.ts"
import { Profiles, type Profile } from "./contract.ts"

export function makeBackend() {
  const data = new Map<string, Profile>()
  const topics = new Map<string, Set<(value: Profile) => void>>()
  const observed: Caller[] = []
  let stoppedScans = 0

  function read(profileId: string): Profile {
    return data.get(profileId) ?? { profileId, title: "Default", rev: 7 }
  }
  function change(profileId: string, title: string, ifRev: number) {
    if (read(profileId).rev !== ifRev) throw new RpcError("CONFLICT", "Profile changed", "rejected")
    const value = { profileId, title, rev: ifRev + 1 }
    data.set(profileId, value)
    for (const send of topics.get(profileId) ?? []) send(value)
    return value
  }

  const profiles = implement(Profiles, {
    get({ profileId }, ctx) {
      observed.push(ctx.caller)
      return read(profileId)
    },
    rename({ profileId, title, ifRev }) {
      return change(profileId, title, ifRev)
    },
    changed({ profileId }, _ctx, out) {
      // Subscribe and send current state without an intervening await.
      const listeners = topics.get(profileId) ?? new Set()
      topics.set(profileId, listeners)
      listeners.add(out.next)
      out.next(read(profileId))
      return () => {
        listeners.delete(out.next)
        if (!listeners.size) topics.delete(profileId)
      }
    },
    async *scan(_key, ctx) {
      try {
        for (const pct of [0, 50, 100]) {
          ctx.signal.throwIfAborted()
          yield { pct }
        }
      } finally { stoppedScans++ }
    },
  })

  return {
    bind: router(profiles), change, observed,
    subscribers: (id: string) => topics.get(id)?.size ?? 0,
    get stoppedScans() { return stoppedScans },
  }
}
