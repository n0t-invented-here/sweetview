// SweetIPC 1.0 — Optional Desktop Profile Declarations
// Normative behavior is defined in 05-desktop-iframes-and-hosts.md.
// Plain web deployments do not need to import or implement this module.

import type { CallSpec, Pipe, ServiceDefinition, SignalSpec } from "./api.js";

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

export interface SingleInstanceHandle {
  readonly isPrimary: boolean;
  close(): void;
}

export function singleInstanceEndpoint(appId: string): string;

export function acquireSingleInstance(options: {
  appId: string;
  argv: string[];
  cwd: string;
  onSecondLaunch: (launch: LaunchPayload) => void;
}): Promise<SingleInstanceHandle>;

declare global {
  interface Window {
    __sweetipc__?: Pipe | Promise<Pipe>;
  }
}
