# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

YAGNI, buildable implementation blueprint for the target authoring surface frozen in [`../authoring-guides/`](../authoring-guides/README.md) (`63e706a`).

**Delivery order:** **Bun / TypeScript ships first as the primary v0.1 implementation** (M0 → M4), followed by the **complete Rust implementation** (M5 → M6) and **Rust-backed Mobile Shells** (M7), sharing the exact same wire protocol, portable schema rules, and golden test vectors. Both languages are first-class in the architecture — neither is coupled to an existing app shell.

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | `Transport` SPI with drain backpressure (`send(string \| Uint8Array): boolean`), plain JSON control/RPC/signal messages + single raw binary `0x01` `STREAM_CHUNK` frame, per-op `ctrl` schema, single-FIFO split-threshold outbound queue, unified stream state machine, `docId` scoping, reconnect/`reauthenticate`/`sessionRevoked`, concrete zero-TCP native webview transports (`docGen`/`connGen`/`$openAck`, WebView2, WKWebView, Android), and `MediaRouter` |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Complete normalized portable schema & service IR (`json`, `enum`, `literal`), canonical `hostService` contract, TS `defineService` + allowlist Zod 4 walker + `t.*` helpers (linear-time Unicode `White_Space` trim, `bigint` `t.int64()`), Rust primitive table & proc macros (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::error_enum]`), and deterministic `export-ts` |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | Bun/TS implementation: `createIpc`, `ipc.use`, lazy connect, reserved bridges, React hooks & `useSyncedResource`, iframe `MessagePort` attenuation (`port_ctrl` lifecycle, parent-side firewall & quotas), TS `Router`, `TopicRegistry`, `host` (`DialogResultStore`, `deepLinkQueues`), Bun/Node WS server + `startDevMediaServer`, TS shell host SPI (`mountIpc`), `MemoryPair` + `createMockRouter` |
| **[runtime-rust.md](./runtime-rust.md)** | Rust implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`): non-generic `Router`, cross-crate `BoxedService::__new` erasure, `ReaderStream`-based `RpcStream::from_reader`, separate-terminal `IncomingStream`, lock-serialized emit/revoke `TopicRegistry`, Axum 0.8 `MethodRouter<S>`, native shell mount (direct WebView2/WKWebView/Android bindings), `MemoryPair` watermark |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Golden JSON/`0x01`/Unicode test vectors, security & failure-mode test matrix, Bun-first roadmap (M0 → M4), Rust desktop/server roadmap (M5 → M6), and Rust mobile shells (M7) |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | 5-member `Transport` with strict FIFO across text & binary: `send(msg: string \| Uint8Array): boolean`, `onDrain?(cb)`, `onMessage(cb)`, `onClose(cb)`, `close(reason?)` | Matches Bun/Node WS backpressure (`ws.send` + `drain`), `MemoryPair`, `MessagePort`, and native webview bridges 1:1 — zero transport branching in client or router |
| **Wire format** | **Plain JSON (`string`)** for RPC, signals, reverse calls, and control; **1 raw binary kind** (`0x01` `STREAM_CHUNK`: `[0x01,0,0,0][u32 id LE][1..=65536 raw bytes]`, max `65,544` bytes) | Zero custom CBOR codec, native `JSON.parse`/`serde_json`, directly readable in DevTools, zero base64 on streams, every binary frame fits in a single native buffer slot |
| **Backpressure & overflow** | Fixed v0.1 **chunk-count credit** (`STREAM_WINDOW = 4` × `64 KiB` = `256 KiB`, replenish at `2` drained) + **single-FIFO split-threshold outbound queue** (`DATA_HIGH_WATER = 2 MiB` soft pause for pumps/replies with progress-based `10 s` stall timeout; non-blocking tail enqueue for control/signal frames up to `CTRL_HARD_LIMIT = 4 MiB` total) | Eliminates reader deadlocks, preserves strict FIFO between chunks and `stream_end`, prevents stream pumps from killing healthy control/credit/revocation traffic, bounds RAM strictly, and never silently drops revocations |
| **Reauthentication** | `session.reauthenticate()` serializes calls, preserves `session.ready`, transitions to `'reconnecting'`, queues new calls, and opens a fresh transport connection | Works identically for token and `HttpOnly` cookie auth, never unmounts `AuthGate` children, eliminates in-place tenant-rekeying races (second `hello` on an open connection is always rejected) |
| **Browser WS client** | Built directly into `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` | Frontend installs **one** package; zero `-ws` or `-webview` imports in frontend code |
| **Native webview bindings** | Preload registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport`; each `connect()` mints a monotonic `connGen` and closes any prior transport with terminal `'superseded'`; host enforces main-frame + `shell.appOrigin` + commit-time `docGen` + `connGen`; concrete zero-TCP FIFO binary channels per OS (WebView2 `8 × 65,552`-byte `SharedBuffer` ring with FIFO-exempt `$rel`, WKWebView single ordered `ipc-bin://down` + `seq`-ordered `ipc-bin://up`, Android `WebMessageCompat` `ArrayBuffer`) + host `MediaRouter` | Zero local TCP, zero base64, strict text/binary FIFO ordering without bidirectional ring deadlocks, safe under `reauthenticate()` and Vite HMR, proved via dedicated desktop & mobile spikes |
| **Composable contracts** | Independent per-service contracts (`name`, integer `version`) on non-generic `IpcClient` + non-generic `Router` | Zero monolithic `AppContract`; TS↔TS shares `.ts` directly with zero codegen; Rust exports identical `.ts` via `export-ts` |
| **Subscription safety** | Canonical in-process `TopicKey` (computed from validated wire values) + immediate reader-admission `PendingSub` + all `sub_ack`/`sub_event`/`sub_close` enqueues serialized under `TopicState` lock | Eliminates middleware-window zombie subs, subscribe-vs-revoke, emit-before-ACK, and emit-after-revoke races with zero locks held across `.await` |

---

## Package & Crate Topology

```text
spec/
  vectors/                          # Golden JSON + 0x01 binary + Unicode validation vectors
ts/
  packages/
    ipc/                            # @mrowr/desktop-common-ipc (zero Bun-only APIs)
      src/
        wire/                       # JSON message types, 0x01 STREAM_CHUNK pack/unpack, canonical TopicKey
        contract/                   # defineService, allowlist Zod 4 walker, t.*, hostService, allowService
        transport/                  # Transport SPI, browser WS client, native factory lookup, iframe MessagePort
        client/                     # createIpc, ipc.use Proxy, call/stream/signal/reverse-call mux, reserved bridges
        router/                     # createRouter, createService, middleware, TopicRegistry, Target.*, Principal
        host/                       # DialogResultStore, DeepLinkQueue, ShellViewTracker, MediaOrigin, MediaRouter types
        helpers/                    # fromReadableStream, abortable, RpcError, isRpcError
        react/                      # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
        testing/                    # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMemoryTransportFactory, createMockRouter)
    ipc-ws/                         # @mrowr/desktop-common-ipc-ws (server-only!)
      src/
        bun.ts                      # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
        node.ts                     # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer — pre-upgrade origin check)
        dev.ts                      # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer + HMAC MediaOrigin)
        origin.ts                   # Default-deny Origin allowlist & Cookie parser
    ipc-webview/                    # @mrowr/desktop-common-ipc-webview (shell-only!)
      src/
        preload.ts                  # Main-frame connect() factory hook + docGen-bound pre-ready bootFatal hook
        shell-mount.ts              # ShellTransportAdapter, MediaRouter, mountIpc wiring
      native/                       # C++ webview binary channel glue (WebView2 SharedBuffer ring / WKWebView handler) for Bun FFI shells
rust/
  crates/
    desktop-common-ipc-macros/      # #[ipc::dto], #[ipc::newtype], #[ipc::error_enum], #[ipc::signal], #[ipc::client_call], #[ipc::service]
    desktop-common-ipc/             # Core contract types, ir, wire, cli::Exporter, Router, RpcStream, IncomingStream, TopicRegistry, host, testing
    desktop-common-ipc-ws/          # Axum 0.8 ws_route(...).allowed_origins(...) -> MethodRouter<S> + dev::spawn_dev_media_server
    desktop-common-ipc-webview/     # Native webview mount, MediaRouter & direct OS WebView2/WKWebView/Android binary adapters (zero TCP, zero Axum)
conformance/                        # Cross-language test harness (TS↔Bun, TS↔Rust, Rust↔Rust, Iframe)
tests/
  shell-harness-*/                  # Minimal in-repo desktop/mobile test shell harnesses executing M3, M6 & M7 zero-TCP exit gates
```

---

## Frozen-Guide Errata & Carry-Forward Refinements

All deviations or clarifications against the frozen authoring guides (`63e706a`) are tracked explicitly here:

| Ref | Frozen Guide Surface | Implementation Resolution (v0.1) |
| :--- | :--- | :--- |
| **`backend-authoring-bun.md:359`** | `mountNodeWsServer(router, { wss, allowedOrigins })` | **Erratum:** An already-attached `ws.WebSocketServer` completes the HTTP upgrade before emitting `'connection'`, preventing pre-upgrade HTTP `403`. `mountNodeWsServer(router, { httpServer, path, allowedOrigins, wss? })` attaches to `httpServer.on('upgrade')` directly (creating a `noServer: true` `WebSocketServer` if `wss` is omitted; throwing if a passed `wss` is already attached to an HTTP server). |
| **`backend-authoring-bun.md:345,416` & `backend-authoring-rust.md:429,436,527`** | `mediaServer.origin` (Bun) vs `spawn_dev_media_server` / `shell.media_origin()` (Rust) | **Erratum / Shared `MediaOrigin` handle:** Both dev media servers and desktop/mobile shells expose a single **`MediaOrigin`** type (`{ origin: string, signUrl(relPathOrGrant, opts?): string }` in TS; `MediaOrigin` struct with `.origin()` and `.sign_url(...)` in Rust). Rust's `LocalFsStorage::new(root, media_origin)` compiles **unchanged** for both dev and shell; Bun's `backend-authoring-bun.md:345` passes `mediaServer` (not `mediaServer.origin`) symmetrically with `shell.mediaOrigin`. |
| **`backend-authoring-bun.md:34`** | Portable helper list (`t.bytes()`, `t.int53()`, `t.int64()`, `t.string()`, `t.trimmedString()`) | **Additive helper:** Adds `t.json()` (`JsonValue` / `serde_json::Value`) so framework-owned `hostService` (`closeView({ result })` / `awaitViewClosed().result`) is expressed in the same portable contract engine. |
| **`backend-authoring-rust.md:26`** | `"zero async runtime or I/O deps"` comment on contract crates | **Clarification:** Because `#[ipc::service]` expands `Ctx`, `RpcStream`, `IncomingStream`, `BoxedService`, and `CallFuture`, `desktop-common-ipc` is a single cohesive crate pulling minimal `tokio` (`sync`, `io-util`, `time`) + `futures-core` — zero `tokio/full`, zero HTTP/WS/Axum, zero GUI shell deps. |
| **`backend-authoring-rust.md:74`** | `is_capability_enabled` described as optional | **Clarification:** `is_capability_enabled` remains optional on services with **no** `#[ipc::optional]` methods (defaulting all ops to `true`), and is compile-time required **only** when a service declares `#[ipc::optional]` methods (preventing accidental silent omission of capability policy). |
| **`authoring-guides/README.md:42` & `backend-authoring-rust.md:375`** | Optional multi-replica `createRouter({ broker })` / `Router::builder().broker(...)` | **Deferred past v0.1 (YAGNI):** Single-replica in-memory routing ships in v0.1; the pluggable pub/sub `Broker` trait/interface lands in v0.2 once real multi-replica requirements exist. |
| **Carry-forward safety refinements** | Stream `maxBytes`, default-deny `onSubscribe`, optional `tenantId` on `Target.*` | Stream definitions accept optional `maxBytes` (enforced by router before yielding chunks on `c2s` and before sending chunks on `s2c`); signals without `onSubscribe` / `authorize_subscribe` fail at compile time; hosted multi-tenant reverse calls accept `{ tenantId }` / `.in_tenant(...)` (unset by default so handlers inherit `ctx.auth.tenantId` and out-of-handler calls default to `'local'`). |

---

## YAGNI — Explicitly Deferred Past v0.1

- **DTO-embedded binary attachments (`0x02` `JSON_WITH_BIN`):** Frozen guides pass binary data exclusively via streams (`chunk: t.bytes()`, `RpcStream<Bytes>`, `IncomingStream<Bytes>`). In v0.1, `t.bytes()` is allowed strictly on `stream.chunk`.
- **Configurable frame/window/cap tuning & tiny-chunk coalescing:** Fixed, tested v0.1 constants (`MAX_FRAME_BYTES = 1 MiB`, `CHUNK_SIZE = 64 KiB`, `STREAM_WINDOW = 4`, `DATA_HIGH_WATER = 2 MiB`, `CTRL_HARD_LIMIT = 4 MiB`) eliminate negotiation and edge-case complexity until real benchmarks demand tuning.
- **Multi-replica pub/sub `Broker`:** Deferred to v0.2 (see errata table above).
- **Full-duplex streams (`direction: 'duplex'`):** `s2c` and `c2s` cover all authoring journeys.
- **In-place token `reauth` & `sessionState` push op:** Replaced by clean reconnect on `session.reauthenticate()` and `sessionRevoked` (fewer opcodes, zero tenant-rekeying races).
- **App-level `ping`/`pong` control frames:** WS server adapters use protocol-level RFC 6455 `Ping`/`Pong` (`30 s` interval, `15 s` timeout); native in-process bindings don't need heartbeats.
- **Transparent call replay across reconnects:** In-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate mutations.
