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
  webSocketTransport,
  type AuthenticationProvider,
  type CallOptions,
  type DispatchOptions,
  type IpcClient,
  type ReconnectOptions,
  type ServiceDefinition,
  type ServiceReference,
  type SignalOptions,
  type StandardSchemaV1,
  type SubscriptionDispatchOptions,
  type TargetReference,
  type Unsubscribe,
  type WebMount,
  type WireError,
} from "./api.js";
import {
  Shell,
  acquireSingleInstance,
  singleInstanceEndpoint,
  type FilePick,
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
  revision: number;
}

const KeyStandardSchema: StandardSchemaV1<Key> = {
  "~standard": {
    version: 1,
    vendor: "spec-check",
    validate(value) {
      if (
        typeof value === "object" &&
        value !== null &&
        "id" in value &&
        typeof value.id === "string"
      ) {
        return { value: { id: value.id } };
      }
      return { issues: [{ message: "expected { id: string }" }] };
    },
  },
};

const NoteParseSchema = {
  parse(value: unknown): Note {
    return value as Note;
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

// Verify BoundMember.operation, ServiceDefinition, ServiceReference, TargetReference
const getOperation: string = Notes.get.operation;
const notesDefinition: ServiceDefinition<"notes", { get: ReturnType<typeof call<Key, Note>> }> =
  defineService("notes", { get: call<Key, Note>() });
const notesReference: ServiceReference = Notes;
const notesTarget: TargetReference = Notes.get;
void getOperation;
void notesDefinition;
void notesReference;
void notesTarget;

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
const sampleNote: Note = { id: "n1", title: "Hello", revision: 1 };

const notesImpl = implement(Notes, ({ emit, emitTo }) => ({
  get: ({ id }) => ({ ...sampleNote, id }),
  list: () => [sampleNote],
  configure(input, context) {
    emit.notice({ to: input.signal });
    emit.heartbeat();
    emitTo(context.client.id).changed(sampleKey, sampleNote);
    emitTo((client) => client.window === context.client.window && client.frame === "inspector").heartbeat();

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
  changed(topic, context, sink) {
    // @ts-expect-error wrong sink payload type
    sink.next(topic);
    return current<Note>({
      listen: () => () => {},
      read: async () => ({ ...sampleNote, id: topic.id }),
      sink,
      signal: context.signal,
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

// Verify current() requires { revision: number }
// @ts-expect-error current() requires revision: number on the snapshot type
current<{ id: string; version: number }>({
  listen: () => () => {},
  read: async () => ({ id: "n1", version: 1 }),
  sink: { next() {}, end() {}, fail() {} },
  signal: new AbortController().signal,
});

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
  context: async ({ authentication }) => ({ token: authentication.authorization ?? "" }),
  fileUrlProvider: (filePath) => `app-file://local/${filePath}`,
  revokeFileUrl: () => {},
});

// Backend-level strictly positional emit / emitTo
backend.emit(Notes.changed, sampleKey, sampleNote);
backend.emit(Notes.notice, { to: "alice" });
backend.emit(Notes.heartbeat);
backend.emit(Jobs.done, { id: "123" }, undefined);
backend.emitTo("c1", Jobs.done, { id: "123" }, undefined);
backend.emitTo((client) => client.frame === "panel", Notes.changed, sampleKey, sampleNote);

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

// Portable WebMount (HTTP JSON-only, HTTP+NDJSON, HTTP+SSE, WebSocket, etc.)
const httpOnlyMount: WebMount = backend.web({
  http: true,
  streams: false,
  sse: false,
  webSocket: false,
});
const fullMount: WebMount = backend.web({
  http: true,
  streams: true,
  sse: true,
  webSocket: true,
  only: [Notes],
});
// @ts-expect-error only allowlist must reject non-TargetReference values
backend.web({ only: [42] });
void httpOnlyMount;
void fullMount;
void partialImpl;

// ============================================================================
// 3. Explicit Ownership Routing & Type-Safety Regression Checks
// ============================================================================

const authenticationProvider: AuthenticationProvider = async () => ({
  authorization: "Bearer token",
});
const reconnectOptions: ReconnectOptions = { initialMs: 250, maxMs: 5000 };

const httpJsonOnly = httpTransport({ baseUrl: "/ipc", authentication: authenticationProvider });
const httpJsonWithId = httpTransport({ baseUrl: "/ipc", clientId: "logical-1" });
const httpWithStreams = httpTransport({ baseUrl: "/ipc", streams: true });
const webSocket = webSocketTransport("wss://example.invalid/ipc/websocket", {
  authentication: authenticationProvider,
  reconnect: reconnectOptions,
});
const sse = sseTransport({ baseUrl: "/ipc", reconnect: reconnectOptions });
const sseGetOnly = sseTransport({ baseUrl: "/ipc", multiplex: false });
const [pipeA, pipeB] = createMemoryPipePair();
const pipeT = pipeTransport(pipeA, { label: "custom" });
const memoryT = memoryTransport(backend, { signals: false, window: "main" });
void pipeB;
void httpJsonWithId;

const legacy = customRoutes("legacy-rest", [
  onCall(Notes.get, async ({ id }, options: DispatchOptions) => {
    void options.clientId;
    void options.frame;
    void options.frameDocumentId;
    return { ...sampleNote, id };
  }),
  onStream(Notes.scan, async function* ({ id }) {
    yield id.length;
  }),
  onSignal(Notes.notice, (_topic, listener, options: SubscriptionDispatchOptions) => {
    void options.clientId;
    void options.frameDocumentId;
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
// @ts-expect-error single member must be rejected by via().signals() (expects ServiceReference)
via(sse).signals(Notes.changed);

const client: IpcClient = createIpc({
  authentication: authenticationProvider,
  reconnect: reconnectOptions,
  transports: [
    legacy,
    via(httpJsonOnly).only(Notes.configure, Notes.refresh, Notes.pingVoidValidated, Notes.checked),
    via(httpWithStreams).only(Notes.feed),
    via(sse).only(Notes.changed, Notes.heartbeat),
    via(webSocket).fallback(),
  ],
});

void sseGetOnly;
void pipeT;
void memoryT;

// ============================================================================
// 4. Frontend Consumption, Positional Rules, Capabilities & Shell Profile
// ============================================================================

export async function consume(ipc: IpcClient = client) {
  await ipc.ready;

  // Capabilities snapshot
  const canCall: boolean = ipc.capabilities.calls;
  const canSignal: boolean = ipc.capabilities.signals;
  const canStream: boolean = ipc.capabilities.streams;
  const transportLabels: readonly string[] = ipc.capabilities.transports;
  void canCall;
  void canSignal;
  void canStream;
  void transportLabels;

  // Positive capability checks
  const hasNotes: boolean = ipc.has(Notes);
  const hasGet: boolean = ipc.has(Notes.get);
  const hasShell: boolean = ipc.has(Shell.thisWindow);

  // Regression checks: ipc.has() MUST reject primitives and arbitrary objects!
  // @ts-expect-error number is not a valid TargetReference
  ipc.has(42);
  // @ts-expect-error string is not a valid TargetReference
  ipc.has("typo");
  // @ts-expect-error plain object is not a valid TargetReference
  ipc.has({});
  // @ts-expect-error fake object missing $members is not a ServiceReference
  ipc.has({ $service: "notes" });

  const notes = ipc.use(Notes);

  // Strict positional calls: arg 0 = payload, arg 1 = CallOptions
  const callOptions: CallOptions = { timeoutMs: 10_000 };
  await notes.configure({ timeoutMs: 5000, signal: "SIGTERM" });
  await notes.configure({ timeoutMs: 5000, signal: "SIGTERM" }, callOptions);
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
  // @ts-expect-error CallOptions must NEVER be passed as arg 0 of a void-input call
  await notes.refresh({ timeoutMs: 5000 });
  // @ts-expect-error CallOptions must NEVER be passed as arg 0 of a call<void, Note[]>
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
  const signalOptions: SignalOptions = { onError: () => {} };
  const sub: Unsubscribe = notes.on.changed(
    sampleKey,
    (note) => note.revision.toFixed(),
    signalOptions,
  );
  await sub.ready;
  const subNotice = notes.on.notice((payload) => payload.to.toUpperCase());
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
  notes.on.changed(sampleKey, (value: string) => value);
  // @ts-expect-error stream is not exposed under .on
  notes.on.scan(sampleKey, () => {});

  // Streams
  for await (const item of notes.scan(sampleKey, { timeoutMs: 5000 })) item.toFixed();
  for await (const item of notes.ticks(undefined, { timeoutMs: 5000 })) item.toFixed();
  for await (const item of notes.feed(undefined, { timeoutMs: 5000 })) item.title.trim();

  // @ts-expect-error CallOptions cannot be arg 0 of a void-input stream
  notes.ticks({ timeoutMs: 5000 });
  // @ts-expect-error CallOptions cannot be arg 0 of a void-input stream
  notes.feed({ timeoutMs: 5000 });
  // @ts-expect-error stream returns AsyncIterable, not Promise
  const badStream: Promise<number> = notes.scan(sampleKey);

  // Relay allowlist type check
  const [childPipe] = createMemoryPipePair();
  ipc.relayPipe(childPipe, { name: "panel", only: [Notes.get, SignalsOnly] });
  // @ts-expect-error relayPipe only must reject arbitrary strings
  ipc.relayPipe(childPipe, { name: "bad", only: ["notes.get"] });

  // Optional desktop Shell profile
  if (hasShell) {
    const shell = ipc.use(Shell);
    const info: WindowInfo = await shell.thisWindow();
    await shell.focusWindow({ id: info.id });
    await shell.setCloseGuard({ message: null });
    const picked = await shell.pickFiles({ multiple: true });
    const firstPick: FilePick | undefined = picked.files[0];
    void firstPick?.mimeType;
    const launches = await shell.takeLaunches();
    void launches;
  }

  // Single-instance helper
  const endpoint: string = singleInstanceEndpoint("com.example.app");
  const handle = await acquireSingleInstance({
    appId: "com.example.app",
    argv: [],
    cwd: "/",
    onSecondLaunch: (launch) => void launch.argv,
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
