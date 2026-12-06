# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

YAGNI, buildable implementation blueprint for the target authoring surface in [`../authoring-guides/`](../authoring-guides/README.md).

**Delivery order:** **Bun / TypeScript ships first as the primary v0.1 implementation** (M0 → M4), followed by the **complete Rust implementation** (M5 → M6) and **Rust-backed Mobile Shells** (M7), sharing the exact same wire protocol, portable schema rules, and milestone-tagged golden test vectors. Both languages are first-class in the architecture — neither is coupled to an existing app shell.

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | `Transport` SPI with honest drain backpressure (`send(string \| Uint8Array): boolean`), plain JSON control/RPC/signal messages + single raw binary `0x01` `STREAM_CHUNK` frame, per-op `ctrl` schema, single-FIFO 3-tier outbound queue with atomic ID allocation, complete `c2s`/`s2c` stream state machines, `docId` & `sessionNonce` scoping, session revocation & `reauthenticate()`, concrete zero-TCP native webview transports (WebView2, WKWebView, Android), and shared core `MediaRouter` |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Normalized portable schema & service IR (`json`, `enum`, named export graph), shared core `ResourceHandle` + canonical `hostService` contract, TS `defineService` + allowlist Zod 4 walker + `t.*` helpers (linear-time Unicode `White_Space` trim, `bigint` `t.int64()`), Rust primitive table & proc macros (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::error_enum]`), and deterministic `export-ts` |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | Bun/TS implementation: `createIpc`, `ipc.use`, lazy connect, reserved bridges, React hooks & `useSyncedResource`, sandboxed iframe `MessagePort` attenuation (`ping`/`pong` load probe, `port1` retired-ID drop, per-child byte budget & separate quotas), TS `Router`, `TopicRegistry`, core `host/` (`DialogResultStore`, `DeepLinkQueue`, `ShellViewTracker`, `MediaRouter`, `createHostService`), Bun/Node WS server + `startDevMediaServer`, TS shell mount SPI, `MemoryPair` + `createMockRouter` |
| **[runtime-rust.md](./runtime-rust.md)** | Rust implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`): non-generic `Router` (with iframe child attenuation), cross-crate `BoxedService::__new` erasure, `ReaderStream`-based `RpcStream::from_reader`, separate-terminal `IncomingStream`, lock-ordered `TopicRegistry`, core `host/` (`DialogResultStore`, `DeepLinkQueue`, `MediaRouter`, `create_boxed_host_service`), Axum 0.8 pre-upgrade `Origin`-guarded `MethodRouter<S>`, native shell mount (direct WebView2/WKWebView/Android bindings with embedded JS preload), `MemoryPair` signal watermark |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Milestone-tagged golden JSON/`0x01`/Unicode test vectors (`spec/vectors/codec/` & `spec/vectors/runtime/`), security & failure-mode test matrix, Bun-first roadmap (M0 → M4), Rust core/WS/desktop roadmap (M5 → M6), and Rust mobile shells (M7) |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | 5-member `Transport` with strict FIFO across text & binary: `send(msg: string \| Uint8Array): boolean`, `onDrain?(cb)`, `onMessage(cb)`, `onClose(cb)`, `close(reason?)` | Matches Bun/Node/browser WS backpressure, WebView2 binary ring, WKWebView uplink, and `MemoryPair`; adapters without OS drain signals honestly return `true` and bound memory via stream credits + admission caps |
| **Wire format** | **Plain JSON (`string`)** for RPC, signals, reverse calls, and control; **1 raw binary kind** (`0x01` `STREAM_CHUNK`: `[0x01,0,0,0][u32 id LE][1..=65536 raw bytes]`, max `65,544` bytes) | Zero custom CBOR codec, native `JSON.parse`/`serde_json`, directly readable in DevTools, zero base64 on streams, every binary frame fits in a single native buffer slot |
| **Backpressure & ID ordering** | Fixed v0.1 **chunk-count credit** (`STREAM_WINDOW = 4` × `64 KiB` = `256 KiB`, replenish at `2` drained) + **single-FIFO 3-tier outbound queue** (`queuedBytes + nextFrameBytes <= DATA_HIGH_WATER [2 MiB]` for awaiting pumps/replies/calls with progress-based `10 s` stall timeout; Tier-2 child iframe frames capped at `1 MiB + 256` per child / `3 MiB` total; non-blocking parent/server tail frames up to `CTRL_HARD_LIMIT [4 MiB]`, with open IDs allocated **atomically inside enqueue**) | Zero reader deadlocks, strict FIFO between chunks and `stream_end`, strictly increasing open IDs across concurrent tasks, isolated child iframe budgets, reserved `1 MiB` control/revocation headroom, and zero dropped revocations |
| **Reauthentication & continuity** | `welcome` carries a server-issued `sessionNonce`; `session.reauthenticate()` runs `authProvider()` first (rolling back cleanly on throw), preserves `session.ready`, stays in `'reconnecting'`, queues new calls, and opens a fresh transport | Works identically for token and `HttpOnly` cookie auth, detects silent revocation even if replacement credentials share `(tenantId, userId)`, never unmounts `AuthGate`, and rejects any second `hello` on an open connection |
| **Browser WS client** | Built directly into `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` | Frontend installs **one** package; zero `-ws` or `-webview` imports in frontend code |
| **Native webview bindings** | Preload registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport`; each `connect()` closes any prior transport with terminal `'superseded'`; host enforces main-frame + `shell.appOrigin` + `(docGen, connGen)` + per-document token; concrete zero-TCP FIFO binary channels per OS (WebView2 `8 × 65,552`-byte `SharedBuffer` ring with `docToken` on every envelope & FIFO-exempt `$rel`, WKWebView single-lane batched `POST` uplink + sentinel-flushed streaming `GET` downlink, Android `WebMessageCompat` `ArrayBuffer` with `docNonce` + `JavaScriptReplyProxy`) + shared core `MediaRouter` | Zero local TCP, zero base64, strict text/binary FIFO with zero cross-channel reorder buffers, safe under `reauthenticate()` and Vite HMR, proved via dedicated M3a/M6b/M7a spikes |
| **Composable contracts** | Independent per-service contracts (`name`, integer `version`) on non-generic `IpcClient` + non-generic `Router`; shared `ResourceHandle` in core | Zero monolithic `AppContract`; TS↔TS shares `.ts` directly with zero codegen; Rust exports identical `.ts` via `export-ts` |
| **Subscription safety** | Canonical in-process `TopicKey` (re-encoded from validated wire DTO) + reader-admission `PendingSub` (storing `service`, `signal`, `cid?`) + lock-ordered (`TopicState -> active_ops -> outbound`) 5-branch commit/revoke | Eliminates middleware-window zombies, subscribe-vs-revoke, emit-before-ACK, and emit-after-revoke races with zero locks held across `.await` |

---

## Package & Crate Topology

```text
spec/
  vectors/
    codec/                          # M0 & M5: JSON frames, 0x01 binary, Unicode trim/surrogates, int53/int64, nesting depth 64
    runtime/                        # M1 & M6a: hostService descriptor, TopicKey, oversized reply, stream/sub state fixtures
ts/
  packages/
    ipc/                            # @mrowr/desktop-common-ipc (zero Bun-only APIs)
      src/
        wire/                       # JSON message types, 0x01 STREAM_CHUNK pack/unpack, canonical TopicKey
        contract/                   # defineService, allowlist Zod 4 walker, t.*, ResourceHandle, hostService, allowService
        transport/                  # Transport SPI, browser WS client, native factory lookup, iframe MessagePort
        client/                     # createIpc, ipc.use Proxy, call/stream/signal/reverse-call mux, reserved bridges
        router/                     # createRouter, createService, middleware, TopicRegistry, Target.*, Principal
        host/                       # DialogResultStore, DeepLinkQueue, ShellViewTracker SPI + FakeShellViewTracker, MediaRouter, MediaOrigin, createHostService
        helpers/                    # fromReadableStream, abortable, RpcError, isRpcError
        react/                      # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
        testing/                    # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMemoryTransportFactory, createMockRouter)
    ipc-ws/                         # @mrowr/desktop-common-ipc-ws (server-only!)
      src/
        bun.ts                      # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
        node.ts                     # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer — pre-upgrade origin check)
        dev.ts                      # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer wrapping core MediaRouter)
        origin.ts                   # Default-deny Origin allowlist & Cookie parser
    ipc-webview/                    # @mrowr/desktop-common-ipc-webview (shell-only!)
      src/
        preload.ts                  # Main-frame connect() factory hook + docGen-bound pre-ready bootFatal hook (built artifact also embedded by Rust)
        shell-mount.ts              # ShellTransportAdapter, mountIpc wiring
      native/                       # C++ webview binary channel glue (WebView2 SharedBuffer ring / WKWebView handler) for Bun FFI shells
rust/
  crates/
    desktop-common-ipc-macros/      # #[ipc::dto], #[ipc::newtype], #[ipc::error_enum], #[ipc::signal], #[ipc::client_call], #[ipc::service]
    desktop-common-ipc/             # Core contract types, ResourceHandle, ir, wire, cli::Exporter, Router, RpcStream, IncomingStream, TopicRegistry, host (DialogResultStore, DeepLinkQueue, ShellViewTracker, MediaRouter, create_boxed_host_service), testing
    desktop-common-ipc-ws/          # Axum 0.8 pre-upgrade Origin-guarded ws_route(...).allowed_origins(...) -> MethodRouter<S> + dev::spawn_dev_media_server
    desktop-common-ipc-webview/     # Native webview mount & direct OS WebView2/WKWebView/Android binary adapters embedding preload.js (zero TCP, zero Axum)
conformance/                        # Cross-language test harness (TS↔Bun, TS↔Rust, Rust↔Rust TestClient, Iframe)
tests/
  shell-harness-*/                  # Minimal in-repo desktop/mobile test shell harnesses executing M3, M6b & M7 zero-TCP exit gates
```

---

## YAGNI — Explicitly Deferred Past v0.1

- **Linux desktop webview (WebKitGTK):** Deferred past v0.1 (Windows WebView2, macOS WKWebView, iOS WKWebView, and Android WebView ship in v0.1).
- **Production Rust client transport (WS/native):** Rust ships `TestClient` + `<Service>Client` over `MemoryPair` for in-memory integration tests; production Rust remote WS clients are deferred past v0.1.
- **DTO-embedded binary attachments (`0x02` `JSON_WITH_BIN`):** Binary data in v0.1 flows over streams (`chunk: t.bytes()`, `RpcStream<Bytes>`, `IncomingStream<Bytes>`). `t.bytes()` is allowed strictly on `stream.chunk`.
- **Configurable frame/window/cap tuning & tiny-chunk coalescing:** Fixed, tested v0.1 constants (`MAX_FRAME_BYTES = 1 MiB`, `CHUNK_SIZE = 64 KiB`, `STREAM_WINDOW = 4`, `DATA_HIGH_WATER = 2 MiB`, `CTRL_HARD_LIMIT = 4 MiB`) eliminate negotiation and edge-case complexity until benchmarks demand tuning.
- **Multi-replica pub/sub `Broker`:** Single-replica in-memory routing ships in v0.1; pluggable cross-replica brokers land in v0.2 once needed.
- **Full-duplex streams (`direction: 'duplex'`):** `s2c` and `c2s` cover all authoring journeys.
- **In-place token `reauth` & `sessionState` push op:** Replaced by clean reconnect on `session.reauthenticate()` and `sessionRevoked`.
- **App-level `ping`/`pong` control frames:** WS server adapters use protocol-level RFC 6455 `Ping`/`Pong` (`30 s` interval, `15 s` timeout); native in-process bindings don't need heartbeats.
- **Transparent call replay across reconnects:** In-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate mutations.
