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

type MaybePromise<Value> = Value | Promise<Value>;

type StandardSchemaResult<Value> =
  | { readonly value: Value }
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

export type Schema<Output = unknown> = StandardSchemaV1<Output> | ParseSchema<Output>;

// ============================================================================
// 3. Service Contracts
// ============================================================================

export type MemberKind = "call" | "signal" | "stream";

export interface CallSpec<Input = void, Output = void> {
  readonly kind: "call";
  readonly input?: Schema<Input>;
  readonly output?: Schema<Output>;
}

export interface SignalSpec<Topic = void, Payload = unknown> {
  readonly kind: "signal";
  readonly topic?: Schema<Topic>;
  readonly payload?: Schema<Payload>;
}

export interface StreamSpec<Input = void, Item = unknown> {
  readonly kind: "stream";
  readonly input?: Schema<Input>;
  readonly item?: Schema<Item>;
}

export type AnyMemberSpec =
  | CallSpec<unknown, unknown>
  | SignalSpec<unknown, unknown>
  | StreamSpec<unknown, unknown>;

export type ServiceShape = Readonly<Record<string, AnyMemberSpec>>;

export type BoundMember<Member extends AnyMemberSpec = AnyMemberSpec> = Member & {
  readonly $member: true;
  readonly service: string;
  readonly member: string;
  readonly operation: string;
};

type BoundMembers<Shape extends ServiceShape> = {
  readonly [K in keyof Shape & string]: BoundMember<Shape[K]>;
};

export type ServiceDefinition<
  Name extends string = string,
  Shape extends ServiceShape = ServiceShape,
> = {
  readonly $service: Name;
  readonly $members: BoundMembers<Shape>;
} & BoundMembers<Shape>;

export interface ServiceReference {
  readonly $service: string;
  readonly $members: Readonly<Record<string, BoundMember>>;
}

export type TargetReference = ServiceReference | BoundMember;

export type ServiceManifest = Readonly<Record<string, Readonly<Record<string, MemberKind>>>>;

export function call(): CallSpec<void, void>;
export function call<Input, Output = void>(): CallSpec<Input, Output>;
export function call<Output>(input: undefined, output: Schema<Output>): CallSpec<void, Output>;
export function call<Input, Output = unknown>(
  input: Schema<Input>,
  output?: Schema<Output>,
): CallSpec<Input, Output>;

export function signal(): SignalSpec<void, void>;
export function signal<Payload>(): SignalSpec<void, Payload>;
export function signal<Topic, Payload>(): SignalSpec<Topic, Payload>;
export function signal<Payload>(payload: Schema<Payload>): SignalSpec<void, Payload>;
export function signal<Topic, Payload>(
  topic: Schema<Topic>,
  payload: Schema<Payload>,
): SignalSpec<Topic, Payload>;

export function stream(): StreamSpec<void, unknown>;
export function stream<Input, Item = unknown>(): StreamSpec<Input, Item>;
export function stream<Item>(input: undefined, item: Schema<Item>): StreamSpec<void, Item>;
export function stream<Input, Item = unknown>(
  input: Schema<Input>,
  item?: Schema<Item>,
): StreamSpec<Input, Item>;

export function defineService<Name extends string, Shape extends ServiceShape>(
  name: Name,
  shape: Shape,
): ServiceDefinition<Name, Shape>;

// ============================================================================
// 4. Client API
// ============================================================================

export type ConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SignalOptions {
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

type InvokeArgs<Input> = [Input] extends [void]
  ? [input?: undefined, options?: CallOptions]
  : [input: Input, options?: CallOptions];

type ListenArgs<Topic, Payload> = [Topic] extends [void]
  ? [listener: (payload: Payload) => void, options?: SignalOptions]
  : [topic: Topic, listener: (payload: Payload) => void, options?: SignalOptions];

type SignalKeys<Shape extends ServiceShape> = {
  [K in keyof Shape & string]: Shape[K] extends SignalSpec<unknown, unknown> ? K : never;
}[keyof Shape & string];

type MethodKeys<Shape extends ServiceShape> = Exclude<keyof Shape & string, SignalKeys<Shape>>;

export type ServiceProxy<Shape extends ServiceShape> = {
  readonly [K in MethodKeys<Shape>]:
    Shape[K] extends CallSpec<infer Input, infer Output>
      ? (...args: InvokeArgs<Input>) => Promise<Output>
      : Shape[K] extends StreamSpec<infer Input, infer Item>
        ? (...args: InvokeArgs<Input>) => AsyncIterable<Item>
        : never;
} & {
  readonly on: {
    readonly [K in SignalKeys<Shape>]:
      Shape[K] extends SignalSpec<infer Topic, infer Payload>
        ? (...args: ListenArgs<Topic, Payload>) => Unsubscribe
        : never;
  };
};

export interface TransportCapabilities {
  readonly calls: boolean;
  readonly signals: boolean;
  readonly streams: boolean;
}

export interface ReconnectOptions {
  initialMs?: number;
  maxMs?: number;
}

export type AuthenticationProvider = () => MaybePromise<Record<string, string>>;

export interface IpcClientOptions {
  url?: string;
  transports?: TransportEntry | readonly TransportEntry[];
  skipHost?: boolean;
  parentOrigin?: string;
  authentication?: AuthenticationProvider;
  reconnect?: boolean | ReconnectOptions;
}

export interface RelayPipeOptions {
  name: string;
  only?: readonly TargetReference[];
}

export interface RelayIframeOptions {
  name?: string;
  origin?: string;
  only?: readonly TargetReference[];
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
  readonly capabilities: TransportCapabilities & { readonly transports: readonly string[] };
  onState(listener: (state: ConnectionState) => void): () => void;
  has(target: TargetReference): boolean;
  use<Name extends string, Shape extends ServiceShape>(
    service: ServiceDefinition<Name, Shape>,
  ): ServiceProxy<Shape>;
  call<Output = unknown>(
    operation: string,
    input?: unknown,
    options?: CallOptions,
  ): Promise<Output>;
  stream<Item = unknown>(
    operation: string,
    input?: unknown,
    options?: CallOptions,
  ): AsyncIterable<Item>;
  subscribe<Payload = unknown>(
    operation: string,
    topic: unknown,
    listener: (payload: Payload) => void,
    options?: SignalOptions,
  ): Unsubscribe;
  relayPipe(child: Pipe, options: RelayPipeOptions): () => void;
  relayIframe(iframe: FrameElement, options?: RelayIframeOptions): () => void;
  enableIframeBridge(options?: { allowedOrigins?: readonly string[] }): () => void;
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

type EmitArgs<Member> = Member extends SignalSpec<infer Topic, infer Payload>
  ? [Topic] extends [void]
    ? [Payload] extends [void]
      ? []
      : [payload: Payload]
    : [topic: Topic, payload: [Payload] extends [void] ? undefined : Payload]
  : never;

export type ServiceEmitter<Shape extends ServiceShape> = {
  readonly [K in SignalKeys<Shape>]: (...args: EmitArgs<Shape[K]>) => void;
};

export interface EmitTools<Shape extends ServiceShape> {
  readonly emit: ServiceEmitter<Shape>;
  emitTo(target: TargetFilter): ServiceEmitter<Shape>;
}

export interface SignalSink<Payload> {
  next(value: Payload): void;
  end(): void;
  fail(error: unknown): void;
}

export function current<Value extends { revision: number }>(options: {
  listen: (dirty: () => void) => () => void;
  read: () => Promise<Value>;
  sink: SignalSink<Value>;
  signal: AbortSignal;
}): () => void;

type HandlerFor<Member> =
  Member extends CallSpec<infer Input, infer Output>
    ? (input: Input, context: HandlerContext) => MaybePromise<Output>
    : Member extends StreamSpec<infer Input, infer Item>
      ? (input: Input, context: HandlerContext) => AsyncIterable<Item>
      : Member extends SignalSpec<infer Topic, infer Payload>
        ? (
            topic: Topic,
            context: HandlerContext,
            sink: SignalSink<Payload>,
          ) => MaybePromise<void | (() => void)>
        : never;

export type ServiceHandlers<Shape extends ServiceShape> = {
  [K in MethodKeys<Shape>]: HandlerFor<Shape[K]>;
} & {
  [K in SignalKeys<Shape>]?: HandlerFor<Shape[K]>;
};

export type PartialServiceHandlers<Shape extends ServiceShape> = {
  [K in keyof Shape & string]?: K extends SignalKeys<Shape>
    ? true | HandlerFor<Shape[K]>
    : HandlerFor<Shape[K]>;
};

export interface ImplementedService {
  readonly service: ServiceReference;
  readonly partial: boolean;
}

export function implement<Name extends string, Shape extends ServiceShape>(
  service: ServiceDefinition<Name, Shape>,
  factory: (tools: EmitTools<NoInfer<Shape>>) => ServiceHandlers<NoInfer<Shape>>,
): ImplementedService;

export namespace implement {
  function partial<Name extends string, Shape extends ServiceShape>(
    service: ServiceDefinition<Name, Shape>,
    factory: (tools: EmitTools<NoInfer<Shape>>) => PartialServiceHandlers<NoInfer<Shape>>,
  ): ImplementedService;
}

export interface BackendOptions {
  context?: (info: {
    authentication: Record<string, string>;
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
  /** Default: true (enables POST <base>/call/<operation>). */
  http?: boolean;
  /** Default: false (independently enables POST <base>/stream/<operation> NDJSON streams). */
  streams?: boolean;
  /** Default: true (enables SSE endpoints). */
  sse?: boolean;
  /** Default: true (enables WebSocket upgrade endpoint <base>/websocket). */
  webSocket?: boolean;
  only?: readonly TargetReference[];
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
  emit<Member extends SignalMember>(member: Member, ...args: EmitArgs<NoInfer<Member>>): void;
  emitTo<Member extends SignalMember>(
    target: TargetFilter,
    member: Member,
    ...args: EmitArgs<NoInfer<Member>>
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

export interface SubscriptionDispatchOptions {
  readonly clientId: string;
  /** Stable human-readable frame name assigned by a parent iframe relay. */
  readonly frame?: string;
  /** Unique per-document identity assigned by the parent relay for this frame attachment. */
  readonly frameDocumentId?: string;
  signal?: AbortSignal;
}

export interface DispatchOptions extends CallOptions, SubscriptionDispatchOptions {}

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
  call?(operation: string, input: unknown, options: DispatchOptions): Promise<unknown>;
  stream?(operation: string, input: unknown, options: DispatchOptions): AsyncIterable<unknown>;
  subscribe?(
    operation: string,
    topic: unknown,
    listener: (value: unknown) => void,
    options: SubscriptionDispatchOptions,
  ): Unsubscribe;
  closeFrame?(frame: string, frameDocumentId?: string): void;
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
  calls(...services: ServiceReference[]): RouteBinding;
  signals(...services: ServiceReference[]): RouteBinding;
  streams(...services: ServiceReference[]): RouteBinding;
  all(...services: ServiceReference[]): RouteBinding;
  fallback(): RouteBinding;
}

export function via(transport: Transport): RouteSelector;

export interface CustomBinding {
  readonly operation: string;
  readonly kind: MemberKind;
}

export function onCall<Input, Output>(
  member: BoundMember<CallSpec<Input, Output>>,
  handler: (input: NoInfer<Input>, options: DispatchOptions) => Promise<NoInfer<Output>>,
): CustomBinding;

export function onStream<Input, Item>(
  member: BoundMember<StreamSpec<Input, Item>>,
  handler: (input: NoInfer<Input>, options: DispatchOptions) => AsyncIterable<NoInfer<Item>>,
): CustomBinding;

export function onSignal<Topic, Payload>(
  member: BoundMember<SignalSpec<Topic, Payload>>,
  handler: (
    topic: NoInfer<Topic>,
    listener: (payload: NoInfer<Payload>) => void,
    options: SubscriptionDispatchOptions,
  ) => Unsubscribe,
): CustomBinding;

export function customRoutes(label: string, bindings: readonly CustomBinding[]): RouteBinding;

export interface TransportOptions {
  clientId?: string;
  authentication?: AuthenticationProvider;
}

export interface DuplexTransportOptions extends TransportOptions {
  capabilities?: Partial<TransportCapabilities>;
  reconnect?: boolean | ReconnectOptions;
}

export function pipeTransport(
  pipeOrFactory: Pipe | (() => MaybePromise<Pipe>),
  options?: DuplexTransportOptions & { label?: string },
): Transport;

export function webSocketTransport(url: string, options?: DuplexTransportOptions): Transport;

export function httpTransport(
  options: TransportOptions & {
    baseUrl: string;
    services?: ServiceManifest | null;
    /** Default: true (enables POST <base>/call/<operation>). */
    calls?: boolean;
    /** Default: false (plain HTTP JSON only). Set true to enable NDJSON POST <base>/stream/<operation>. */
    streams?: boolean;
  },
): Transport;

export function sseTransport(
  options: TransportOptions & {
    baseUrl: string;
    services?: ServiceManifest | null;
    /** Default: true (1 shared SSE stream + POST control). Set false for pure-GET SSE. */
    multiplex?: boolean;
    reconnect?: boolean | ReconnectOptions;
  },
): Transport;

export function createMemoryPipePair(): [Pipe, Pipe];

export function memoryTransport(
  backend: Backend,
  options?: Partial<TransportCapabilities> & { window?: string },
): Transport;
