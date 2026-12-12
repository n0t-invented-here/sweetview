// The demo app that every runner drives: one contract, one backend, one frontend function.
// Nothing here knows about Bun, a browser or a webview, so the same file runs in all three.
//
// The app is a mod manager's profile editor: a profile has a revision and a list of enabled
// mods, several windows can follow the same profile, and a write must not clobber a newer one.

import { IpcError, call, createBackend, defineService, implement, isIpcError, signal, stream } from "./ipc.ts";
import type { Backend, BackendOptions, Check, Client, Implementation, Ipc } from "./ipc.ts";

// ─────────────────────────── the contract: shared by page and backend ───────────────────────────

export type Profile = { profileId: string; rev: number; enabled: string[] };
type Key = { profileId: string };
type Edit = { profileId: string; modId: string; enabled: boolean; ifRev: number };

// Types are the contract. A runtime check is optional, per member, and is any Standard Schema:
// a Zod, Valibot or ArkType schema goes in this slot unchanged. This one is written by hand.
const EditCheck: Check = {
  "~standard": {
    validate(value) {
      const e = value as Partial<Edit> | null;
      const ok = typeof e?.profileId === "string" && typeof e.modId === "string" && typeof e.enabled === "boolean" && Number.isSafeInteger(e.ifRev);
      return ok ? { value } : { issues: [{ message: "ifRev must be a whole number" }] };
    },
  },
};

export const Profiles = defineService("profiles", {
  /** The current committed profile. */
  get: call<Key, Profile>(),
  /** Writes only if `ifRev` is still the current revision. Otherwise: CONFLICT, and nothing changed. */
  setEnabled: call<Edit, Profile>({ input: EditCheck }),
  /** The current profile first, then every newer one. */
  changed: signal<Key, Profile>(),
  /** How the backend sees the caller. */
  whoami: call<void, Client>(),
  /** What the backend's `context()` hook made of the caller. */
  user: call<void, string>(),
  /** Answered with `nudged`, sent to the page that called and to nobody else. */
  nudge: call(),
  nudged: signal<void, { for: string }>(),
  /** One run from 0 to 100, for the caller only. Leaving the loop stops the run. */
  progress: stream<{ steps: number }, { pct: number }>(),
  /** How many of the caller's `progress` runs were stopped early. */
  stoppedRuns: call<void, number>(),
  /** Numbers, as fast as the backend can make them: to see that a slow reader holds the backend back. */
  flood: stream<{ items: number }, number>(),
  /** How many numbers the caller's last `flood` has produced so far. */
  flooded: call<void, number>(),
  /** A URL for bytes that are too big to be a message. */
  bigFile: call<void, { url: string; size: number }>(),
});

/** Test plumbing for the proofs that run in a real page: the page tells the runner what happened. Not part of the design. */
export const Harness = defineService("harness", {
  tell: call<{ kind: string; payload: unknown }, unknown>(),
});

/** Desktop-only extras. A web deployment simply does not serve it. */
export const Shell = defineService("shell", {
  windows: call<void, string[]>(),
  pickFile: call<{ title?: string }, string | null>(),
  launched: signal<void, { argv: string[]; cwd: string }>(),
});

// ─────────────────────────── the backend: written once, mounted anywhere ───────────────────────────

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function makeApp(o: BackendOptions & { bigFile?: { path: string; size: number }; more?: Implementation[] } = {}) {
  const profiles = new Map<string, Profile>();
  const stopped = new Map<string, number>();
  const flooded = new Map<string, number>();
  let announce: (p: Profile) => void = () => {};

  const read = (profileId: string): Profile => {
    let p = profiles.get(profileId);
    if (!p) profiles.set(profileId, (p = { profileId, rev: 1, enabled: [] }));
    return p;
  };
  /** The one place a profile changes. An old REST route can write through it and every follower still hears. */
  function setEnabled(edit: Edit): Profile {
    const current = read(edit.profileId);
    if (edit.ifRev !== current.rev) throw new IpcError("CONFLICT", "the profile changed", { rev: current.rev });
    const enabled = edit.enabled ? [...new Set([...current.enabled, edit.modId])] : current.enabled.filter((m) => m !== edit.modId);
    const next: Profile = { profileId: edit.profileId, rev: current.rev + 1, enabled };
    profiles.set(edit.profileId, next);
    announce(next);
    return next;
  }
  const who = (c: Client) => `${c.id}/${c.frame ?? ""}`;

  const backend: Backend = createBackend(
    [
      implement(Profiles, ({ emit, emitTo }) => {
        announce = (p) => emit.changed({ profileId: p.profileId }, p); // everyone following that profile, on any transport
        return {
          get: ({ profileId }) => read(profileId),
          setEnabled,
          changed: { first: ({ profileId }) => read(profileId) }, // a new follower starts from the current state
          whoami: (_, ctx) => ctx.client,
          user: (_, ctx) => String(ctx.user ?? "nobody"),
          nudge: (_, ctx) => emitTo(ctx.client).nudged({ for: ctx.client.id }),
          async *progress({ steps }, ctx) {
            let finished = false;
            try {
              for (let i = 0; i <= steps; i++) {
                await sleep(2);
                if (ctx.signal.aborted) return;
                yield { pct: Math.round((100 * i) / steps) };
              }
              finished = true;
            } finally {
              if (!finished) stopped.set(who(ctx.client), (stopped.get(who(ctx.client)) ?? 0) + 1);
            }
          },
          stoppedRuns: (_, ctx) => stopped.get(who(ctx.client)) ?? 0,
          async *flood({ items }, ctx) {
            for (let i = 1; i <= items && !ctx.signal.aborted; i++) {
              flooded.set(who(ctx.client), i);
              yield i;
            }
          },
          flooded: (_, ctx) => flooded.get(who(ctx.client)) ?? 0,
          bigFile(_, ctx) {
            if (!o.bigFile) throw new IpcError("UNSUPPORTED", "this host has no big file");
            return { url: ctx.fileUrl(o.bigFile.path, { type: "application/octet-stream" }), size: o.bigFile.size };
          },
        };
      }),
      // A shell serves what the host has. No file picker here, so pages see has(Shell.pickFile) === false.
      implement.partial(Shell, () => ({
        windows: () => [...new Set(backend.clients.flatMap((c) => (c.window ? [c.window] : [])))].sort(),
        launched: true,
      })),
      ...(o.more ?? []),
    ],
    o,
  );
  return { backend, read, setEnabled };
}

// ─────────────────────────── the frontend: never names a transport ───────────────────────────

export type Row = Awaited<ReturnType<typeof frontend>>;

/**
 * One feature, written once. It runs unchanged over plain HTTP, SSE, a WebSocket, a desktop
 * window's bridge and an iframe relayed through its parent, and reports what it could do.
 */
export async function frontend(ipc: Ipc, o: { profileId: string; anotherWindowEdits(): Promise<unknown>; origin?: string }) {
  await ipc.ready;
  const profiles = ipc.use(Profiles);
  const shell = ipc.use(Shell);
  const key = { profileId: o.profileId };
  const code = (e: unknown) => (isIpcError(e) ? e.code : `not an IpcError: ${String(e)}`);

  // Follow the profile where this deployment has signals; read it where it does not.
  const followed: number[] = [];
  const otherKey: number[] = [];
  let nudges = 0;
  const live = ipc.has(Profiles.changed);
  const subs = [
    profiles.on.changed(key, (p) => followed.push(p.rev)),
    profiles.on.changed({ profileId: `${o.profileId}-untouched` }, (p) => otherKey.push(p.rev)), // must hear only its own first value
    profiles.on.nudged(() => nudges++),
  ];
  if (live) await Promise.all(subs.map((s) => s.ready));
  else followed.push((await profiles.get(key)).rev);

  const me = ipc.has(Profiles.whoami) ? await profiles.whoami() : ipc.client;

  let write = "-";
  let stale = "-";
  let invalid = "-";
  if (ipc.has(Profiles.setEnabled)) {
    write = `rev ${(await profiles.setEnabled({ ...key, modId: "skyui", enabled: true, ifRev: 1 })).rev}`;
    stale = await profiles.setEnabled({ ...key, modId: "old", enabled: true, ifRev: 1 }).then(() => "accepted", code);
    invalid = await profiles.setEnabled({ ...key, modId: "half", enabled: true, ifRev: 2.5 }).then(() => "accepted", code);
  }
  await o.anotherWindowEdits();
  if (ipc.has(Profiles.nudge)) await profiles.nudge();

  // A stream is one run: it ends when the backend ends it, and leaving the loop stops the backend's side.
  const pcts: number[] = [];
  let stopsEarly: boolean | "-" = "-";
  if (ipc.has(Profiles.progress)) {
    for await (const p of profiles.progress({ steps: 2 })) pcts.push(p.pct);
    if (ipc.has(Profiles.stoppedRuns)) {
      const before = await profiles.stoppedRuns();
      for await (const p of profiles.progress({ steps: 100_000 })) if (p.pct >= 0) break;
      stopsEarly = false;
      for (let i = 0; i < 200 && !stopsEarly; i++) {
        await sleep(10);
        stopsEarly = (await profiles.stoppedRuns()) > before;
      }
    }
  }

  // Without signals this is the whole "live update" story: ask again when you want to know.
  const expected = live ? (ipc.has(Profiles.setEnabled) ? 3 : 2) : 0;
  for (let i = 0; i < 300 && (followed.length < expected || (live && ipc.has(Profiles.nudge) && !nudges)); i++) await sleep(10);
  if (!live) followed.push((await profiles.get(key)).rev);

  let range = "-";
  if (ipc.has(Profiles.bigFile)) {
    const { url, size } = await profiles.bigFile();
    const res = await fetch(new URL(url, o.origin ?? location.href), { headers: { range: "bytes=2-11" } });
    const bytes = new Uint8Array(await res.arrayBuffer());
    range = `${res.status}, ${bytes.length} of ${size} bytes, first is ${bytes[0]}`;
  }

  const windows = ipc.has(Shell.windows) ? (await shell.windows()).join(",") : "-";
  const pickFile = await shell.pickFile({}).then(() => "ok", code);
  for (const s of subs) s.unsubscribe();

  return {
    transport: ipc.caps.transport,
    "call/stream/signal": [ipc.caps.calls, ipc.caps.streams, ipc.caps.signals].map((yes) => (yes ? "yes" : "no")).join("/"),
    followed: followed.join(","),
    "other key": otherKey.join(",") || "-",
    write,
    stale,
    invalid,
    "nudged (me only)": nudges,
    progress: pcts.join(",") || "-",
    "stops early": stopsEarly,
    "seen as": me ? [me.transport, me.window, me.frame].filter(Boolean).join(":") : "-",
    windows,
    pickFile,
    range,
  };
}

/** What "another window" does during every run: one edit of the same profile, at whatever revision it finds. */
export async function editFromAnotherWindow(other: Ipc, profileId: string) {
  const profiles = other.use(Profiles);
  const current = await profiles.get({ profileId });
  return profiles.setEnabled({ profileId, modId: "from-another-window", enabled: true, ifRev: current.rev });
}
