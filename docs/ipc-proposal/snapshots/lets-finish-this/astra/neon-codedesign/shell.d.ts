// Optional desktop profile. The Shell descriptor uses the ordinary service model.
import type { CallSpec, ServiceDef, SignalSpec } from "./api.js"

export interface WindowInfo {
  id: string
  title: string
  route: string
  focused: boolean
  visible: boolean
}
export interface LaunchPayload {
  argv: string[]
  cwd: string
}
export interface FilePick {
  name: string
  size: number
  mime: string
  url: string
}
export interface OpenWindow {
  route: string
  key?: string
  title?: string
  width?: number
  height?: number
}
export const Shell: ServiceDef<"shell", {
  windows: CallSpec<void, WindowInfo[]>
  thisWindow: CallSpec<void, WindowInfo>
  openWindow: CallSpec<OpenWindow, WindowInfo>
  focusWindow: CallSpec<{ id: string }, void>
  closeWindow: CallSpec<{ id?: string }, void>
  windowsChanged: SignalSpec<void, WindowInfo[]>
  dialog: CallSpec<Omit<OpenWindow, "key">, unknown>
  finishDialog: CallSpec<{ result?: unknown }, void>
  takeLaunches: CallSpec<void, LaunchPayload[]>
  launched: SignalSpec<void, void>
  setCloseGuard: CallSpec<{ message: string | null }, void>
  pickFiles: CallSpec<{
    title?: string
    accept?: string[]
    multiple?: boolean
  }, { cancelled: boolean; files: FilePick[] }>
  filesDropped: SignalSpec<void, { files: FilePick[]; x: number; y: number }>
  command: SignalSpec<void, { id: string }>
}>

export interface SingleInstanceHandle {
  readonly isPrimary: boolean
  close(): void
}
export function acquireSingleInstance(options: {
  appId: string
  argv: string[]
  cwd: string
  onSecondLaunch: (launch: LaunchPayload) => void
}): Promise<SingleInstanceHandle>
