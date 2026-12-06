# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

YAGNI, buildable implementation blueprint for the target authoring surface in [`../authoring-guides/`](../authoring-guides/README.md).

**Delivery order:** **Bun / TypeScript ships first as the primary v0.1 implementation** (M0 → M4), followed by the **complete Rust implementation** (M5 → M6) and **Rust-backed Mobile Shells** (M7), sharing the exact same wire protocol, portable schema rules, and milestone-tagged golden test vectors. Both languages are first-class in the architecture — neither is coupled to an existing app shell.

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | 5-member `Transport` SPI with universal `onDrain` backpressure (native drain + byte-credit ack on fire-and-forget legs), plain JSON control/RPC/signal messages + single raw binary `0x01` `STREAM_CHUNK` frame, per-op `ctrl` schema, single-FIFO 2-tier outbound queue with atomic ID allocation, complete `c2s`/`s2c` stream state machines, `(tenantId, userId)` continuity / atomic global `revokeSeq` fence / `reauthenticate()`, concrete zero-TCP native webview channels (WebView2, WKWebView same-origin `/_ipc_bin/`, Android), and `MediaRouter` |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Named export graph & derived structural conformance IR (`json`, `enum`, `int53`, `int64`), shared core `ResourceHandle` + canonical `hostService` contract, TS `defineService` + allowlist Zod 4 walker + `t.*` helpers, Rust primitive table & proc macros (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::error_enum]`), and deterministic `export-ts` |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | Bun/TS implementation: Web-API-only core `@mrowr/desktop-common-ipc` (`createIpc`, `ipc.use`, lazy connect, reserved bridges, React hooks & `useSyncedResource`, opaque sandboxed iframe child-created `MessageChannel` attenuation with per-child queues, TS `Router`, `TopicRegistry`, `Target.*`, `ShellViewTracker` SPI), server/shell subpath `@mrowr/desktop-common-ipc/host` (`MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, `createHostService`), Bun/Node WS server + `startDevMediaServer`, composable per-OS native attach hooks + `mountIpc`, `MemoryPair` + `createMockRouter` |
| **[runtime-rust.md](./runtime-rust.md)** | Rust implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`): minimal default-features core crate + `host` Cargo feature (`cap-std` `MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, `create_boxed_host_service`), non-generic `Router` (`router.emit_to`, `Ctx`, `SessionFilter`, `SubscriptionFilter`, `ErrorCode`, `EmptyTopic`), cross-crate `BoxedService::__new` erasure, `ReaderStream`-based `RpcStream::from_reader`, `Unpin` separate-terminal `IncomingStream`, lock-ordered `TopicRegistry`, Axum 0.8 `Origin`-guarded `MethodRouter<S>`, composable per-OS native bridges (`webview2-com`/`objc2-web-kit`/Android JNI embedding preload.js), `MemoryPair` + `TestClient` |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Milestone-tagged golden JSON/`0x01`/Unicode test vectors (`spec/vectors/codec/` & `spec/vectors/runtime/`), security & failure-mode test matrix, Bun-first roadmap (M0 → M4 with M3a go/no-go branch), Rust core/WS/desktop roadmap (M5 → M6), and Rust mobile shells (M7) |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | 5-member `Transport` with strict FIFO across text & binary and universal `onDrain`: `send(msg: string \| Uint8Array): boolean`, `onDrain(cb)`, `onMessage(cb)`, `onClose(cb)`, `close(reason?)` | Native backpressure on WS, WebView2 binary ring, WKWebView uplink, and `MemoryPair`; lightweight byte-credit ack (`$ack` / `port_ctrl` `ack` / `X-IPC-Ack`) on fire-and-forget OS legs bounds RAM end-to-end so legal bursts pause cleanly |
| **Wire format** | **Plain JSON (`string`)** for RPC, signals, reverse calls, and control; **1 raw binary kind** (`0x01` `STREAM_CHUNK`: `[0x01,0,0,0][u32 id LE][1..=65536 raw bytes]`, max `65,544` bytes) | Zero custom CBOR codec, native `JSON.parse`/`serde_json`, directly readable in DevTools, zero base64 on streams, every binary frame fits in a single native buffer slot |
| **Backpressure & ID ordering** | Fixed v0.1 **chunk-count credit** (`STREAM_WINDOW = 4` × `64 KiB` = `256 KiB`, replenish at `2` drained) + **single-FIFO 2-tier outbound queue** (`queuedBytes + nextFrameBytes <= DATA_HIGH_WATER [2 MiB]` for awaiting pumps/replies/calls/`stream_open` and all forwarded child iframe frames; non-blocking control/terminal/signal tail up to `CTRL_HARD_LIMIT [4 MiB]`, leaving a full `2 MiB` control reserve with bounded server child share; open IDs allocated **atomically inside enqueue**; adapter-owned `30 s` byte-progress stall deadline in both TS and Rust) | Zero reader deadlocks, strict FIFO between chunks and `stream_end`, strictly increasing open IDs across concurrent tasks, slow links making byte progress are never closed, and child iframe churn/bursts can never close the parent connection |
| **Reauthentication & continuity** | Session continuity is **`(tenantId, userId)` equality** (surviving server restarts seamlessly; replayed `sub_open`s re-run `onSubscribe`/`authorize_subscribe`). `session.reauthenticate()` verifies transport recreatability, installs a private admission gate, runs `authProvider()` first (rolling back on throw), preserves `session.ready`, fails queued work across identity changes, and opens a fresh transport. One global atomic `revokeSeq` checked in the same critical section as `welcome` enqueue & connection registration fences `authenticate()` vs `revokeSessions()`. | Works identically for token and `HttpOnly` cookie auth, requires zero extra authenticator return fields, never unmounts `AuthGate`, prevents queued calls from crossing accounts, prevents `sessionRevoked` overtaking `welcome`, survives single-replica deploys, and rejects any second `hello` on an open connection |
| **Browser WS client** | Built directly into Web-API-only root `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` | Frontend installs **one** Web-API-only package; host FS/shell utilities live under `@mrowr/desktop-common-ipc/host`; zero `-ws` or `-webview` imports in frontend code |
| **Native webview bindings** | Preload registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` (using `crypto.getRandomValues()`, never `[SecureContext]`-only `crypto.randomUUID()`); each `connect()` closes any prior transport with terminal `'superseded'`; composable per-OS attach bridges (`WebView2IpcBridge`, `WkWebViewIpcBridge`, `AndroidIpcBridge`) plug cleanly into the shell's single OS delegates; concrete zero-TCP FIFO binary channels per OS + `MediaRouter` | Zero local TCP, zero base64, strict text/binary FIFO, zero WKWebView CORS complexity, clean single-delegate OS composition, single C-ABI native adapter layer reusable across Bun FFI & Rust, proved via M3a/M7a spikes |
| **Composable contracts** | Independent per-service contracts (`name`, `version: 1..=u32::MAX`) on non-generic `IpcClient` + non-generic `Router`; shared `ResourceHandle` in core | Zero monolithic `AppContract`; TS↔TS shares `.ts` directly with zero codegen; Rust exports identical `.ts` via `export-ts` |
| **Subscription safety** | Canonical in-process `TopicKey` + post-validation `PendingSub` (checking `activeOps` under lock + bounded `inFlightAuthorizers`) + lock-ordered (`RouterState -> TopicState -> active_ops -> IncomingState -> outbound`) 3-branch commit & immediate-retire revocation | Eliminates subscribe-vs-revoke, hung-authorizer, emit-before-ACK, and emit-after-revoke races with zero locks held across `.await` |

---

## Package & Crate Topology

```text
spec/
  vectors/
    codec/                          # M0 & M5: JSON frames, 0x01 binary, Unicode trim/surrogates, int53/int64, nesting depth 64
    runtime/                        # M1 & M6a: hostService descriptor, TopicKey, oversized reply, stream/sub state fixtures
ts/
  packages/
    ipc/                            # @mrowr/desktop-common-ipc (root entrypoint: 100% standard Web APIs!)
      src/
        wire/                       # JSON message types, 0x01 STREAM_CHUNK pack/unpack, canonical TopicKey
        contract/                   # defineService, allowlist Zod 4 walker, t.*, ResourceHandle, hostService, allowService
        transport/                  # Transport SPI, browser WS client, native factory lookup, iframe MessagePort
        client/                     # createIpc, ipc.use Proxy, call/stream/signal/reverse-call mux, reserved bridges
        router/                     # createRouter, createService, middleware, TopicRegistry, Target.*, Principal, ShellViewTracker SPI
        helpers/                    # fromReadableStream, abortable, RpcError, isRpcError
        host/                       # @mrowr/desktop-common-ipc/host (server/shell subpath: MediaRouter [M2], DialogResultStore, DeepLinkQueue, createHostService [M3b])
        react/                      # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
        testing/                    # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMemoryTransportFactory, createMockRouter, FakeShellViewTracker)
    ipc-ws/                         # @mrowr/desktop-common-ipc-ws (server-only!)
      src/
        bun.ts                      # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
        node.ts                     # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer — pre-upgrade origin check)
        dev.ts                      # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer wrapping /host MediaRouter)
        origin.ts                   # Default-deny Origin allowlist & Cookie parser
    ipc-webview/                    # @mrowr/desktop-common-ipc-webview (desktop shell-only!)
      src/
        preload.ts                  # Main-frame connect() factory hook + docGen-bound pre-ready bootFatal hook (built artifact also embedded by Rust)
        shell-mount.ts              # Composable per-OS native attach hooks + mountIpc wiring (loads standalone `native/webview-bridge` cdylib via Bun FFI)
native/
  webview-bridge/                   # Standalone Rust OS webview channel crate (WebView2/WKWebView in M3b, Android JNI in M7b; exposes C ABI for Bun FFI + Rust API for M6b/M7b — built ONCE, zero M5/M6 runtime dep!)
rust/
  crates/
    desktop-common-ipc-macros/      # #[ipc::dto], #[ipc::newtype], #[ipc::error_enum], #[ipc::signal], #[ipc::client_call], #[ipc::service]
    desktop-common-ipc/             # Minimal default core (`ir`, `cli::Exporter`, `Router`, `RpcStream`, `IncomingStream`, `TopicRegistry`, `host` contract/SPI, `testing`); optional `host` feature enables `cap-std` `MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, `create_boxed_host_service`
    desktop-common-ipc-ws/          # Axum 0.8 (`features = ["axum"]`, default) Origin-guarded ws_route(...).allowed_origins(...) -> MethodRouter<S> + dev::spawn_dev_media_server
    desktop-common-ipc-webview/     # Thin Rust wrapper over `native/webview-bridge` + `mount_ipc` embedding preload.js (desktop & mobile; zero TCP, zero Axum)
conformance/                        # Cross-language test harness (TS↔Bun, TS↔Rust, Rust↔Rust TestClient, Iframe)
tests/
  shell-harness-*/                  # Minimal in-repo desktop/mobile test shell harnesses executing M3b, M6b & M7b zero-TCP exit gates
```

---

## YAGNI — Explicitly Deferred Past v0.1

- **Linux desktop webview (WebKitGTK):** Deferred past v0.1 (Windows WebView2, macOS WKWebView, iOS WKWebView, and Android WebView ship in v0.1).
- **Production Rust client transport (WS/native):** Rust ships `TestClient` + `<Service>Client` over `MemoryPair` for in-memory integration tests; production Rust remote WS clients are deferred past v0.1.
- **`allow-same-origin` iframe mode:** Deferred/forbidden in v0.1 (`ipc.attachIframe` enforces opaque `sandbox="allow-scripts"` without `allow-same-origin`).
- **DTO-embedded binary attachments (`0x02` `JSON_WITH_BIN`):** Binary data in v0.1 flows over streams (`chunk: t.bytes()`, `RpcStream<Bytes>`, `IncomingStream<Bytes>`). `t.bytes()` is allowed strictly on `stream.chunk`.
- **Configurable frame/window/cap tuning & tiny-chunk coalescing:** Fixed, tested v0.1 constants (`MAX_FRAME_BYTES = 1 MiB`, `CHUNK_SIZE = 64 KiB`, `STREAM_WINDOW = 4`, `DATA_HIGH_WATER = 2 MiB`, `CTRL_HARD_LIMIT = 4 MiB`) eliminate negotiation complexity.
- **Multi-replica pub/sub `Broker`:** Single-replica in-memory routing ships in v0.1; pluggable cross-replica brokers land in v0.2 once needed.
- **Full-duplex streams (`direction: 'duplex'`):** `s2c` and `c2s` cover all authoring journeys.
- **In-place token `reauth`, `sessionNonce`, & WS persistent `viewBindings`:** Replaced by clean reconnect on `session.reauthenticate()`, `(tenantId, userId)` session continuity, and fresh per-connection WS `viewId`s.
- **App-level `ping`/`pong` on native/memory transports:** WS server adapters use RFC 6455 `Ping`/`Pong` (`30 s` / `15 s`) plus a lightweight idle `ctrl { op: 'heartbeat' }` (`30 s`, browser `75 s` watchdog) so browser tabs detect silent NAT drops; native in-process bindings use generation-bound `$close` and OS lifecycle hooks.
- **Transparent call replay across reconnects:** In-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate mutations.
