// SweetIPC 1.0 — @mrowr/ipc.desktop Authoritative TypeScript Declarations
// Normative behavior is defined in 08-desktop.md.
//
// Owns the optional Shell service contract, desktop host adapter (createDesktopHost),
// OS single-instance lock & CLI argument forwarding, and the preload global contract.
// Uses zero global module augmentation.

import type {
  CallSpec,
  ImplementedService,
  Pipe,
  ServiceDefinition,
  SignalSpec,
} from "@mrowr/ipc";
import type { Resources } from "@mrowr/ipc.resources";

type MaybePromise<Value> = Value | Promise<Value>;

// ============================================================================
// 1. Optional Standard Shell Service Contract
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
  mimeType: string;
  url: string;
}

export interface OpenWindowOptions {
  route: string;
  key?: string;
  title?: string;
  width?: number;
  height?: number;
}

export const Shell: ServiceDefinition<
  "shell",
  {
    windows: CallSpec<void, WindowInfo[]>;
    thisWindow: CallSpec<void, WindowInfo>;
    openWindow: CallSpec<OpenWindowOptions, WindowInfo>;
    focusWindow: CallSpec<{ id: string }, void>;
    closeWindow: CallSpec<{ id?: string }, void>;
    windowsChanged: SignalSpec<void, WindowInfo[]>;

    dialog: CallSpec<Omit<OpenWindowOptions, "key">, unknown>;
    finishDialog: CallSpec<{ result?: unknown }, void>;

    takeLaunches: CallSpec<void, LaunchPayload[]>;
    launched: SignalSpec<void, void>;

    setCloseGuard: CallSpec<{ message: string | null }, void>;
    pickFiles: CallSpec<
      { title?: string; accept?: string[]; multiple?: boolean },
      { cancelled: boolean; files: FilePick[] }
    >;
    filesDropped: SignalSpec<void, { files: FilePick[]; x: number; y: number }>;
    command: SignalSpec<void, { id: string }>;
  }
>;

// ============================================================================
// 2. Desktop Host Adapter (Partial-Capable Shell Implementation)
// ============================================================================

export interface NativeFilePick {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly mimeType: string;
}

export interface NativeFileDropEvent {
  readonly windowId: string;
  readonly files: readonly NativeFilePick[];
  readonly x: number;
  readonly y: number;
}

export interface DesktopWindowsAdapter {
  /** Required for D1 (windows, thisWindow) and D4 (windowsChanged). */
  listWindows(): MaybePromise<readonly WindowInfo[]>;
  onWindowsChanged?(listener: () => void): () => void;

  /** Optional D2/D3 window controls (advertised on Shell only when provided). */
  openWindow?(options: OpenWindowOptions): MaybePromise<WindowInfo>;
  focusWindow?(windowId: string): MaybePromise<void>;
  closeWindow?(windowId: string): MaybePromise<void>;
  confirmClose?(windowId: string, message: string): MaybePromise<boolean>;

  /** Optional D5 dialog window support (enables both Shell.dialog and Shell.finishDialog). */
  openDialog?(
    options: Omit<OpenWindowOptions, "key"> & { readonly openerWindowId: string },
  ): MaybePromise<{ readonly id: string; readonly closed: Promise<void> }>;

  /** Optional D9 native file picker (requires DesktopHostOptions.resources). */
  pickFiles?(options: {
    readonly windowId: string;
    readonly title?: string;
    readonly accept?: readonly string[];
    readonly multiple?: boolean;
  }): MaybePromise<{
    readonly cancelled: boolean;
    readonly files: readonly NativeFilePick[];
  }>;

  /** Optional D10 native file drop events (requires DesktopHostOptions.resources). */
  onFilesDropped?(listener: (event: NativeFileDropEvent) => void): () => void;

  /** Optional D8 tray/menu/accelerator commands. */
  onCommand?(
    listener: (command: { readonly id: string; readonly windowId?: string }) => void,
  ): () => void;

  /** Optional lifecycle hooks so host clears per-document guards and pending dialogs promptly. */
  onWindowDestroyed?(listener: (windowId: string) => void): () => void;
  onDocumentRetired?(listener: (clientId: string, windowId: string) => void): () => void;
}

export interface DesktopHostOptions {
  readonly windows: DesktopWindowsAdapter;
  readonly resources?: Resources;
  /** Resolves which live window owns the D7 launch inbox (defaults to the first open window). */
  readonly launchRecipientWindowId?: () => string | undefined;
  /** Optional initial launch enqueued into the D7 inbox on startup. */
  readonly initialLaunch?: LaunchPayload;
}

export interface DesktopHost {
  /** Ordinary ImplementedService passed into createBackend([..., desktop.shellService]). */
  readonly shellService: ImplementedService;
  /** Enqueues a LaunchPayload into the D7 launch inbox and notifies Shell.launched listeners. */
  pushLaunch(launch: LaunchPayload): void;
  /** Emits a Shell.command occurrence to all or targeted windows. */
  emitCommand(id: string, windowId?: string): void;
  /** Disposes internal adapter listeners created by createDesktopHost. */
  close(): void;
}

export function createDesktopHost(options: DesktopHostOptions): DesktopHost;

// ============================================================================
// 3. Single-Instance Lock & CLI Forwarding + Host Preload Global Contract
// ============================================================================

export interface SingleInstanceHandle {
  readonly isPrimary: boolean;
  close(): void;
}

export function singleInstanceEndpoint(appId: string): string;

export function acquireSingleInstance(options: {
  readonly appId: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly onSecondLaunch: (launch: LaunchPayload) => void;
}): Promise<SingleInstanceHandle>;

/**
 * Structural contract for the host-injected main-frame preload global (`window.__sweetipc__`).
 * Declared as an ordinary exported interface rather than global module augmentation.
 */
export interface DesktopHostGlobals {
  __sweetipc__?: Pipe | Promise<Pipe>;
}
