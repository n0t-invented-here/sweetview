// SweetIPC 1.0 — Authoritative TypeScript API Declarations
// Normative behavior is defined in the accompanying Markdown specification files.
// This file declares consumer-facing and adapter-facing signatures only (zero host/runtime globals).

// ============================================================================
// 1. Errors
// ============================================================================

export type ErrorOutcome = "not-sent" | "rejected" | "unknown";

export interface WireError {
  code: string;
  message: string;
  outcome: ErrorOutcome;
  data?: unknown;
}

export class IpcError extends Error {
  readonly code: string;
  readonly outcome: ErrorOutcome;
  readonly data?: unknown;

  constructor(
    code: string,
    message?: string,
    options?: { outcome?: ErrorOutcome; data?: unknown },
  );

  toJSON(): WireError;
}

export function isIpcError(error: unknown, code?: string): error is IpcError;

// ============================================================================
// 2. Optional Schemas (Standard Schema v1 or { parse })
// ============================================================================

type MaybePromise<T> = T | Promise<T>;

type StandardSchemaResult<T> =
  | { readonly value: T }
  | { readonly issues: readonly { readonly message: string }[] };

export interface StandardSchemaV1<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => MaybePromise<StandardSchemaResult<Output>>;
  };
}

export interface ParseSchema<Output = unknown> {
  parse(value: unknown): Output;
}

export type Schema<T = unknown> = StandardSchemaV1<T> | ParseSchema<T>;

// ============================================================================
// 3. Service Contracts
// ============================================================================

export type MemberKind = "call" | "signal" | "stream";

export interface CallSpec<In = void, Out = void> {
  readonly kind: "call";
  readonly input?: Schema<In>;
  readonly output?: Schema<Out>;
}

export interface SignalSpec<Topic = void, Payload = unknown> {
  readonly kind: "signal";
  readonly topic?: Schema<Topic>;
  readonly payload?: Schema<Payload>;
}

export interface StreamSpec<In = void, Item = unknown> {
  readonly kind: "stream";
  readonly input?: Schema<In>;
  readonly item?: Schema<Item>;
}

export type AnyMemberSpec =
  | CallSpec<unknown, unknown>
  | SignalSpec<unknown, unknown>
  | StreamSpec<unknown, unknown>;

export type ServiceShape = Readonly<Record<string, AnyMemberSpec>>;

export type BoundMember<M extends AnyMemberSpec = AnyMemberSpec> = M & {
  readonly $member: true;
  readonly service: string;
  readonly member: string;
  readonly op: string;
};

type BoundMembers<S extends ServiceShape> = {
  readonly [K in keyof S & string]: BoundMember<S[K]>;
};

export type ServiceDef<
  Name extends string = string,
  Shape extends ServiceShape = ServiceShape,
> = {
  readonly $service: Name;
  readonly $members: BoundMembers<Shape>;
} & BoundMembers<Shape>;

export interface ServiceRef {
  readonly $service: string;
  readonly $members: Readonly<Record<string, BoundMember>>;
}

export type TargetRef = ServiceRef | BoundMember;

export type ServiceManifest = Readonly<Record<string, Readonly<Record<string, MemberKind>>>>;

export function call(): CallSpec<void, void>;
export function call<In, Out = void>(): CallSpec<In, Out>;
export function call<Out>(input: undefined, output: Schema<Out>): CallSpec<void, Out>;
export function call<In, Out = unknown>(input: Schema<In>, output?: Schema<Out>): CallSpec<In, Out>;

export function signal(): SignalSpec<void, void>;
export function signal<Payload>(): SignalSpec<void, Payload>;
export function signal<Topic, Payload>(): SignalSpec<Topic, Payload>;
export function signal<Payload>(payload: Schema<Payload>): SignalSpec<void, Payload>;
export function signal<Topic, Payload>(
  topic: Schema<Topic>,
  payload: Schema<Payload>,
): SignalSpec<Topic, Payload>;

export function stream(): StreamSpec<void, unknown>;
export function stream<In, Item = unknown>(): StreamSpec<In, Item>;
export function stream<Item>(input: undefined, item: Schema<Item>): StreamSpec<void, Item>;
export function stream<In, Item = unknown>(input: Schema<In>, item?: Schema<Item>): StreamSpec<In, Item>;

export function defineService<Name extends string, Shape extends ServiceShape>(
  name: Name,
  shape: Shape,
): ServiceDef<Name, Shape>;

// ============================================================================
// 4. Client API
// ============================================================================

export type ConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface CallOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SignalOpts {
  signal?: AbortSignal;
  onError?: (error: IpcError) => void;
}

export interface Unsubscribe {
  (): void;
  readonly ready: Promise<void>;
  readonly closed: Promise<IpcError | undefined>;
}

export function makeUnsubscribe(
  teardown: () => void,
  ready: Promise<void>,
  closed: Promise<IpcError | undefined>,
): Unsubscribe;

type InvokeArgs<I> = [I] extends [void]
  ? [input?: undefined, opts?: CallOpts]
  : [input: I, opts?: CallOpts];

type ListenArgs<T, P> = [T] extends [void]
  ? [listener: (payload: P) => void, opts?: SignalOpts]
  : [topic: T, listener: (payload: P) => void, opts?: SignalOpts];

type SignalKeys<S extends ServiceShape> = {
  [K in keyof S & string]: S[K] extends SignalSpec<unknown, unknown> ? K : never;
}[keyof S & string];

type MethodKeys<S extends ServiceShape> = Exclude<keyof S & string, SignalKeys<S>>;

export type ServiceProxy<S extends ServiceShape> = {
  readonly [K in MethodKeys<S>]:
    S[K] extends CallSpec<infer I, infer O>
      ? (...args: InvokeArgs<I>) => Promise<O>
      : S[K] extends StreamSpec<infer I, infer V>
        ? (...args: InvokeArgs<I>) => AsyncIterable<V>
        : never;
} & {
  readonly on: {
    readonly [K in SignalKeys<S>]:
      S[K] extends SignalSpec<infer T, infer P>
        ? (...args: ListenArgs<T, P>) => Unsubscribe
        : never;
  };
};

export interface TransportCapabilities {
  readonly calls: boolean;
  readonly signals: boolean;
  readonly streams: boolean;
}

export interface ReconnectOpts {
  initialMs?: number;
  maxMs?: number;
}

export type AuthProvider = () => MaybePromise<Record<string, string>>;

export interface IpcClientOptions {
  url?: string;
  transports?: TransportEntry | readonly TransportEntry[];
  skipHost?: boolean;
  parentOrigin?: string;
  auth?: AuthProvider;
  reconnect?: boolean | ReconnectOpts;
}

export interface RelayPipeOptions {
  name: string;
  only?: readonly TargetRef[];
}

export interface RelayIframeOptions {
  name?: string;
  origin?: string;
  only?: readonly TargetRef[];
}

/** Structural subset of HTMLIFrameElement so api.d.ts compiles with or without DOM lib. */
export interface FrameElement {
  readonly contentWindow: object | null;
  readonly name: string;
  readonly dataset?: Readonly<Record<string, string | undefined>>;
}

export interface IpcClient {
  readonly ready: Promise<void>;
  readonly state: ConnectionState;
  readonly caps: TransportCapabilities & { readonly transports: readonly string[] };
  onState(listener: (state: ConnectionState) => void): () => void;
  has(target: TargetRef): boolean;
  use<Name extends string, Shape extends ServiceShape>(
    service: ServiceDef<Name, Shape>,
  ): ServiceProxy<Shape>;
  call<Out = unknown>(op: string, input?: unknown, opts?: CallOpts): Promise<Out>;
  stream<Item = unknown>(op: string, input?: unknown, opts?: CallOpts): AsyncIterable<Item>;
  subscribe<Payload = unknown>(
    op: string,
    topic: unknown,
    listener: (payload: Payload) => void,
    opts?: SignalOpts,
  ): Unsubscribe;
  relayPipe(child: Pipe, opts: RelayPipeOptions): () => void;
  relayIframe(iframe: FrameElement, opts?: RelayIframeOptions): () => void;
  enableIframeBridge(opts?: { allowedOrigins?: readonly string[] }): () => void;
  close(): void;
}

export function createIpc(options?: IpcClientOptions): IpcClient;

// ============================================================================
// 5. Backend API
// ============================================================================

export interface ClientInfo {
  readonly id: string;
  readonly transport: string;
  readonly window?: string;
  readonly frame?: string;
}

export interface FileOptions {
  type?: string;
  name?: string;
}

export interface HandlerContext extends Record<string, unknown> {
  readonly client: ClientInfo;
  readonly signal: AbortSignal;
  readonly request?: Request;
  fileUrl(filePath: string, options?: FileOptions): string;
}

export type TargetFilter =
  | string
  | ((client: ClientInfo, context: Record<string, unknown>) => boolean);

type EmitArgs<M> = M extends SignalSpec<infer T, infer P>
  ? [T] extends [void]
    ? [P] extends [void]
      ? []
      : [payload: P]
    : [topic: T, payload: [P] extends [void] ? undefined : P]
  : never;

export type ServiceEmitter<S extends ServiceShape> = {
  readonly [K in SignalKeys<S>]: (...args: EmitArgs<S[K]>) => void;
};

export interface EmitTools<S extends ServiceShape> {
  readonly emit: ServiceEmitter<S>;
  emitTo(target: TargetFilter): ServiceEmitter<S>;
}

export interface SignalSink<Payload> {
  next(value: Payload): void;
  end(): void;
  fail(error: unknown): void;
}

export function current<T extends { rev: number }>(options: {
  listen: (dirty: () => void) => () => void;
  read: () => Promise<T>;
  out: SignalSink<T>;
  signal: AbortSignal;
}): () => void;

type HandlerFor<M> =
  M extends CallSpec<infer I, infer O>
    ? (input: I, ctx: HandlerContext) => MaybePromise<O>
    : M extends StreamSpec<infer I, infer V>
      ? (input: I, ctx: HandlerContext) => AsyncIterable<V>
      : M extends SignalSpec<infer T, infer P>
        ? (topic: T, ctx: HandlerContext, out: SignalSink<P>) => MaybePromise<void | (() => void)>
        : never;

export type ServiceHandlers<S extends ServiceShape> = {
  [K in MethodKeys<S>]: HandlerFor<S[K]>;
} & {
  [K in SignalKeys<S>]?: HandlerFor<S[K]>;
};

export type PartialServiceHandlers<S extends ServiceShape> = {
  [K in keyof S & string]?: K extends SignalKeys<S> ? true | HandlerFor<S[K]> : HandlerFor<S[K]>;
};

export interface ImplementedService {
  readonly service: ServiceRef;
  readonly partial: boolean;
}

export function implement<Name extends string, Shape extends ServiceShape>(
  service: ServiceDef<Name, Shape>,
  factory: (tools: EmitTools<NoInfer<Shape>>) => ServiceHandlers<NoInfer<Shape>>,
): ImplementedService;

export namespace implement {
  function partial<Name extends string, Shape extends ServiceShape>(
    service: ServiceDef<Name, Shape>,
    factory: (tools: EmitTools<NoInfer<Shape>>) => PartialServiceHandlers<NoInfer<Shape>>,
  ): ImplementedService;
}

export interface BackendOptions {
  context?: (info: {
    auth: Record<string, string>;
    request?: Request;
    client: ClientInfo;
  }) => MaybePromise<Record<string, unknown>>;
  onConnect?: (client: ClientInfo) => void;
  onDisconnect?: (client: ClientInfo) => void;
  fileUrlProvider?: (filePath: string, options?: FileOptions) => string;
  revokeFileUrl?: (url: string) => void;
}

export interface WebMountOptions {
  base?: string;
  /** Default: true (enables POST <base>/call/<op>). */
  http?: boolean;
  /** Default: false (independently enables POST <base>/stream/<op> NDJSON streams). */
  streams?: boolean;
  /** Default: true (enables SSE endpoints). */
  sse?: boolean;
  /** Default: true (enables WebSocket upgrade endpoint). */
  ws?: boolean;
  only?: readonly TargetRef[];
  origins?: readonly string[];
  ssePingMs?: number;
}

export interface WebMount {
  readonly base: string;
  match(request: Request): boolean;
  fetch(request: Request): Promise<Response>;
  /** Attach an upgraded WebSocket (or duplex stream) as a Pipe using its original upgrade Request. */
  attach(pipe: Pipe, request: Request): () => void;
}

type SignalMember = BoundMember<SignalSpec<unknown, unknown>>;

export interface Backend {
  readonly manifest: ServiceManifest;
  clients(): readonly ClientInfo[];
  emit<M extends SignalMember>(member: M, ...args: EmitArgs<NoInfer<M>>): void;
  emitTo<M extends SignalMember>(
    target: TargetFilter,
    member: M,
    ...args: EmitArgs<NoInfer<M>>
  ): void;
  attach(pipe: Pipe, info: { transport: string; window?: string }): () => void;
  web(options?: WebMountOptions): WebMount;
  fileUrl(filePath: string, options?: FileOptions): string;
  revokeFileUrl(url: string): void;
}

export function createBackend(
  services: readonly ImplementedService[],
  options?: BackendOptions,
): Backend;

// ============================================================================
// 6. Transport SPI, Explicit Ownership Routing, and Built-In Transports
// ============================================================================

export interface Pipe {
  send(text: string): void;
  onMessage(listener: (text: string) => void): void | (() => void);
  onClose?(listener: (reason?: string) => void): void | (() => void);
  close?(reason?: string): void;
}

export interface SubscriptionDispatch {
  readonly clientId: string;
  /** Stable human-readable frame name assigned by a parent iframe relay. */
  readonly frame?: string;
  /** Unique per-document identity assigned by the parent relay for this frame attachment. */
  readonly frameDocId?: string;
  signal?: AbortSignal;
}

export interface DispatchOpts extends CallOpts, SubscriptionDispatch {}

export interface Transport {
  readonly label: string;
  readonly capabilities: TransportCapabilities;
  readonly services: ServiceManifest | null;
  readonly client?: ClientInfo;
  readonly state: ConnectionState;
  /** Optional explicit client ID configured on this transport (checked for conflicts by createIpc). */
  readonly configuredClientId?: string;
  /** Receives the logical client ID selected by createIpc so split transports share identity. */
  connect?(clientId: string): Promise<void>;
  onStateChange?(listener: () => void): () => void;
  call?(op: string, input: unknown, opts: DispatchOpts): Promise<unknown>;
  stream?(op: string, input: unknown, opts: DispatchOpts): AsyncIterable<unknown>;
  subscribe?(
    op: string,
    topic: unknown,
    listener: (value: unknown) => void,
    opts: SubscriptionDispatch,
  ): Unsubscribe;
  closeFrame?(frame: string, frameDocId?: string): void;
  close?(): void;
}

export interface RouteBinding {
  readonly $routeBinding: true;
  readonly transport: Transport;
  readonly mode: "explicit" | "fallback";
  readonly members?: readonly BoundMember[];
}

export type TransportEntry = Transport | RouteBinding;

export interface RouteSelector {
  only(...members: BoundMember[]): RouteBinding;
  calls(...services: ServiceRef[]): RouteBinding;
  signals(...services: ServiceRef[]): RouteBinding;
  streams(...services: ServiceRef[]): RouteBinding;
  all(...services: ServiceRef[]): RouteBinding;
  fallback(): RouteBinding;
}

export function via(transport: Transport): RouteSelector;

export interface CustomBinding {
  readonly op: string;
  readonly kind: MemberKind;
}

export function onCall<In, Out>(
  member: BoundMember<CallSpec<In, Out>>,
  handler: (input: NoInfer<In>, opts: DispatchOpts) => Promise<NoInfer<Out>>,
): CustomBinding;

export function onStream<In, Item>(
  member: BoundMember<StreamSpec<In, Item>>,
  handler: (input: NoInfer<In>, opts: DispatchOpts) => AsyncIterable<NoInfer<Item>>,
): CustomBinding;

export function onSignal<Topic, Payload>(
  member: BoundMember<SignalSpec<Topic, Payload>>,
  handler: (
    topic: NoInfer<Topic>,
    listener: (payload: NoInfer<Payload>) => void,
    opts: SubscriptionDispatch,
  ) => Unsubscribe,
): CustomBinding;

export function customRoutes(label: string, bindings: readonly CustomBinding[]): RouteBinding;

export interface TransportOptions {
  clientId?: string;
  auth?: AuthProvider;
}

export interface DuplexTransportOptions extends TransportOptions {
  capabilities?: Partial<TransportCapabilities>;
  reconnect?: boolean | ReconnectOpts;
}

export function pipeTransport(
  pipeOrFactory: Pipe | (() => MaybePromise<Pipe>),
  options?: DuplexTransportOptions & { label?: string },
): Transport;

export function wsTransport(url: string, options?: DuplexTransportOptions): Transport;

export function httpTransport(
  options: TransportOptions & {
    baseUrl: string;
    services?: ServiceManifest | null;
    /** Default: true (enables POST <base>/call/<op>). */
    calls?: boolean;
    /** Default: false (plain HTTP JSON only). Set true to enable NDJSON POST <base>/stream/<op>. */
    streams?: boolean;
  },
): Transport;

export function sseTransport(
  options: TransportOptions & {
    baseUrl: string;
    services?: ServiceManifest | null;
    /** Default: true (1 shared SSE stream + POST control). Set false for pure-GET SSE. */
    multiplex?: boolean;
    reconnect?: boolean | ReconnectOpts;
  },
): Transport;

export function createMemoryPipePair(): [Pipe, Pipe];

export function memoryTransport(
  backend: Backend,
  options?: Partial<TransportCapabilities> & { window?: string },
): Transport;
