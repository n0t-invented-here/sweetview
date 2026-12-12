// SweetIPC v1 • portable public contract. Behavior is defined in SPECIFICATION.md.
// This module declares signatures only. No host, transport or package name is implied.

export type MemberKind = "call" | "signal" | "stream"
export type ErrorOutcome = "not-sent" | "rejected" | "unknown"
export interface ErrorInfo {
  code: string
  message: string
  outcome: ErrorOutcome
  data?: unknown
}
export class IpcError extends Error implements ErrorInfo {
  constructor(code: string, message?: string, options?: { outcome?: ErrorOutcome; data?: unknown })
  readonly code: string
  readonly outcome: ErrorOutcome
  readonly data?: unknown
  toJSON(): ErrorInfo
}
export function isIpcError(error: unknown, code?: string): error is IpcError

type MaybePromise<T> = T | Promise<T>
type Validation<T> = { readonly value: T } | { readonly issues: readonly { readonly message: string }[] }
export interface StandardSchemaV1<T = unknown> {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: string
    readonly validate: (value: unknown) => MaybePromise<Validation<T>>
  }
}
export interface ParseSchema<T = unknown> { parse(value: unknown): T }
export type Schema<T = unknown> = StandardSchemaV1<T> | ParseSchema<T>

// Shared service descriptors
export interface CallSpec<I, O> {
  readonly kind: "call"
  readonly input?: Schema<I>
  readonly output?: Schema<O>
}
export interface SignalSpec<T, P> {
  readonly kind: "signal"
  readonly topic?: Schema<T>
  readonly payload?: Schema<P>
}
export interface StreamSpec<I, V> {
  readonly kind: "stream"
  readonly input?: Schema<I>
  readonly item?: Schema<V>
}
export type AnyMemberSpec = CallSpec<unknown, unknown> | SignalSpec<unknown, unknown> | StreamSpec<unknown, unknown>
export type ServiceShape = Readonly<Record<string, AnyMemberSpec>>
export type BoundMember<M extends AnyMemberSpec = AnyMemberSpec> = M & {
  readonly $member: true
  readonly service: string
  readonly member: string
  readonly op: string
}
type Members<S extends ServiceShape> = { readonly [K in keyof S]: BoundMember<S[K]> }
export type ServiceDef<N extends string, S extends ServiceShape> = {
  readonly $service: N
  readonly $members: Members<S>
} & Members<S>
export interface ServiceRef {
  readonly $service: string
  readonly $members: Readonly<Record<string, BoundMember>>
}
export type TargetRef = ServiceRef | BoundMember
export type ServiceManifest = Readonly<Record<string, Readonly<Record<string, MemberKind>>>>

export function call(): CallSpec<void, void>
export function call<I, O = void>(): CallSpec<I, O>
export function call<I, O = unknown>(input: Schema<I>, output?: Schema<O>): CallSpec<I, O>
export function signal<P>(): SignalSpec<void, P>
export function signal<T, P>(): SignalSpec<T, P>
export function signal<P>(payload: Schema<P>): SignalSpec<void, P>
export function signal<T, P>(topic: Schema<T>, payload: Schema<P>): SignalSpec<T, P>
export function stream(): StreamSpec<void, unknown>
export function stream<I, V = unknown>(): StreamSpec<I, V>
export function stream<I, V = unknown>(input: Schema<I>, item?: Schema<V>): StreamSpec<I, V>
export function defineService<N extends string, S extends ServiceShape>(name: N, members: S): ServiceDef<N, S>

// Client
export interface CallOpts { signal?: AbortSignal; timeoutMs?: number }
export interface SignalOpts { signal?: AbortSignal; onError?: (error: IpcError) => void }
export interface Unsubscribe {
  (): void
  readonly ready: Promise<void>
  readonly closed: Promise<IpcError | undefined>
}
type InvokeArgs<I> = [I] extends [void]
  ? [input?: undefined, opts?: CallOpts]
  : [input: I, opts?: CallOpts]
type ListenArgs<T, P> = [T] extends [void]
  ? [listener: (value: P) => void, opts?: SignalOpts]
  : [topic: T, listener: (value: P) => void, opts?: SignalOpts]
type SignalKeys<S> = { [K in keyof S]: S[K] extends SignalSpec<unknown, unknown> ? K : never }[keyof S]
type Methods<S> = Exclude<keyof S, SignalKeys<S>>
export type ServiceProxy<S extends ServiceShape> = {
  readonly [K in Methods<S>]:
    S[K] extends CallSpec<infer I, infer O> ? (...args: InvokeArgs<I>) => Promise<O> :
    S[K] extends StreamSpec<infer I, infer V> ? (...args: InvokeArgs<I>) => AsyncIterable<V> : never
} & {
  readonly on: {
    readonly [K in SignalKeys<S>]: S[K] extends SignalSpec<infer T, infer P>
      ? (...args: ListenArgs<T, P>) => Unsubscribe : never
  }
}

export type ConnectionState = "connecting" | "open" | "reconnecting" | "closed"
export interface TransportCapabilities {
  readonly calls: boolean
  readonly signals: boolean
  readonly streams: boolean
}
export interface ReconnectOpts { initialMs?: number; maxMs?: number }
export type AuthProvider = () => MaybePromise<Record<string, string>>
export interface IpcClientOptions {
  url?: string
  transports?: TransportEntry | readonly TransportEntry[]
  skipHost?: boolean
  parentOrigin?: string
  auth?: AuthProvider
  reconnect?: boolean | ReconnectOpts
}
export interface RelayPipeOptions { name: string; only?: readonly TargetRef[] }
export interface RelayIframeOptions { name?: string; origin?: string; only?: readonly TargetRef[] }
// The DOM profile supplies a real iframe. Shared declarations also work without the DOM element library.
export interface FrameElement { readonly contentWindow: object | null; readonly name: string }
export interface IpcClient {
  readonly ready: Promise<void>
  readonly state: ConnectionState
  readonly caps: TransportCapabilities & { readonly transports: readonly string[] }
  onState(listener: (state: ConnectionState) => void): () => void
  has(target: TargetRef): boolean
  use<N extends string, S extends ServiceShape>(service: ServiceDef<N, S>): ServiceProxy<S>
  call<O = unknown>(op: string, input?: unknown, opts?: CallOpts): Promise<O>
  stream<V = unknown>(op: string, input?: unknown, opts?: CallOpts): AsyncIterable<V>
  subscribe<P = unknown>(op: string, topic: unknown, listener: (value: P) => void, opts?: SignalOpts): Unsubscribe
  relayPipe(child: Pipe, opts: RelayPipeOptions): () => void
  relayIframe(iframe: FrameElement, opts?: RelayIframeOptions): () => void
  enableIframeBridge(opts?: { allowedOrigins?: readonly string[] }): () => void
  close(): void
}
export function createIpc(options?: IpcClientOptions): IpcClient

// Backend authoring
export interface ClientInfo {
  readonly id: string
  readonly transport: string
  readonly window?: string
  readonly frame?: string
}
export interface FileOptions { type?: string; name?: string }
export interface HandlerContext extends Record<string, unknown> {
  readonly client: ClientInfo
  readonly signal: AbortSignal
  readonly request?: Request
  fileUrl(path: string, options?: FileOptions): string
}
export type TargetFilter = string | ((client: ClientInfo, context: Record<string, unknown>) => boolean)
type EmitArgs<M> = M extends SignalSpec<infer T, infer P>
  ? [T] extends [void] ? [P] extends [void] ? [] : [payload: P] : [topic: T, payload: P]
  : never
export type ServiceEmitter<S extends ServiceShape> = {
  readonly [K in SignalKeys<S>]: (...args: EmitArgs<S[K]>) => void
}
export interface EmitTools<S extends ServiceShape> {
  readonly emit: ServiceEmitter<S>
  emitTo(target: TargetFilter): ServiceEmitter<S>
}
export interface SignalSink<P> {
  next(value: P): void
  end(): void
  fail(error: unknown): void
}
export function current<T extends { rev: number }>(options: {
  listen: (dirty: () => void) => () => void
  read: () => Promise<T>
  out: SignalSink<T>
  signal: AbortSignal
}): () => void

type Handler<M> =
  M extends CallSpec<infer I, infer O> ? (input: I, ctx: HandlerContext) => MaybePromise<O> :
  M extends StreamSpec<infer I, infer V> ? (input: I, ctx: HandlerContext) => AsyncIterable<V> :
  M extends SignalSpec<infer T, infer P>
    ? (topic: T, ctx: HandlerContext, out: SignalSink<P>) => MaybePromise<void | (() => void)> : never
export type ServiceHandlers<S extends ServiceShape> =
  { [K in Methods<S>]: Handler<S[K]> } & { [K in SignalKeys<S>]?: Handler<S[K]> }
export type PartialServiceHandlers<S extends ServiceShape> = {
  [K in keyof S]?: K extends SignalKeys<S> ? true | Handler<S[K]> : Handler<S[K]>
}
export interface ImplementedService {
  readonly service: ServiceRef
  readonly partial: boolean
}
export function implement<N extends string, S extends ServiceShape>(
  service: ServiceDef<N, S>, setup: (tools: EmitTools<NoInfer<S>>) => ServiceHandlers<NoInfer<S>>
): ImplementedService
export namespace implement {
  function partial<N extends string, S extends ServiceShape>(
    service: ServiceDef<N, S>, setup: (tools: EmitTools<NoInfer<S>>) => PartialServiceHandlers<NoInfer<S>>
  ): ImplementedService
}
export interface BackendOptions {
  context?: (info: {
    client: ClientInfo
    request?: Request
    auth: Record<string, string>
  }) => MaybePromise<Record<string, unknown>>
  onConnect?: (client: ClientInfo) => void
  onDisconnect?: (client: ClientInfo) => void
  fileUrlProvider?: (path: string, options?: FileOptions) => string
  revokeFileUrl?: (url: string) => void
}
type SignalMember = BoundMember<SignalSpec<unknown, unknown>>
export interface Backend {
  readonly manifest: ServiceManifest
  clients(): readonly ClientInfo[]
  emit<M extends SignalMember>(member: M, ...args: EmitArgs<NoInfer<M>>): void
  emitTo<M extends SignalMember>(target: TargetFilter, member: M, ...args: EmitArgs<NoInfer<M>>): void
  attach(pipe: Pipe, info: { transport: string; window?: string }): () => void
  web(options?: WebMountOptions): WebMount
  fileUrl(path: string, options?: FileOptions): string
  revokeFileUrl(url: string): void
}
export function createBackend(services: readonly ImplementedService[], options?: BackendOptions): Backend

// Explicit routes and transport boundaries
export interface Pipe {
  send(text: string): void
  onMessage(listener: (text: string) => void): void | (() => void)
  onClose?(listener: (reason?: string) => void): void | (() => void)
  close?(reason?: string): void
}
export interface SubscriptionDispatch {
  readonly clientId: string
  readonly frame?: string
  signal?: AbortSignal
}
export interface DispatchOpts extends CallOpts, SubscriptionDispatch {}
export interface Transport {
  readonly label: string
  readonly capabilities: TransportCapabilities
  readonly services: ServiceManifest | null
  readonly client?: ClientInfo
  readonly state: ConnectionState
  connect?(clientId: string): Promise<void>
  onStateChange?(listener: () => void): () => void
  call?(op: string, input: unknown, opts: DispatchOpts): Promise<unknown>
  stream?(op: string, input: unknown, opts: DispatchOpts): AsyncIterable<unknown>
  subscribe?(op: string, topic: unknown, listener: (v: unknown) => void,
             opts: SubscriptionDispatch): Unsubscribe
  closeFrame?(frame: string): void
  close?(): void
}
export interface RouteBinding {
  readonly $routeBinding: true
  readonly transport: Transport
  readonly mode: "explicit" | "fallback"
  readonly members?: readonly BoundMember[]
}
export type TransportEntry = Transport | RouteBinding
export interface RouteSelector {
  only(...members: BoundMember[]): RouteBinding
  calls(...services: ServiceRef[]): RouteBinding
  signals(...services: ServiceRef[]): RouteBinding
  streams(...services: ServiceRef[]): RouteBinding
  all(...services: ServiceRef[]): RouteBinding
  fallback(): RouteBinding
}
export function via(transport: Transport): RouteSelector
export interface CustomBinding { readonly op: string; readonly kind: "call" | "signal" }
export function onCall<I, O>(
  member: BoundMember<CallSpec<I, O>>,
  handler: (input: NoInfer<I>, opts: DispatchOpts) => Promise<NoInfer<O>>
): CustomBinding
export function onSignal<T, P>(
  member: BoundMember<SignalSpec<T, P>>,
  handler: (topic: NoInfer<T>, listener: (item: NoInfer<P>) => void,
            opts: SubscriptionDispatch) => Unsubscribe
): CustomBinding
export function customRoutes(label: string, bindings: readonly CustomBinding[]): RouteBinding
export function makeUnsubscribe(
  stop: () => void, ready: Promise<void>, closed: Promise<IpcError | undefined>
): Unsubscribe

// Standard transport profiles
export interface WebMountOptions {
  base?: string
  http?: boolean
  streams?: boolean
  sse?: boolean
  ws?: boolean
  only?: readonly TargetRef[]
  origins?: readonly string[]
  ssePingMs?: number
}
export interface WebMount {
  readonly base: string
  match(request: Request): boolean
  fetch(request: Request): Promise<Response>
  attach(pipe: Pipe, request: Request): () => void
}
interface TransportOptions {
  clientId?: string
  auth?: AuthProvider
}
interface DuplexOptions extends TransportOptions {
  reconnect?: boolean | ReconnectOpts
  capabilities?: Partial<TransportCapabilities>
}
export function pipeTransport(pipe: Pipe | (() => MaybePromise<Pipe>),
  options?: DuplexOptions & { label?: string }): Transport
export function wsTransport(url: string, options?: DuplexOptions): Transport
export function httpTransport(options: TransportOptions & {
  baseUrl: string
  services?: ServiceManifest | null
  streams?: boolean
}): Transport
export function sseTransport(options: TransportOptions & {
  baseUrl: string
  services?: ServiceManifest | null
  multiplex?: boolean
  reconnect?: boolean | ReconnectOpts
}): Transport
export function createMemoryPipePair(): [Pipe, Pipe]
export function memoryTransport(backend: Backend,
  options?: Partial<TransportCapabilities> & { window?: string }): Transport
