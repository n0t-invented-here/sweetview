// SweetIPC 1.0 — @mrowr/ipc.web Authoritative TypeScript Declarations
// Normative behavior is defined in 05-web.md.
//
// Depends on @mrowr/ipc and optionally @mrowr/ipc.resources (for Range file servicing).
// Uses standard Fetch Request/Response types and structural Bun integration types
// (zero mandatory bun-types or DOM element dependencies).

import type {
  AuthenticationProvider,
  Backend,
  ClientInfo,
  DuplexTransportOptions,
  Pipe,
  ReconnectOptions,
  ServiceManifest,
  TargetReference,
  Transport,
  TransportDiscovery,
  TransportOptions,
} from "@mrowr/ipc";
import type { Resources } from "@mrowr/ipc.resources";

type MaybePromise<Value> = Value | Promise<Value>;

// ============================================================================
// 1. Web Client Transports & HTTP Discovery
// ============================================================================

export interface HttpTransportOptions extends TransportOptions {
  readonly baseUrl: string;
  readonly services?: ServiceManifest | null;
  /** Default: true (enables POST <base>/call/<operation>). */
  readonly calls?: boolean;
  /** Default: false (plain HTTP JSON only). Set true to enable NDJSON POST <base>/stream/<operation>. */
  readonly streams?: boolean;
}

export interface SseTransportOptions extends TransportOptions {
  readonly baseUrl: string;
  readonly services?: ServiceManifest | null;
  /** Default: true (1 shared SSE stream + POST control). Set false for pure-GET SSE. */
  readonly multiplex?: boolean;
  readonly reconnect?: boolean | ReconnectOptions;
}

export interface WebTransportsOptions {
  readonly url: string;
  readonly authentication?: AuthenticationProvider;
  readonly reconnect?: boolean | ReconnectOptions;
}

export function httpTransport(options: HttpTransportOptions): Transport;
export function sseTransport(options: SseTransportOptions): Transport;
export function webSocketTransport(url: string, options?: DuplexTransportOptions): Transport;
export function webTransports(options: WebTransportsOptions): TransportDiscovery;

// ============================================================================
// 2. Web Hosting (Portable Fetch/Pipe + Optional Structural Bun Integration)
// ============================================================================

export interface WebHostContextInfo {
  readonly request: Request;
  readonly authentication: Record<string, string>;
  readonly client: ClientInfo;
}

export interface WebHostOptions {
  readonly base?: string;
  /** Default: true (enables POST <base>/call/<operation>). */
  readonly http?: boolean;
  /** Default: false (independently enables POST <base>/stream/<operation> NDJSON streams). */
  readonly streams?: boolean;
  /** Default: true (enables SSE endpoints). */
  readonly sse?: boolean;
  /** Default: true (enables WebSocket upgrade endpoint <base>/websocket). */
  readonly webSocket?: boolean;
  readonly only?: readonly TargetReference[];
  readonly origins?: readonly string[];
  readonly ssePingMs?: number;
  /** Optional resource host for Range-capable file serving under resources.baseUrl. */
  readonly resources?: Resources;
  /**
   * Optional web request admission and context hook.
   * Returned properties are merged into HandlerContext without exposing Fetch Request in core.
   */
  readonly context?: (info: WebHostContextInfo) => MaybePromise<Record<string, unknown>>;
}

/** Structural subset of Bun's ServerWebSocket so consumers never need bun-types installed. */
export interface BunWebSocketLike {
  readonly data: unknown;
  send(data: string): number;
  close(code?: number, reason?: string): void;
}

/** Structural subset of Bun's Server used by web.bunOptions(). */
export interface BunServerLike {
  upgrade(request: Request, options?: { readonly data?: unknown }): boolean;
  timeout?(request: Request, seconds: number): void;
}

export interface BunServeOptions {
  fetch(request: Request, server: BunServerLike): Promise<Response | undefined>;
  readonly websocket: {
    readonly data?: unknown;
    open(socket: BunWebSocketLike): void;
    message(socket: BunWebSocketLike, message: string | Uint8Array): void;
    close(socket: BunWebSocketLike, code?: number, reason?: string): void;
    drain(socket: BunWebSocketLike): void;
  };
}

export interface WebHost {
  readonly base: string;
  match(request: Request): boolean;
  fetch(request: Request): Promise<Response>;
  /** Attach an upgraded WebSocket (or duplex stream) as a Pipe using its original upgrade Request. */
  attach(pipe: Pipe, request: Request): () => void;
  /** Convenience handler configuration for Bun.serve({ port, ...web.bunOptions() }). */
  bunOptions(options?: {
    readonly fallback?: (
      request: Request,
      server: BunServerLike,
    ) => MaybePromise<Response>;
  }): BunServeOptions;
}

export function createWebHost(backend: Backend, options?: WebHostOptions): WebHost;
