# Where I'd stop

The older proposals answer a hard question well. If the host gives me a full duplex connection, what pleasant TypeScript surface can I build over it? The requirement that changes the answer is **a backend that is done after it sends one JSON response**.

A socket abstraction underneath everything makes that backend simulate a connection it doesn't have. A TypeScript interface with a separate handwritten implementation per platform pushes porting work back into every new method. Between those extremes, a runtime descriptor gives generic adapters enough information to bind new operations and lets legacy endpoints keep their existing protocols.

## What survived the earlier designs

| Source | Keep | Change |
| --- | --- | --- |
| [Rust frontend](../../rust/authoring-guides/frontend-authoring.md) and [backend](../../rust/authoring-guides/backend-authoring-rust.md) | Feature-owned contracts, `ipc.use`, named requests, `.on` signals, tested wire shapes | Use JSON fixtures at the actual language boundary. Wait for a real Rust consumer before writing generators. |
| [Node / Electron guide](../../node-electron/authoring-guides/frontend-authoring.md) and [runtime](../../node-electron/implementation/runtime-ts-bun.md) | An independently replaceable host, top-level connection per document, parent-proxied panels | Electron is one consumer. Bun can keep Bun-specific storage and the Worker. |
| [Bun + C++ guide](../../bun-cpp-webview/authoring-guides/frontend-authoring.md), [backend](../../bun-cpp-webview/authoring-guides/backend-authoring-bun.md) and [wire](../../bun-cpp-webview/implementation/wire-and-transport.md) | Synchronous capability checks, endpoint lifetimes, explicit native teardown, one ordered bridge, isolated media | A custom socket protocol belongs to the adapters that need it. No universal welcome, auth session lifecycle, automatic replay or binary framing on every call. |
| [Earlier Astra alternatives](../../astra-6-3/alternatives.md) and [transport sketch](../../astra-6-3/transports.md) | Per-operation routes, one owner, snapshot-first feeds, unknown write outcomes | Keep the Qt-like callback API as the default. Skip the general duplex channel until an app needs one. |

This is a proposed API, **not wire-compatible** with the older drafts. Reuse the developer experience and engineering findings. Don't merge competing wire versions.

## The reviews that changed the recommendation

The [authoring reviews](../../../reviews/authoring-guides/final-sign-off/README.md) and [implementation round 11](../../../reviews/implementation/round-11/README.md) include useful failure cases. Several refer to earlier designs that changed later. They make better tests than permanent requirements for every adapter.

| Failure | Smallest rule that handles it |
| --- | --- |
| A save races the first subscription or a reconnect | First item is current state. Register the source before reading. Accept increasing revisions. Reopen explicitly after loss. |
| A dialog closes before the opener starts waiting | Create the waiter first. Resolve it from native teardown. The disappearing dialog doesn't need a delivery barrier. |
| A child repeats its hello or holds replies forever | Parent creates a new port per observed load. Limit every outstanding post, cancel the affected attachment and keep siblings running. |
| A principal changes or a targeted reply reaches the wrong tenant | Dispose the old client. Authorize operations at the owner. Target an exact attached document, never a globally looked-up username. |
| A launch arrives while startup is in progress | Host retains the intent until accepted by its assigned destination. |
| A slow media consumer accumulates data | Pull bounded ranges. Enable native media streaming only after measuring the engine. |
| Different language runtimes disagree about numbers, naming or nulls | Compare actual serialized fixtures for the operations the app uses. |

The scope is a trusted application with cooperating panels, a real authorization boundary at the host and one backend process for local state. No distributed revocation protocol, arbitrary hostile plugin runtime, cross-replica event broker, docking framework, durable offline writes or universal reactive store. Those solve separate product problems.

## A short build order with an exit

1. **Port one real screen.** Start with XHR-only get/save, then bind its existing event source. Test a missing signal, a rejected write and a lost reply. Feature code imports no transport.
2. **Prove both directions without HTTP calls.** Run the same editor over one WS and a viewer over SSE only. Run a mixed plan with XHR reads, WS writes and SSE snapshots. Add a shared method and verify no generic adapter changes.
3. **Prove the actual native risk early.** Put that dispatcher on the Bun Worker. Use the smallest C++ binding that can deliver scoped text and retire a document. Open two windows with three simultaneous panels each. Trigger duplicate local IDs, a reload, a slow child and closure of the first window. B must still edit, receive replies and see the correct window count. Check the packaged app has no local listener.
4. **Add one shell workflow and one real large file.** Launch twice with relative paths from different directories, including while loading and with only the tray left. Exercise a dirty-close refusal and a dialog that closes immediately. Read the tail of a file larger than RAM, stop mid-read and check memory with a paused consumer.
5. **Stop.** Implement an Electron or Tauri adapter when a real app selects it. Require the same observable results for the members it claims. A new platform doesn't get a new frontend contract.

The most valuable regression test is a feature added **after** the first port. If adding `profiles.rename` means editing the generic WS, XHR or desktop protocol, the abstraction missed the goal.
