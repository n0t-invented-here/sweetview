# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

YAGNI, buildable implementation blueprint for the target authoring surface frozen in [`../authoring-guides/`](../authoring-guides/README.md) (`63e706a`).

**Delivery order:** **Bun / TypeScript ships first as the primary v0.1 implementation** (M0 → M4), followed by the **complete Rust implementation** (M5 → M6) and **Rust-backed Mobile Shells** (M7), sharing the exact same wire protocol, portable schema rules, and golden test vectors. Both languages are first-class in the architecture — neither is coupled to an existing app shell.

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | `Transport` SPI guarantees (`send(string \| Uint8Array)`), plain JSON control/RPC/signal messages + single raw binary `0x01` `STREAM_CHUNK` frame (zero base64), unified stream state machine & chunk-credit backpressure, byte-budgeted outbound queue, reconnect/`reauthenticate`/`sessionRevoked`, stable `docId`, and concrete zero-TCP native webview transports (WebView2, WKWebView, Android) + `MediaRouter` |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Complete normalized portable schema & service IR (`json`, `enum`, `literal`, strict objects), TS `defineService` + allowlist Zod 4 walker + `t.*` helpers (`bigint` `t.int64()`, Unicode `White_Space` trim parity), Rust proc macros (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::error_enum]`), and deterministic `export-ts` |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | Bun/TS implementation: `createIpc`, `ipc.use`, lazy connect, reserved bridges, React hooks & `useSyncedResource`, race-free iframe `MessagePort` attenuation & child isolation, TS `Router`, `TopicRegistry`, `DialogResultStore`, Bun/Node WS server + `startDevMediaServer`, TS shell host SPI (`mountIpc`), `MemoryPair` + `createMockRouter` |
| **[runtime-rust.md](./runtime-rust.md)** | Rust implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`): non-generic `Router`, cross-crate `BoxedService::__new` erasure, `ReaderStream`-based `RpcStream::from_reader`, separate-terminal `IncomingStream`, lock-serialized emit/revoke `TopicRegistry`, Axum 0.8 `MethodRouter<S>`, shell mount (`wry` / native OS bindings), `MemoryPair` watermark |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Golden JSON/binary/Unicode test vectors, security & failure-mode test matrix, Bun-first roadmap (M0 → M4), Rust desktop/server roadmap (M5 → M6), and Rust mobile shells (M7) |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | Single 4-member `Transport` with strict FIFO across text & binary: `send(msg: string \| Uint8Array)`, `onMessage(cb)`, `onClose(cb)`, `close(reason?)` | Matches WebSockets, `MessagePort`, `MemoryPair`, and native webview bridges 1:1 — zero transport branching in client or router |
| **Wire format** | **Plain JSON (`string`)** for RPC, signals, reverse calls, and control; **1 raw binary kind** (`0x01` `STREAM_CHUNK`: `[0x01,0,0,0][u32 id LE][1..=65536 raw bytes]`, max `65,544` bytes) | Zero custom CBOR codec, native `JSON.parse`/`serde_json`, directly readable in DevTools, zero base64 on streams, every binary frame fits in a single native buffer slot |
| **Backpressure & overflow** | **Chunk-count credit** per stream (default `4` chunks = `256 KiB`, configurable up to `MAX_WINDOW = 16` = `1 MiB`) + **byte-budgeted outbound queue** (`2 MiB`) with non-blocking reader enqueue and stall-timeout awaiting for pumps/replies | Eliminates reader deadlocks and admission-cap overflow false positives; rejects 0-byte chunks and credit overruns; revocations are never silently dropped |
| **Reauthentication** | `session.reauthenticate()` serializes calls, stays in `lifecycle.state = 'reconnecting'` (`session.ready = true`), queues new calls, and runs a clean reconnect | Works identically for token and `HttpOnly` cookie auth, never unmounts `AuthGate` children, eliminates in-place tenant-rekeying races |
| **Browser WS client** | Built directly into `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` | Frontend installs **one** package; zero `-ws` or `-webview` imports in frontend code |
| **Native webview bindings** | Preload registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` (latest `connect()` supersedes prior on the same document); host enforces main-frame + `shell.appOrigin` + `docGeneration`; concrete zero-TCP FIFO binary channels per OS (WebView2 `8 × 65,552`-byte `SharedBuffer` ring, WKWebView single ordered `ipc-bin://down` + `seq`-ordered `ipc-bin://up`, Android `WebMessageCompat` `ArrayBuffer`) + host `MediaRouter` | Zero local TCP, zero base64, strict text/binary FIFO ordering (never truncating streams), safe under Vite HMR, proved via dedicated desktop & mobile spikes |
| **Composable contracts** | Independent per-service contracts (`name`, integer `version`) on non-generic `IpcClient` + non-generic `Router` | Zero monolithic `AppContract`; TS↔TS shares `.ts` directly with zero codegen; Rust exports identical `.ts` via `export-ts` |
| **Subscription safety** | Canonical in-process `TopicKey` + O(in-flight) `pending` set + all `sub_ack`/`sub_event`/`sub_close` enqueues serialized under `TopicState` lock | Eliminates subscribe-vs-revoke, emit-before-ACK, and emit-after-revoke races with zero locks held across `.await` |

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
        host/                       # DialogResultStore, ShellViewTracker, MediaOrigin, MediaRouter types
        helpers/                    # fromReadableStream, abortable, RpcError, isRpcError
        react/                      # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
        testing/                    # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMockRouter)
    ipc-ws/                         # @mrowr/desktop-common-ipc-ws (server-only!)
      src/
        bun.ts                      # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
        node.ts                     # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer — pre-upgrade origin check)
        dev.ts                      # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer + HMAC MediaOrigin)
        origin.ts                   # Default-deny Origin allowlist & Cookie parser
    ipc-webview/                    # @mrowr/desktop-common-ipc-webview (shell-only!)
      src/
        preload.ts                  # Main-frame connect() factory hook + shell-private pre-ready bootFatal hook
        shell-mount.ts              # ShellTransportAdapter, MediaRouter, shell.mountIpc wiring
      native/                       # C++ webview binary channel glue (WebView2 SharedBuffer ring / WKWebView handler) for Bun FFI shells
rust/
  crates/
    desktop-common-ipc-macros/      # #[ipc::dto], #[ipc::newtype], #[ipc::error_enum], #[ipc::signal], #[ipc::client_call], #[ipc::service]
    desktop-common-ipc/             # Core contract types + ir + wire + cli::Exporter; `runtime` feature (default on) adds Tokio Router + RpcStream + testing
    desktop-common-ipc-ws/          # Axum 0.8 ws_route(...).allowed_origins(...) -> MethodRouter<S> + dev::spawn_dev_media_server
    desktop-common-ipc-webview/     # Native webview mount, MediaRouter & wry/OS binary adapters (desktop + mobile; zero TCP, zero Axum)
conformance/                        # Cross-language test harness (TS↔Bun, TS↔Rust, Rust↔Rust, Iframe)
```

---

## Frozen-Guide Errata & Carry-Forward Refinements

All deviations or clarifications against the frozen authoring guides (`63e706a`) are tracked explicitly here:

| Ref | Frozen Guide Surface | Implementation Resolution (v0.1) |
| :--- | :--- | :--- |
| **`backend-authoring-bun.md:359`** | `mountNodeWsServer(router, { wss, allowedOrigins })` | **Erratum:** An already-attached `ws.WebSocketServer` completes the HTTP upgrade before emitting `'connection'`, preventing pre-upgrade HTTP `403`. `mountNodeWsServer(router, { httpServer, path, allowedOrigins, wss? })` attaches to `httpServer.on('upgrade')` directly (creating a `noServer: true` `WebSocketServer` if `wss` is omitted; throwing if a passed `wss` is already attached to an HTTP server). |
| **`backend-authoring-bun.md:345,416` & `backend-authoring-rust.md:429,436,527`** | `mediaServer.origin` (Bun) vs `spawn_dev_media_server` / `shell.media_origin()` (Rust) | **Erratum / Shared `MediaOrigin` handle:** Both dev media servers and desktop/mobile shells expose a single **`MediaOrigin`** type (`{ origin: string, signUrl(relPath, opts?): string }` in TS; `MediaOrigin` struct with `.origin()` and `.sign_url(...)` in Rust). Rust's `LocalFsStorage::new(root, media_origin)` compiles **unchanged** for both dev and shell; Bun's `backend-authoring-bun.md:345` passes `mediaServer` (not `mediaServer.origin`) symmetrically with `shell.mediaOrigin`. |
| **`authoring-guides/README.md:42` & `backend-authoring-rust.md:375`** | Optional multi-replica `createRouter({ broker })` / `Router::builder().broker(...)` | **Deferred past v0.1 (YAGNI):** Single-replica in-memory routing ships in v0.1; the pluggable pub/sub `Broker` trait/interface lands in v0.2 once real multi-replica requirements exist. |
| **`backend-authoring-rust.md:185-186`** | `export-ts -- --ts <path>` and `--check <path>` | Both `--ts <path>` and `--check <path>` are required CLI flags in `cli::Exporter`, emitting named service constants (`export const todosService = ...`) and types. |
| **Carry-forward safety refinements** | Stream `maxBytes`, default-deny `onSubscribe`, optional `tenantId` on `Target.*` | Stream definitions accept optional `maxBytes` (router enforces before yielding chunks); signals without `onSubscribe` / `authorize_subscribe` fail at compile time; hosted multi-tenant reverse calls accept `{ tenantId }` / `.in_tenant(...)` (default `'local'` on desktop). |

---

## YAGNI — Explicitly Deferred Past v0.1

- **DTO-embedded binary attachments (`0x02` `JSON_WITH_BIN`):** Frozen guides pass binary data exclusively via streams (`chunk: t.bytes()`, `RpcStream<Bytes>`, `IncomingStream<Bytes>`). In v0.1, `t.bytes()` is allowed strictly on `stream.chunk`; reserving binary frame kind `0x02` allows additive binary-field DTOs later without breaking `0x01`.
- **Multi-replica pub/sub `Broker`:** Deferred to v0.2 (see errata table above).
- **Full-duplex streams (`direction: 'duplex'`):** `s2c` and `c2s` cover all authoring journeys.
- **In-place token `reauth`:** Replaced by clean reconnect on `session.reauthenticate()` (fewer opcodes, zero tenant-rekeying races).
- **App-level `ping`/`pong` control frames:** WebSockets already provide RFC 6455 ping/pong; native in-process bindings don't need heartbeats.
- **Transparent call replay across reconnects:** In-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate mutations.
