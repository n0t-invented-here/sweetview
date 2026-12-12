// SweetIPC 1.0 — Core-Only Compile-Time Contract Verification (@mrowr/ipc)
// Typechecked under tsconfig.core.json with lib: ["ES2022"], types: [], and ZERO optional modules.
// Proves @mrowr/ipc depends ONLY on ES2022 + portable AbortSignal (no DOM, Fetch, Bun, or Node types).
// Run: tsc -p tsconfig.core.json

// Minimal portable cancellation ambient stub for pure ES2022 lib verification.
declare global {
  interface AbortSignal {
    readonly aborted: boolean;
    readonly reason: unknown;
    addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
    removeEventListener(type: "abort", listener: () => void): void;
  }
  class AbortController {
    readonly signal: AbortSignal;
    abort(reason?: unknown): void;
  }
}

import {
  IpcError,
  call,
  createBackend,
  createIpc,
  createMemoryPipePair,
  current,
  customRoutes,
  defineService,
  implement,
  isIpcError,
  makeUnsubscribe,
  memoryTransport,
  onCall,
  onSignal,
  onStream,
  pipeTransport,
  signal,
  stream,
  via,
  type AuthenticationProvider,
  type Backend,
  type CallOptions,
  type DiscoveryOptions,
  type DispatchOptions,
  type IpcClient,
  type ReconnectOptions,
  type ServiceDefinition,
  type ServiceReference,
  type SignalOptions,
  type StandardSchemaV1,
  type SubscriptionDispatchOptions,
  type TargetReference,
  type TransportDiscovery,
  type Unsubscribe,
  type WireError,
} from "@mrowr/ipc";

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

const getOperation: string = Notes.get.operation;
const notesDefinition: ServiceDefinition<"notes", { get: ReturnType<typeof call<Key, Note>> }> =
  defineService("notes", { get: call<Key, Note>() });
const notesReference: ServiceReference = Notes;
const notesTarget: TargetReference = Notes.get;
void getOperation;
void notesDefinition;
void notesReference;
void notesTarget;

// Degenerate shapes & keyed void-payload signal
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
  // @ts-expect-error keyed void signal must pass explicit undefined payload arg
  emit.done({ id: "123" });
  // @ts-expect-error keyed void signal must pass explicit undefined payload arg
  emitTo("c1").done({ id: "123" });
  return {};
});
void callsOnlyImpl;
void signalsOnlyImpl;
void jobsImpl;

// ============================================================================
// 2. Core Backend Independence (Zero Web, Resource, or Fetch Request Members)
// ============================================================================

const sampleKey: Key = { id: "n1" };
const sampleNote: Note = { id: "n1", title: "Hello", revision: 1 };

const notesImpl = implement(Notes, ({ emit, emitTo }) => ({
  get: ({ id }) => ({ ...sampleNote, id }),
  list: () => [sampleNote],
  configure(input, context) {
    // Verify HandlerContext does NOT expose Fetch Request or fileUrl()
    // @ts-expect-error HandlerContext does not expose fileUrl() in core
    context.fileUrl("/tmp/file.txt");
    // @ts-expect-error HandlerContext does not expose Fetch Request in core
    void context.request.url;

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
void partialImpl;

// @ts-expect-error wrong call return type
implement.partial(Notes, () => ({ get: () => 123 }));
// @ts-expect-error generators implement streams, not signals
implement.partial(Notes, () => ({ async *changed() { yield sampleNote; } }));
// @ts-expect-error wrong stream item type
implement.partial(Notes, () => ({ async *scan() { yield "not-a-number"; } }));

// Core BackendOptions has no fileUrlProvider, revokeFileUrl, or Fetch Request in context()
const backend: Backend = createBackend([notesImpl], {
  context: async ({ authentication, client }) => ({
    token: authentication.authorization ?? "",
    caller: client.id,
  }),
});

createBackend([notesImpl], {
  // @ts-expect-error BackendOptions.fileUrlProvider was relocated to @mrowr/ipc.resources
  fileUrlProvider: (filePath: string) => filePath,
});

createBackend([notesImpl], {
  // @ts-expect-error BackendOptions.revokeFileUrl was relocated to @mrowr/ipc.resources
  revokeFileUrl: () => {},
});

createBackend([notesImpl], {
  context: async (info) => {
    // @ts-expect-error BackendOptions.context info does not expose Fetch Request in core
    void info.request;
    return {};
  },
});

// Core Backend does not expose web(), fileUrl(), or revokeFileUrl()
// @ts-expect-error Backend.web was relocated to createWebHost() in @mrowr/ipc.web
backend.web();
// @ts-expect-error Backend.fileUrl was relocated to createResources() in @mrowr/ipc.resources
backend.fileUrl("/tmp/a");
// @ts-expect-error Backend.revokeFileUrl was relocated to createResources() in @mrowr/ipc.resources
backend.revokeFileUrl("/ipc/file/t/a");

// Core Backend exposes portable attach() and dispatcher SPI
const [daemonClientPipe, daemonServerPipe] = createMemoryPipePair();
const detachPipe = backend.attach(daemonServerPipe, {
  transport: "named-pipe",
  only: [Notes],
});
detachPipe();

backend.emit(Notes.changed, sampleKey, sampleNote);
backend.emit(Notes.notice, { to: "alice" });
backend.emit(Notes.heartbeat);
backend.emit(Jobs.done, { id: "123" }, undefined);
backend.emitTo("c1", Jobs.done, { id: "123" }, undefined);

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

// ============================================================================
// 3. Core Client: Explicit Transports, TransportDiscovery & Removed Browser APIs
// ============================================================================

const authenticationProvider: AuthenticationProvider = async () => ({
  authorization: "Bearer headless-token",
});
const reconnectOptions: ReconnectOptions = { initialMs: 250, maxMs: 5000 };

const daemonTransport = pipeTransport(daemonClientPipe, {
  label: "named-pipe",
  authentication: authenticationProvider,
  reconnect: reconnectOptions,
});
const memoryOnlyCalls = memoryTransport(backend, { signals: false, streams: false });
const memoryOnlySignals = memoryTransport(backend, { calls: false, streams: false });

const legacy = customRoutes("custom-ipc", [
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

// Negative type checks for customRoutes & via()
// @ts-expect-error onCall handler must return declared output type
onCall(Notes.get, async () => 42);
// @ts-expect-error onCall cannot bind a signal member
onCall(Notes.changed, async () => sampleNote);
// @ts-expect-error onSignal cannot bind a call member
onSignal(Notes.get, () => makeUnsubscribe(() => {}, Promise.resolve(), Promise.resolve(undefined)));
// @ts-expect-error onStream handler must yield declared item type
onStream(Notes.scan, async function* () { yield "bad"; });
// @ts-expect-error non-member primitives/objects must be rejected by via().only()
via(daemonTransport).only("typo", {}, 17);
// @ts-expect-error service refs must be rejected by via().only()
via(daemonTransport).only(Notes);
// @ts-expect-error non-service values must be rejected by via().calls()
via(daemonTransport).calls("typo");
// @ts-expect-error single member must be rejected by via().signals()
via(memoryOnlySignals).signals(Notes.changed);

// Explicit single transport
const singleClient: IpcClient = createIpc({ transports: daemonTransport });

// Explicit multiple transports with per-member ownership
const splitClient: IpcClient = createIpc({
  authentication: authenticationProvider,
  reconnect: reconnectOptions,
  transports: [
    legacy,
    via(memoryOnlyCalls).only(Notes.configure, Notes.refresh, Notes.pingVoidValidated, Notes.checked),
    via(memoryOnlySignals).only(Notes.changed, Notes.heartbeat),
    via(daemonTransport).fallback(),
  ],
});

// Deferred TransportDiscovery returning multiple transports
const customDiscovery: TransportDiscovery = async (options: DiscoveryOptions) => {
  void options.signal.aborted;
  void options.authentication;
  void options.reconnect;
  return [memoryOnlyCalls, memoryOnlySignals];
};
const discoveredClient: IpcClient = createIpc({
  transports: customDiscovery,
  authentication: authenticationProvider,
  reconnect: reconnectOptions,
});

// Removed environment-specific options on IpcClientOptions
// @ts-expect-error transports is required on core createIpc()
createIpc({});
createIpc({
  transports: daemonTransport,
  // @ts-expect-error url was relocated to webTransports / browserTransports
  url: "/ipc",
});
createIpc({
  transports: daemonTransport,
  // @ts-expect-error skipHost was relocated to browserTransports
  skipHost: true,
});
createIpc({
  transports: daemonTransport,
  // @ts-expect-error parentOrigin was relocated to browserTransports
  parentOrigin: "https://example.invalid",
});

// Core IpcClient does NOT expose browser-only relayIframe or enableIframeBridge
// @ts-expect-error relayIframe was relocated to createBrowserBridge() in @mrowr/ipc.browser
singleClient.relayIframe({}, { name: "panel" });
// @ts-expect-error enableIframeBridge was relocated to createBrowserBridge() in @mrowr/ipc.browser
singleClient.enableIframeBridge();

void splitClient;
void discoveredClient;

// ============================================================================
// 4. Core Client Consumption, Positional Rules, Capabilities & RelayPipe
// ============================================================================

export async function consumeCore(ipc: IpcClient = singleClient) {
  await ipc.ready;

  const canCall: boolean = ipc.capabilities.calls;
  const canSignal: boolean = ipc.capabilities.signals;
  const canStream: boolean = ipc.capabilities.streams;
  const labels: readonly string[] = ipc.capabilities.transports;
  void canCall;
  void canSignal;
  void canStream;
  void labels;

  const hasNotes: boolean = ipc.has(Notes);
  const hasGet: boolean = ipc.has(Notes.get);
  // @ts-expect-error number is not a valid TargetReference
  ipc.has(42);
  // @ts-expect-error string is not a valid TargetReference
  ipc.has("typo");
  // @ts-expect-error plain object is not a valid TargetReference
  ipc.has({});
  // @ts-expect-error fake object missing $members is not a ServiceReference
  ipc.has({ $service: "notes" });

  const notes = ipc.use(Notes);

  const callOptions: CallOptions = { timeoutMs: 10_000 };
  await notes.configure({ timeoutMs: 5000, signal: "SIGTERM" });
  await notes.configure({ timeoutMs: 5000, signal: "SIGTERM" }, callOptions);
  await notes.refresh();
  await notes.refresh(undefined, { timeoutMs: 250 });
  const got: Note = await notes.get(sampleKey);
  const allNotes: Note[] = await notes.list();
  const checkedNote: Note = await notes.checked(sampleKey);
  const voidValidated: Note = await notes.pingVoidValidated();
  void allNotes;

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

  const signalOptions: SignalOptions = { onError: () => {} };
  const sub: Unsubscribe = notes.on.changed(
    sampleKey,
    (note) => note.revision.toFixed(),
    signalOptions,
  );
  await sub.ready;
  sub();
  const termErr: IpcError | undefined = await sub.closed;
  if (isIpcError(termErr, "FORBIDDEN")) {
    void termErr.code;
  }

  // @ts-expect-error keyed signal requires topic before callback
  notes.on.changed(() => {});
  // @ts-expect-error callback parameter must accept Note
  notes.on.changed(sampleKey, (value: string) => value);
  // @ts-expect-error stream is not exposed under .on
  notes.on.scan(sampleKey, () => {});

  for await (const item of notes.scan(sampleKey, { timeoutMs: 5000 })) item.toFixed();
  for await (const item of notes.ticks(undefined, { timeoutMs: 5000 })) item.toFixed();
  for await (const item of notes.feed(undefined, { timeoutMs: 5000 })) item.title.trim();

  // @ts-expect-error CallOptions cannot be arg 0 of a void-input stream
  notes.ticks({ timeoutMs: 5000 });
  // @ts-expect-error CallOptions cannot be arg 0 of a void-input stream
  notes.feed({ timeoutMs: 5000 });
  // @ts-expect-error stream returns AsyncIterable, not Promise
  const badStream: Promise<number> = notes.scan(sampleKey);

  // Generic core relayPipe remains available
  const [childPipe] = createMemoryPipePair();
  ipc.relayPipe(childPipe, { name: "worker-1", only: [Notes.get, SignalsOnly] });
  // @ts-expect-error relayPipe only must reject arbitrary strings
  ipc.relayPipe(childPipe, { name: "bad", only: ["notes.get"] });

  const error = new IpcError("CONFLICT", "stale", { outcome: "rejected" });
  const wireError: WireError = error.toJSON();
  // @ts-expect-error WireError.outcome is required on normative wire errors
  const badWireError: WireError = { code: "CONFLICT", message: "stale" };
  void wireError;
  void badWireError;

  return { hasNotes, hasGet, got, checkedNote, voidValidated, termErr, badStream };
}
