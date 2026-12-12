// SweetIPC 1.0 — Compile-Time Contract Verification
// Typechecks api.d.ts and shell.d.ts independently (strict + exactOptionalPropertyTypes + noUncheckedIndexedAccess).
// Run: tsc -p tsconfig.json

import {
  IpcError,
  call,
  createBackend,
  createIpc,
  createMemoryPipePair,
  current,
  customRoutes,
  defineService,
  httpTransport,
  implement,
  isIpcError,
  makeUnsubscribe,
  memoryTransport,
  onCall,
  onSignal,
  onStream,
  pipeTransport,
  signal,
  sseTransport,
  stream,
  via,
  wsTransport,
  type IpcClient,
  type StandardSchemaV1,
  type Unsubscribe,
  type WebMount,
  type WireError,
} from "./api.js";
import {
  Shell,
  acquireSingleInstance,
  singleInstanceEndpoint,
  type WindowInfo,
} from "./shell.js";

// ============================================================================
// 1. Service Contracts & Optional Schemas (Pure TS, { parse }, Standard Schema)
// ============================================================================

interface Key {
  id: string;
}
interface Note extends Key {
  title: string;
  rev: number;
}

const KeyStandardSchema: StandardSchemaV1<Key> = {
  "~standard": {
    version: 1,
    vendor: "spec-check",
    validate(v) {
      if (typeof v === "object" && v !== null && "id" in v && typeof v.id === "string") {
        return { value: { id: v.id } };
      }
      return { issues: [{ message: "expected { id: string }" }] };
    },
  },
};

const NoteParseSchema = {
  parse(v: unknown): Note {
    return v as Note;
  },
};

const Notes = defineService("notes", {
  get: call<Key, Note>(),
  list: call<void, Note[]>(),
  configure: call<{ timeoutMs: number; signal: string }>(),
  refresh: call(),
  pingVoidValidated: call(undefined, NoteParseSchema),
  checked: call(KeyStandardSchema, NoteParseSchema),

  changed: signal<Key, Note>(),
  notice: signal<{ to: string }>(),
  heartbeat: signal(),

  scan: stream<Key, number>(),
  ticks: stream<void, number>(),
  feed: stream(undefined, NoteParseSchema),
});

// Degenerate shapes: calls-only service, signals-only service, and keyed void-payload signal
const CallsOnly = defineService("callsOnly", { ping: call<void, string>() });
const SignalsOnly = defineService("signalsOnly", { tick: signal<number>() });
const Jobs = defineService("jobs", { done: signal<{ id: string }, void>() });
const callsOnlyImpl = implement(CallsOnly, () => ({ ping: () => "pong" }));
const signalsOnlyImpl = implement(SignalsOnly, ({ emit }) => {
  emit.tick(1);
  return {};
});
const jobsImpl = implement(Jobs, ({ emit, emitTo }) => {
  emit.done({ id: "123" }, undefined);
  emitTo("c1").done({ id: "123" }, undefined);
  // @ts-expect-error keyed void signal must pass explicit undefined payload arg (never 1 arg)
  emit.done({ id: "123" });
  // @ts-expect-error keyed void signal must pass explicit undefined payload arg (never 1 arg)
  emitTo("c1").done({ id: "123" });
  return {};
});
void callsOnlyImpl;
void signalsOnlyImpl;
void jobsImpl;

// ============================================================================
// 2. Backend Authoring & Strict Positional Emits
// ============================================================================

const sampleKey: Key = { id: "n1" };
const sampleNote: Note = { id: "n1", title: "Hello", rev: 1 };

const notesImpl = implement(Notes, ({ emit, emitTo }) => ({
  get: ({ id }) => ({ ...sampleNote, id }),
  list: () => [sampleNote],
  configure(input, ctx) {
    emit.notice({ to: input.signal });
    emit.heartbeat();
    emitTo(ctx.client.id).changed(sampleKey, sampleNote);
    emitTo((c) => c.window === ctx.client.window && c.frame === "inspector").heartbeat();

    // @ts-expect-error streams cannot be emitted
    emit.scan(1);
    // @ts-expect-error keyed signal requires both topic and payload
    emit.changed(sampleNote);
    // @ts-expect-error void signal takes zero arguments
    emit.heartbeat({ extra: true });
    // @ts-expect-error targeting is separate via emitTo(), never a trailing payload arg
    emit.notice({ to: "alice" }, { to: "win-1" });
  },
  refresh() {},
  pingVoidValidated: () => sampleNote,
  checked: ({ id }) => ({ ...sampleNote, id }),
  changed(topic, ctx, out) {
    // @ts-expect-error wrong sink payload type
    out.next(topic);
    return current<Note>({
      listen: () => () => {},
      read: async () => ({ ...sampleNote, id: topic.id }),
      out,
      signal: ctx.signal,
    });
  },
  async *scan({ id }) {
    yield id.length;
  },
  async *ticks() {
    yield 1;
  },
  async *feed() {
    yield sampleNote;
  },
}));

// @ts-expect-error full implement() requires all calls and streams
implement(Notes, () => ({}));

const partialImpl = implement.partial(Notes, () => ({
  get: () => sampleNote,
  changed: true,
}));

// @ts-expect-error wrong call return type
implement.partial(Notes, () => ({ get: () => 123 }));
// @ts-expect-error generators implement streams, not signals
implement.partial(Notes, () => ({ async *changed() { yield sampleNote; } }));
// @ts-expect-error wrong stream item type
implement.partial(Notes, () => ({ async *scan() { yield "not-a-number"; } }));

const backend = createBackend([notesImpl], {
  context: async ({ auth }) => ({ token: auth.authorization ?? "" }),
  fileUrlProvider: (p) => `app-file://local/${p}`,
  revokeFileUrl: () => {},
});

// Backend-level strictly positional emit / emitTo
backend.emit(Notes.changed, sampleKey, sampleNote);
backend.emit(Notes.notice, { to: "alice" });
backend.emit(Notes.heartbeat);
backend.emit(Jobs.done, { id: "123" }, undefined);
backend.emitTo("c1", Jobs.done, { id: "123" }, undefined);
backend.emitTo((c) => c.frame === "panel", Notes.changed, sampleKey, sampleNote);

// @ts-expect-error keyed void signal must pass explicit undefined payload arg on backend.emit
backend.emit(Jobs.done, { id: "123" });
// @ts-expect-error keyed void signal must pass explicit undefined payload arg on backend.emitTo
backend.emitTo("c1", Jobs.done, { id: "123" });
// @ts-expect-error a call member cannot be passed to backend.emit
backend.emit(Notes.get, sampleKey);
// @ts-expect-error wrong payload type on backend.emit
backend.emit(Notes.changed, sampleKey, sampleKey);
// @ts-expect-error missing payload on keyed signal
backend.emit(Notes.changed, sampleKey);
// @ts-expect-error extra trailing target arg on backend.emit
backend.emit(Notes.notice, { to: "alice" }, { to: "win-1" });

// Portable WebMount (HTTP JSON-only, HTTP+NDJSON, HTTP+SSE, WS, etc.)
const httpOnlyMount: WebMount = backend.web({ http: true, streams: false, sse: false, ws: false });
const fullMount: WebMount = backend.web({ http: true, streams: true, sse: true, ws: true, only: [Notes] });
// @ts-expect-error only allowlist must reject non-TargetRef values
backend.web({ only: [42] });
void httpOnlyMount;
void fullMount;
void partialImpl;

// ============================================================================
// 3. Explicit Ownership Routing & Type-Safety Regression Checks
// ============================================================================

const httpJsonOnly = httpTransport({ baseUrl: "/ipc" });
const httpJsonWithId = httpTransport({ baseUrl: "/ipc", clientId: "logical-1" });
const httpWithStreams = httpTransport({ baseUrl: "/ipc", streams: true });
const ws = wsTransport("wss://example.invalid/ipc/ws");
const sse = sseTransport({ baseUrl: "/ipc" });
const sseGetOnly = sseTransport({ baseUrl: "/ipc", multiplex: false });
const [p1, p2] = createMemoryPipePair();
const pipeT = pipeTransport(p1, { label: "custom" });
const memT = memoryTransport(backend, { signals: false, window: "main" });
void p2;
void httpJsonWithId;

const legacy = customRoutes("legacy-rest", [
  onCall(Notes.get, async ({ id }, opts) => {
    void opts.clientId;
    void opts.frame;
    void opts.frameDocId;
    return { ...sampleNote, id };
  }),
  onStream(Notes.scan, async function* ({ id }) {
    yield id.length;
  }),
  onSignal(Notes.notice, (_topic, listener, opts) => {
    void opts.clientId;
    void opts.frameDocId;
    listener({ to: "ok" });
    return makeUnsubscribe(() => {}, Promise.resolve(), new Promise(() => {}));
  }),
]);

// @ts-expect-error onCall handler must return declared output type
onCall(Notes.get, async () => 42);
// @ts-expect-error onCall cannot bind a signal member
onCall(Notes.changed, async () => sampleNote);
// @ts-expect-error onSignal cannot bind a call member
onSignal(Notes.get, () => makeUnsubscribe(() => {}, Promise.resolve(), Promise.resolve(undefined)));
// @ts-expect-error onStream handler must yield declared item type
onStream(Notes.scan, async function* () { yield "bad"; });

// Regression checks for BoundMember<any> collapse bug!
// @ts-expect-error non-member primitives/objects must be rejected by via().only()
via(httpJsonOnly).only("typo", {}, 17);
// @ts-expect-error service refs must be rejected by via().only() (use via().all/calls/signals/streams)
via(httpJsonOnly).only(Notes);
// @ts-expect-error non-service values must be rejected by via().calls()
via(httpJsonOnly).calls("typo");
// @ts-expect-error single member must be rejected by via().signals() (expects ServiceRef)
via(sse).signals(Notes.changed);

const client: IpcClient = createIpc({
  transports: [
    legacy,
    via(httpJsonOnly).only(Notes.configure, Notes.refresh, Notes.pingVoidValidated, Notes.checked),
    via(httpWithStreams).only(Notes.feed),
    via(sse).only(Notes.changed, Notes.heartbeat),
    via(ws).fallback(),
  ],
});

void sseGetOnly;
void pipeT;
void memT;

// ============================================================================
// 4. Frontend Consumption, Positional Rules, Capabilities & Shell Profile
// ============================================================================

export async function consume(ipc: IpcClient = client) {
  await ipc.ready;

  // Positive capability checks
  const hasNotes: boolean = ipc.has(Notes);
  const hasGet: boolean = ipc.has(Notes.get);
  const hasShell: boolean = ipc.has(Shell.thisWindow);

  // Regression checks: ipc.has() MUST reject primitives and arbitrary objects!
  // @ts-expect-error number is not a valid TargetRef
  ipc.has(42);
  // @ts-expect-error string is not a valid TargetRef
  ipc.has("typo");
  // @ts-expect-error plain object is not a valid TargetRef
  ipc.has({});
  // @ts-expect-error fake object missing $members is not a ServiceRef
  ipc.has({ $service: "notes" });

  const notes = ipc.use(Notes);

  // Strict positional calls: arg 0 = payload, arg 1 = CallOpts
  await notes.configure({ timeoutMs: 5000, signal: "SIGTERM" });
  await notes.configure({ timeoutMs: 5000, signal: "SIGTERM" }, { timeoutMs: 10_000 });
  await notes.refresh();
  await notes.refresh(undefined, { timeoutMs: 250 });
  const got: Note = await notes.get(sampleKey);
  const allNotes: Note[] = await notes.list();
  const allNotesTimed: Note[] = await notes.list(undefined, { timeoutMs: 500 });
  const checkedNote: Note = await notes.checked(sampleKey);
  const voidValidated: Note = await notes.pingVoidValidated();
  void allNotes;
  void allNotesTimed;

  // Strict positional negative checks
  // @ts-expect-error CallOpts must NEVER be passed as arg 0 of a void-input call
  await notes.refresh({ timeoutMs: 5000 });
  // @ts-expect-error CallOpts must NEVER be passed as arg 0 of a call<void, Note[]>
  await notes.list({ timeoutMs: 5000 });
  // @ts-expect-error non-void call requires input
  await notes.get();
  // @ts-expect-error wrong input property type
  await notes.get({ id: 123 });
  // @ts-expect-error Standard Schema input type enforced
  await notes.checked("bad");
  // @ts-expect-error signal cannot be invoked as a method
  notes.changed(sampleKey);

  // Signals: callable handle + ready + closed
  const sub: Unsubscribe = notes.on.changed(sampleKey, (n) => n.rev.toFixed());
  await sub.ready;
  const subNotice = notes.on.notice((p) => p.to.toUpperCase());
  const subBeat = notes.on.heartbeat(() => {});
  sub();
  subNotice();
  subBeat();
  const termErr: IpcError | undefined = await sub.closed;
  if (isIpcError(termErr, "FORBIDDEN")) {
    const _code: string = termErr.code;
    void _code;
  }

  // @ts-expect-error keyed signal requires topic before callback
  notes.on.changed(() => {});
  // @ts-expect-error callback parameter must accept Note
  notes.on.changed(sampleKey, (v: string) => v);
  // @ts-expect-error stream is not exposed under .on
  notes.on.scan(sampleKey, () => {});

  // Streams
  for await (const n of notes.scan(sampleKey, { timeoutMs: 5000 })) n.toFixed();
  for await (const n of notes.ticks(undefined, { timeoutMs: 5000 })) n.toFixed();
  for await (const n of notes.feed(undefined, { timeoutMs: 5000 })) n.title.trim();

  // @ts-expect-error CallOpts cannot be arg 0 of a void-input stream
  notes.ticks({ timeoutMs: 5000 });
  // @ts-expect-error CallOpts cannot be arg 0 of a void-input stream
  notes.feed({ timeoutMs: 5000 });
  // @ts-expect-error stream returns AsyncIterable, not Promise
  const badStream: Promise<number> = notes.scan(sampleKey);

  // Relay allowlist type check
  const [cPipe] = createMemoryPipePair();
  ipc.relayPipe(cPipe, { name: "panel", only: [Notes.get, SignalsOnly] });
  // @ts-expect-error relayPipe only must reject arbitrary strings
  ipc.relayPipe(cPipe, { name: "bad", only: ["notes.get"] });

  // Optional desktop Shell profile
  if (hasShell) {
    const shell = ipc.use(Shell);
    const info: WindowInfo = await shell.thisWindow();
    await shell.focusWindow({ id: info.id });
    await shell.setCloseGuard({ message: null });
    const launches = await shell.takeLaunches();
    void launches;
  }

  // Single-instance helper
  const endpoint: string = singleInstanceEndpoint("com.example.app");
  const handle = await acquireSingleInstance({
    appId: "com.example.app",
    argv: [],
    cwd: "/",
    onSecondLaunch: (l) => void l.argv,
  });
  handle.close();

  const err = new IpcError("CONFLICT", "stale", { outcome: "rejected" });
  const wireErr: WireError = err.toJSON();
  // @ts-expect-error WireError.outcome is required on normative wire errors
  const badWireErr: WireError = { code: "CONFLICT", message: "stale" };
  void wireErr;
  void badWireErr;

  return { hasNotes, hasGet, got, checkedNote, voidValidated, termErr, badStream, endpoint };
}
