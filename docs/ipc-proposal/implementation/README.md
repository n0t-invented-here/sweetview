# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

A small, buildable blueprint for the authoring surface in [`../authoring-guides/`](../authoring-guides/README.md). The guides define the developer experience. This blueprint covers the plumbing underneath it and borrows each piece from a proven system instead of inventing one.

**Scope of these documents:** These documents cover the **Frontend + Bun/TypeScript** track (M0 → M4), which ships first as v0.1. They are self-contained: no Bun/TS deliverable depends on the Rust track. The wire protocol and golden vectors defined here are normative for every runtime. The Rust track (M5 → M7) is specified in [`runtime-rust.md`](./runtime-rust.md) and conforms to this wire revision.

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | 5-member `Transport` SPI and adapters (WebSocket, JS desktop shell channel, iframe `MessagePort`, `MemoryPair`); plain-JSON messages plus one binary `0x01` chunk frame; 6-op `ctrl`; `JSON.parse` + Zod 4 `decode` validation; per-direction opaque IDs; one FIFO outbound writer with server calls and streams held at the 2 MiB high-water mark, server slots held until each answer leaves the writer, and a 16 MiB slow-consumer cap on unsolicited bytes; the single-terminal-frame rule for every operation; one fixed 1 MiB byte-counted stream window; handshake, reconnect, `reauthenticate()`, `ipc.close()`, revocation, and ack-free deep links; independent native connections; `MediaRouter` HTTP semantics |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | `defineService` + allowlist Zod 4 walker + wire schemas run through Zod 4 `decode`/`encode` + `t.*` helpers, `ResourceHandle` + canonical `hostService`, error-code rules (domain `details` validated and encoded on the server), typed inference; Rust macro, `export-ts` and M5-only `deriveServiceDesc` sections for the Rust track |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | TS-native concurrency invariants; client (`createIpc`, `ipc.use`, `ipc.close`, streams, signals, reverse-call handlers with `signal`, bridges, React hooks + `useSyncedResource`); VS Code-style parent-side iframe proxy; `Router` public types (`AuthInfo`, `Principal`, `Ctx`, `Target`, `Router` incl. out-of-handler `emit`); `/host` (`MediaRouter.handle(Request)`, `FileGrants`, the `shellSeamOf` router seam, `DialogResultStore`, `DeepLinkQueue`, `createHostService`); `-ws` (Bun, Node, dev media); `-webview` (`ShellHost`, `mountIpc`, preload contract); testing utilities |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Golden vectors, test matrix, guide-snippet compile harness, and Bun-first roadmap M0 → M4 with an early M3a shell-runtime spike. The Rust-track milestones appear only as a summary |
| **[runtime-rust.md](./runtime-rust.md)** | Rust track (M5 → M7). Maintained separately |

---

## Prior Art Map (What Each Piece Copies)

| Concern | We do | Proven precedent |
| :--- | :--- | :--- |
| RPC envelope | `call`/`reply`/`cancel` JSON frames with per-direction opaque IDs; unknown late IDs are ignored | JSON-RPC 2.0, tRPC WS link |
| Server push | Parameterized topic subscriptions that are authorized once and replayed after reconnect | tRPC subscriptions, Socket.IO rooms |
| Reconnect & auth | Infinite jittered backoff; `authProvider()` runs on **every** connect; `reauthenticate()` = disconnect + reconnect (a later call restarts an attempt in progress); `session.signOut()` = local sign-out + anonymous reconnect | Socket.IO `auth` callback, tRPC `wsLink` `connectionParams` |
| Session revocation & expiry | `router.revokeSessions({ userId, sessionId? })` closes one browser session's connections or all of a user's; a principal's `expiresAt` plainly closes its connection, and the reconnect re-authenticates | Socket.IO `io.in('session:<id>').disconnectSockets()`; reconnect-time re-auth as above |
| Liveness | Bun `idleTimeout`/`sendPings`, `ws` ping interval, plus an app-level heartbeat for browsers | Bun docs, `ws` README heartbeat pattern, Socket.IO ping |
| Bulk data | Per-stream byte credit with one fixed 1 MiB window on every transport (each chunk charged at least 1 KiB), so tiny LLM tokens flow without any coalescing. Adapters add no credit layer of their own | HTTP/2 flow control (a byte window, simplified: fixed, nothing announced); Electron/Tauri/VS Code `postMessage` add no credit layer |
| Desktop channel | JS-level `ShellHost`: one independent message channel per `connect()` + a Fetch-style protocol handler | Electron `MessageChannelMain` + `protocol.handle`, Tauri 2 `postMessage` + custom-scheme `fetch()` |
| Media | `MediaRouter.handle(Request): Promise<Response>` with `Range`, signed URLs (grant URLs resolve through the one `FileGrants` registry and live as long as the grant; root URLs expire), attachment downloads, `realpath` containment | Electron `protocol.handle`, Tauri `asset:` protocol + its single asset scope, S3 presigned URLs |
| Iframe plugins | Parent-side proxy on a `MessagePort`: a server toward the child, and an ordinary client that re-issues allowed ops through the parent's own typed bindings. A plugin that reloads itself is re-attached in place; the page's CSP `frame-src` enforces the plugin origin | VS Code webview `postMessage` bridge |
| Deep links | Cold-start links held until the first `ready`; warm links sent at once to the active (focused, else most recently focused) view, else the most recently readied one; the client holds links until its first listener. No acks, sequence numbers or replay | Electron `open-url`, Tauri deep-link `getCurrent()` + `onOpenUrl` |
| Dialog results | Host keeps the terminal result for the opener; window closes after the handler returns | Electron `event.reply` + `win.close()` |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | `send(msg: string \| Uint8Array): boolean`, `onDrain`, `onMessage`, `onClose`, `close`. Strict FIFO across text and binary. Only network adapters (WS) return `false`, plus `MemoryPair` while a test calls `pauseServerTx()` | Real backpressure where a socket buffer exists. In-process and iframe legs accept every frame, as Electron, Tauri and VS Code do |
| **Wire format** | UTF-8 JSON text for everything except stream chunks; `0x01` `STREAM_CHUNK` = `[0x01,0,0,0][u32 id LE][1..=65536 bytes]` | Readable in DevTools, native `JSON.parse`, zero base64 on WS and on binary-capable shell channels |
| **Validation** | `JSON.parse` (throw → protocol error) → envelope shape check (fail → protocol error) → Zod 4 `decode` of the wire schemas `defineService` derives (fail → `INVALID_INPUT` for that op only). `t.json()` values depth-checked (≤ 64) after parsing | No hand-written lexer and no bespoke codec compiler. Malformed payloads fail one operation, never the connection |
| **IDs** | Per-direction opaque monotonic IDs. `call`/`cancel` use the sender's ID space, `reply` uses the receiver's, all `stream_*`/`sub_*` use the client's. An open reusing an active ID is a protocol error. Continuations for unknown IDs are ignored | Same rule as JSON-RPC/tRPC. No parity bits, no high-water tracking |
| **One terminal frame per op** | The callee always sends exactly one terminal frame (`reply` / `stream_end` / one `sub_ack` per `sub_open`, then `sub_close { e }` on revocation), **even after `cancel`** or an unsubscribe of a pending subscription. The caller rejects locally at once (`CANCELLED`) but holds its concurrency permit until the terminal frame arrives or the connection closes; only unsubscribing an already-active subscription is answered by nothing. A handler that ignores `ctx.signal` is made visible, not enforced: the server logs it 30 s after the cancel | One concurrency counter per connection. Honest unmount storms (React StrictMode included) never hit `RATE_LIMITED`, and no detached-task accounting is needed |
| **Flow control** | Byte stream credit (fixed 1 MiB window, each chunk charged at least 1 KiB, granted back in 512 KiB steps) + concurrency caps (128 calls / 16 streams / 256 subs) + one FIFO outbound writer. Stream chunk pumps, client opens and the server's dispatch of new calls and streams wait at `DATA_HIGH_WATER = 2 MiB`, and on every drain waiting opens go before pumps; `sub_open`s are dispatched at once, every other frame is enqueued at once, and credits, cancels and unsubscribes are processed at once. A server slot is held until its handler has settled (for a subscription, also until it is removed if it became active) **and** its terminal frame or `sub_ack`, `ok=true` included, has left the writer, so cancelling or unsubscribing never frees a slot whose answer is still unread. Waiting opens keep their raw frame text, not a parsed value. The server closes a connection whose queued **unsolicited** bytes (events, reverse calls and their `cancel`s, `ctrl`, revocation `sub_close { e }`s, `RATE_LIMITED` replies) exceed `OUTBOUND_HARD_LIMIT = 16 MiB` (WS, and a test's paused `MemoryPair`); replies the client asked for never count. Worst-case memory per connection is fixed by the caps (about 340 MiB for a peer that crafts 1 MiB frames and stops reading, wire §5), and public servers also cap connections per IP and per user | HTTP/2 byte windows and pull pressure, gRPC's held responses. A client using all 128 calls for 1 MiB snapshots over a slow link is never disconnected, while a reader that stops reading can neither start more than its caps' worth of work nor recycle slots with cancel loops, and is cut off once events or over-cap opens pass 16 MiB. In-process shells never trip the close because their adapters never queue |
| **Session continuity** | Continuity = `(tenantId, userId)` equality with the last welcomed principal. Continuous → replay subscriptions and flush queued calls. Changed → fail every queued call, close subscriptions with `UNAUTHENTICATED`, and fire `session.on.change`. `sessionRevoked` fires `session.on.change` (to `null`) and clears the baseline, so the next `welcome` starts fresh and `on.revoked` never fires twice; `session.signOut()` runs the same local reset on demand (works offline) and reconnects anonymous. `useSyncedResource` restarts itself | Survives server restarts and `bun --watch`, and stops queued work from crossing accounts without per-call principal tags |
| **Revocation fence** | Each in-flight handshake holds its own `revokedUserIds: Set<string>`. `router.revokeSessions` adds the `userId` to the set of every handshake currently authenticating, and a handshake whose principal's `userId` is in its set after `authenticate()` is refused (closed without `welcome`) | Closes the authenticate-vs-logout race with no sequence numbers, pruning or wall clock; the state is empty by construction once no handshake is running |
| **Iframes** | `<IpcIframe>` (or the lower-level `ipc.attachIframe`) runs a proxy on the adopted port. **Toward the child it is a server**: the router's own connection layer validates every child frame, so a broken or malicious plugin only ever ends its own session. **Toward the server it is a client**: it checks each op against the grant by `(service, version, member)`, decodes the child's input with the contract's strict codec and re-issues it through the parent's own `ipc.use(service)` binding, then encodes the result for the child. All iframes of one parent client share one plugin pool (32 calls / 4 streams / 64 subs, held until the parent op's terminal frame), so the app always keeps at least 96 / 12 / 192. A new nonce from the same `<iframe>` (the plugin reloaded or navigated) re-attaches in place with a fresh session. The proxy relays the parent's reconnects (`port_ctrl reconnected`). The child runs no handshake timer; `detached` is its terminal signal. Binary frames cross the port as exact-sized copies, never the sender's own buffer. The page's CSP `frame-src` is what enforces the plugin origin. The server never sees iframes | Deletes `cid`, child server buckets, server-side ID rewriting, resume barriers, a raw-op seam in the client mux and remount bookkeeping. The trust boundary is unchanged, because the parent already holds every capability it grants |
| **Desktop (Bun)** | `@mrowr/desktop-common-ipc-webview` is pure TS: a typed `ShellHost` seam + `mountIpc(router, shellHost)` + a preload contract. A reference adapter targets the one JS desktop runtime the M3a spike selects for both Windows and macOS (Electron unless the Bun-hosted candidate passes on both) | No raw C pointers through `bun:ffi`, no bespoke ring buffers or HTTP tunnels |
| **Native connection per client** | Each `createIpc()` client calls the string-keyed `globalThis.__mrowrIpcConnect` and gets its own independent channel. No shared singleton, no supersede rule, no "first options win" | Matches one Electron `MessageChannelMain` per connection. A second `createIpc()` can never kill or livelock the first |

---

## Package Topology (Bun/TS Track)

```text
spec/
  vectors/
    codec/wire/            # M0: JSON frames, 0x01 binary, envelope rules, int53/int64/f64/json, Unicode, TopicKey
    codec/ts-contracts/    # M0: Zod 4 walker, wire schemas (incl. omitted defaults), error codes
    runtime/               # M1: op-lifecycle transcript suites (call/stream/sub/reverse call) + their recorded .ndjson frame sequences
ts/packages/
  ipc/                     # @mrowr/desktop-common-ipc (ESM-only; peerDeps: zod, optional react; root = Web APIs only)
    src/wire/              # message types, envelope validation, 0x01 pack/unpack, TopicKey canonicalizer
    src/contract/          # defineService, walker, t.*, ResourceHandle, hostService, allowService
    src/transport/         # Transport SPI, browser WS client, native factory lookup, MessagePort transport
    src/client/            # createIpc, ipc.use, call/stream/sub/reverse-call mux, bridges, iframe proxy (M4)
    src/router/            # createRouter, createService, middleware, TopicRegistry, Target, Principal, attachConnection
    src/helpers/           # RpcError, isRpcError, fromReadableStream, abortable
    src/host/              # /host subpath: shellSeamOf, DeepLinkQueue [M1], MediaRouter, FileGrants, originOf [M2], DialogResultStore, createHostService [M3b]
    src/react/             # /react subpath: useSyncedResource, useCapability, useSession, useLifecycleState, useEndpoint, IpcIframe [M4]
    src/testing/           # /testing subpath: createMemoryPair, createMockRouter, FakeShellViewTracker
  ipc-ws/                  # @mrowr/desktop-common-ipc-ws (server-only)
    src/bun.ts             # createBunWsHandler
    src/node.ts            # mountNodeWsServer
    src/dev.ts             # startDevMediaServer (wraps /host MediaRouter)
    src/origin.ts          # default-deny Origin allowlist, Cookie parser
  ipc-webview/             # @mrowr/desktop-common-ipc-webview (desktop shell-only, pure TS) [M3b]
    src/shell-host.ts      # ShellHost + DesktopShell types, mountIpc
    src/preload/           # preload helpers: connect() factory, OS drop capture (Electron: pre-bundled preload.cjs, configured via additionalArguments)
    src/adapters/<runtime>.ts  # reference ShellHost adapter + app-asset handler (default CSP) for the runtime chosen in M3a
    src/shell.ts           # /shell subpath: re-exports createDesktopShell from the chosen adapter
tests/
  test-api.ts              # M0: describe/test/expect/mock shim (bun:test under Bun, vitest under Node) for the Node lane
  guide-snippets/          # M1+: extracted authoring-guide snippets + ambient stubs, `tsc --noEmit`
  reference-app/           # M2+: Vite + Bun reference app (todos, files, auth, hostService), Playwright
  shell-harness/           # M3b: reference desktop shell app built on the M3a runtime
```

---

## YAGNI — Explicitly Deferred Past v0.1

- **Adapter-level credit** on in-process, iframe, or shell channels. Stream credit and concurrency caps already bound bulk data.
- **Server-aware iframe multiplexing.** Iframes are a client-side proxy concern.
- **Bespoke native channels** (shared-memory rings, multi-endpoint HTTP tunnels) and raw-pointer `bun:ffi` shell bindings.
- **Hand-written JSON pre-scanners and bespoke codec compilers.** `JSON.parse` + Zod 4 `decode`/`encode` only.
- **A side-channel binary bridge** (one-shot `fetch()` uploads/downloads). Electron's channel carries binary natively; if M3a selects a text-only shell runtime, its adapter base64-wraps binary frames on the same ordered channel.
- **Detached-execution accounting, grace windows, orphan-task fuses.** These are replaced by the single-terminal-frame rule.
- **Deep-link acks, sequence numbers, replay, dedupe, nacks and retry timers.** Electron and Tauri have none: cold-start links wait for the first `ready`, warm links go straight to the focused view.
- **Announced or per-transport stream windows, dialog-count caps and result-retention timers, media URL generation counters.** One fixed window, the normal caps, opener-lifetime results and never-retargeted IDs cover them.
- **Stall timers and per-op byte budgets.** New calls and streams wait for dispatch while the server's writer is at `DATA_HIGH_WATER`, each server slot is held until its answer leaves the writer (so the replies a client asked for are bounded by its caps), and one `OUTBOUND_HARD_LIMIT` on unsolicited bytes cuts off a reader that stops.
- **Shell-side capture of page errors (main-world boot-fatal reports).** A packaged window stays hidden until `ready` and shows an error screen after a 15 s boot timeout, a load failure or a renderer crash, as Electron's `ready-to-show` and Tauri's hidden window do; boot errors are in DevTools.
- **Shell hooks on the public `Router` and `Symbol.for` globals.** `mountIpc` reaches the seam through `shellSeamOf(router)`, backed by a `WeakMap` in one shared internal module.
- **Per-call principal tags on queued work.** An identity change simply fails the queue.
- **Revocation sequence numbers and replay epochs.** The revocation fence is a `Set` per in-flight handshake, and `useSyncedResource` simply retries a non-access closure once per `reconnected` (bounded by `SUBSCRIBE_TIMEOUT`), so no counter, pruning or extra `port_ctrl` op is needed.
- **Client-side per-operation warning timers, per-environment builds, a router-level signal flush, a proxy-local iframe queue and a conditional PDF CSP.** Stalled handlers are logged by the server, non-production warnings are gated on `process.env.NODE_ENV`, tests call `pair.flush()`, iframe children queue at their own caps and relayed ops wait in the parent client's own queue, and inline PDFs simply get no CSP header.
- **A raw-op seam in the client mux, proxy permit hooks and iframe remount bookkeeping.** The proxy re-issues ops through the parent's public typed bindings, so the parent connection only carries frames the parent client produced; the shared plugin pool is ordinary permit accounting inside the parent client; and a plugin that reloads itself is re-attached in place, so there are no reload budgets or remount counters.
- **Coalescing stream pumps.** Byte-counted credit lets tiny chunks flow one per yield, so the pump never buffers or splits.
- **Server-side test-hook lookups.** `pair.mountServer(router)` passes the pair's auth bypass and clock to the router as arguments; only the client looks a pair's transport up in a marker map.
- **Client-side subscribe-ack timeouts.** The server bounds `onSubscribe` with one fixed 10 s deadline (`sub_ack(ok=false, TIMEOUT)`); the client keeps no timer, and a pending subscription survives reconnects until acked or unsubscribed.
- **A second media-side grant registry.** `MediaRouter` resolves `{ grant }` URLs through the one `FileGrants`, so releasing a grant needs no second step.
- **Media FD caches, lease pools, FIFO-safe `O_NONBLOCK` opens, `(dev, ino)` root pinning.** Roots are trusted workspace directories, `realpath` containment + `isFile()` per request.
- **Linux desktop (WebKitGTK), mobile shells for Bun** (mobile uses the Rust track), **multi-replica pub/sub brokers**, **duplex streams**, **typed (non-byte) stream items** (use NDJSON lines over a byte stream for request-scoped feeds, signals for broadcast), **DTO-embedded binary**, **app-tunable windows/frame sizes** (one fixed window), **transparent call replay across reconnects** (in-flight calls fail with retryable `DISCONNECTED`), **an HTTP long-polling fallback** (every supported browser and webview has WebSocket; on a network that blocks it the client keeps retrying with backoff, and there is no second transport).
