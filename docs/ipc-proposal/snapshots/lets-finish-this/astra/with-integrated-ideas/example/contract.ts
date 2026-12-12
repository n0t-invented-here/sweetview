import { call, service, signal, stream } from "./core.ts"

export type Key = { profileId: string }
export type Profile = Key & { title: string, rev: number }
export type Edit = Key & { title: string, ifRev: number }
export type Progress = { pct: number }

const edit = {
  parse(v: unknown): Edit {
    const x = v as Partial<Edit> | null
    if (!x || typeof x.profileId !== "string" || !x.profileId ||
        typeof x.title !== "string" || !x.title.trim() ||
        typeof x.ifRev !== "number" || !Number.isSafeInteger(x.ifRev) || x.ifRev < 0) {
      throw new Error("Invalid edit")
    }
    return { profileId: x.profileId, title: x.title, ifRev: x.ifRev }
  },
}

export const Profiles = service("profiles", {
  get: call<Key, Profile>(),
  rename: call<Edit, Profile>({ input: edit }),
  changed: signal<Key, Profile>(),
  scan: stream<Key, Progress>(),
})

export const Shell = service("shell", {
  pickFile: call<{}, { handle: string } | null>(),
})
