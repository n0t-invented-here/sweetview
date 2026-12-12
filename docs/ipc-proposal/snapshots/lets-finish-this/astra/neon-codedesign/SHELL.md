# Optional shell service

[Shared specification](SPECIFICATION.md) · [TypeScript declarations](shell.d.ts)

This profile defines the optional `shell` service. An application discovers its members with `ipc.has(Shell.member)`. A web-only deployment can omit the entire service. A host advertising a member must implement its semantics below and all applicable shared rules. A partial host omits unavailable members from its manifest.

## Windows

**D1 · Window identity.** `windows()` returns a snapshot of live application windows including hidden ones. `thisWindow()` returns the window containing the calling document, including when called from a relayed panel. A window ID is opaque and stable across document navigation. It is distinct from client and frame IDs. `focused` and `visible` describe the snapshot. Together two top-level windows with three panels each contribute two window entries.

**D2 · Creation.** `openWindow({ route, ... })` creates a window and returns its information once the host can address it. Optional title and dimensions are initial preferences. With a `key`, concurrent and subsequent opens of that key within the same application instance return the same live window and request its activation. They do not reset its route. Closing the window releases the key. Unkeyed requests create independent windows.

**D3 · Focus, close and guards.** `focusWindow({ id })` asks the host to show and activate that window. The platform may decline foreground focus. `closeWindow({})` addresses the caller's window. An explicit ID addresses that window. An unknown ID fails with `NOT_FOUND`. `setCloseGuard({ message })` sets the caller's current window guard. Null clears it. For an ordinary close, an active guard requires confirmation. Declining leaves the window open and rejects the close with `CANCELLED/rejected`. Clear document-owned guards on document retirement. Forced process termination carries no close guarantee.

**D4 · Changes.** `windowsChanged` is a state signal. Deliver the current list first, then new snapshots when the observed list or its entries change. Coalescing is permitted. Re-registering obtains the current list. Each live window can keep using the shared backend after another closes.

**D5 · Dialogs.** `dialog` opens a dialog and waits for one result. Only the associated dialog may call `finishDialog` for it. The first accepted result completes the opener's call. Dismissal without a result resolves to `undefined`. If the opener goes away, retire its waiter. A late result never resolves an unrelated dialog. A host advertising this workflow must support both members.

## Launches and commands

**D6 · Single instance.** A host offering `acquireSingleInstance` selects at most one live primary for an application ID in the same user session. The primary receives later launches through `onSecondLaunch`. A successful secondary result means the primary accepted the payload. If handoff cannot be established, report failure rather than acknowledge a lost launch. Preserve argument order, empty arguments, Unicode and the invoking process's working directory. Resolve relative paths against that directory. Releasing the handle is idempotent. A secondary cannot release another process's claim.

**D7 · Launch inbox.** When the host offers `takeLaunches` and `launched`, enqueue the initial launch and each accepted handoff for the designated window before notifying it. Retain pending entries while that page loads or reloads. `launched` is a wake-up, with no payload. `takeLaunches()` removes and returns the pending entries in arrival order. Other windows and relayed panels cannot accidentally drain the designated recipient's inbox.

For a consumer, subscribe first, wait for `sub.ready` and drain the inbox. Drain on each notification and after reattachment. A successful registration with entries already pending must also prompt a drain. An empty drain returns an empty array. Destructive retrieval does not guarantee processing after a lost reply or crash. Process singleton, keyed window reuse and keeping the app alive in the tray are independent choices.

**D8 · Commands.** `command` carries a command ID to the designated subscriber or subscribers for a tray or menu action. It is an occurrence. A command is never replayed simply because the listener reconnects.

## Files

**D9 · Picking.** `pickFiles` resolves with `{ cancelled: true, files: [] }` on user dismissal. Success returns `cancelled: false` and the selected entries. Unless `multiple` is true, at most one entry is returned. `accept` and `title` are picker preferences. Every entry has a display name, byte size, MIME type and resource URL subject to P8. Dismissing a picker is distinct from aborting the IPC operation.

**D10 · Drops.** `filesDropped` is a window-targeted occurrence. Its coordinates are CSS pixels relative to the receiving document's viewport at drop time. The payload uses the same metadata and resource rules as the picker. Closing a different window must not invalidate a surviving recipient's resources.
