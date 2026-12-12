// @n1h/sweetipc — Integrated Goldilocks IPC Reference Implementation
// Zero runtime dependencies. Strict TypeScript. Runs in Bun, Node, and Browsers.
//
// Three primitives:
//   - call<In, Out>()           request -> single reply (Promise)
//   - signal<Payload>()         server -> client Qt-style signal (optional Topic + snapshot-first)
//   - stream<In, Item>()        request -> ordered AsyncIterable to caller only (HTTP NDJSON + Pipe)
//
// One shared 11-frame JSON protocol over any ordered text Pipe (WS, Sweetview, Electron,
// Tauri 2, Rust wry, Qt QWebChannel, iframe MessagePort, memory) + native HTTP JSON & SSE.

// ============================================================================
// 1. Schemas (Optional: Pure TS, Standard Schema v1, or { parse })
// ============================================================================

export interface StandardSchemaV1<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: Output }
      | { readonly issues: ReadonlyArray<{ readonly message: string }> }
      | Promise<
          | { readonly value: Output }
          | { readonly issues: ReadonlyArray<{ readonly message: string }> }
        >;
  };
}

export interface ParseSchema<Output = unknown> {
  parse(value: unknown): Output;
}

export type Schema<T = unknown> = StandardSchemaV1<T> | ParseSchema<T>;

async function validateSchema<T>(
  schema: Schema<T> | undefined,
  value: unknown,
  label: string,
  outcome: ErrorOutcome,
): Promise<T> {
  if (!schema) return value as T;
  if ("~standard" in schema && schema["~standard"]?.version === 1) {
    const res = await schema["~standard"].validate(value);
    if ("issues" in res && res.issues) {
      const msg = res.issues.map((i) => i.message).join("; ") || `${label} failed validation`;
      throw new IpcError("BAD_INPUT", `${label}: ${msg}`, { outcome, data: res.issues });
    }
    return (res as { readonly value: T }).value;
  }
  if ("parse" in schema && typeof schema.parse === "function") {
    try {
      return schema.parse(value);
    } catch (err) {
      if (isIpcError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new IpcError("BAD_INPUT", `${label}: ${msg}`, { outcome });
    }
  }
  return value as T;
}

// ============================================================================
// 2. Errors (with explicit delivery outcome)
// ============================================================================

export type ErrorOutcome = "not-sent" | "rejected" | "unknown";

export interface WireError {
  code: string;
  message: string;
  outcome?: ErrorOutcome;
  data?: unknown;
}

export class IpcError extends Error {
  readonly __ipcError = true;
  readonly code: string;
  readonly outcome: ErrorOutcome;
  readonly data?: unknown;

  constructor(
    code: string,
    message?: string,
    opts?: { outcome?: ErrorOutcome; data?: unknown },
  ) {
    super(message ?? code);
    this.name = "IpcError";
    this.code = code;
    this.outcome = opts?.outcome ?? "rejected";
    this.data = opts?.data;
  }

  toJSON(): WireError {
    const out: WireError = { code: this.code, message: this.message, outcome: this.outcome };
    if (this.data !== undefined) out.data = this.data;
    return out;
  }
}

export function isIpcError(err: unknown, code?: string): err is IpcError {
  if (
    !err ||
    typeof err !== "object" ||
    !("__ipcError" in err) ||
    (err as { __ipcError?: unknown }).__ipcError !== true
  ) {
    return false;
  }
  return code === undefined || (err as IpcError).code === code;
}

function reviveError(raw: unknown, fallbackOutcome: ErrorOutcome = "unknown"): IpcError {
  if (isIpcError(raw)) return raw;
  if (raw && typeof raw === "object" && typeof (raw as { code?: unknown }).code === "string") {
    const r = raw as WireError;
    return new IpcError(r.code, r.message ?? r.code, {
      outcome: r.outcome ?? fallbackOutcome,
      data: r.data,
    });
  }
  return new IpcError("INTERNAL", raw instanceof Error ? raw.message : String(raw), {
    outcome: fallbackOutcome,
  });
}

// ============================================================================
// 3. Service Contracts: defineService, call, signal, stream
// ============================================================================

export type MemberKind = "call" | "signal" | "stream";

export interface CallSpec<In = void, Out = void> {
  readonly kind: "call";
  readonly input?: Schema<In>;
  readonly output?: Schema<Out>;
  readonly _in?: In;
  readonly _out?: Out;
}

export interface SignalSpec<Topic = void, Payload = unknown> {
  readonly kind: "signal";
  readonly topic?: Schema<Topic>;
  readonly payload?: Schema<Payload>;
  readonly _topic?: Topic;
  readonly _payload?: Payload;
}

export interface StreamSpec<In = void, Item = unknown> {
  readonly kind: "stream";
  readonly input?: Schema<In>;
  readonly item?: Schema<Item>;
  readonly _in?: In;
  readonly _item?: Item;
}

export type AnyMemberSpec = CallSpec<any, any> | SignalSpec<any, any> | StreamSpec<any, any>;
export type ServiceShape = Record<string, AnyMemberSpec>;

export type BoundMember<S extends AnyMemberSpec = AnyMemberSpec> = S & {
  readonly $member: true;
  readonly service: string;
  readonly member: string;
  readonly op: string;
};

export type ServiceDef<Name extends string = string, Shape extends ServiceShape = ServiceShape> = {
  readonly $service: Name;
  readonly $members: { readonly [K in keyof Shape & string]: BoundMember<Shape[K]> };
  readonly _shape?: Shape;
} & { readonly [K in keyof Shape & string]: BoundMember<Shape[K]> };

export type TargetRef = ServiceDef<any, any> | BoundMember<any>;

export function call<In = void, Out = void>(): CallSpec<In, Out>;
export function call<In, Out>(input: Schema<In>, output: Schema<Out>): CallSpec<In, Out>;
export function call<In, Out = unknown>(input: Schema<In>): CallSpec<In, Out>;
export function call(input?: Schema<any>, output?: Schema<any>): CallSpec<any, any> {
  return { kind: "call", input, output };
}

export function signal<A, B = never>(): [B] extends [never]
  ? SignalSpec<void, A>
  : SignalSpec<A, B>;
export function signal<Payload>(payload: Schema<Payload>): SignalSpec<void, Payload>;
export function signal<Topic, Payload>(
  topic: Schema<Topic>,
  payload: Schema<Payload>,
): SignalSpec<Topic, Payload>;
export function signal(a?: Schema<any>, b?: Schema<any>): SignalSpec<any, any> {
  if (a !== undefined && b !== undefined) return { kind: "signal", topic: a, payload: b };
  if (a !== undefined) return { kind: "signal", payload: a };
  return { kind: "signal" };
}

export function stream<In = void, Item = unknown>(): StreamSpec<In, Item>;
export function stream<In, Item>(input: Schema<In>, item?: Schema<Item>): StreamSpec<In, Item>;
export function stream(input?: Schema<any>, item?: Schema<any>): StreamSpec<any, any> {
  return { kind: "stream", input, item };
}

const RESERVED_MEMBERS = new Set(["on", "$service", "$members"]);

export function defineService<Name extends string, Shape extends ServiceShape>(
  name: Name,
  shape: Shape,
): ServiceDef<Name, Shape> {
  if (!name || name.includes(".")) {
    throw new Error(`defineService: service name "${name}" must be non-empty and contain no dots`);
  }
  const members: Record<string, BoundMember<any>> = {};
  const def: Record<string, unknown> = { $service: name, $members: members };
  for (const [member, spec] of Object.entries(shape)) {
    if (RESERVED_MEMBERS.has(member)) {
      throw new Error(`defineService("${name}"): member name "${member}" is reserved`);
    }
    const bound: BoundMember<any> = {
      ...spec,
      $member: true,
      service: name,
      member,
      op: `${name}.${member}`,
    };
    members[member] = bound;
    def[member] = bound;
  }
  return def as ServiceDef<Name, Shape>;
}

function isBoundMember(x: unknown): x is BoundMember<any> {
  return Boolean(x && typeof x === "object" && "$member" in x && (x as { $member?: unknown }).$member === true);
}

function isServiceDef(x: unknown): x is ServiceDef<any, any> {
  return Boolean(x && typeof x === "object" && "$service" in x && "$members" in x);
}

export function expandAllowedOps(refs: ReadonlyArray<TargetRef>): Set<string> {
  const ops = new Set<string>();
  for (const ref of refs) {
    if (isServiceDef(ref)) {
      for (const m of Object.values(ref.$members)) ops.add(m.op);
    } else if (isBoundMember(ref)) {
      ops.add(ref.op);
    }
  }
  return ops;
}

// ============================================================================
// 4. Shared Wire Protocol (11 JSON frames on any Pipe)
// ============================================================================

export type ServiceManifest = Record<string, Record<string, MemberKind>>;

export interface ClientInfo {
  readonly id: string;
  readonly transport: string;
  readonly window?: string;
  readonly frame?: string;
}

export type ClientHelloFrame = {
  t: "hello";
  v: number;
  client?: string;
  auth?: Record<string, string>;
};

export type ServerHelloFrame = {
  t: "hello";
  v: 1;
  client?: ClientInfo;
  services?: ServiceManifest | null;
  caps?: TransportCapabilities;
  error?: WireError;
};

export type WireFrame =
  | ClientHelloFrame
  | ServerHelloFrame
  | { t: "call"; id: number; op: string; i?: unknown; f?: string }
  | { t: "stream"; id: number; op: string; i?: unknown; f?: string }
  | { t: "sub"; id: number; op: string; i?: unknown; f?: string }
  | { t: "ok"; id: number; v?: unknown; f?: string }
  | { t: "item"; id: number; v?: unknown; f?: string }
  | { t: "end"; id: number; f?: string }
  | { t: "err"; id: number; e: WireError; f?: string }
  | { t: "cancel"; id: number; f?: string }
  | { t: "credit"; id: number; n: number; f?: string }
  | { t: "frame_close"; f: string };

export interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): (() => void) | void;
  onClose?(cb: (reason?: string) => void): (() => void) | void;
  close?(reason?: string): void;
}

export function createMemoryPipePair(): [Pipe, Pipe] {
  let closed = false;
  const aMsg = new Set<(t: string) => void>();
  const bMsg = new Set<(t: string) => void>();
  const aClose = new Set<(r?: string) => void>();
  const bClose = new Set<(r?: string) => void>();

  const closeBoth = (reason?: string) => {
    if (closed) return;
    closed = true;
    queueMicrotask(() => {
      for (const fn of [...aClose]) fn(reason);
      for (const fn of [...bClose]) fn(reason);
    });
  };

  const make = (
    myMsg: Set<(t: string) => void>,
    peerMsg: Set<(t: string) => void>,
    myClose: Set<(r?: string) => void>,
  ): Pipe => ({
    send(text: string) {
      if (closed) return;
      queueMicrotask(() => {
        if (closed) return;
        for (const fn of [...peerMsg]) fn(text);
      });
    },
    onMessage(cb) {
      myMsg.add(cb);
      return () => myMsg.delete(cb);
    },
    onClose(cb) {
      myClose.add(cb);
      return () => myClose.delete(cb);
    },
    close: closeBoth,
  });

  return [make(aMsg, bMsg, aClose), make(bMsg, aMsg, bClose)];
}

function canonicalKey(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalKey).join(",") + "]";
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalKey((value as Record<string, unknown>)[k])).join(",") + "}";
}

function manifestHas(manifest: ServiceManifest, op: string, kind?: MemberKind): boolean {
  const dot = op.indexOf(".");
  if (dot <= 0) return false;
  const svc = manifest[op.slice(0, dot)];
  if (!svc) return false;
  const k = svc[op.slice(dot + 1)];
  if (!k) return false;
  return kind === undefined || k === kind;
}

function filterManifest(manifest: ServiceManifest, allowed?: ReadonlySet<string>): ServiceManifest {
  if (!allowed) return manifest;
  const out: ServiceManifest = {};
  for (const [svc, members] of Object.entries(manifest)) {
    for (const [m, k] of Object.entries(members)) {
      if (allowed.has(`${svc}.${m}`)) {
        out[svc] ??= {};
        out[svc]![m] = k;
      }
    }
  }
  return out;
}

const DEFAULT_STREAM_CREDITS = 32;

// ============================================================================
// 5. Bounded Async Queue (for streams & credit refills)
// ============================================================================

class AsyncStreamQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Array<{
    resolve: (res: IteratorResult<T>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private done = false;
  private failure: unknown = undefined;
  private hasFailure = false;
  private consumedSinceRefill = 0;

  constructor(
    private readonly onCancel: () => void,
    private readonly onConsume?: (n: number) => void,
    private readonly refillEvery = Math.max(1, Math.floor(DEFAULT_STREAM_CREDITS / 2)),
  ) {}

  push(item: T): void {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) {
      w.resolve({ value: item, done: false });
      this.bumpConsumed();
    } else {
      this.items.push(item);
    }
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    for (const w of this.waiters.splice(0)) w.resolve({ value: undefined as unknown as T, done: true });
  }

  fail(err: unknown): void {
    if (this.done) return;
    this.done = true;
    this.hasFailure = true;
    this.failure = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  private bumpConsumed(): void {
    if (!this.onConsume) return;
    this.consumedSinceRefill++;
    if (this.consumedSinceRefill >= this.refillEvery) {
      const n = this.consumedSinceRefill;
      this.consumedSinceRefill = 0;
      this.onConsume(n);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          const value = this.items.shift()!;
          this.bumpConsumed();
          return Promise.resolve({ value, done: false });
        }
        if (this.hasFailure) {
          const err = this.failure;
          this.hasFailure = false;
          return Promise.reject(err);
        }
        if (this.done) return Promise.resolve({ value: undefined as unknown as T, done: true });
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
      return: (): Promise<IteratorResult<T>> => {
        if (!this.done) {
          this.done = true;
          this.onCancel();
        }
        for (const w of this.waiters.splice(0)) w.resolve({ value: undefined as unknown as T, done: true });
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    };
  }
}

// ============================================================================
// 6. Race-Free Snapshot-First Signal Helper: current()
// ============================================================================

export interface SignalSink<T> {
  next(value: T): void;
  end(): void;
  fail(error: unknown): void;
}

/**
 * Subscribe-first-then-read helper for snapshot-first signals.
 * Avoids the `await read()` before `listen()` race without buffering intermediate edits.
 */
export function current<T extends { rev: number }>(opts: {
  listen: (dirty: () => void) => () => void;
  read: () => Promise<T>;
  out: SignalSink<T>;
  signal: AbortSignal;
}): () => void {
  let running = false;
  let dirty = false;
  let stopped = false;
  let latest = -1;

  const mark = () => {
    dirty = true;
    if (!running && !stopped && !opts.signal.aborted) void drain();
  };

  const drain = async () => {
    running = true;
    try {
      while (dirty && !stopped && !opts.signal.aborted) {
        dirty = false;
        const val = await opts.read();
        if (!stopped && !opts.signal.aborted && val.rev > latest) {
          latest = val.rev;
          opts.out.next(val);
        }
      }
    } catch (err) {
      if (!stopped && !opts.signal.aborted) opts.out.fail(err);
    } finally {
      running = false;
    }
  };

  const off = opts.listen(mark);
  mark();
  return () => {
    stopped = true;
    off();
  };
}

// ============================================================================
// 7. Backend: implement, createBackend, web(), attach(), fileUrl()
// ============================================================================

export type TargetFilter =
  | string
  | ((client: ClientInfo, ctx: Record<string, unknown>) => boolean);

export type ServiceEmitter<Shape extends ServiceShape> = {
  [K in keyof Shape as Shape[K] extends SignalSpec<any, any> ? K : never]:
    Shape[K] extends SignalSpec<infer Topic, infer Payload>
      ? [Topic] extends [void]
        ? [Payload] extends [void]
          ? () => void
          : (payload: Payload) => void
        : (topic: Topic, payload: Payload) => void
      : never;
};

export interface EmitTools<Shape extends ServiceShape> {
  readonly emit: ServiceEmitter<Shape>;
  emitTo(target: TargetFilter): ServiceEmitter<Shape>;
}

export interface HandlerContext extends Record<string, unknown> {
  readonly client: ClientInfo;
  readonly signal: AbortSignal;
  readonly request?: Request;
  fileUrl(filePath: string, opts?: { type?: string; name?: string }): string;
}

type NonSignalKeys<Shape extends ServiceShape> = {
  [K in keyof Shape]: Shape[K] extends SignalSpec<any, any> ? never : K;
}[keyof Shape];

type SignalKeys<Shape extends ServiceShape> = {
  [K in keyof Shape]: Shape[K] extends SignalSpec<any, any> ? K : never;
}[keyof Shape];

type HandlerFor<M> =
  M extends CallSpec<infer In, infer Out>
    ? (input: In, ctx: HandlerContext) => Out | Promise<Out>
    : M extends StreamSpec<infer In, infer Item>
      ? (input: In, ctx: HandlerContext) => AsyncIterable<Item>
      : M extends SignalSpec<infer Topic, infer Payload>
        ? (topic: Topic, ctx: HandlerContext, out: SignalSink<Payload>) => (() => void) | void | Promise<(() => void) | void>
        : never;

export type ServiceHandlers<Shape extends ServiceShape> = {
  [K in NonSignalKeys<Shape>]: HandlerFor<Shape[K]>;
} & {
  [K in SignalKeys<Shape>]?: HandlerFor<Shape[K]>;
};

export type PartialServiceHandlers<Shape extends ServiceShape> = {
  [K in keyof Shape]?: Shape[K] extends SignalSpec<any, any> ? true | HandlerFor<Shape[K]> : HandlerFor<Shape[K]>;
};

export interface ImplementedService<Name extends string = string, Shape extends ServiceShape = ServiceShape> {
  readonly service: ServiceDef<Name, Shape>;
  readonly partial: boolean;
  readonly setup: (helpers: EmitTools<Shape>) => Record<string, unknown>;
}

export function implement<Name extends string, Shape extends ServiceShape>(
  service: ServiceDef<Name, Shape>,
  factory: (helpers: EmitTools<Shape>) => ServiceHandlers<Shape>,
): ImplementedService<Name, Shape> {
  return { service, partial: false, setup: factory as ImplementedService<Name, Shape>["setup"] };
}

implement.partial = function implementPartial<Name extends string, Shape extends ServiceShape>(
  service: ServiceDef<Name, Shape>,
  factory: (helpers: EmitTools<Shape>) => PartialServiceHandlers<Shape>,
): ImplementedService<Name, Shape> {
  return { service, partial: true, setup: factory as ImplementedService<Name, Shape>["setup"] };
};

export interface BackendOptions {
  context?: (info: {
    auth: Record<string, string>;
    request?: Request;
    client: ClientInfo;
  }) => Record<string, unknown> | Promise<Record<string, unknown>>;
  fileUrlProvider?: (filePath: string, opts?: { type?: string; name?: string }) => string;
  onConnect?: (client: ClientInfo) => void;
  onDisconnect?: (client: ClientInfo) => void;
}

export interface WebMountOptions {
  base?: string;
  http?: boolean;
  sse?: boolean;
  ws?: boolean;
  only?: ReadonlyArray<TargetRef>;
  origins?: ReadonlyArray<string>;
  ssePingMs?: number;
}

interface SubEntry {
  readonly client: ClientInfo;
  readonly extraCtx: Record<string, unknown>;
  readonly op: string;
  readonly topicKey: string;
  readonly sendItem: (value: unknown) => void;
  readonly sendEnd: () => void;
  readonly sendErr: (err: IpcError) => void;
  readonly ac: AbortController;
  disposer?: (() => void) | null;
  closed: boolean;
}

interface ActivePeer {
  readonly client: ClientInfo;
  extraCtx: Record<string, unknown>;
  readonly ops: Map<string, { ac: AbortController; grantCredit?: (n: number) => void }>;
  readonly subs: Map<string, SubEntry>;
}

interface FileEntry {
  path: string;
  type?: string;
  name: string;
}

export interface BunServerLike {
  upgrade?(req: Request, opts?: { headers?: HeadersInit; data?: any }): boolean;
  timeout?(req: Request, sec: number): void;
}

export interface Backend {
  readonly manifest: ServiceManifest;
  clients(): ClientInfo[];
  emit<S extends SignalSpec<void, void>>(member: BoundMember<S>): void;
  emit<S extends SignalSpec<void, any>>(
    member: BoundMember<S>,
    payload: S extends SignalSpec<void, infer P> ? P : never,
  ): void;
  emit<S extends SignalSpec<any, any>>(
    member: BoundMember<S>,
    topic: S extends SignalSpec<infer T, any> ? T : never,
    payload: S extends SignalSpec<any, infer P> ? P : never,
  ): void;
  emitTo<S extends SignalSpec<void, void>>(target: TargetFilter, member: BoundMember<S>): void;
  emitTo<S extends SignalSpec<void, any>>(
    target: TargetFilter,
    member: BoundMember<S>,
    payload: S extends SignalSpec<void, infer P> ? P : never,
  ): void;
  emitTo<S extends SignalSpec<any, any>>(
    target: TargetFilter,
    member: BoundMember<S>,
    topic: S extends SignalSpec<infer T, any> ? T : never,
    payload: S extends SignalSpec<any, infer P> ? P : never,
  ): void;
  attach(pipe: Pipe, info: { transport: string; window?: string }): () => void;
  web(opts?: WebMountOptions): {
    readonly base: string;
    match(req: Request): boolean;
    fetch(req: Request, server?: BunServerLike): Promise<Response>;
    readonly websocket: {
      open(ws: BunWsLike): void;
      message(ws: BunWsLike, msg: string | Uint8Array): void;
      close(ws: BunWsLike): void;
      drain?(ws: BunWsLike): void;
    };
  };
  fileUrl(filePath: string, opts?: { type?: string; name?: string }): string;
  revokeFileUrl(url: string): void;
}

interface BunWsLike {
  data: { clientId?: string; auth: Record<string, string>; allowed?: Set<string>; onMsg?: (text: string) => void; onClose?: () => void; onDrain?: () => void };
  send(data: string): number;
  close(): void;
}

export function createBackend(
  services: ReadonlyArray<ImplementedService<any, any>>,
  options: BackendOptions = {},
): Backend {
  const manifest: ServiceManifest = {};
  const callHandlers = new Map<string, { spec: BoundMember<CallSpec<any, any>>; fn: (i: any, c: HandlerContext) => any }>();
  const streamHandlers = new Map<string, { spec: BoundMember<StreamSpec<any, any>>; fn: (i: any, c: HandlerContext) => AsyncIterable<any> }>();
  const signalHandlers = new Map<
    string,
    {
      spec: BoundMember<SignalSpec<any, any>>;
      onSubscribe?: (topic: any, ctx: HandlerContext, out: SignalSink<any>) => (() => void) | void | Promise<(() => void) | void>;
    }
  >();

  const peers = new Map<string, ActivePeer>();
  const allSubs = new Set<SubEntry>();
  const registeredFiles = new Map<string, FileEntry>();
  let mountedWebBase = "/ipc";

  function registerFile(filePath: string, opts?: { type?: string; name?: string }): string {
    if (options.fileUrlProvider) return options.fileUrlProvider(filePath, opts);
    const token = crypto.randomUUID().replaceAll("-", "");
    const parts = filePath.replaceAll("\\", "/").split("/");
    const name = opts?.name ?? (parts[parts.length - 1] || "file");
    registeredFiles.set(token, { path: filePath, type: opts?.type, name });
    return `${mountedWebBase}/file/${token}/${encodeURIComponent(name)}`;
  }

  function revokeFileUrl(url: string): void {
    const marker = "/file/";
    const idx = url.indexOf(marker);
    if (idx < 0) return;
    const token = url.slice(idx + marker.length).split("/")[0];
    if (token) registeredFiles.delete(token);
  }

  function emitRaw(op: string, topic: unknown, payload: unknown, to?: TargetFilter): void {
    const tKey = canonicalKey(topic);
    for (const sub of [...allSubs]) {
      if (sub.closed || sub.op !== op || sub.topicKey !== tKey) continue;
      if (to !== undefined) {
        if (typeof to === "string") {
          if (sub.client.id !== to) continue;
        } else if (!to(sub.client, sub.extraCtx)) {
          continue;
        }
      }
      sub.sendItem(payload);
    }
  }

  function dispatchEmit(op: string, args: unknown[], to?: TargetFilter): void {
    // Purely positional: 0 args -> (void, void); 1 arg -> (void, payload); 2 args -> (topic, payload).
    if (args.length === 0) emitRaw(op, undefined, undefined, to);
    else if (args.length === 1) emitRaw(op, undefined, args[0], to);
    else emitRaw(op, args[0], args[1], to);
  }

  // Register every implemented service
  for (const impl of services) {
    const svcName = impl.service.$service;
    if (manifest[svcName]) throw new Error(`createBackend: duplicate service "${svcName}"`);
    const makeEmitter = (to?: TargetFilter): Record<string, (...args: any[]) => void> => {
      const out: Record<string, (...args: any[]) => void> = {};
      for (const [mName, spec] of Object.entries(impl.service.$members)) {
        if (spec.kind === "signal") {
          out[mName] = (...args: unknown[]) => dispatchEmit(spec.op, args, to);
        }
      }
      return out;
    };

    const handlers = impl.setup({
      emit: makeEmitter() as any,
      emitTo: (target: TargetFilter) => makeEmitter(target) as any,
    });
    manifest[svcName] = {};

    for (const [mName, spec] of Object.entries(impl.service.$members)) {
      const h = handlers[mName];
      if (spec.kind === "call") {
        if (typeof h === "function") {
          callHandlers.set(spec.op, { spec: spec as BoundMember<CallSpec<any, any>>, fn: h as any });
          manifest[svcName]![mName] = "call";
        } else if (!impl.partial) {
          throw new Error(`createBackend: missing call handler "${spec.op}"`);
        }
      } else if (spec.kind === "stream") {
        if (typeof h === "function") {
          streamHandlers.set(spec.op, { spec: spec as BoundMember<StreamSpec<any, any>>, fn: h as any });
          manifest[svcName]![mName] = "stream";
        } else if (!impl.partial) {
          throw new Error(`createBackend: missing stream handler "${spec.op}"`);
        }
      } else if (spec.kind === "signal") {
        if (impl.partial) {
          if (h === true || typeof h === "function") {
            signalHandlers.set(spec.op, {
              spec: spec as BoundMember<SignalSpec<any, any>>,
              onSubscribe: typeof h === "function" ? (h as any) : undefined,
            });
            manifest[svcName]![mName] = "signal";
          }
        } else {
          signalHandlers.set(spec.op, {
            spec: spec as BoundMember<SignalSpec<any, any>>,
            onSubscribe: typeof h === "function" ? (h as any) : undefined,
          });
          manifest[svcName]![mName] = "signal";
        }
      }
    }
  }

  function makeCtx(client: ClientInfo, signal: AbortSignal, extraCtx: Record<string, unknown>, request?: Request): HandlerContext {
    return {
      ...extraCtx,
      client,
      signal,
      request,
      fileUrl: registerFile,
    };
  }

  async function resolveContext(info: { auth: Record<string, string>; request?: Request; client: ClientInfo }): Promise<Record<string, unknown>> {
    if (!options.context) return {};
    return (await options.context(info)) ?? {};
  }

  async function executeCall(
    op: string,
    rawInput: unknown,
    client: ClientInfo,
    signal: AbortSignal,
    extraCtx: Record<string, unknown>,
    allowed?: ReadonlySet<string>,
    request?: Request,
  ): Promise<unknown> {
    if (allowed && !allowed.has(op)) {
      throw new IpcError("UNSUPPORTED", `Operation "${op}" is not mounted`, { outcome: "rejected" });
    }
    const entry = callHandlers.get(op);
    if (!entry) throw new IpcError("UNSUPPORTED", `Unknown call "${op}"`, { outcome: "rejected" });
    const validIn = await validateSchema(entry.spec.input, rawInput, `${op} input`, "rejected");
    try {
      return await entry.fn(validIn, makeCtx(client, signal, extraCtx, request));
    } catch (err) {
      if (isIpcError(err)) throw err;
      throw new IpcError("INTERNAL", err instanceof Error ? err.message : String(err), { outcome: "unknown" });
    }
  }

  async function startSub(
    peer: ActivePeer,
    subKey: string,
    op: string,
    rawTopic: unknown,
    callbacks: {
      sendOk: () => void;
      sendItem: (v: unknown) => void;
      sendEnd: () => void;
      sendErr: (e: IpcError) => void;
    },
    allowed?: ReadonlySet<string>,
    request?: Request,
  ): Promise<IpcError | null> {
    if (allowed && !allowed.has(op)) {
      const err = new IpcError("UNSUPPORTED", `Signal "${op}" is not mounted`, { outcome: "rejected" });
      callbacks.sendErr(err);
      return err;
    }
    const entry = signalHandlers.get(op);
    if (!entry) {
      const err = new IpcError("UNSUPPORTED", `Unknown signal "${op}"`, { outcome: "rejected" });
      callbacks.sendErr(err);
      return err;
    }
    let validTopic: unknown;
    try {
      validTopic = await validateSchema(entry.spec.topic, rawTopic, `${op} topic`, "rejected");
    } catch (err) {
      const e = reviveError(err, "rejected");
      callbacks.sendErr(e);
      return e;
    }

    const ac = new AbortController();
    const sub: SubEntry = {
      client: peer.client,
      extraCtx: peer.extraCtx,
      op,
      topicKey: canonicalKey(validTopic),
      sendItem: callbacks.sendItem,
      sendEnd: callbacks.sendEnd,
      sendErr: callbacks.sendErr,
      ac,
      closed: false,
    };

    let acked = false;
    let regError: IpcError | null = null;
    const sendOkOnce = () => {
      if (acked) return;
      acked = true;
      callbacks.sendOk();
    };

    const closeSub = (notify?: { kind: "end" } | { kind: "err"; err: IpcError }) => {
      if (sub.closed) return;
      sub.closed = true;
      allSubs.delete(sub);
      peer.subs.delete(subKey);
      ac.abort();
      const d = sub.disposer;
      sub.disposer = null;
      if (d) {
        try {
          d();
        } catch {}
      }
      if (notify?.kind === "end") {
        // If onSubscribe ended cleanly during setup, confirm registration before ending.
        sendOkOnce();
        sub.sendEnd();
      } else if (notify?.kind === "err") {
        if (!acked) regError = notify.err;
        sub.sendErr(notify.err);
      }
    };

    // Track in peer.subs immediately so an early `cancel` aborts an async onSubscribe,
    // but only join `allSubs` after onSubscribe succeeds (prevents leaking broadcasts
    // before auth/validation inside onSubscribe finishes).
    peer.subs.set(subKey, sub);

    if (entry.onSubscribe) {
      const sink: SignalSink<unknown> = {
        next: (v) => {
          if (!sub.closed) sub.sendItem(v);
        },
        end: () => closeSub({ kind: "end" }),
        fail: (err) => closeSub({ kind: "err", err: reviveError(err, "rejected") }),
      };
      try {
        const disposer = await entry.onSubscribe(validTopic, makeCtx(peer.client, ac.signal, peer.extraCtx, request), sink);
        if (typeof disposer === "function") {
          if (sub.closed) disposer();
          else sub.disposer = disposer;
        }
      } catch (err) {
        closeSub({ kind: "err", err: reviveError(err, "rejected") });
        return regError;
      }
    }

    if (!sub.closed) {
      allSubs.add(sub);
      sendOkOnce();
    }
    return regError;
  }

  function stopSub(peer: ActivePeer, subKey: string): void {
    const sub = peer.subs.get(subKey);
    if (!sub || sub.closed) return;
    sub.closed = true;
    allSubs.delete(sub);
    peer.subs.delete(subKey);
    sub.ac.abort();
    const d = sub.disposer;
    sub.disposer = null;
    if (d) {
      try {
        d();
      } catch {}
    }
  }

  function teardownPeer(peerId: string): void {
    const peer = peers.get(peerId);
    if (!peer) return;
    peers.delete(peerId);
    for (const op of peer.ops.values()) op.ac.abort();
    peer.ops.clear();
    for (const subKey of [...peer.subs.keys()]) stopSub(peer, subKey);
    options.onDisconnect?.(peer.client);
  }

  function attachInternal(
    pipe: Pipe,
    info: {
      transport: string;
      window?: string;
      allowed?: ReadonlySet<string>;
      baseAuth?: Record<string, string>;
      waitDrain?: () => Promise<void>;
    },
  ): () => void {
    let closed = false;
    let rootId: string | null = null;
    let rootExtraCtx: Record<string, unknown> = {};
    const framePeers = new Map<string, ActivePeer>();

    const sendFrame = (frame: WireFrame) => {
      if (closed) return;
      pipe.send(JSON.stringify(frame));
    };

    const getOrCreatePeer = (frameName?: string): ActivePeer | null => {
      if (!rootId) return null;
      const key = frameName ?? "";
      const existing = framePeers.get(key);
      if (existing) return existing;
      const client: ClientInfo = frameName
        ? { id: `${rootId}:${frameName}`, transport: info.transport, window: info.window, frame: frameName }
        : { id: rootId, transport: info.transport, window: info.window };
      const peer: ActivePeer = { client, extraCtx: rootExtraCtx, ops: new Map(), subs: new Map() };
      framePeers.set(key, peer);
      peers.set(client.id, peer);
      options.onConnect?.(client);
      return peer;
    };

    const dropAllPeers = () => {
      for (const peer of framePeers.values()) teardownPeer(peer.client.id);
      framePeers.clear();
    };

    const handleFrame = async (raw: string) => {
      if (closed) return;
      let frame: WireFrame;
      try {
        frame = JSON.parse(raw) as WireFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || typeof frame.t !== "string") return;

      if (frame.t === "hello") {
        const hello = frame as ClientHelloFrame;
        // Rule 2: a second hello on the same pipe is a new document (reload) -> drop old document.
        if (rootId) dropAllPeers();
        if (hello.v !== 1) {
          sendFrame({
            t: "hello",
            v: 1,
            error: new IpcError("VERSION", `Unsupported protocol version ${String(hello.v)}`, { outcome: "rejected" }).toJSON(),
          });
          return;
        }
        const cid = typeof hello.client === "string" && hello.client ? hello.client : crypto.randomUUID();
        const rootClient: ClientInfo = { id: cid, transport: info.transport, window: info.window };
        try {
          rootExtraCtx = await resolveContext({
            auth: { ...(info.baseAuth ?? {}), ...(hello.auth ?? {}) },
            client: rootClient,
          });
        } catch (err) {
          sendFrame({ t: "hello", v: 1, error: reviveError(err, "rejected").toJSON() });
          return;
        }
        rootId = cid;
        const rootPeer = getOrCreatePeer(undefined)!;
        sendFrame({
          t: "hello",
          v: 1,
          client: rootPeer.client,
          services: filterManifest(manifest, info.allowed),
        });
        return;
      }

      if (!rootId) return;

      if (frame.t === "frame_close") {
        const peer = framePeers.get(frame.f);
        if (peer) {
          framePeers.delete(frame.f);
          teardownPeer(peer.client.id);
        }
        return;
      }

      const peer = getOrCreatePeer(frame.f);
      if (!peer) return;
      const opKey = String(frame.id);

      if (frame.t === "call") {
        const ac = new AbortController();
        peer.ops.set(opKey, { ac });
        try {
          const v = await executeCall(frame.op, frame.i, peer.client, ac.signal, peer.extraCtx, info.allowed);
          if (!ac.signal.aborted && !closed) sendFrame({ t: "ok", id: frame.id, v, f: frame.f });
        } catch (err) {
          if (!ac.signal.aborted && !closed) {
            sendFrame({ t: "err", id: frame.id, e: reviveError(err, "rejected").toJSON(), f: frame.f });
          }
        } finally {
          peer.ops.delete(opKey);
        }
        return;
      }

      if (frame.t === "stream") {
        if (info.allowed && !info.allowed.has(frame.op)) {
          sendFrame({ t: "err", id: frame.id, e: new IpcError("UNSUPPORTED", `Stream "${frame.op}" is not mounted`).toJSON(), f: frame.f });
          return;
        }
        const entry = streamHandlers.get(frame.op);
        if (!entry) {
          sendFrame({ t: "err", id: frame.id, e: new IpcError("UNSUPPORTED", `Unknown stream "${frame.op}"`).toJSON(), f: frame.f });
          return;
        }
        const ac = new AbortController();
        let credits = DEFAULT_STREAM_CREDITS;
        let wakeCredit: (() => void) | null = null;
        const grantCredit = (n: number) => {
          credits += n;
          if (credits > 0 && wakeCredit) {
            const w = wakeCredit;
            wakeCredit = null;
            w();
          }
        };
        peer.ops.set(opKey, { ac, grantCredit });
        ac.signal.addEventListener("abort", () => {
          if (wakeCredit) {
            const w = wakeCredit;
            wakeCredit = null;
            w();
          }
        });

        try {
          const validIn = await validateSchema(entry.spec.input, frame.i, `${frame.op} input`, "rejected");
          const iter = entry.fn(validIn, makeCtx(peer.client, ac.signal, peer.extraCtx))[Symbol.asyncIterator]();
          try {
            while (!ac.signal.aborted && !closed) {
              while (credits <= 0 && !ac.signal.aborted && !closed) {
                await new Promise<void>((resolve) => {
                  wakeCredit = resolve;
                });
              }
              if (ac.signal.aborted || closed) break;
              if (info.waitDrain) await info.waitDrain();
              if (ac.signal.aborted || closed) break;
              const step = await iter.next();
              if (step.done) break;
              if (ac.signal.aborted || closed) break;
              credits--;
              sendFrame({ t: "item", id: frame.id, v: step.value, f: frame.f });
            }
            if (!ac.signal.aborted && !closed) sendFrame({ t: "end", id: frame.id, f: frame.f });
          } finally {
            if (typeof iter.return === "function") await iter.return().catch(() => {});
          }
        } catch (err) {
          if (!ac.signal.aborted && !closed) {
            sendFrame({ t: "err", id: frame.id, e: reviveError(err, "rejected").toJSON(), f: frame.f });
          }
        } finally {
          peer.ops.delete(opKey);
        }
        return;
      }

      if (frame.t === "sub") {
        await startSub(
          peer,
          opKey,
          frame.op,
          frame.i,
          {
            sendOk: () => sendFrame({ t: "ok", id: frame.id, f: frame.f }),
            sendItem: (v) => sendFrame({ t: "item", id: frame.id, v, f: frame.f }),
            sendEnd: () => sendFrame({ t: "end", id: frame.id, f: frame.f }),
            sendErr: (e) => sendFrame({ t: "err", id: frame.id, e: e.toJSON(), f: frame.f }),
          },
          info.allowed,
        );
        return;
      }

      if (frame.t === "cancel") {
        const activeOp = peer.ops.get(opKey);
        if (activeOp) {
          peer.ops.delete(opKey);
          activeOp.ac.abort();
        }
        stopSub(peer, opKey);
        return;
      }

      if (frame.t === "credit") {
        peer.ops.get(opKey)?.grantCredit?.(Math.max(0, Math.floor(frame.n)));
      }
    };

    const offMsg = pipe.onMessage((text) => void handleFrame(text));
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (typeof offMsg === "function") offMsg();
      dropAllPeers();
    };
    pipe.onClose?.(cleanup);
    return cleanup;
  }

  function attach(pipe: Pipe, info: { transport: string; window?: string }): () => void {
    return attachInternal(pipe, info);
  }

  // HTTP / SSE / WS Web Mount (standard Web Fetch + Bun WebSocket)
  function web(opts: WebMountOptions = {}) {
    const base = (opts.base ?? "/ipc").replace(/\/$/, "");
    mountedWebBase = base;
    const enableHttp = opts.http ?? true;
    const enableSse = opts.sse ?? true;
    const enableWs = opts.ws ?? true;
    const allowed = opts.only ? expandAllowedOps(opts.only) : undefined;
    const exposedManifest = filterManifest(manifest, allowed);
    const ssePingMs = opts.ssePingMs ?? 15_000;

    // Active multiplexed SSE channels keyed by root client id
    const sseChannels = new Map<
      string,
      {
        rootId: string;
        extraCtx: Record<string, unknown>;
        write: (frame: WireFrame) => void;
        framePeers: Map<string, ActivePeer>;
      }
    >();

    const getOrCreateSsePeer = (channelId: string, frameName?: string): ActivePeer | null => {
      const ch = sseChannels.get(channelId);
      if (!ch) return null;
      const key = frameName ?? "";
      const existing = ch.framePeers.get(key);
      if (existing) return existing;
      const client: ClientInfo = frameName
        ? { id: `${channelId}:${frameName}`, transport: "http", frame: frameName }
        : { id: channelId, transport: "http" };
      const peer: ActivePeer = { client, extraCtx: ch.extraCtx, ops: new Map(), subs: new Map() };
      ch.framePeers.set(key, peer);
      peers.set(client.id, peer);
      options.onConnect?.(client);
      return peer;
    };

    const checkOrigin = (req: Request): boolean => {
      const origin = req.headers.get("origin");
      if (!origin) return true;
      const reqOrigin = new URL(req.url).origin;
      if (origin === reqOrigin) return true;
      return Boolean(opts.origins?.includes(origin));
    };

    const corsHeaders = (req: Request): Record<string, string> => {
      const origin = req.headers.get("origin");
      if (origin && opts.origins?.includes(origin)) {
        return {
          "access-control-allow-origin": origin,
          "access-control-allow-headers": "content-type, authorization, x-ipc-client, x-ipc-frame",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          vary: "Origin",
        };
      }
      return {};
    };

    const extractAuth = (req: Request): Record<string, string> => {
      const auth: Record<string, string> = {};
      const a = req.headers.get("authorization");
      if (a) auth.authorization = a;
      const c = req.headers.get("cookie");
      if (c) auth.cookie = c;
      return auth;
    };

    const httpStatusFor = (code: string): number => {
      switch (code) {
        case "BAD_INPUT": return 400;
        case "UNAUTHENTICATED": return 401;
        case "FORBIDDEN": return 403;
        case "UNSUPPORTED":
        case "NOT_FOUND": return 404;
        case "CONFLICT": return 409;
        default: return 500;
      }
    };

    const match = (req: Request): boolean => {
      const p = new URL(req.url).pathname;
      return p === base || p.startsWith(base + "/");
    };

    const fetchHandler = async (
      req: Request,
      server?: BunServerLike,
    ): Promise<Response> => {
      const cors = corsHeaders(req);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (!checkOrigin(req)) {
        return Response.json({ error: new IpcError("FORBIDDEN", "Origin not allowed").toJSON() }, { status: 403, headers: cors });
      }

      const url = new URL(req.url);
      const rest = url.pathname === base ? "" : url.pathname.slice(base.length + 1);

      // 1. Discovery manifest: GET /ipc
      if (rest === "" && req.method === "GET") {
        const body: Record<string, unknown> = {
          v: 1,
          services: exposedManifest,
          http: enableHttp,
        };
        if (enableSse) body.sse = `${base}/events`;
        if (enableWs) body.ws = `${base}/ws`;
        return Response.json(body, { headers: { "cache-control": "no-store", ...cors } });
      }

      // 2. WebSocket upgrade: GET /ipc/ws
      if (rest === "ws" && enableWs && server?.upgrade) {
        const clientId = url.searchParams.get("client") ?? undefined;
        const ok = server.upgrade(req, {
          data: { clientId, auth: extractAuth(req), allowed },
        });
        if (ok) return new Response(null, { status: 101 });
        return new Response("WebSocket upgrade failed", { status: 400, headers: cors });
      }

      // 3. Range-capable file serving: GET /ipc/file/<token>/<name>
      if (rest.startsWith("file/") && req.method === "GET") {
        const token = rest.slice(5).split("/")[0] ?? "";
        const entry = registeredFiles.get(token);
        if (!entry) return new Response(null, { status: 404, headers: cors });
        const file = Bun.file(entry.path);
        if (!(await file.exists())) return new Response(null, { status: 404, headers: cors });
        const size = file.size;
        const baseHeaders: Record<string, string> = {
          "content-type": entry.type ?? file.type ?? "application/octet-stream",
          "accept-ranges": "bytes",
          "cache-control": "private, max-age=60",
          ...cors,
        };
        const rangeHeader = req.headers.get("range");
        if (!rangeHeader) {
          return new Response(file, {
            status: 200,
            headers: { ...baseHeaders, "content-length": String(size) },
          });
        }
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (!m || (!m[1] && !m[2])) {
          return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, ...cors } });
        }
        let start: number;
        let end: number;
        if (!m[1]) {
          // Suffix range: bytes=-N
          const suffix = Number(m[2]);
          start = Math.max(0, size - suffix);
          end = size - 1;
        } else {
          start = Number(m[1]);
          end = m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
        }
        if (start > end || start >= size) {
          return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, ...cors } });
        }
        return new Response(file.slice(start, end + 1), {
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${start}-${end}/${size}`,
            "content-length": String(end - start + 1),
          },
        });
      }

      // 4. Multiplexed SSE channel: GET /ipc/events?client=<id>
      if (rest === "events" && enableSse && req.method === "GET") {
        server?.timeout?.(req, 0);
        const rootId = url.searchParams.get("client") || crypto.randomUUID();
        const rootClient: ClientInfo = { id: rootId, transport: "http" };
        let extraCtx: Record<string, unknown>;
        try {
          extraCtx = await resolveContext({ auth: extractAuth(req), request: req, client: rootClient });
        } catch (err) {
          const e = reviveError(err, "rejected");
          return Response.json({ error: e.toJSON() }, { status: httpStatusFor(e.code), headers: cors });
        }

        // Replace any previous SSE channel for the same client id
        const prev = sseChannels.get(rootId);
        if (prev) {
          for (const p of prev.framePeers.values()) teardownPeer(p.client.id);
          sseChannels.delete(rootId);
        }

        const enc = new TextEncoder();
        let pingTimer: ReturnType<typeof setInterval> | undefined;
        let streamClosed = false;

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const writeRaw = (chunk: string) => {
              if (streamClosed) return;
              try {
                controller.enqueue(enc.encode(chunk));
              } catch {
                cleanupSse();
              }
            };
            const write = (frame: WireFrame) => writeRaw(`data: ${JSON.stringify(frame)}\n\n`);
            const cleanupSse = () => {
              if (streamClosed) return;
              streamClosed = true;
              if (pingTimer) clearInterval(pingTimer);
              const ch = sseChannels.get(rootId);
              if (ch) {
                sseChannels.delete(rootId);
                for (const p of ch.framePeers.values()) teardownPeer(p.client.id);
              }
              try {
                controller.close();
              } catch {}
            };

            const ch = { rootId, extraCtx, write, framePeers: new Map<string, ActivePeer>() };
            sseChannels.set(rootId, ch);
            getOrCreateSsePeer(rootId, undefined);
            write({ t: "hello", v: 1, client: rootClient, services: exposedManifest });

            if (ssePingMs > 0) {
              pingTimer = setInterval(() => writeRaw(": ping\n\n"), ssePingMs);
            }
            req.signal.addEventListener("abort", cleanupSse, { once: true });
          },
          cancel() {
            streamClosed = true;
            if (pingTimer) clearInterval(pingTimer);
            const ch = sseChannels.get(rootId);
            if (ch) {
              sseChannels.delete(rootId);
              for (const p of ch.framePeers.values()) teardownPeer(p.client.id);
            }
          },
        });

        return new Response(body, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            "x-accel-buffering": "no",
            ...cors,
          },
        });
      }

      // 4b. Pure-GET SSE-only endpoint (zero POST required): GET /ipc/events/<op>?topic=<json>
      if (rest.startsWith("events/") && enableSse && req.method === "GET") {
        server?.timeout?.(req, 0);
        const op = decodeURIComponent(rest.slice(7));
        let rawTopic: unknown;
        if (url.searchParams.has("topic")) {
          try {
            rawTopic = JSON.parse(url.searchParams.get("topic")!);
          } catch {
            return Response.json(
              { error: new IpcError("BAD_INPUT", `Invalid JSON in topic query parameter for "${op}"`).toJSON() },
              { status: 400, headers: cors },
            );
          }
        }
        const cid = url.searchParams.get("client") || crypto.randomUUID();
        const client: ClientInfo = { id: `${cid}:sse:${crypto.randomUUID().slice(0, 8)}`, transport: "http" };
        let extraCtx: Record<string, unknown>;
        try {
          extraCtx = await resolveContext({ auth: extractAuth(req), request: req, client });
        } catch (err) {
          const e = reviveError(err, "rejected");
          return Response.json({ error: e.toJSON() }, { status: httpStatusFor(e.code), headers: cors });
        }
        const peer: ActivePeer = { client, extraCtx, ops: new Map(), subs: new Map() };
        peers.set(client.id, peer);
        options.onConnect?.(client);

        const enc = new TextEncoder();
        let closed = false;
        let pingTimer: ReturnType<typeof setInterval> | undefined;

        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const write = (frame: WireFrame) => {
              if (closed) return;
              try {
                controller.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
              } catch {
                finish();
              }
            };
            const finish = () => {
              if (closed) return;
              closed = true;
              if (pingTimer) clearInterval(pingTimer);
              teardownPeer(client.id);
              try {
                controller.close();
              } catch {}
            };
            if (req.signal.aborted) {
              finish();
              return;
            }
            req.signal.addEventListener("abort", finish, { once: true });
            write({ t: "hello", v: 1, client, services: exposedManifest });
            await startSub(
              peer,
              "1",
              op,
              rawTopic,
              {
                sendOk: () => write({ t: "ok", id: 1 }),
                sendItem: (v) => write({ t: "item", id: 1, v }),
                sendEnd: () => {
                  write({ t: "end", id: 1 });
                  finish();
                },
                sendErr: (e) => {
                  write({ t: "err", id: 1, e: e.toJSON() });
                  finish();
                },
              },
              allowed,
              req,
            );
            if (!closed && ssePingMs > 0) {
              pingTimer = setInterval(() => {
                if (!closed) {
                  try {
                    controller.enqueue(enc.encode(": ping\n\n"));
                  } catch {
                    finish();
                  }
                }
              }, ssePingMs);
            }
          },
          cancel() {
            closed = true;
            if (pingTimer) clearInterval(pingTimer);
            teardownPeer(client.id);
          },
        });

        return new Response(body, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            "x-accel-buffering": "no",
            ...cors,
          },
        });
      }

      // 4c. Multiplexed SSE control: POST /ipc/sub, /ipc/cancel, /ipc/frame-close
      if ((rest === "sub" || rest === "cancel" || rest === "frame-close") && enableSse && req.method === "POST") {
        const rootId = req.headers.get("x-ipc-client") ?? "";
        const ch = sseChannels.get(rootId);
        if (!ch) {
          return Response.json({ error: new IpcError("DISCONNECTED", "No active SSE channel for client").toJSON() }, { status: 410, headers: cors });
        }
        const frameName = req.headers.get("x-ipc-frame") || undefined;
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;

        if (rest === "frame-close") {
          const f = String(body.f ?? frameName ?? "");
          const peer = ch.framePeers.get(f);
          if (peer) {
            ch.framePeers.delete(f);
            teardownPeer(peer.client.id);
          }
          return new Response(null, { status: 204, headers: cors });
        }

        const peer = getOrCreateSsePeer(rootId, frameName);
        if (!peer) return new Response(null, { status: 410, headers: cors });

        if (rest === "sub") {
          const id = Number(body.id);
          const op = String(body.op ?? "");
          const regErr = await startSub(
            peer,
            String(id),
            op,
            body.i,
            {
              sendOk: () => ch.write({ t: "ok", id, f: frameName }),
              sendItem: (v) => ch.write({ t: "item", id, v, f: frameName }),
              sendEnd: () => ch.write({ t: "end", id, f: frameName }),
              sendErr: (e) => ch.write({ t: "err", id, e: e.toJSON(), f: frameName }),
            },
            allowed,
            req,
          );
          if (regErr) {
            return Response.json({ error: regErr.toJSON() }, { status: httpStatusFor(regErr.code), headers: cors });
          }
          return new Response(null, { status: 204, headers: cors });
        }

        // cancel
        stopSub(peer, String(body.id));
        return new Response(null, { status: 204, headers: cors });
      }

      // 5. HTTP Call: POST /ipc/call/<op>
      if (rest.startsWith("call/") && enableHttp && req.method === "POST") {
        const op = decodeURIComponent(rest.slice(5));
        const rootId = req.headers.get("x-ipc-client") || `http-${crypto.randomUUID().slice(0, 8)}`;
        const frameName = req.headers.get("x-ipc-frame") || undefined;
        const client: ClientInfo = frameName
          ? { id: `${rootId}:${frameName}`, transport: "http", frame: frameName }
          : { id: rootId, transport: "http" };
        try {
          const extraCtx = await resolveContext({ auth: extractAuth(req), request: req, client });
          const text = await req.text();
          const input = text.length > 0 ? JSON.parse(text) : undefined;
          const result = await executeCall(op, input, client, req.signal, extraCtx, allowed, req);
          if (result === undefined) return new Response(null, { status: 204, headers: cors });
          return Response.json(result, { status: 200, headers: cors });
        } catch (err) {
          const e = reviveError(err, "rejected");
          return Response.json({ error: e.toJSON() }, { status: httpStatusFor(e.code), headers: cors });
        }
      }

      // 6. HTTP NDJSON Stream: POST /ipc/stream/<op>
      if (rest.startsWith("stream/") && enableHttp && req.method === "POST") {
        server?.timeout?.(req, 0);
        const op = decodeURIComponent(rest.slice(7));
        if (allowed && !allowed.has(op)) {
          return Response.json({ error: new IpcError("UNSUPPORTED", `Stream "${op}" is not mounted`).toJSON() }, { status: 404, headers: cors });
        }
        const entry = streamHandlers.get(op);
        if (!entry) {
          return Response.json({ error: new IpcError("UNSUPPORTED", `Unknown stream "${op}"`).toJSON() }, { status: 404, headers: cors });
        }
        const rootId = req.headers.get("x-ipc-client") || `http-${crypto.randomUUID().slice(0, 8)}`;
        const frameName = req.headers.get("x-ipc-frame") || undefined;
        const client: ClientInfo = frameName
          ? { id: `${rootId}:${frameName}`, transport: "http", frame: frameName }
          : { id: rootId, transport: "http" };
        let extraCtx: Record<string, unknown>;
        let validIn: unknown;
        try {
          extraCtx = await resolveContext({ auth: extractAuth(req), request: req, client });
          const text = await req.text();
          const rawIn = text.length > 0 ? JSON.parse(text) : undefined;
          validIn = await validateSchema(entry.spec.input, rawIn, `${op} input`, "rejected");
        } catch (err) {
          const e = reviveError(err, "rejected");
          return Response.json({ error: e.toJSON() }, { status: httpStatusFor(e.code), headers: cors });
        }

        const ac = new AbortController();
        req.signal.addEventListener("abort", () => ac.abort(), { once: true });
        const enc = new TextEncoder();
        const iter = entry.fn(validIn, makeCtx(client, ac.signal, extraCtx, req))[Symbol.asyncIterator]();

        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (ac.signal.aborted) {
              await iter.return?.().catch(() => {});
              try { controller.close(); } catch {}
              return;
            }
            try {
              const step = await iter.next();
              if (step.done) {
                controller.enqueue(enc.encode(JSON.stringify({ t: "end" }) + "\n"));
                controller.close();
              } else {
                controller.enqueue(enc.encode(JSON.stringify({ t: "item", v: step.value }) + "\n"));
              }
            } catch (err) {
              const e = reviveError(err, "unknown");
              try {
                controller.enqueue(enc.encode(JSON.stringify({ t: "err", e: e.toJSON() }) + "\n"));
                controller.close();
              } catch {}
            }
          },
          async cancel() {
            ac.abort();
            await iter.return?.().catch(() => {});
          },
        });

        return new Response(body, {
          headers: {
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-cache",
            "x-accel-buffering": "no",
            ...cors,
          },
        });
      }

      return Response.json({ error: new IpcError("NOT_FOUND", `Route not found: ${url.pathname}`).toJSON() }, { status: 404, headers: cors });
    };

    const websocket = {
      open(ws: BunWsLike) {
        let backpressured = false;
        let drainResolve: (() => void) | null = null;
        const pipe: Pipe = {
          send(text: string) {
            const rc = ws.send(text);
            if (rc === -1) backpressured = true;
          },
          onMessage(cb) {
            ws.data.onMsg = cb;
          },
          onClose(cb) {
            ws.data.onClose = cb;
          },
          close() {
            ws.close();
          },
        };
        ws.data.onDrain = () => {
          backpressured = false;
          if (drainResolve) {
            const r = drainResolve;
            drainResolve = null;
            r();
          }
        };
        attachInternal(pipe, {
          transport: "ws",
          allowed: ws.data.allowed,
          baseAuth: ws.data.auth,
          waitDrain: () =>
            backpressured
              ? new Promise<void>((resolve) => {
                  drainResolve = resolve;
                })
              : Promise.resolve(),
        });
      },
      message(ws: BunWsLike, msg: string | Uint8Array) {
        const text = typeof msg === "string" ? msg : new TextDecoder().decode(msg);
        ws.data.onMsg?.(text);
      },
      close(ws: BunWsLike) {
        ws.data.onClose?.();
      },
      drain(ws: BunWsLike) {
        ws.data.onDrain?.();
      },
    };

    return { base, match, fetch: fetchHandler, websocket };
  }

  return {
    manifest,
    clients: () => [...peers.values()].map((p) => p.client),
    emit: (member: BoundMember<any>, ...args: unknown[]) => dispatchEmit(member.op, args, undefined),
    emitTo: (target: TargetFilter, member: BoundMember<any>, ...args: unknown[]) =>
      dispatchEmit(member.op, args, target),
    attach,
    web,
    fileUrl: registerFile,
    revokeFileUrl,
  };
}

// ============================================================================
// 8. Frontend Transport SPI + Built-in Transports
// ============================================================================

export interface CallOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SignalOpts {
  signal?: AbortSignal;
  onError?: (err: IpcError) => void;
}

export type Unsubscribe = (() => void) & {
  readonly ready: Promise<void>;
  readonly closed: Promise<IpcError | undefined>;
};

export interface DispatchOpts extends CallOpts {
  frame?: string;
}

export interface TransportCapabilities {
  readonly calls: boolean;
  readonly streams: boolean;
  readonly signals: boolean;
}

export interface Transport {
  readonly label: string;
  readonly capabilities: TransportCapabilities;
  readonly services: ServiceManifest | null; // null = accepts any op of supported kinds
  readonly client?: ClientInfo;
  readonly state: "connecting" | "open" | "reconnecting" | "closed";
  connect?(): Promise<void>;
  onStateChange?(cb: () => void): () => void;
  call?(op: string, input: unknown, opts: DispatchOpts): Promise<unknown>;
  stream?(op: string, input: unknown, opts: DispatchOpts): AsyncIterable<unknown>;
  subscribe?(
    op: string,
    topic: unknown,
    onItem: (value: unknown) => void,
    opts: { signal?: AbortSignal; frame?: string },
  ): Unsubscribe;
  closeFrame?(frame: string): void;
  close?(): void;
}

export function makeUnsubscribe(
  teardown: () => void,
  readyPromise: Promise<void>,
  closedPromise: Promise<IpcError | undefined>,
): Unsubscribe {
  // Suppress unhandled rejection warnings when a caller ignores `sub.ready`,
  // while keeping `sub.ready` rejected for callers that DO await or catch it.
  readyPromise.catch(() => {});
  const fn = (() => teardown()) as (() => void) & {
    ready: Promise<void>;
    closed: Promise<IpcError | undefined>;
  };
  fn.ready = readyPromise;
  fn.closed = closedPromise;
  return fn;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number | undefined): {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
} {
  const ac = new AbortController();
  let didTimeout = false;
  const onAbort = () => ac.abort();
  if (signal?.aborted) ac.abort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const timer =
    timeoutMs !== undefined
      ? setTimeout(() => {
          didTimeout = true;
          ac.abort();
        }, timeoutMs)
      : undefined;
  return {
    signal: ac.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

export interface ReconnectOpts {
  initialMs?: number;
  maxMs?: number;
}

function normalizeReconnect(opt: boolean | ReconnectOpts | undefined, defaultEnabled: boolean): ReconnectOpts | null {
  if (opt === false) return null;
  if (opt === true) return { initialMs: 250, maxMs: 5_000 };
  if (opt && typeof opt === "object") {
    return { initialMs: opt.initialMs ?? 250, maxMs: opt.maxMs ?? 5_000 };
  }
  return defaultEnabled ? { initialMs: 250, maxMs: 5_000 } : null;
}

function backoffDelay(attempt: number, cfg: ReconnectOpts): number {
  const base = Math.min(cfg.maxMs ?? 5_000, (cfg.initialMs ?? 250) * Math.pow(2, Math.min(attempt, 10)));
  const jitter = base * (0.8 + Math.random() * 0.4);
  return Math.max(10, Math.round(jitter));
}

function isPermanentHelloError(err: IpcError): boolean {
  return err.code === "UNAUTHENTICATED" || err.code === "FORBIDDEN" || err.code === "VERSION";
}

// --- 8A. Pipe Transport (WS, Sweetview, Electron, Tauri, wry, Qt, iframe, memory) ---

export function pipeTransport(
  pipeOrFactory: Pipe | (() => Pipe | Promise<Pipe>),
  opts: {
    label?: string;
    clientId?: string;
    auth?: () => Record<string, string> | Promise<Record<string, string>>;
    capabilities?: Partial<TransportCapabilities>;
    reconnect?: boolean | ReconnectOpts;
  } = {},
): Transport {
  const isFactory = typeof pipeOrFactory === "function";
  const reconnectCfg = isFactory ? normalizeReconnect(opts.reconnect, false) : null;

  let pipe: Pipe | null = null;
  let state: Transport["state"] = "connecting";
  let explicitlyClosed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let services: ServiceManifest | null = {};
  let clientInfo: ClientInfo | undefined;
  let nextId = 1;
  let nextSubHandle = 1;
  const clientId = opts.clientId ?? crypto.randomUUID();
  const stateListeners = new Set<() => void>();
  let caps: TransportCapabilities = {
    calls: opts.capabilities?.calls ?? true,
    streams: opts.capabilities?.streams ?? true,
    signals: opts.capabilities?.signals ?? true,
  };

  type PendingCall = { kind: "call"; resolve: (v: unknown) => void; reject: (e: IpcError) => void };
  type PendingStream = { kind: "stream"; queue: AsyncStreamQueue<unknown> };
  interface ActiveSub {
    readonly handleId: number;
    readonly op: string;
    readonly topic: unknown;
    readonly frame?: string;
    readonly onItem: (v: unknown) => void;
    readonly markReady: () => void;
    readonly finish: (e?: IpcError, cancelled?: boolean) => void;
    wireId: number | null;
    confirmed: boolean;
  }

  // Calls & streams fail on disconnect and are NEVER replayed or restarted.
  const pendingOps = new Map<string, PendingCall | PendingStream>();
  // Signal subscriptions stay logically active across unexpected reconnects until
  // unsubscribed, aborted, permanently rejected, ended by server, or explicitly closed.
  const activeSubs = new Map<number, ActiveSub>();
  const wireSubs = new Map<string, ActiveSub>();

  const setState = (s: Transport["state"]) => {
    if (state === s) return;
    state = s;
    for (const fn of stateListeners) fn();
  };

  const opKey = (id: number, frame?: string) => (frame ? `${frame}:${id}` : String(id));

  const failPendingOps = (err: IpcError) => {
    for (const entry of pendingOps.values()) {
      if (entry.kind === "call") entry.reject(err);
      else entry.queue.fail(err);
    }
    pendingOps.clear();
  };

  const closeAllSubs = (err?: IpcError, cancelled = false) => {
    wireSubs.clear();
    for (const sub of [...activeSubs.values()]) sub.finish(err, cancelled);
    activeSubs.clear();
  };

  const send = (frame: WireFrame) => {
    pipe?.send(JSON.stringify(frame));
  };

  const attachWireSub = (sub: ActiveSub) => {
    const id = nextId++;
    const key = opKey(id, sub.frame);
    sub.wireId = id;
    sub.confirmed = false;
    wireSubs.set(key, sub);
    send({ t: "sub", id, op: sub.op, i: sub.topic, f: sub.frame });
  };

  const restoreAllSubs = () => {
    wireSubs.clear();
    for (const sub of [...activeSubs.values()]) {
      attachWireSub(sub);
    }
  };

  const openOnce = async (): Promise<void> => {
    const nextPipe = typeof pipeOrFactory === "function" ? await pipeOrFactory() : pipeOrFactory;
    if (explicitlyClosed) {
      nextPipe.close?.("Client closed");
      throw new IpcError("DISCONNECTED", "Client closed", { outcome: "not-sent" });
    }
    pipe = nextPipe;
    const auth = opts.auth ? await opts.auth() : undefined;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const myPipe = nextPipe;

      myPipe.onMessage((raw) => {
        if (pipe !== myPipe) return;
        let frame: WireFrame;
        try {
          frame = JSON.parse(raw) as WireFrame;
        } catch {
          return;
        }
        if (frame.t === "hello") {
          const hello = frame as ServerHelloFrame;
          if (!settled) {
            settled = true;
            if (hello.error) {
              const err = reviveError(hello.error, "rejected");
              pipe = null;
              myPipe.close?.(err.message);
              reject(err);
            } else {
              services = hello.services === undefined ? {} : hello.services;
              if (hello.caps) {
                caps = {
                  calls: caps.calls && hello.caps.calls,
                  streams: caps.streams && hello.caps.streams,
                  signals: caps.signals && hello.caps.signals,
                };
              }
              clientInfo = hello.client;
              reconnectAttempt = 0;
              setState("open");
              restoreAllSubs();
              resolve();
            }
          }
          return;
        }
        if (frame.t === "frame_close") return;
        const key = opKey((frame as { id: number }).id, (frame as { f?: string }).f);

        const opEntry = pendingOps.get(key);
        if (opEntry) {
          if (frame.t === "ok" && opEntry.kind === "call") {
            pendingOps.delete(key);
            opEntry.resolve(frame.v);
          } else if (frame.t === "err") {
            pendingOps.delete(key);
            const err = reviveError(frame.e, "rejected");
            if (opEntry.kind === "call") opEntry.reject(err);
            else opEntry.queue.fail(err);
          } else if (frame.t === "item" && opEntry.kind === "stream") {
            opEntry.queue.push(frame.v);
          } else if (frame.t === "end" && opEntry.kind === "stream") {
            pendingOps.delete(key);
            opEntry.queue.end();
          }
          return;
        }

        const sub = wireSubs.get(key);
        if (!sub) return;
        if (frame.t === "ok") {
          sub.confirmed = true;
          sub.markReady();
        } else if (frame.t === "item") {
          try {
            sub.onItem(frame.v);
          } catch (err) {
            wireSubs.delete(key);
            sub.wireId = null;
            send({ t: "cancel", id: frame.id, f: frame.f });
            sub.finish(reviveError(err, "unknown"));
          }
        } else if (frame.t === "end") {
          wireSubs.delete(key);
          sub.wireId = null;
          sub.finish(undefined);
        } else if (frame.t === "err") {
          wireSubs.delete(key);
          sub.wireId = null;
          sub.finish(reviveError(frame.e, "rejected"));
        }
      });

      myPipe.onClose?.((reason) => {
        if (pipe !== myPipe) return;
        pipe = null;
        const err = new IpcError("DISCONNECTED", reason || "Pipe closed", { outcome: "unknown" });
        failPendingOps(err);
        wireSubs.clear();
        for (const sub of activeSubs.values()) {
          sub.wireId = null;
          sub.confirmed = false;
        }

        if (!settled) {
          settled = true;
          reject(err);
          return;
        }

        if (!explicitlyClosed && reconnectCfg) {
          setState("reconnecting");
          scheduleReconnect();
        } else {
          setState("closed");
          closeAllSubs(explicitlyClosed ? undefined : err, explicitlyClosed);
        }
      });

      send({ t: "hello", v: 1, client: clientId, auth });
    });
  };

  const scheduleReconnect = () => {
    if (explicitlyClosed || !reconnectCfg || reconnectTimer) return;
    const delay = backoffDelay(reconnectAttempt++, reconnectCfg);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (explicitlyClosed) return;
      void openOnce().catch((err) => {
        if (explicitlyClosed) return;
        const ipcErr = reviveError(err, "unknown");
        if (isPermanentHelloError(ipcErr)) {
          setState("closed");
          closeAllSubs(ipcErr);
          return;
        }
        setState("reconnecting");
        scheduleReconnect();
      });
    }, delay);
  };

  let connectPromise: Promise<void> | null = null;

  const connect = (): Promise<void> => {
    if (connectPromise) return connectPromise;
    connectPromise = openOnce().catch((err) => {
      explicitlyClosed = true;
      setState("closed");
      throw err;
    });
    return connectPromise;
  };

  return {
    label: opts.label ?? "pipe",
    get capabilities() {
      return caps;
    },
    get services() {
      return services;
    },
    get client() {
      return clientInfo;
    },
    get state() {
      return state;
    },
    connect,
    onStateChange(cb) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    call(op, input, dispatchOpts) {
      if (dispatchOpts.signal?.aborted) {
        return Promise.reject(new IpcError("CANCELLED", "Aborted before send", { outcome: "not-sent" }));
      }
      if (state === "reconnecting") {
        return Promise.reject(new IpcError("OFFLINE", "Transport is reconnecting", { outcome: "not-sent" }));
      }
      if (state !== "open") {
        return Promise.reject(new IpcError("DISCONNECTED", "Pipe is not open", { outcome: "not-sent" }));
      }
      const id = nextId++;
      const key = opKey(id, dispatchOpts.frame);
      const { signal, timedOut, cleanup } = withTimeout(dispatchOpts.signal, dispatchOpts.timeoutMs);

      return new Promise((resolve, reject) => {
        const onAbort = () => {
          if (!pendingOps.delete(key)) return;
          cleanup();
          send({ t: "cancel", id, f: dispatchOpts.frame });
          reject(
            new IpcError(timedOut() ? "TIMEOUT" : "CANCELLED", timedOut() ? "Call timed out" : "Call cancelled", {
              outcome: "unknown",
            }),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pendingOps.set(key, {
          kind: "call",
          resolve: (v) => {
            cleanup();
            resolve(v);
          },
          reject: (e) => {
            cleanup();
            reject(e);
          },
        });
        send({ t: "call", id, op, i: input, f: dispatchOpts.frame });
      });
    },
    stream(op, input, dispatchOpts) {
      const id = nextId++;
      const key = opKey(id, dispatchOpts.frame);
      const { signal, timedOut, cleanup } = withTimeout(dispatchOpts.signal, dispatchOpts.timeoutMs);
      const queue = new AsyncStreamQueue<unknown>(
        () => {
          cleanup();
          if (pendingOps.delete(key)) send({ t: "cancel", id, f: dispatchOpts.frame });
        },
        (n) => {
          if (pendingOps.has(key)) send({ t: "credit", id, n, f: dispatchOpts.frame });
        },
      );

      if (dispatchOpts.signal?.aborted) {
        cleanup();
        queue.fail(new IpcError("CANCELLED", "Aborted before start", { outcome: "not-sent" }));
        return queue;
      }
      if (state === "reconnecting") {
        cleanup();
        queue.fail(new IpcError("OFFLINE", "Transport is reconnecting", { outcome: "not-sent" }));
        return queue;
      }
      if (state !== "open") {
        cleanup();
        queue.fail(new IpcError("DISCONNECTED", "Pipe is not open", { outcome: "not-sent" }));
        return queue;
      }

      signal.addEventListener(
        "abort",
        () => {
          if (pendingOps.delete(key)) send({ t: "cancel", id, f: dispatchOpts.frame });
          queue.fail(
            new IpcError(timedOut() ? "TIMEOUT" : "CANCELLED", timedOut() ? "Stream timed out" : "Stream cancelled", {
              outcome: "unknown",
            }),
          );
        },
        { once: true },
      );

      pendingOps.set(key, { kind: "stream", queue });
      send({ t: "stream", id, op, i: input, f: dispatchOpts.frame });
      return queue;
    },
    subscribe(op, topic, onItem, subOpts) {
      let resolveReady!: () => void;
      let rejectReady!: (err: IpcError) => void;
      const ready = new Promise<void>((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });
      let resolveClosed!: (err: IpcError | undefined) => void;
      const closed = new Promise<IpcError | undefined>((r) => (resolveClosed = r));

      if (subOpts.signal?.aborted) {
        rejectReady(new IpcError("CANCELLED", "Aborted before subscribe", { outcome: "not-sent" }));
        resolveClosed(undefined);
        return makeUnsubscribe(() => {}, ready, closed);
      }
      if (state === "closed") {
        const err = new IpcError("DISCONNECTED", "Pipe is closed", { outcome: "not-sent" });
        rejectReady(err);
        resolveClosed(err);
        return makeUnsubscribe(() => {}, ready, closed);
      }

      const handleId = nextSubHandle++;
      let done = false;
      let readySettled = false;
      const sub: ActiveSub = {
        handleId,
        op,
        topic,
        frame: subOpts.frame,
        onItem,
        wireId: null,
        confirmed: false,
        markReady: () => {
          if (done || readySettled) return;
          readySettled = true;
          resolveReady();
        },
        finish: (err?: IpcError, cancelled = false) => {
          if (done) return;
          done = true;
          const hadWire = sub.wireId !== null;
          activeSubs.delete(handleId);
          if (sub.wireId !== null) {
            wireSubs.delete(opKey(sub.wireId, sub.frame));
            sub.wireId = null;
          }
          sub.confirmed = false;
          subOpts.signal?.removeEventListener("abort", unsub);
          if (!readySettled) {
            readySettled = true;
            rejectReady(
              err ??
                (cancelled
                  ? new IpcError("CANCELLED", "Unsubscribed before registration completed", {
                      outcome: hadWire ? "unknown" : "not-sent",
                    })
                  : new IpcError("DISCONNECTED", "Subscription ended before registration was confirmed", {
                      outcome: "unknown",
                    })),
            );
          }
          resolveClosed(err);
        },
      };

      const unsub = () => {
        if (done) return;
        const wid = sub.wireId;
        sub.finish(undefined, true);
        if (wid !== null && state === "open") {
          send({ t: "cancel", id: wid, f: sub.frame });
        }
      };

      activeSubs.set(handleId, sub);
      subOpts.signal?.addEventListener("abort", unsub, { once: true });
      if (state === "open") attachWireSub(sub);
      return makeUnsubscribe(unsub, ready, closed);
    },
    closeFrame(frame) {
      for (const [k, entry] of [...pendingOps.entries()]) {
        if (k.startsWith(`${frame}:`)) {
          pendingOps.delete(k);
          const err = new IpcError("CANCELLED", "Frame closed", { outcome: "unknown" });
          if (entry.kind === "call") entry.reject(err);
          else entry.queue.fail(err);
        }
      }
      for (const sub of [...activeSubs.values()]) {
        if (sub.frame === frame) sub.finish(undefined, true);
      }
      if (state === "open") send({ t: "frame_close", f: frame });
    },
    close() {
      explicitlyClosed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const p = pipe;
      pipe = null;
      p?.close?.("Client closed");
      setState("closed");
      failPendingOps(new IpcError("DISCONNECTED", "Client closed", { outcome: "unknown" }));
      closeAllSubs(undefined, true);
    },
  };
}

// --- 8B. WebSocket Transport ---

export function wsTransport(
  url: string,
  opts: {
    clientId?: string;
    auth?: () => Record<string, string> | Promise<Record<string, string>>;
    capabilities?: Partial<TransportCapabilities>;
    reconnect?: boolean | ReconnectOpts;
  } = {},
): Transport {
  const clientId = opts.clientId ?? crypto.randomUUID();
  return pipeTransport(
    () =>
      new Promise<Pipe>((resolve, reject) => {
        const sep = url.includes("?") ? "&" : "?";
        const ws = new WebSocket(`${url}${sep}client=${encodeURIComponent(clientId)}`);
        const msgCbs = new Set<(t: string) => void>();
        const closeCbs = new Set<(r?: string) => void>();
        let opened = false;

        ws.addEventListener("open", () => {
          opened = true;
          resolve({
            send: (text) => {
              if (ws.readyState === WebSocket.OPEN) ws.send(text);
            },
            onMessage: (cb) => {
              msgCbs.add(cb);
              return () => msgCbs.delete(cb);
            },
            onClose: (cb) => {
              closeCbs.add(cb);
              return () => closeCbs.delete(cb);
            },
            close: () => ws.close(),
          });
        });

        ws.addEventListener("message", (ev) => {
          const text = typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
          for (const fn of [...msgCbs]) fn(text);
        });

        ws.addEventListener("error", () => {
          if (!opened) reject(new IpcError("DISCONNECTED", `WebSocket connect failed: ${url}`, { outcome: "not-sent" }));
        });

        ws.addEventListener("close", () => {
          for (const fn of [...closeCbs]) fn("WebSocket closed");
        });
      }),
    { label: "ws", clientId, auth: opts.auth, capabilities: opts.capabilities, reconnect: opts.reconnect ?? true },
  );
}

// --- 8C. HTTP JSON + NDJSON Stream Transport ---

export function httpTransport(opts: {
  baseUrl: string;
  clientId?: string;
  auth?: () => Record<string, string> | Promise<Record<string, string>>;
  services?: ServiceManifest | null;
  streams?: boolean;
}): Transport {
  const base = opts.baseUrl.replace(/\/$/, "");
  const clientId = opts.clientId ?? crypto.randomUUID();
  let services: ServiceManifest | null = opts.services ?? null;
  const allowStreams = opts.streams ?? true;

  const buildHeaders = async (frame?: string, json = true): Promise<Record<string, string>> => {
    const extra = opts.auth ? await opts.auth() : {};
    const h: Record<string, string> = { ...extra, "x-ipc-client": clientId };
    if (json) h["content-type"] = "application/json";
    if (frame) h["x-ipc-frame"] = frame;
    return h;
  };

  return {
    label: "http",
    capabilities: { calls: true, streams: allowStreams, signals: false },
    get services() {
      return services;
    },
    client: { id: clientId, transport: "http" },
    state: "open",
    async call(op, input, dispatchOpts) {
      if (dispatchOpts.signal?.aborted) {
        throw new IpcError("CANCELLED", "Aborted before send", { outcome: "not-sent" });
      }
      const { signal, timedOut, cleanup } = withTimeout(dispatchOpts.signal, dispatchOpts.timeoutMs);
      let dispatched = false;
      try {
        const headers = await buildHeaders(dispatchOpts.frame, true);
        dispatched = true;
        const res = await fetch(`${base}/call/${encodeURIComponent(op)}`, {
          method: "POST",
          headers,
          body: input === undefined ? "" : JSON.stringify(input),
          signal,
        });
        if (res.status === 204) return undefined;
        const text = await res.text();
        let parsed: unknown;
        try {
          parsed = text.length > 0 ? JSON.parse(text) : undefined;
        } catch {
          throw new IpcError("INTERNAL", `Malformed JSON from ${op} (${res.status})`, { outcome: "unknown" });
        }
        if (!res.ok) {
          const rawErr = parsed && typeof parsed === "object" && "error" in parsed ? (parsed as { error: unknown }).error : parsed;
          throw reviveError(rawErr, res.status >= 500 ? "unknown" : "rejected");
        }
        return parsed;
      } catch (err) {
        if (isIpcError(err)) throw err;
        if (signal.aborted) {
          throw new IpcError(timedOut() ? "TIMEOUT" : "CANCELLED", timedOut() ? "HTTP call timed out" : "HTTP call cancelled", {
            outcome: dispatched ? "unknown" : "not-sent",
          });
        }
        throw new IpcError("DISCONNECTED", err instanceof Error ? err.message : String(err), {
          outcome: dispatched ? "unknown" : "not-sent",
        });
      } finally {
        cleanup();
      }
    },
    stream(op, input, dispatchOpts) {
      const { signal, timedOut, cleanup } = withTimeout(dispatchOpts.signal, dispatchOpts.timeoutMs);
      const localAbort = new AbortController();
      signal.addEventListener("abort", () => localAbort.abort(), { once: true });

      const queue = new AsyncStreamQueue<unknown>(() => {
        cleanup();
        localAbort.abort();
      });

      if (dispatchOpts.signal?.aborted) {
        cleanup();
        queue.fail(new IpcError("CANCELLED", "Aborted before start", { outcome: "not-sent" }));
        return queue;
      }

      void (async () => {
        let dispatched = false;
        try {
          const headers = await buildHeaders(dispatchOpts.frame, true);
          dispatched = true;
          const res = await fetch(`${base}/stream/${encodeURIComponent(op)}`, {
            method: "POST",
            headers,
            body: input === undefined ? "" : JSON.stringify(input),
            signal: localAbort.signal,
          });
          if (!res.ok) {
            const body = await res.json().catch(() => null);
            const rawErr = body && typeof body === "object" && "error" in body ? (body as { error: unknown }).error : body;
            queue.fail(reviveError(rawErr, res.status >= 500 ? "unknown" : "rejected"));
            return;
          }
          if (!res.body) {
            queue.end();
            return;
          }
          const reader = res.body.getReader();
          const onCancelReader = () => void reader.cancel().catch(() => {});
          localAbort.signal.addEventListener("abort", onCancelReader, { once: true });
          const dec = new TextDecoder();
          let buf = "";
          try {
            while (!localAbort.signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let nl: number;
              while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) continue;
                const msg = JSON.parse(line) as { t: string; v?: unknown; e?: WireError };
                if (msg.t === "item") queue.push(msg.v);
                else if (msg.t === "end") {
                  queue.end();
                  return;
                } else if (msg.t === "err") {
                  queue.fail(reviveError(msg.e, "unknown"));
                  return;
                }
              }
            }
          } finally {
            localAbort.signal.removeEventListener("abort", onCancelReader);
            reader.releaseLock();
          }
          queue.end();
        } catch (err) {
          if (localAbort.signal.aborted) {
            if (signal.aborted) {
              queue.fail(
                new IpcError(timedOut() ? "TIMEOUT" : "CANCELLED", timedOut() ? "Stream timed out" : "Stream cancelled", {
                  outcome: dispatched ? "unknown" : "not-sent",
                }),
              );
            }
            return;
          }
          queue.fail(new IpcError("DISCONNECTED", err instanceof Error ? err.message : String(err), { outcome: "unknown" }));
        } finally {
          cleanup();
        }
      })();

      return queue;
    },
  };
}

// --- 8D. SSE Transport (1-Connection Multiplexed OR Pure-GET SSE-Only) ---

async function consumeSse(
  res: Response,
  signal: AbortSignal,
  onFrame: (frame: WireFrame) => void,
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  if (signal.aborted) {
    onAbort();
    reader.releaseLock();
    return;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  const dec = new TextDecoder();
  let buf = "";
  let dataLines: string[] = [];

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true }).replaceAll("\r\n", "\n");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line === "") {
          if (dataLines.length > 0) {
            const payload = dataLines.join("\n");
            dataLines = [];
            try {
              onFrame(JSON.parse(payload) as WireFrame);
            } catch {}
          }
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export function sseTransport(opts: {
  baseUrl: string;
  clientId?: string;
  /** Default true (1 shared SSE stream + POST /sub). Set false for pure-GET SSE-only servers. */
  multiplex?: boolean;
  auth?: () => Record<string, string> | Promise<Record<string, string>>;
  services?: ServiceManifest | null;
  reconnect?: boolean | ReconnectOpts;
}): Transport {
  const base = opts.baseUrl.replace(/\/$/, "");
  const clientId = opts.clientId ?? crypto.randomUUID();
  const multiplex = opts.multiplex ?? true;
  const reconnectCfg = normalizeReconnect(opts.reconnect, true);
  let services: ServiceManifest | null = opts.services ?? null;
  let clientInfo: ClientInfo | undefined = { id: clientId, transport: "http" };
  let state: Transport["state"] = multiplex ? "connecting" : "open";
  let explicitlyClosed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  const stateListeners = new Set<() => void>();
  let nextSubId = 1;
  let nextHandleId = 1;
  let rootAc: AbortController | null = null;

  interface SseActiveSub {
    readonly handleId: number;
    readonly op: string;
    readonly topic: unknown;
    readonly frame?: string;
    readonly onItem: (v: unknown) => void;
    readonly markReady: () => void;
    readonly finish: (e?: IpcError, cancelled?: boolean) => void;
    readonly isDone: () => boolean;
    wireId: number | null;
    confirmed: boolean;
  }

  const activeSubs = new Map<number, SseActiveSub>();
  const wireSubs = new Map<string, SseActiveSub>();
  const pureGetStops = new Set<() => void>();

  const setState = (s: Transport["state"]) => {
    if (state === s) return;
    state = s;
    for (const fn of stateListeners) fn();
  };

  const subKey = (id: number, frame?: string) => (frame ? `${frame}:${id}` : String(id));

  const postCtrl = async (path: string, body: unknown, frame?: string) => {
    const auth = opts.auth ? await opts.auth() : {};
    const headers: Record<string, string> = {
      ...auth,
      "content-type": "application/json",
      "x-ipc-client": clientId,
    };
    if (frame) headers["x-ipc-frame"] = frame;
    let res: Response;
    try {
      res = await fetch(`${base}/${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new IpcError("DISCONNECTED", err instanceof Error ? err.message : String(err), { outcome: "unknown" });
    }
    if (!res.ok) {
      const json = await res.json().catch(() => null);
      const rawErr = json && typeof json === "object" && "error" in json ? (json as { error: unknown }).error : json;
      throw reviveError(rawErr, res.status === 410 ? "unknown" : "rejected");
    }
  };

  const sendSubToServer = (sub: SseActiveSub) => {
    const id = nextSubId++;
    const key = subKey(id, sub.frame);
    sub.wireId = id;
    sub.confirmed = false;
    wireSubs.set(key, sub);
    void postCtrl("sub", { id, op: sub.op, i: sub.topic }, sub.frame).then(
      () => {
        // If caller unsubscribed while POST /ipc/sub was in flight, cancel on server so nothing leaks.
        if (sub.isDone() && state === "open") {
          void postCtrl("cancel", { id }, sub.frame).catch(() => {});
        }
      },
      (err) => {
        if (sub.isDone()) return;
        const ipcErr = reviveError(err, "unknown");
        // Transient 410 / network drop while SSE is reconnecting -> stay logically active for restore!
        if (ipcErr.code === "DISCONNECTED" && reconnectCfg && !explicitlyClosed) return;
        sub.finish(ipcErr);
      },
    );
  };

  const restoreMultiplexSubs = () => {
    wireSubs.clear();
    for (const sub of [...activeSubs.values()]) {
      sendSubToServer(sub);
    }
  };

  const openMultiplexOnce = (): Promise<void> =>
    new Promise<void>(async (resolve, reject) => {
      if (explicitlyClosed) {
        reject(new IpcError("DISCONNECTED", "SSE client closed", { outcome: "not-sent" }));
        return;
      }
      const ac = new AbortController();
      rootAc = ac;
      let settled = false;
      try {
        const auth = opts.auth ? await opts.auth() : {};
        const res = await fetch(`${base}/events?client=${encodeURIComponent(clientId)}`, {
          headers: { ...auth, accept: "text/event-stream" },
          signal: ac.signal,
        });
        if (!res.ok) {
          const json = await res.json().catch(() => null);
          const err = reviveError(json?.error ?? json, "rejected");
          settled = true;
          reject(err);
          return;
        }
        void consumeSse(res, ac.signal, (frame) => {
          if (rootAc !== ac) return;
          if (frame.t === "hello") {
            const hello = frame as ServerHelloFrame;
            if (hello.services !== undefined) services = hello.services;
            if (hello.client) clientInfo = hello.client;
            if (!settled) {
              settled = true;
              reconnectAttempt = 0;
              setState("open");
              restoreMultiplexSubs();
              resolve();
            }
            return;
          }
          if (frame.t === "ok" || frame.t === "item" || frame.t === "end" || frame.t === "err") {
            const key = subKey(frame.id, frame.f);
            const sub = wireSubs.get(key);
            if (!sub) return;
            if (frame.t === "ok") {
              sub.confirmed = true;
              sub.markReady();
            } else if (frame.t === "item") {
              sub.onItem(frame.v);
            } else if (frame.t === "end") {
              sub.finish(undefined);
            } else {
              sub.finish(reviveError(frame.e, "rejected"));
            }
          }
        })
          .catch(() => {})
          .finally(() => {
            if (rootAc !== ac) return;
            rootAc = null;
            wireSubs.clear();
            for (const sub of activeSubs.values()) {
              sub.wireId = null;
              sub.confirmed = false;
            }
            const err = new IpcError("DISCONNECTED", "SSE stream closed", { outcome: "unknown" });
            if (!settled) {
              settled = true;
              reject(err);
              return;
            }
            if (!explicitlyClosed && reconnectCfg) {
              setState("reconnecting");
              scheduleMultiplexReconnect();
            } else {
              setState("closed");
              for (const sub of [...activeSubs.values()]) sub.finish(explicitlyClosed ? undefined : err, explicitlyClosed);
              activeSubs.clear();
            }
          });
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(new IpcError("DISCONNECTED", err instanceof Error ? err.message : String(err), { outcome: "not-sent" }));
        }
      }
    });

  const scheduleMultiplexReconnect = () => {
    if (explicitlyClosed || !reconnectCfg || reconnectTimer) return;
    const delay = backoffDelay(reconnectAttempt++, reconnectCfg);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (explicitlyClosed) return;
      void openMultiplexOnce().catch((err) => {
        if (explicitlyClosed) return;
        const ipcErr = reviveError(err, "unknown");
        if (isPermanentHelloError(ipcErr)) {
          setState("closed");
          for (const sub of [...activeSubs.values()]) sub.finish(ipcErr);
          activeSubs.clear();
          return;
        }
        setState("reconnecting");
        scheduleMultiplexReconnect();
      });
    }, delay);
  };

  let connectPromise: Promise<void> | null = null;

  const connect = (): Promise<void> => {
    if (!multiplex) {
      setState("open");
      return Promise.resolve();
    }
    if (connectPromise) return connectPromise;
    connectPromise = openMultiplexOnce().catch((err) => {
      explicitlyClosed = true;
      rootAc?.abort();
      rootAc = null;
      setState("closed");
      throw err;
    });
    return connectPromise;
  };

  return {
    label: "sse",
    capabilities: { calls: false, streams: false, signals: true },
    get services() {
      return services;
    },
    get client() {
      return clientInfo;
    },
    get state() {
      return state;
    },
    connect,
    onStateChange(cb) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    subscribe(op, topic, onItem, subOpts) {
      let resolveReady!: () => void;
      let rejectReady!: (e: IpcError) => void;
      const ready = new Promise<void>((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });
      let resolveClosed!: (e: IpcError | undefined) => void;
      const closed = new Promise<IpcError | undefined>((r) => (resolveClosed = r));

      if (subOpts.signal?.aborted) {
        rejectReady(new IpcError("CANCELLED", "Aborted before subscribe", { outcome: "not-sent" }));
        resolveClosed(undefined);
        return makeUnsubscribe(() => {}, ready, closed);
      }
      if (explicitlyClosed || state === "closed") {
        const err = new IpcError("DISCONNECTED", "SSE channel is closed", { outcome: "not-sent" });
        rejectReady(err);
        resolveClosed(err);
        return makeUnsubscribe(() => {}, ready, closed);
      }

      if (!multiplex) {
        // Pure-GET SSE-only subscription (zero POST endpoints required, auto-recovers on unexpected drop)
        let currentAc: AbortController | null = null;
        let backoffTimer: ReturnType<typeof setTimeout> | null = null;
        let wakeBackoff: (() => void) | null = null;
        let done = false;
        let readySettled = false;
        let everSent = false;
        let confirmed = false;
        let attempt = 0;

        const markReady = () => {
          if (done || readySettled) return;
          readySettled = true;
          resolveReady();
        };

        const finish = (err?: IpcError, cancelled = false) => {
          if (done) return;
          done = true;
          confirmed = false;
          if (backoffTimer) {
            clearTimeout(backoffTimer);
            backoffTimer = null;
          }
          if (wakeBackoff) {
            const w = wakeBackoff;
            wakeBackoff = null;
            w();
          }
          pureGetStops.delete(unsub);
          currentAc?.abort();
          subOpts.signal?.removeEventListener("abort", unsub);
          if (!readySettled) {
            readySettled = true;
            rejectReady(
              err ??
                (cancelled
                  ? new IpcError("CANCELLED", "Unsubscribed before registration completed", {
                      outcome: everSent ? "unknown" : "not-sent",
                    })
                  : new IpcError("DISCONNECTED", "SSE stream ended before registration was confirmed", {
                      outcome: "unknown",
                    })),
            );
          }
          resolveClosed(err);
        };
        const unsub = () => finish(undefined, true);
        pureGetStops.add(unsub);
        subOpts.signal?.addEventListener("abort", unsub, { once: true });

        void (async () => {
          while (!done && !explicitlyClosed) {
            currentAc = new AbortController();
            confirmed = false;
            try {
              const auth = opts.auth ? await opts.auth() : {};
              if (done || explicitlyClosed) return;
              const qs = new URLSearchParams({ client: clientId });
              if (topic !== undefined) qs.set("topic", JSON.stringify(topic));
              everSent = true;
              const res = await fetch(`${base}/events/${encodeURIComponent(op)}?${qs.toString()}`, {
                headers: { ...auth, accept: "text/event-stream" },
                signal: currentAc.signal,
              });
              if (!res.ok) {
                const json = await res.json().catch(() => null);
                const err = reviveError(json?.error ?? json, "rejected");
                if (res.status >= 400 && res.status < 500) {
                  finish(err);
                  return;
                }
                throw err;
              }
              await consumeSse(res, currentAc.signal, (frame) => {
                if (frame.t === "ok") {
                  confirmed = true;
                  attempt = 0;
                  markReady();
                } else if (frame.t === "item") {
                  onItem(frame.v);
                } else if (frame.t === "end") {
                  finish(undefined);
                } else if (frame.t === "err") {
                  finish(reviveError(frame.e, "rejected"));
                }
              });
              if (done || explicitlyClosed) return;
              if (!reconnectCfg) {
                finish(
                  new IpcError(
                    "DISCONNECTED",
                    confirmed ? "SSE stream ended" : "SSE stream ended before registration was confirmed",
                    { outcome: "unknown" },
                  ),
                );
                return;
              }
            } catch (err) {
              if (done || explicitlyClosed) return;
              if (!reconnectCfg) {
                finish(new IpcError("DISCONNECTED", err instanceof Error ? err.message : String(err), { outcome: "unknown" }));
                return;
              }
            }
            if (!done && !explicitlyClosed && reconnectCfg) {
              await new Promise<void>((r) => {
                wakeBackoff = r;
                backoffTimer = setTimeout(() => {
                  backoffTimer = null;
                  wakeBackoff = null;
                  r();
                }, backoffDelay(attempt++, reconnectCfg));
              });
            }
          }
        })();

        return makeUnsubscribe(unsub, ready, closed);
      }

      // Multiplexed 1-connection SSE (stays logically active across reconnects)
      const handleId = nextHandleId++;
      let done = false;
      let readySettled = false;
      const sub: SseActiveSub = {
        handleId,
        op,
        topic,
        frame: subOpts.frame,
        onItem,
        wireId: null,
        confirmed: false,
        isDone: () => done,
        markReady: () => {
          if (done || readySettled) return;
          readySettled = true;
          resolveReady();
        },
        finish: (err?: IpcError, cancelled = false) => {
          if (done) return;
          done = true;
          const hadWire = sub.wireId !== null;
          activeSubs.delete(handleId);
          if (sub.wireId !== null) {
            wireSubs.delete(subKey(sub.wireId, sub.frame));
            sub.wireId = null;
          }
          sub.confirmed = false;
          subOpts.signal?.removeEventListener("abort", unsub);
          if (!readySettled) {
            readySettled = true;
            rejectReady(
              err ??
                (cancelled
                  ? new IpcError("CANCELLED", "Unsubscribed before registration completed", {
                      outcome: hadWire ? "unknown" : "not-sent",
                    })
                  : new IpcError("DISCONNECTED", "Subscription ended before registration was confirmed", {
                      outcome: "unknown",
                    })),
            );
          }
          resolveClosed(err);
        },
      };
      const unsub = () => {
        if (done) return;
        const wid = sub.wireId;
        sub.finish(undefined, true);
        if (wid !== null && state === "open") {
          void postCtrl("cancel", { id: wid }, sub.frame).catch(() => {});
        }
      };

      activeSubs.set(handleId, sub);
      subOpts.signal?.addEventListener("abort", unsub, { once: true });
      if (state === "open") sendSubToServer(sub);
      return makeUnsubscribe(unsub, ready, closed);
    },
    closeFrame(frame) {
      for (const sub of [...activeSubs.values()]) {
        if (sub.frame === frame) sub.finish(undefined, true);
      }
      if (multiplex && state === "open") {
        void postCtrl("frame-close", { f: frame }, frame).catch(() => {});
      }
    },
    close() {
      explicitlyClosed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      rootAc?.abort();
      rootAc = null;
      for (const stop of [...pureGetStops]) stop();
      pureGetStops.clear();
      setState("closed");
      for (const sub of [...activeSubs.values()]) sub.finish(undefined, true);
      activeSubs.clear();
      wireSubs.clear();
    },
  };
}

// --- 8E. Typed Custom / Legacy Route Adapter (wrap existing REST/SSE/WS) ---

export interface CustomBinding {
  readonly kind: MemberKind;
  readonly op: string;
  readonly call?: (input: unknown, opts: DispatchOpts) => Promise<unknown>;
  readonly subscribe?: (
    topic: unknown,
    onItem: (v: unknown) => void,
    opts: { signal?: AbortSignal },
  ) => Unsubscribe;
}

export function onCall<In, Out>(
  member: BoundMember<CallSpec<In, Out>>,
  fn: (input: In, opts: CallOpts) => Promise<Out>,
): CustomBinding {
  return { kind: "call", op: member.op, call: fn as CustomBinding["call"] };
}

export function onSignal<Topic, Payload>(
  member: BoundMember<SignalSpec<Topic, Payload>>,
  fn: (topic: Topic, onItem: (v: Payload) => void, opts: { signal?: AbortSignal }) => Unsubscribe,
): CustomBinding {
  return { kind: "signal", op: member.op, subscribe: fn as CustomBinding["subscribe"] };
}

export interface RouteBinding {
  readonly $routeBinding: true;
  readonly transport: Transport;
  readonly mode: "explicit" | "fallback";
  readonly members?: ReadonlyArray<BoundMember<any>>;
}

export type TransportEntry = Transport | RouteBinding;

function isRouteBinding(x: TransportEntry): x is RouteBinding {
  return "$routeBinding" in x && x.$routeBinding === true;
}

/**
 * Explicit per-member transport ownership builder (order-independent; conflicts fail at init).
 *
 *   createIpc({
 *     transports: [
 *       via(http).only(Notes.get),
 *       via(ws).only(Notes.rename, Notes.export),
 *       via(sse).only(Notes.changed, Notes.notice),
 *     ],
 *   })
 */
export function via(transport: Transport) {
  return {
    only(...members: ReadonlyArray<BoundMember<any>>): RouteBinding {
      return { $routeBinding: true, transport, mode: "explicit", members };
    },
    calls(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding {
      return {
        $routeBinding: true,
        transport,
        mode: "explicit",
        members: services.flatMap((s) => Object.values(s.$members).filter((m) => m.kind === "call")),
      };
    },
    signals(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding {
      return {
        $routeBinding: true,
        transport,
        mode: "explicit",
        members: services.flatMap((s) => Object.values(s.$members).filter((m) => m.kind === "signal")),
      };
    },
    streams(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding {
      return {
        $routeBinding: true,
        transport,
        mode: "explicit",
        members: services.flatMap((s) => Object.values(s.$members).filter((m) => m.kind === "stream")),
      };
    },
    all(...services: ReadonlyArray<ServiceDef<any, any>>): RouteBinding {
      return {
        $routeBinding: true,
        transport,
        mode: "explicit",
        members: services.flatMap((s) => Object.values(s.$members)),
      };
    },
    fallback(): RouteBinding {
      return { $routeBinding: true, transport, mode: "fallback" };
    },
  };
}

export function customRoutes(label: string, bindings: ReadonlyArray<CustomBinding>): RouteBinding {
  const services: ServiceManifest = {};
  const calls = new Map<string, NonNullable<CustomBinding["call"]>>();
  const signals = new Map<string, NonNullable<CustomBinding["subscribe"]>>();
  const members: BoundMember<any>[] = [];

  for (const b of bindings) {
    const [svc, mem] = b.op.split(".");
    if (!svc || !mem) throw new Error(`customRoutes: invalid op "${b.op}"`);
    if (calls.has(b.op) || signals.has(b.op)) {
      throw new Error(`customRoutes("${label}"): duplicate binding for "${b.op}"`);
    }
    services[svc] ??= {};
    services[svc]![mem] = b.kind;
    members.push({ $member: true, kind: b.kind, service: svc, member: mem, op: b.op } as BoundMember<any>);
    if (b.kind === "call" && b.call) calls.set(b.op, b.call);
    else if (b.kind === "signal" && b.subscribe) signals.set(b.op, b.subscribe);
  }

  const transport: Transport = {
    label,
    capabilities: { calls: calls.size > 0, streams: false, signals: signals.size > 0 },
    services,
    state: "open",
    async call(op, input, opts) {
      const fn = calls.get(op);
      if (!fn) throw new IpcError("UNSUPPORTED", `No custom route for "${op}"`, { outcome: "not-sent" });
      return fn(input, opts);
    },
    subscribe(op, topic, onItem, opts) {
      const fn = signals.get(op);
      if (!fn) {
        const err = new IpcError("UNSUPPORTED", `No custom signal for "${op}"`, { outcome: "not-sent" });
        return makeUnsubscribe(() => {}, Promise.reject(err), Promise.resolve(err));
      }
      return fn(topic, onItem, opts);
    },
  };

  return { $routeBinding: true, transport, mode: "explicit", members };
}

// --- 8F. In-Memory Transport (real backend, zero sockets, toggleable capabilities) ---

export function memoryTransport(
  backend: Backend,
  opts: {
    window?: string;
    calls?: boolean;
    streams?: boolean;
    signals?: boolean;
  } = {},
): Transport {
  const [clientPipe, serverPipe] = createMemoryPipePair();
  backend.attach(serverPipe, { transport: "memory", window: opts.window });
  return pipeTransport(clientPipe, {
    label: "memory",
    capabilities: {
      calls: opts.calls ?? true,
      streams: opts.streams ?? true,
      signals: opts.signals ?? true,
    },
  });
}

// --- 8G. Auto-Discovery Web Transport (GET /ipc -> picks best mounted carrier) ---

async function discoverWebTransports(
  url: string,
  opts: {
    clientId: string;
    auth?: () => Record<string, string> | Promise<Record<string, string>>;
    reconnect?: boolean | ReconnectOpts;
  },
): Promise<Transport[]> {
  const base = url.replace(/\/$/, "");
  const auth = opts.auth ? await opts.auth() : {};
  const res = await fetch(base, { headers: { ...auth, accept: "application/json" } });
  if (!res.ok) {
    throw new IpcError("DISCONNECTED", `Discovery GET ${base} failed (${res.status})`, { outcome: "not-sent" });
  }
  const info = (await res.json()) as {
    v: number;
    services: ServiceManifest;
    http?: boolean;
    sse?: string;
    ws?: string;
  };
  if (info.v !== 1) throw new IpcError("VERSION", `Unsupported IPC version ${info.v}`, { outcome: "rejected" });

  // Prefer WebSocket when mounted (1 connection, no HTTP/1.1 6-connection cap)
  if (info.ws) {
    const wsUrl = resolveWsUrl(base, info.ws);
    const t = wsTransport(wsUrl, { clientId: opts.clientId, auth: opts.auth, reconnect: opts.reconnect });
    await t.connect?.();
    return [t];
  }

  const list: Transport[] = [];
  if (info.http) {
    list.push(httpTransport({ baseUrl: base, clientId: opts.clientId, auth: opts.auth, services: info.services }));
  }
  if (info.sse) {
    const multiplex = Boolean(info.http);
    const t = sseTransport({
      baseUrl: base,
      clientId: opts.clientId,
      auth: opts.auth,
      multiplex,
      services: info.services,
      reconnect: opts.reconnect,
    });
    await t.connect?.();
    list.push(t);
  }
  return list;
}

function resolveWsUrl(baseUrl: string, wsPath: string): string {
  if (wsPath.startsWith("ws://") || wsPath.startsWith("wss://")) return wsPath;
  if (baseUrl.startsWith("http://") || baseUrl.startsWith("https://")) {
    const u = new URL(wsPath, baseUrl);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    return u.toString();
  }
  if (typeof location !== "undefined") {
    const u = new URL(wsPath, location.href);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    return u.toString();
  }
  return wsPath;
}

// ============================================================================
// 9. Frontend Client: createIpc, ipc.use, ipc.has, Iframe Relay
// ============================================================================

export type ServiceProxy<Shape extends ServiceShape> = {
  [K in keyof Shape as Shape[K] extends SignalSpec<any, any> ? never : K]:
    Shape[K] extends CallSpec<infer In, infer Out>
      ? [In] extends [void]
        ? (input?: void, opts?: CallOpts) => Promise<Out>
        : (input: In, opts?: CallOpts) => Promise<Out>
      : Shape[K] extends StreamSpec<infer In, infer Item>
        ? [In] extends [void]
          ? (input?: void, opts?: CallOpts) => AsyncIterable<Item>
          : (input: In, opts?: CallOpts) => AsyncIterable<Item>
        : never;
} & {
  readonly on: {
    [K in keyof Shape as Shape[K] extends SignalSpec<any, any> ? K : never]:
      Shape[K] extends SignalSpec<infer Topic, infer Payload>
        ? [Topic] extends [void]
          ? (cb: (payload: Payload) => void, opts?: SignalOpts) => Unsubscribe
          : (topic: Topic, cb: (payload: Payload) => void, opts?: SignalOpts) => Unsubscribe
        : never;
  };
};

export interface IpcClientOptions {
  /** Auto-discovery base URL (e.g. "/ipc" or "http://127.0.0.1:3000/ipc"). */
  url?: string;
  /** Explicit transport(s) and/or via(...) per-member route bindings — skips shell detection & GET discovery. */
  transports?: TransportEntry | ReadonlyArray<TransportEntry>;
  /** Skip checking window.__sweetipc__ / parent iframe bridge (e.g. for a second cloud client). */
  skipHost?: boolean;
  /** Optional parent origin when inside a cross-origin iframe. Defaults to location.origin. */
  parentOrigin?: string;
  /** Auth headers / hello auth provider. */
  auth?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Reconnect backoff tuning for auto-discovered WebSocket / SSE transports. */
  reconnect?: boolean | ReconnectOpts;
}

export interface RelayPipeOptions {
  name: string;
  only?: ReadonlyArray<TargetRef>;
}

export interface RelayIframeOptions {
  name?: string;
  origin?: string;
  only?: ReadonlyArray<TargetRef>;
}

export interface IpcClient {
  readonly ready: Promise<void>;
  readonly caps: { readonly calls: boolean; readonly streams: boolean; readonly signals: boolean; readonly transports: string[] };
  readonly state: "connecting" | "open" | "reconnecting" | "closed";
  onState(cb: (state: IpcClient["state"]) => void): () => void;
  has(target: TargetRef): boolean;
  use<Name extends string, Shape extends ServiceShape>(service: ServiceDef<Name, Shape>): ServiceProxy<Shape>;
  call<Out = unknown>(op: string, input?: unknown, opts?: CallOpts): Promise<Out>;
  stream<Item = unknown>(op: string, input?: unknown, opts?: CallOpts): AsyncIterable<Item>;
  subscribe<Payload = unknown>(
    op: string,
    topic: unknown,
    onItem: (payload: Payload) => void,
    opts?: SignalOpts,
  ): Unsubscribe;
  /** Attach a child Pipe (MessagePort or in-memory test pipe) as a named relayed frame. */
  relayPipe(childPipe: Pipe, opts: RelayPipeOptions): () => void;
  /** Relay a specific DOM <iframe> element via MessagePort (supports cross-origin + allowlist). */
  relayIframe(iframe: HTMLIFrameElement, opts?: RelayIframeOptions): () => void;
  /** Automatically relay all same-origin child <iframe> elements via MessagePort. */
  enableIframeBridge(opts?: { allowedOrigins?: ReadonlyArray<string> }): () => void;
  close(): void;
}

declare global {
  interface Window {
    __sweetipc__?: Pipe | Promise<Pipe>;
  }
}

function portToPipe(port: MessagePort): Pipe {
  const msgCbs = new Set<(t: string) => void>();
  const closeCbs = new Set<() => void>();
  port.onmessage = (ev: MessageEvent) => {
    if (typeof ev.data === "string") {
      for (const fn of [...msgCbs]) fn(ev.data);
    }
  };
  port.start?.();
  return {
    send: (text) => port.postMessage(text),
    onMessage: (cb) => {
      msgCbs.add(cb);
      return () => msgCbs.delete(cb);
    },
    onClose: (cb) => {
      closeCbs.add(cb);
      return () => closeCbs.delete(cb);
    },
    close: () => {
      port.close();
      for (const fn of [...closeCbs]) fn();
    },
  };
}

function tryConnectParentIframe(parentOrigin?: string, timeoutMs = 400): Promise<Pipe | null> {
  if (typeof window === "undefined" || !window.parent || window.parent === window || typeof MessageChannel === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const pipe = portToPipe(ch.port1);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ch.port1.close();
        resolve(null);
      }
    }, timeoutMs);

    const off = pipe.onMessage((raw) => {
      if (raw === "__sweetipc_ready__") {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (typeof off === "function") off();
          resolve(pipe);
        }
      }
    });

    const targetOrigin = parentOrigin ?? (window.location.origin !== "null" ? window.location.origin : "*");
    window.parent.postMessage({ sweetipc: "connect" }, targetOrigin, [ch.port2]);
  });
}

function capKeyFor(kind: MemberKind): keyof TransportCapabilities {
  return kind === "call" ? "calls" : kind === "stream" ? "streams" : "signals";
}

export function createIpc(options: IpcClientOptions = {}): IpcClient {
  const clientId = crypto.randomUUID();
  let transports: Transport[] = [];
  const explicitOwners = new Map<string, { kind: MemberKind; transport: Transport }>();
  const fallbackByKind: Partial<Record<MemberKind, Transport>> = {};
  let state: IpcClient["state"] = "connecting";
  const stateListeners = new Set<(s: IpcClient["state"]) => void>();
  const proxyCache = new WeakMap<object, unknown>();

  const registerPlan = (entries: ReadonlyArray<TransportEntry>): Transport[] => {
    const unique: Transport[] = [];
    const seen = new Set<Transport>();
    const addUnique = (t: Transport) => {
      if (!seen.has(t)) {
        seen.add(t);
        unique.push(t);
      }
    };

    for (const entry of entries) {
      if (isRouteBinding(entry) && entry.mode === "explicit") {
        addUnique(entry.transport);
        for (const m of entry.members ?? []) {
          const capKey = capKeyFor(m.kind);
          if (!entry.transport.capabilities[capKey]) {
            throw new IpcError(
              "CONFIG_ERROR",
              `Transport "${entry.transport.label}" does not support "${m.kind}" required by "${m.op}"`,
              { outcome: "not-sent" },
            );
          }
          const existing = explicitOwners.get(m.op);
          if (existing) {
            throw new IpcError(
              "CONFIG_ERROR",
              `Conflicting explicit transport assignment for "${m.op}": both "${existing.transport.label}" and "${entry.transport.label}" claim it`,
              { outcome: "not-sent" },
            );
          }
          explicitOwners.set(m.op, { kind: m.kind, transport: entry.transport });
        }
      } else {
        const t = isRouteBinding(entry) ? entry.transport : entry;
        addUnique(t);
        const kinds: MemberKind[] = [];
        if (t.capabilities.calls) kinds.push("call");
        if (t.capabilities.streams) kinds.push("stream");
        if (t.capabilities.signals) kinds.push("signal");
        for (const k of kinds) {
          const prev = fallbackByKind[k];
          if (prev && prev !== t) {
            throw new IpcError(
              "CONFIG_ERROR",
              `Conflicting fallback transports for unassigned "${k}" operations: both "${prev.label}" and "${t.label}" handle "${k}". Assign members explicitly with via(...) or narrow capabilities.`,
              { outcome: "not-sent" },
            );
          }
          fallbackByKind[k] = t;
        }
      }
    }

    return unique;
  };

  // Validate explicit ownership & fallback conflicts SYNCHRONOUSLY during createIpc(...)!
  const configuredTransports: Transport[] | null = options.transports
    ? registerPlan(Array.isArray(options.transports) ? options.transports : [options.transports])
    : null;

  const notifyState = () => {
    const next: IpcClient["state"] =
      transports.length === 0
        ? state
        : transports.some((t) => t.state === "reconnecting")
          ? "reconnecting"
          : transports.some((t) => t.state === "connecting")
            ? "connecting"
            : transports.some((t) => t.state === "open")
              ? "open"
              : "closed";
    if (next !== state) {
      state = next;
      for (const fn of stateListeners) fn(state);
    }
  };

  const bindTransports = (list: Transport[]) => {
    transports = list;
    for (const t of list) t.onStateChange?.(notifyState);
    notifyState();
  };

  const resolveFor = (op: string, kind: MemberKind): Transport | undefined => {
    const capKey = capKeyFor(kind);
    // 1. Explicit owner ALWAYS wins (order-independent) and NEVER falls through to a wildcard fallback!
    const owned = explicitOwners.get(op);
    if (owned) {
      if (owned.kind !== kind) return undefined;
      if (!owned.transport.capabilities[capKey]) return undefined;
      if (owned.transport.services !== null && !manifestHas(owned.transport.services, op, kind)) return undefined;
      return owned.transport;
    }
    // 2. Wildcard fallback handles unassigned operations of its supported kinds.
    const fb = fallbackByKind[kind];
    if (!fb) return undefined;
    if (!fb.capabilities[capKey]) return undefined;
    if (fb.services !== null && !manifestHas(fb.services, op, kind)) return undefined;
    return fb;
  };

  const combinedManifest = (): ServiceManifest | null => {
    // If any fallback transport is wildcard (services === null), keep wildcard manifest
    const fallbacks = Object.values(fallbackByKind).filter((t): t is Transport => Boolean(t));
    if (fallbacks.some((t) => t.services === null)) return null;

    const out: ServiceManifest = {};
    // Add explicitly assigned ops that are actually served by their owning transport
    for (const [op, { kind, transport }] of explicitOwners.entries()) {
      if (transport.services !== null && !manifestHas(transport.services, op, kind)) continue;
      const dot = op.indexOf(".");
      if (dot > 0) {
        const svc = op.slice(0, dot);
        const mem = op.slice(dot + 1);
        out[svc] ??= {};
        out[svc]![mem] = kind;
      }
    }
    // Add unassigned ops advertised by fallback transports
    for (const [k, fb] of Object.entries(fallbackByKind) as Array<[MemberKind, Transport | undefined]>) {
      if (!fb?.services) continue;
      for (const [svc, members] of Object.entries(fb.services)) {
        for (const [m, mk] of Object.entries(members)) {
          const op = `${svc}.${m}`;
          if (mk !== k || explicitOwners.has(op)) continue;
          out[svc] ??= {};
          out[svc]![m] = mk;
        }
      }
    }
    return out;
  };

  const ready: Promise<void> = (async () => {
    if (configuredTransports) {
      await Promise.all(configuredTransports.map((t) => t.connect?.() ?? Promise.resolve()));
      bindTransports(configuredTransports);
      return;
    }

    // 1. Desktop shell injected pipe (Sweetview / Electron / Tauri / wry / Qt)
    if (!options.skipHost && typeof window !== "undefined" && window.__sweetipc__) {
      const injected = await window.__sweetipc__;
      const t = pipeTransport(injected, { label: "host", clientId, auth: options.auth });
      await t.connect?.();
      const list = registerPlan([t]);
      bindTransports(list);
      return;
    }

    // 2. Relayed child <iframe> via parent MessagePort
    if (!options.skipHost) {
      const parentPipe = await tryConnectParentIframe(options.parentOrigin);
      if (parentPipe) {
        const t = pipeTransport(parentPipe, { label: "iframe", clientId, auth: options.auth });
        await t.connect?.();
        const list = registerPlan([t]);
        bindTransports(list);
        return;
      }
    }

    // 3. Browser web auto-discovery via GET {url}
    if (options.url) {
      const discovered = await discoverWebTransports(options.url, {
        clientId,
        auth: options.auth,
        reconnect: options.reconnect,
      });
      const list = registerPlan(discovered);
      bindTransports(list);
      return;
    }

    state = "closed";
    throw new IpcError("DISCONNECTED", "No desktop host, parent iframe bridge, or url configured", {
      outcome: "not-sent",
    });
  })();

  let ipcReadySettled = false;
  void ready.then(
    () => {
      ipcReadySettled = true;
    },
    () => {
      ipcReadySettled = true;
    },
  );

  const hasMember = (m: BoundMember<any>): boolean => resolveFor(m.op, m.kind) !== undefined;

  const has = (target: TargetRef): boolean => {
    if (isServiceDef(target)) return Object.values(target.$members).some(hasMember);
    if (isBoundMember(target)) return hasMember(target);
    return false;
  };

  const rawCall = async <Out = unknown>(op: string, input?: unknown, opts: DispatchOpts = {}): Promise<Out> => {
    await ready;
    const t = resolveFor(op, "call");
    if (!t?.call) {
      throw new IpcError("UNSUPPORTED", `Call "${op}" is not supported by active transports`, {
        outcome: "not-sent",
      });
    }
    return (await t.call(op, input, opts)) as Out;
  };

  const rawStream = <Item = unknown>(op: string, input?: unknown, opts: DispatchOpts = {}): AsyncIterable<Item> => {
    const t = resolveFor(op, "stream");
    if (t?.stream) return t.stream(op, input, opts) as AsyncIterable<Item>;
    // Wait for ready if not yet resolved, then dispatch or fail cleanly with UNSUPPORTED
    return {
      async *[Symbol.asyncIterator]() {
        await ready;
        const resolved = resolveFor(op, "stream");
        if (!resolved?.stream) {
          throw new IpcError("UNSUPPORTED", `Stream "${op}" is not supported by active transports`, {
            outcome: "not-sent",
          });
        }
        for await (const item of resolved.stream(op, input, opts)) yield item as Item;
      },
    };
  };

  const rawSubscribe = <Payload = unknown>(
    op: string,
    topic: unknown,
    onItem: (payload: Payload) => void,
    opts: SignalOpts & { frame?: string } = {},
  ): Unsubscribe => {
    const startNow = (): Unsubscribe => {
      const t = resolveFor(op, "signal");
      if (t?.subscribe) {
        const sub = t.subscribe(op, topic, onItem as (v: unknown) => void, {
          signal: opts.signal,
          frame: opts.frame,
        });
        if (opts.onError) sub.closed.then((err) => err && opts.onError!(err));
        return sub;
      }
      const err = new IpcError("UNSUPPORTED", `Signal "${op}" is not supported by active transports`, {
        outcome: "not-sent",
      });
      if (opts.onError) queueMicrotask(() => opts.onError!(err));
      return makeUnsubscribe(() => {}, Promise.reject(err), Promise.resolve(err));
    };

    if (ipcReadySettled) return startNow();

    let resolveReady!: () => void;
    let rejectReady!: (e: IpcError) => void;
    const subReady = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    let resolveClosed!: (e: IpcError | undefined) => void;
    const subClosed = new Promise<IpcError | undefined>((r) => (resolveClosed = r));

    if (opts.signal?.aborted) {
      rejectReady(new IpcError("CANCELLED", "Aborted before subscribe", { outcome: "not-sent" }));
      resolveClosed(undefined);
      return makeUnsubscribe(() => {}, subReady, subClosed);
    }

    let inner: Unsubscribe | null = null;
    let cancelled = false;
    const onAbort = () => unsub();
    const unsub = () => {
      if (cancelled) return;
      cancelled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      if (inner) {
        inner();
      } else {
        rejectReady(new IpcError("CANCELLED", "Unsubscribed before registration completed", { outcome: "not-sent" }));
        resolveClosed(undefined);
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    void ready.then(
      () => {
        if (cancelled) return;
        opts.signal?.removeEventListener("abort", onAbort);
        const sub = startNow();
        inner = sub;
        void sub.ready.then(resolveReady, rejectReady);
        void sub.closed.then(resolveClosed);
      },
      (err) => {
        if (cancelled) return;
        opts.signal?.removeEventListener("abort", onAbort);
        const ipcErr = reviveError(err, "not-sent");
        if (opts.onError) opts.onError(ipcErr);
        rejectReady(ipcErr);
        resolveClosed(ipcErr);
      },
    );

    return makeUnsubscribe(unsub, subReady, subClosed);
  };

  const use = <Name extends string, Shape extends ServiceShape>(
    service: ServiceDef<Name, Shape>,
  ): ServiceProxy<Shape> => {
    const cached = proxyCache.get(service);
    if (cached) return cached as ServiceProxy<Shape>;

    const onProxy: Record<string, (...args: any[]) => Unsubscribe> = {};
    const svcProxy: Record<string, unknown> = { on: onProxy };

    for (const [mName, spec] of Object.entries(service.$members)) {
      if (spec.kind === "call") {
        // Strictly positional: arg 0 is ALWAYS application payload, arg 1 is ALWAYS IPC CallOpts.
        svcProxy[mName] = async (input?: unknown, callOpts: CallOpts = {}) => {
          const validIn = await validateSchema(spec.input, input, `${spec.op} input`, "not-sent");
          const out = await rawCall(spec.op, validIn, callOpts);
          return validateSchema(spec.output, out, `${spec.op} output`, "unknown");
        };
      } else if (spec.kind === "stream") {
        // Strictly positional: arg 0 is ALWAYS application payload, arg 1 is ALWAYS IPC CallOpts.
        svcProxy[mName] = (input?: unknown, callOpts: CallOpts = {}) => {
          const iter = rawStream(spec.op, input, callOpts);
          if (!spec.item && !spec.input) return iter;
          return {
            async *[Symbol.asyncIterator]() {
              const validIn = await validateSchema(spec.input, input, `${spec.op} input`, "not-sent");
              for await (const item of rawStream(spec.op, validIn, callOpts)) {
                yield await validateSchema(spec.item, item, `${spec.op} item`, "unknown");
              }
            },
          };
        };
      } else if (spec.kind === "signal") {
        onProxy[mName] = (...args: any[]) => {
          // Topic is a JSON value; listener is always a function (never payload inspection).
          const hasTopic = typeof args[0] !== "function";
          const topic = hasTopic ? args[0] : undefined;
          const cb: (v: unknown) => void = hasTopic ? args[1] : args[0];
          const sigOpts: SignalOpts = (hasTopic ? args[2] : args[1]) ?? {};
          const wrappedCb = spec.payload
            ? (v: unknown) => {
                void validateSchema(spec.payload, v, `${spec.op} payload`, "unknown").then(
                  (valid) => cb(valid),
                  (err) => sigOpts.onError?.(reviveError(err, "unknown")),
                );
              }
            : cb;
          return rawSubscribe(spec.op, topic, wrappedCb, sigOpts);
        };
      }
    }

    const proxy = svcProxy as ServiceProxy<Shape>;
    proxyCache.set(service, proxy);
    return proxy;
  };

  // --- Parent-side Iframe Relay (stamps frameId, enforces allowlist, isolates teardown) ---

  const relayPipe = (childPipe: Pipe, opts: RelayPipeOptions): (() => void) => {
    const allowed = opts.only ? expandAllowedOps(opts.only) : undefined;
    const frameName = opts.name;
    let closed = false;
    const activeCancels = new Map<number, () => void>();
    const activeStreams = new Map<number, { wakeCredit: (n: number) => void; cancel: () => void }>();

    const sendChild = (frame: WireFrame) => {
      if (!closed) childPipe.send(JSON.stringify(frame));
    };

    const cleanupChild = () => {
      if (closed) return;
      closed = true;
      for (const cancel of activeCancels.values()) cancel();
      activeCancels.clear();
      for (const s of activeStreams.values()) s.cancel();
      activeStreams.clear();
      for (const t of transports) t.closeFrame?.(frameName);
    };

    const offMsg = childPipe.onMessage(async (raw) => {
      if (closed) return;
      let frame: WireFrame;
      try {
        frame = JSON.parse(raw) as WireFrame;
      } catch {
        return;
      }

      if (frame.t === "hello") {
        await ready;
        const parentClient = transports.find((t) => t.client)?.client ?? { id: clientId, transport: "relay" };
        const parentManifest = combinedManifest();
        let childServices: ServiceManifest | null;
        if (parentManifest !== null) {
          childServices = filterManifest(parentManifest, allowed);
        } else if (allowed) {
          childServices = {};
          for (const op of allowed) {
            const dot = op.indexOf(".");
            if (dot > 0) {
              const svc = op.slice(0, dot);
              const mem = op.slice(dot + 1);
              childServices[svc] ??= {};
              childServices[svc]![mem] = "call"; // wildcard parent with explicit allowlist
            }
          }
        } else {
          childServices = null;
        }
        sendChild({
          t: "hello",
          v: 1,
          client: {
            id: `${parentClient.id}:${frameName}`,
            transport: parentClient.transport,
            window: parentClient.window,
            frame: frameName,
          },
          services: childServices,
          caps: {
            calls: transports.some((t) => t.capabilities.calls),
            streams: transports.some((t) => t.capabilities.streams),
            signals: transports.some((t) => t.capabilities.signals),
          },
        });
        return;
      }

      if (frame.t === "call") {
        if (allowed && !allowed.has(frame.op)) {
          sendChild({
            t: "err",
            id: frame.id,
            e: new IpcError("FORBIDDEN", `Frame "${frameName}" is not allowed to call "${frame.op}"`).toJSON(),
          });
          return;
        }
        const ac = new AbortController();
        activeCancels.set(frame.id, () => ac.abort());
        try {
          const v = await rawCall(frame.op, frame.i, { signal: ac.signal, frame: frameName });
          if (!ac.signal.aborted && !closed) sendChild({ t: "ok", id: frame.id, v });
        } catch (err) {
          if (!ac.signal.aborted && !closed) {
            sendChild({ t: "err", id: frame.id, e: reviveError(err, "rejected").toJSON() });
          }
        } finally {
          activeCancels.delete(frame.id);
        }
        return;
      }

      if (frame.t === "stream") {
        if (allowed && !allowed.has(frame.op)) {
          sendChild({
            t: "err",
            id: frame.id,
            e: new IpcError("FORBIDDEN", `Frame "${frameName}" is not allowed to stream "${frame.op}"`).toJSON(),
          });
          return;
        }
        const ac = new AbortController();
        let credits = DEFAULT_STREAM_CREDITS;
        let wake: (() => void) | null = null;
        const entry = {
          wakeCredit: (n: number) => {
            credits += n;
            if (credits > 0 && wake) {
              const w = wake;
              wake = null;
              w();
            }
          },
          cancel: () => {
            ac.abort();
            if (wake) {
              const w = wake;
              wake = null;
              w();
            }
          },
        };
        activeStreams.set(frame.id, entry);
        try {
          for await (const item of rawStream(frame.op, frame.i, { signal: ac.signal, frame: frameName })) {
            while (credits <= 0 && !ac.signal.aborted && !closed) {
              await new Promise<void>((r) => (wake = r));
            }
            if (ac.signal.aborted || closed) break;
            credits--;
            sendChild({ t: "item", id: frame.id, v: item });
          }
          if (!ac.signal.aborted && !closed) sendChild({ t: "end", id: frame.id });
        } catch (err) {
          if (!ac.signal.aborted && !closed) {
            sendChild({ t: "err", id: frame.id, e: reviveError(err, "unknown").toJSON() });
          }
        } finally {
          activeStreams.delete(frame.id);
        }
        return;
      }

      if (frame.t === "sub") {
        if (allowed && !allowed.has(frame.op)) {
          sendChild({
            t: "err",
            id: frame.id,
            e: new IpcError("FORBIDDEN", `Frame "${frameName}" is not allowed to subscribe to "${frame.op}"`).toJSON(),
          });
          return;
        }
        const sub = rawSubscribe(
          frame.op,
          frame.i,
          (v) => sendChild({ t: "item", id: frame.id, v }),
          { frame: frameName },
        );
        let cancelledByChild = false;
        activeCancels.set(frame.id, () => {
          cancelledByChild = true;
          sub();
        });
        // Forward registration confirmation ONLY after upstream backend confirms `sub.ready`.
        // Registering `sub.ready.then` before `sub.closed.then` guarantees `ok` precedes `end`
        // if a server ends cleanly right after confirming registration.
        void sub.ready.then(
          () => {
            if (!closed && !cancelledByChild) sendChild({ t: "ok", id: frame.id });
          },
          () => {},
        );
        void sub.closed.then((err) => {
          activeCancels.delete(frame.id);
          if (closed || cancelledByChild) return;
          if (err) sendChild({ t: "err", id: frame.id, e: err.toJSON() });
          else sendChild({ t: "end", id: frame.id });
        });
        return;
      }

      if (frame.t === "cancel") {
        activeCancels.get(frame.id)?.();
        activeCancels.delete(frame.id);
        activeStreams.get(frame.id)?.cancel();
        activeStreams.delete(frame.id);
        return;
      }

      if (frame.t === "credit") {
        activeStreams.get(frame.id)?.wakeCredit(frame.n);
      }
    });

    childPipe.onClose?.(cleanupChild);
    return () => {
      if (typeof offMsg === "function") offMsg();
      cleanupChild();
      childPipe.close?.("Relay detached");
    };
  };

  const relayIframe = (iframe: HTMLIFrameElement, opts: RelayIframeOptions = {}): (() => void) => {
    const expectedOrigin = opts.origin ?? (typeof location !== "undefined" ? location.origin : "");
    const name = opts.name ?? iframe.dataset?.ipcFrame ?? (iframe.name || `iframe-${crypto.randomUUID().slice(0, 6)}`);
    let currentStop: (() => void) | null = null;

    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframe.contentWindow) return;
      if (expectedOrigin && ev.origin !== expectedOrigin) return;
      if (!ev.data || (ev.data as { sweetipc?: unknown }).sweetipc !== "connect") return;
      const port = ev.ports[0];
      if (!port) return;
      // Iframe reloaded: cleanly drop previous document's ops/subs first!
      currentStop?.();
      const pipe = portToPipe(port);
      currentStop = relayPipe(pipe, { name, only: opts.only });
      port.postMessage("__sweetipc_ready__");
    };

    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      currentStop?.();
      currentStop = null;
    };
  };

  const enableIframeBridge = (opts: { allowedOrigins?: ReadonlyArray<string> } = {}): (() => void) => {
    const stops = new Map<Window, () => void>();
    let seq = 1;
    const onMessage = (ev: MessageEvent) => {
      if (!ev.data || (ev.data as { sweetipc?: unknown }).sweetipc !== "connect") return;
      const allowed = opts.allowedOrigins ?? (typeof location !== "undefined" ? [location.origin] : []);
      if (allowed.length > 0 && !allowed.includes(ev.origin)) return;
      const port = ev.ports[0];
      if (!port || !ev.source) return;
      const iframes = Array.from(document.querySelectorAll("iframe"));
      const matchEl = iframes.find((el) => el.contentWindow === ev.source);
      if (!matchEl) return;
      const win = ev.source as Window;
      stops.get(win)?.();
      const name = matchEl.dataset?.ipcFrame || matchEl.name || `iframe-${seq++}`;
      const pipe = portToPipe(port);
      stops.set(win, relayPipe(pipe, { name }));
      port.postMessage("__sweetipc_ready__");
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      for (const stop of stops.values()) stop();
      stops.clear();
    };
  };

  return {
    ready,
    get caps() {
      return {
        calls: transports.some((t) => t.capabilities.calls),
        streams: transports.some((t) => t.capabilities.streams),
        signals: transports.some((t) => t.capabilities.signals),
        transports: transports.map((t) => t.label),
      };
    },
    get state() {
      return state;
    },
    onState(cb) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    has,
    use,
    call: rawCall,
    stream: rawStream,
    subscribe: rawSubscribe,
    relayPipe,
    relayIframe,
    enableIframeBridge,
    close() {
      for (const t of transports) t.close?.();
      state = "closed";
      for (const fn of stateListeners) fn(state);
    },
  };
}

// ============================================================================
// 10. Optional Standard Shell Contract (desktop capabilities that degrade cleanly)
// ============================================================================

export interface WindowInfo {
  id: string;
  title: string;
  route: string;
  focused: boolean;
  visible: boolean;
}

export interface LaunchPayload {
  argv: string[];
  cwd: string;
}

export interface FilePick {
  name: string;
  size: number;
  mime: string;
  url: string;
}

export const Shell = defineService("shell", {
  windows: call<void, WindowInfo[]>(),
  thisWindow: call<void, WindowInfo>(),
  openWindow: call<{ route: string; key?: string; title?: string; width?: number; height?: number }, WindowInfo>(),
  focusWindow: call<{ id: string }>(),
  closeWindow: call<{ id?: string }>(),
  windowsChanged: signal<WindowInfo[]>(),

  dialog: call<{ route: string; title?: string; width?: number; height?: number }, unknown>(),
  finishDialog: call<{ result?: unknown }>(),

  takeLaunches: call<void, LaunchPayload[]>(),
  launched: signal<void>(),

  setCloseGuard: call<{ message: string | null }>(),
  pickFiles: call<{ title?: string; accept?: string[]; multiple?: boolean }, { cancelled: boolean; files: FilePick[] }>(),
  filesDropped: signal<{ files: FilePick[]; x: number; y: number }>(),
  command: signal<{ id: string }>(),
});

// ============================================================================
// 11. Pure-Bun Single-Instance + { argv, cwd } Forwarder (Zero C++ Needed)
// ============================================================================

export interface SingleInstanceHandle {
  readonly isPrimary: boolean;
  close(): void;
}

export function singleInstanceEndpoint(appId: string): string {
  const safe = appId.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (typeof process !== "undefined" && process.platform === "win32") {
    return `\\\\.\\pipe\\${safe}`;
  }
  const tmp = (typeof process !== "undefined" && (process.env.XDG_RUNTIME_DIR || process.env.TMPDIR)) || "/tmp";
  return `${tmp.replace(/\/$/, "")}/${safe}.sock`;
}

/**
 * Pure-Bun single-instance lock & { argv, cwd } forwarder.
 * Primary listens on a Windows named pipe (\\.\pipe\<id>) or Unix domain socket;
 * a second launch connects, delivers its { argv, cwd } JSON line, waits for "OK\n", and exits.
 */
export async function acquireSingleInstance(opts: {
  appId: string;
  argv: string[];
  cwd: string;
  onSecondLaunch: (launch: LaunchPayload) => void;
}): Promise<SingleInstanceHandle> {
  const endpoint = singleInstanceEndpoint(opts.appId);
  const payload = JSON.stringify({ argv: opts.argv, cwd: opts.cwd }) + "\n";

  // 1. Try handing off to an already-running primary first
  const forwarded = await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 1_500);

    Bun.connect({
      unix: endpoint,
      socket: {
        open(socket) {
          socket.write(payload);
        },
        data(socket, data) {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data);
          if (text.includes("OK")) {
            clearTimeout(timer);
            socket.end();
            finish(true);
          }
        },
        error() {
          clearTimeout(timer);
          finish(false);
        },
        connectError() {
          clearTimeout(timer);
          finish(false);
        },
      },
    }).catch(() => {
      clearTimeout(timer);
      finish(false);
    });
  });

  if (forwarded) {
    return { isPrimary: false, close() {} };
  }

  // 2. No live primary: remove stale Unix socket file if present, then listen
  if (process.platform !== "win32") {
    try {
      const { unlinkSync } = await import("node:fs");
      unlinkSync(endpoint);
    } catch {}
  }

  const buffers = new WeakMap<object, string>();
  const server = Bun.listen({
    unix: endpoint,
    socket: {
      data(socket, data) {
        const prev = buffers.get(socket) ?? "";
        const next = prev + (typeof data === "string" ? data : new TextDecoder().decode(data));
        const nl = next.indexOf("\n");
        if (nl < 0) {
          buffers.set(socket, next);
          return;
        }
        buffers.delete(socket);
        try {
          const parsed = JSON.parse(next.slice(0, nl)) as LaunchPayload;
          opts.onSecondLaunch({ argv: parsed.argv ?? [], cwd: parsed.cwd ?? "" });
        } catch {}
        socket.write("OK\n");
        socket.end();
      },
    },
  });

  return {
    isPrimary: true,
    close() {
      server.stop(true);
      if (process.platform !== "win32") {
        import("node:fs").then((fs) => {
          try {
            fs.unlinkSync(endpoint);
          } catch {}
        }).catch(() => {});
      }
    },
  };
}
