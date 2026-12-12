// Not run: type-checked. Every `@ts-expect-error` line is a mistake the contract catches at
// compile time; if one of them stopped being an error, the type check of this file would fail.
//
//   bunx tsc --noEmit --strict --target esnext --module preserve --moduleResolution bundler \
//     --allowImportingTsExtensions --lib esnext,dom --types bun --skipLibCheck \
//     docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/types.ts

import { call, createIpc, defineService, implement, memory, signal, stream } from "./ipc.ts";
import type { Backend } from "./ipc.ts";

type Note = { id: string; title: string; rev: number };

const Notes = defineService("notes", {
  get: call<{ id: string }, Note>(),
  rename: call<{ id: string; title: string }, Note>(),
  ping: call(),
  changed: signal<{ id: string }, Note>(), // keyed
  saved: signal<void, { at: number }>(), // no key
  export: stream<{ id: string }, { pct: number }>(), // one run, for the caller
});

declare const backend: Backend;
const ipc = createIpc({ transport: memory(backend) });
const notes = ipc.use(Notes);

export async function right() {
  const note: Note = await notes.get({ id: "a" });
  await notes.ping();
  await notes.rename({ id: "a", title: "b" }, { timeout: 1_000 });
  const sub = notes.on.changed({ id: "a" }, (n) => n.title.toUpperCase());
  notes.on.saved(({ at }) => at.toFixed());
  for await (const p of notes.export({ id: "a" })) p.pct.toFixed();
  await sub.ready;
  sub.unsubscribe();
  const error = await sub.closed;
  return [note, error?.code, ipc.has(Notes.changed), ipc.has(Notes.export), ipc.has(Notes)];
}

export async function wrong() {
  // @ts-expect-error the input has the wrong type
  await notes.get({ id: 1 });
  // @ts-expect-error the input is required
  await notes.get();
  // @ts-expect-error the result is a Note, not a string
  const title: string = await notes.get({ id: "a" });
  // @ts-expect-error a keyed signal needs its key
  notes.on.changed((n) => n);
  // @ts-expect-error the key has the wrong shape
  notes.on.changed({ noteId: "a" }, () => {});
  // @ts-expect-error the listener gets a Note
  notes.on.changed({ id: "a" }, (n: string) => n);
  // @ts-expect-error a signal without a key takes only the listener
  notes.on.saved({ id: "a" }, () => {});
  // @ts-expect-error a signal is listened to with `on`; it is not a method
  notes.changed({ id: "a" });
  // @ts-expect-error a stream is one run: it cannot be listened to with `on`, so a dropped connection can never restart it
  notes.on.export({ id: "a" }, () => {});
  // @ts-expect-error a stream's item is { pct }
  for await (const p of notes.export({ id: "a" })) p.toFixed();
  // @ts-expect-error a stream is read with `for await`, not awaited
  const done: { pct: number } = await notes.export({ id: "a" });
  return [title, done];
}

// @ts-expect-error `rename`, `ping` and the stream `export` are not implemented
implement(Notes, () => ({ get: ({ id }) => ({ id, title: "", rev: 1 }) }));

// @ts-expect-error `get` returns the wrong type
implement(Notes, () => ({ get: () => "nope", rename: ({ id, title }) => ({ id, title, rev: 1 }), ping() {}, async *export() {} }));

implement(Notes, ({ emit, emitTo }) => ({
  get: ({ id }) => ({ id, title: "", rev: 1 }),
  rename({ id, title }, ctx) {
    const note = { id, title, rev: 2 };
    emit.changed({ id }, note);
    emit.saved({ at: 1 });
    emitTo(ctx.client).saved({ at: 2 });
    // @ts-expect-error a keyed signal is emitted with its key
    emit.changed(note);
    // @ts-expect-error the value has the wrong type
    emit.changed({ id }, { id });
    // @ts-expect-error a signal without a key is emitted with the value alone
    emit.saved({ id }, { at: 1 });
    // @ts-expect-error a stream is not emitted: its values are its generator's
    emit.export({ id }, { pct: 1 });
    return note;
  },
  ping() {},
  changed: { first: ({ id }) => ({ id, title: "current", rev: 1 }) }, // a new listener starts from the current state
  async *export({ id }, ctx) {
    for (let pct = 0; pct <= 100 && !ctx.signal.aborted; pct += 50) yield { pct: pct + id.length * 0 };
  },
}));

// @ts-expect-error a signal is fed by `emit`, not by a generator; a run for one caller is a `stream`
implement(Notes, () => ({ get: ({ id }) => ({ id, title: "", rev: 1 }), rename: ({ id, title }) => ({ id, title, rev: 1 }), ping() {}, async *export() {}, async *changed() {} }));

// A host that has only part of a service says so; pages find out with ipc.has().
implement.partial(Notes, () => ({ get: ({ id }) => ({ id, title: "", rev: 1 }), changed: true }));
