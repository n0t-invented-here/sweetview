// SweetIPC 1.0 — @mrowr/ipc.browser Authoritative TypeScript Declarations
// Normative behavior is defined in 06-browser.md.
//
// Owns browser/WebView automatic bootstrap (desktop host pipe -> parent iframe -> web discovery)
// and iframe relay bridging built on top of @mrowr/ipc's generic IpcClient.relayPipe().

import type {
  AuthenticationProvider,
  IpcClient,
  ReconnectOptions,
  TargetReference,
  TransportDiscovery,
} from "@mrowr/ipc";

// ============================================================================
// 1. Automatic Browser & WebView Transport Discovery
// ============================================================================

export interface BrowserTransportsOptions {
  /** Fallback web IPC base URL used when neither a desktop host pipe nor a parent iframe accepts. */
  readonly url?: string;
  /** Bypass injected desktop host pipe and parent iframe detection (e.g., for remote cloud APIs). */
  readonly skipHost?: boolean;
  /** Expected parent window origin for iframe MessageChannel handshake. */
  readonly parentOrigin?: string;
  /** Parent iframe MessageChannel handshake timeout in milliseconds (default: 400). */
  readonly parentHandshakeTimeoutMs?: number;
  readonly authentication?: AuthenticationProvider;
  readonly reconnect?: boolean | ReconnectOptions;
}

export function browserTransports(options?: BrowserTransportsOptions): TransportDiscovery;

// ============================================================================
// 2. Iframe Relay Bridge
// ============================================================================

/** Structural subset of HTMLIFrameElement compatible with browser DOM and headless test doubles. */
export interface FrameElement {
  readonly contentWindow: object | null;
  readonly name: string;
  readonly dataset?: Readonly<Record<string, string | undefined>>;
}

export interface RelayIframeOptions {
  readonly name?: string;
  readonly origin?: string;
  readonly only?: readonly TargetReference[];
}

export interface IframeBridgeOptions {
  readonly allowedOrigins?: readonly string[];
}

export interface BrowserBridge {
  relayIframe(iframe: FrameElement, options?: RelayIframeOptions): () => void;
  enableIframeBridge(options?: IframeBridgeOptions): () => void;
  close(): void;
}

export function createBrowserBridge(ipc: IpcClient): BrowserBridge;
