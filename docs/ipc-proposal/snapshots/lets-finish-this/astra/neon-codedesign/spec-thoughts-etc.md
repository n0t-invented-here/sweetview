# How much IPC do we need?

**One TypeScript backend runtime can serve both the web app and Sweetview.** Start with two ways to host it, `Bun.serve()` and the Sweetview bridge. Changing the WebView binding from C++ to Rust leaves the service handlers in Bun.

I'd budget **300–400 lines of TypeScript declarations and 3,000–5,000 words of behavioral guarantees** for the shared specification. The optional desktop services and the wire protocol have separate budgets.

This is a scope and sizing recommendation. The first section covers what library consumers can rely on. The second covers how I'd organize the software that delivers it.

## 1. The consumer specification

“Consumer” includes a frontend developer calling a service and a backend developer providing it. Both should be able to answer their questions from the same document without reading the wire format or knowing which WebView is running.

| Scope | Planning estimate |
| --- | ---: |
| Shared TypeScript API, including configuration | 300–400 declaration lines |
| Observable behavior | 3,000–5,000 words, roughly 40–60 testable rules |
| Optional desktop service contracts, specified separately | 75–150 declaration lines |
| Wire protocol for authors of other implementations, specified separately | 1,500–2,500 words |

### What belongs in the shared specification

| Area | Questions it must settle |
| --- | --- |
| Services | How do I declare, implement and consume a `call`, `signal` or `stream`? What can cross the boundary? Where do validation, application inputs and invocation options belong? |
| Capabilities and routing | When can I trust `ipc.has(member)`? Which transport owns a member? What happens if it is unavailable or two explicit assignments conflict? |
| Readiness | What does `ipc.ready` establish? When is a particular listener registered? How do refusal, cancellation and reconnection affect `sub.ready` and `sub.closed`? |
| Delivery and recovery | Did a failed write reach the backend? What gets restored after a drop? What ordering can I rely on between an HTTP reply and an SSE update? |
| Streams | What limits production when the reader is slow? How do I distinguish completion from a truncated response? What happens on `break`, abort or disconnect? |
| Clients and cleanup | Which window or iframe made this call? Who receives a targeted signal? What survives navigation, closing a window or disposing the client? |

**Subscription readiness** illustrates the boundary. A connected client can still have a listener awaiting registration. A successful `sub.ready` means the backend has registered that listener, even if the signal never emits a first value. A transport that cannot establish this must make that limitation visible. The spelling of an acknowledgement frame belongs in the wire document.

The desktop contract can separately define window management, tray actions, launch arguments and file access. A browser application that only calls a JSON API should be able to ignore that entire contract.

### Basis for the estimate

I used TypeScript 6.0.3 to emit declarations in memory with comments removed from [Neon's integrated draft at `2699c1d2`](https://github.com/n0t-invented-here/sweetview/blob/2699c1d24e172686e8935eb5bea6d4dbb23cc056/docs/ipc-proposal/snapshots/lets-finish-this/neon/with-integrated-ideas/sweetipc.ts). This is a baseline from before the proposed routing, reconnect, invocation and readiness amendments.

| Declaration group | Measured lines |
| --- | ---: |
| Service definitions, schemas and errors | 85 |
| Frontend client | 57 |
| Backend authoring | 105 |
| Transport configuration | 53 |
| Transport and host interfaces | 39 |
| **Shared subtotal** | **339** |
| Desktop services and single-instance helpers | 76 |
| Wire message types | 70 |
| Bun-specific types | 19 |
| Module marker | 1 |
| **Entire declaration output** | **505** |

The first three groups account for 247 lines. Including configuration brings that to 300. Counting the lower-level adapter interfaces brings it to 339. Declaration formatting affects those counts. The word and rule budgets are projections for the finished specification.

## 2. Backend and hosting recommendation

Write an application's service handlers once. The shared TypeScript runtime dispatches operations, manages subscriptions and streams, and tracks cancellation and client identity. A browser deployment and a desktop deployment can each start their own instance of that runtime. In Sweetview, the windows and their frames share one backend instance.

### Two transport families cover the deployments

- **HTTP requests and responses** carry JSON calls, SSE subscriptions and NDJSON streams. Each can be enabled independently.
- **An ordered, bidirectional message connection** carries all three operation kinds. WebSockets and desktop bridges can share the same message handling.

| Available transport | Operations it can carry |
| --- | --- |
| HTTP JSON alone, including an existing XHR API | Calls |
| GET-only SSE alone | Signals |
| HTTP JSON + SSE | Calls and signals |
| HTTP with an additional streaming response endpoint | Calls and ordered streams via NDJSON, plus signals if SSE is present |
| WebSocket alone | Calls, signals and streams |
| Desktop bridge alone | Calls, signals and streams |

These are configurations of the same library. In a mixed deployment, one service can load a profile over HTTP, save it over WebSocket and follow edits over SSE. Feature code uses the same service members throughout. An existing API may need a mapping for its routes and payloads. A WebSocket-only backend can use an explicit address without an HTTP discovery endpoint.

### Which code changes with each host?

| Host | Additional work | Who runs the services? |
| --- | --- | --- |
| Bun web | HTTP request handling, streaming responses and WebSocket upgrades | Shared TypeScript runtime in Bun |
| Sweetview with C++ bindings | A bridge for each WebView and its document lifecycle | Shared TypeScript runtime in Bun |
| Sweetview with Rust bindings | Adapt the native boundary if its interface changes | Same Bun runtime |
| Node web, when needed | Node HTTP hosting and WebSocket integration | Same TypeScript runtime in Node |
| Electron, when needed | Connect the renderer and main process through [MessagePorts](https://www.electronjs.org/docs/latest/tutorial/message-ports) | Same TypeScript runtime in the main process |
| Tauri 2 with Rust services | Implement the backend contract in Rust and connect [commands](https://v2.tauri.app/develop/calling-rust/) and [ordered channels](https://v2.tauri.app/develop/calling-frontend/) | A second backend runtime, in Rust |

The deciding question is **which language executes the handlers?** Rust can host a WebView while Bun owns every service. A Tauri application could also forward to a [bundled Bun sidecar](https://v2.tauri.app/develop/sidecar/) at the cost of managing another process. Only a Rust-owned service backend calls for an independent Rust implementation.

### Bun first, Hono optional

Use standard `Request`, `Response` and `ReadableStream` for the reusable HTTP code. Keep server startup, socket upgrades, idle timeouts and native file access in the host integration. [Bun's HTTP server](https://bun.com/docs/runtime/http/server) and [WebSocket support](https://bun.com/docs/runtime/http/websockets) cover the first deployment with zero external runtime dependencies.

[Hono supports Bun](https://hono.dev/docs/getting-started/bun) and [Node](https://hono.dev/docs/getting-started/nodejs). It's a useful way to mount IPC alongside an app's existing routes and middleware. Its [WebSocket setup](https://hono.dev/docs/helpers/websocket) still varies by runtime. I'd keep Hono optional and add Node hosting when an app needs it.

### Suggested npm layout

One package with separate entry points is enough initially. These names illustrate the boundaries.

| Entry point | Responsibility |
| --- | --- |
| `@n1h/ipc` | Browser-safe service descriptors, shared types and errors |
| `@n1h/ipc/client` | Frontend client and service consumption |
| `@n1h/ipc/server` | Shared TypeScript backend and portable request handling |
| `@n1h/ipc/bun` | Bun-specific hosting |

Sweetview can own its bridge. Optional Node, Hono and Electron integrations can follow independently. Keep Bun globals and native handles out of the shared declarations so importing a service contract never pulls a host runtime into a frontend build.

For future ports, keep payloads JSON-compatible, use asynchronous operations, and define the guarantees an ordered message connection must provide. Keep large file bytes behind resource URLs. That leaves room for a Rust backend without requiring a second language implementation to design or ship the TypeScript library.
