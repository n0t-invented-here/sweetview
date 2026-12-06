# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

YAGNI, buildable implementation blueprint for the target authoring surface in [`../authoring-guides/`](../authoring-guides/README.md).

**Delivery order:** **Bun / TypeScript ships first as the primary v0.1 implementation** (M0 → M4), followed by the **complete Rust implementation** (M5 → M6) and **Rust-backed Mobile Shells** (M7), sharing the exact same wire protocol, portable schema rules, and milestone-tagged golden test vectors. Both languages are first-class in the architecture — neither is coupled to an existing app shell. *(Platform proof spikes M3a and M7a use standalone throwaway fixed-file Range responders and depend on zero earlier runtime milestones, so they can run early in parallel to de-risk OS channels ahead of schedule.)*

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | 5-member `Transport` SPI with universal `onDrain` backpressure (native WS drain + pure byte-credit backpressure on in-process/iframe legs), plain JSON control/RPC/signal messages + single raw binary `0x01` `STREAM_CHUNK` frame, 10-op `ctrl` schema, single-FIFO 2-tier outbound queue (`CTRL_HARD_LIMIT = 4 MiB` matching the authoring guides, shedding queued child frames on parent pressure with dedicated `16 KiB` teardown reserve) + atomic ID allocation, complete `c2s`/`s2c` stream state machines, `(tenantId, userId)` continuity / principal-matched `recentRevocations` fence / `reauthenticate()`, concrete zero-TCP native webview channels (WebView2, WKWebView same-origin `/_ipc_bin/`, Android), and `MediaRouter` |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Named export graph & internal structural conformance normalizer (`deriveServiceDesc`), shared core `ResourceHandle` + canonical `hostService` contract, TS `defineService` + allowlist Zod 4 walker + `t.*` helpers + `isRpcError` 3-overload surface, Rust primitive table & proc macros (`#[ipc::dto]`, `#[ipc::service(..., error = ...)]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::error_enum]`), and deterministic `export-ts` |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | Bun/TS implementation: ESM-only Web-API-only core `@mrowr/desktop-common-ipc` (`createIpc`, `ipc.use`, lazy connect, reserved bridges, optional-peer `react` hooks & `useSyncedResource`, strict `sandbox="allow-scripts"` iframe child-created `MessageChannel` attenuation with `load` suspend-and-ping + `portEpoch` `resumed` barrier & `port_ctrl` schema table, TS `Router`, `AuthContext`, `attachConnection`, `ShellViewTracker`, `TopicRegistry`, `Target.*`), server/shell subpath `@mrowr/desktop-common-ipc/host` (`MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, `HostServiceDeps`, `createHostService`), Bun/Node WS server + `startDevMediaServer`, composable per-OS native attach hooks + `mountIpc`, `MemoryPair` (`readonly clientTransport`) + `createMockRouter` |
| **[runtime-rust.md](./runtime-rust.md)** | Rust implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`): minimal default-features core crate (`tokio-util [io, sync]`) + `host` Cargo feature (`cap-std` `MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, `create_boxed_host_service`), non-generic `Router` (`attach_connection`, `emit_to`, `Ctx::on_after_reply`, `Target`, `SessionFilter`, `SubscriptionFilter`, `RpcError::domain`, `ErrorCode`, `EmptyTopic`, `ClientCallResult`, `ShellViewTracker`), cross-crate `BoxedService::__new` & `ErasedService` (`Option<Value>` input/output + `prepare_subscribe`), `ReaderStream`-based `RpcStream::from_reader`, `Unpin` separate-terminal `IncomingStream`, lock-ordered `TopicRegistry`, Axum 0.8 `Origin`-guarded `MethodRouter<S>`, composable per-OS native bridges (`webview2-com`/`objc2-web-kit`/Android JNI + `android-shim` AAR), `MemoryPair` + `MemoryTransportFactory` + `TestClient` |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Milestone-tagged golden vectors (`spec/vectors/codec/{wire,ts-contracts,rust-macros}/` & `spec/vectors/runtime/`), security & failure-mode test matrix, Bun-first roadmap (M0 → M4 with M3a go/no-go branch & non-vacuous gates), Rust core/WS/desktop roadmap (M5 → M6), and Rust mobile shells (M7) |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | 5-member `Transport` with strict FIFO across text & binary and universal `onDrain`: `send(msg: string \| Uint8Array): boolean`, `onDrain(cb)`, `onMessage(cb)`, `onClose(cb)`, `close(reason?)` | Native backpressure on WS, WebView2 binary ring, WKWebView uplink, and `MemoryPair`; pure byte-credit backpressure (`$ack` / `port_ctrl` `ack` / `/_ipc_bin/ack`) on in-process/iframe legs bounds RAM without ever disconnecting suspended mobile WebViews or DevTools-paused tabs |
| **Wire format** | **Plain JSON (`string`)** for RPC, signals, reverse calls, and control; **1 raw binary kind** (`0x01` `STREAM_CHUNK`: `[0x01,0,0,0][u32 id LE][1..=65536 raw bytes]`, max `65,544` bytes; non-zero reserved bytes `1..4` fatal) | Zero custom CBOR codec, native `JSON.parse`/`serde_json` with O(n) iterative depth (`<= 64`), surrogate & exponent-overflow pre-scan, directly readable in DevTools, zero base64 on streams, every binary frame fits in a single native buffer slot |
| **Backpressure & ID ordering** | Fixed v0.1 **chunk-count credit** (`STREAM_WINDOW = 4` × `64 KiB` = `256 KiB`, replenish at `2` drained; ~2.5 MB/s @ 100 ms WAN RTT, tunable in v0.2) + **single-FIFO 2-tier outbound queue** (`DATA_HIGH_WATER = 2 MiB` for awaiting frames + all forwarded child frames; **`CTRL_HARD_LIMIT = 4 MiB`** matching the authoring guides, plus a dedicated `16 KiB` `detachChild` reserve — shedding queued unsent child frames in-place on parent pressure while preserving FIFO for surviving frames; open IDs allocated **atomically inside `active_ops -> outbound`**) | Zero reader deadlocks, strict FIFO between chunks and `stream_end`, strictly increasing open IDs across concurrent tasks, realistic adapter liveness (WS Ping/Pong + sleep-safe browser `75 s` heartbeat; OS crash/nav signals on native), and child traffic can NEVER close or block a parent connection while avoiding false child disconnects on healthy multi-child emits |
| **Reauthentication & continuity** | Session continuity is **`(tenantId, userId)` equality** (surviving server restarts seamlessly; replayed `sub_open`s re-run `onSubscribe`/`authorize_subscribe`). `session.reauthenticate()` verifies transport recreatability, installs a private admission gate (calls, streams, subs; wins epoch ownership over concurrent `sessionRevoked`), runs `authProvider()` first (`15 s` timeout, rolling back on throw), preserves `explicitReauth` across transient replacement retries, preserves `session.ready`, fails queued work across identity changes, and opens a fresh transport. `session.on.revoked` fires cleanly on server `sessionRevoked` or involuntary drop to anonymous. A bounded `recentRevocations` `(seq, SessionFilter)` ring checked in the same critical section as `welcome` enqueue & connection registration fences `authenticate()` vs `revokeSessions()` per principal! | Works identically for token and `HttpOnly` cookie auth, requires zero extra authenticator return fields, never unmounts `AuthGate`, prevents queued calls from crossing accounts, prevents `sessionRevoked` overtaking `welcome`, isolates unrelated users' handshakes under concurrent logouts, survives single-replica deploys, and rejects any second `hello` |
| **Browser WS client** | Built directly into Web-API-only root `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` | Frontend installs **one** Web-API-only package (`zod` peerDependency, `react` optional peerDependency); host FS/shell utilities live under `@mrowr/desktop-common-ipc/host`; zero `-ws` or `-webview` imports in frontend code |
| **Native webview bindings** | Unconditional shared `native/preload/` registers `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` (using `crypto.getRandomValues()`, never `[SecureContext]`-only `crypto.randomUUID()`); each `connect()` closes any prior transport with close reason `'superseded'`; composable per-OS attach bridges (`WebView2IpcBridge`, `WkWebViewIpcBridge`, `AndroidIpcBridge` + Kotlin `android-shim`) plug cleanly into the shell's single OS delegates; concrete zero-TCP FIFO binary channels per OS + `MediaRouter` | Zero local TCP, zero base64, strict text/binary FIFO, zero WKWebView CORS complexity, clean single-delegate OS composition, shared Rust OS channel crate (with C ABI built only when >= 1 Bun OS passes M3a!), proved via standalone dependency-free M3a/M7a spikes |
| **Composable contracts** | Independent per-service contracts (`name`, `version: 1..=u32::MAX`) on non-generic `IpcClient` + non-generic `Router`; shared `ResourceHandle` in core; single internal `deriveServiceDesc()` structural normalizer in TS testing/conformance | Zero monolithic `AppContract`; TS↔TS shares `.ts` directly with zero codegen; Rust exports identical `.ts` via `export-ts`, verified in M5 by running internal `deriveServiceDesc()` on both generated and hand-authored `.ts` |
| **Subscription safety** | Canonical in-process `TopicKey` (`ErasedService::prepare_subscribe`) + post-validation `PendingSub` (checking `!conn.is_closing()`, `activeOps`, and `256`/`64` caps under lock) + lock-ordered (`RouterState -> TopicState -> active_ops -> IncomingState -> outbound`) 3-branch commit & immediate-retire revocation | Eliminates subscribe-vs-revoke, hung-authorizer, emit-before-ACK, and emit-after-revoke races with zero locks held across `.await` |

---

## Package & Crate Topology

```text
spec/
  vectors/
    codec/
      wire/                         # M0 & M5 shared: JSON frames, 0x01 binary, Unicode trim/surrogates, int53/int64, depth 64
      ts-contracts/                 # M0 only: TS Zod 4 walker, frozen defaults, stack output check, deriveServiceDesc
      rust-macros/                  # M5 only: Rust #[ipc::dto] / IpcDeserialize / () rejection / external optional const asserts
    runtime/                        # M1 & M6a: hostService descriptor, TopicKey, oversized reply/emit, stream/sub state fixtures
ts/
  packages/
    ipc/                            # @mrowr/desktop-common-ipc (ESM-only; peerDeps: zod, optional react; root: 100% Web APIs!)
      src/
        wire/                       # JSON message types, O(n) depth+surrogate+overflow pre-scan, 0x01 STREAM_CHUNK pack/unpack, canonical TopicKey
        contract/                   # defineService, allowlist Zod 4 walker, t.*, ResourceHandle, hostService, allowService
        transport/                  # Transport SPI, browser WS client, native factory lookup, iframe MessagePort
        client/                     # createIpc, ipc.use Proxy, call/stream/signal/reverse-call mux, reserved bridges
        router/                     # createRouter, createService, middleware, TopicRegistry, Target.*, Principal, ShellViewTracker, attachConnection
        helpers/                    # fromReadableStream, abortable, RpcError, isRpcError
        host/                       # @mrowr/desktop-common-ipc/host (server/shell subpath: MediaRouter [M2], DialogResultStore, DeepLinkQueue, createHostService [M3b])
        react/                      # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
        testing/                    # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMemoryTransportFactory, createMockRouter, FakeShellViewTracker, internal deriveServiceDesc)
    ipc-ws/                         # @mrowr/desktop-common-ipc-ws (server-only!)
      src/
        bun.ts                      # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
        node.ts                     # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer — pre-upgrade origin check)
        dev.ts                      # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer wrapping /host MediaRouter)
        origin.ts                   # Default-deny Origin allowlist & Cookie parser
    ipc-webview/                    # @mrowr/desktop-common-ipc-webview (desktop shell-only, built if >= 1 Bun OS passes M3a!)
      src/
        shell-mount.ts              # Composable per-OS native attach hooks + mountIpc wiring (loads `native/webview-bridge` C-ABI cdylib via Bun FFI)
native/
  preload/                          # Unconditional shared preload bundle (connect() factory + docGen-bound bootFatal; built for BOTH Bun Branch A & Rust M6b/M7b!)
  webview-bridge/                   # Standalone Rust OS webview channel crate (WebView2/WKWebView in M3b/M6b, Android JNI in M7b; C-ABI cdylib conditional on >= 1 passing Bun OS in M3a; zero M5/M6 runtime dep!)
  android-shim/                     # Minimal Kotlin/Java AAR implementing WebViewCompat.WebMessageListener & WebViewClient forwarding into `webview-bridge` via JNI (probe shim in M7a, full wiring in M7b)
rust/
  crates/
    desktop-common-ipc-macros/      # #[ipc::dto], #[ipc::newtype], #[ipc::error_enum], #[ipc::signal], #[ipc::client_call], #[ipc::service]
    desktop-common-ipc/             # Minimal default core (`spec`, `cli::Exporter`, `Router`, `RpcStream`, `IncomingStream`, `TopicRegistry`, `host` contract/SPI, `testing`); optional `host` feature enables `cap-std` `MediaRouter`, `DialogResultStore`, `DeepLinkQueue`, `create_boxed_host_service`
    desktop-common-ipc-ws/          # Axum 0.8 (`features = ["axum"]`, default) Origin-guarded ws_route(...).allowed_origins(...) -> MethodRouter<S> + dev::spawn_dev_media_server
    desktop-common-ipc-webview/     # Thin Rust wrapper over `native/webview-bridge` + `mount_ipc` embedding `native/preload/dist/preload.js` (desktop & mobile; zero TCP, zero Axum)
conformance/                        # M6a cross-language runtime interop suite (TS↔Bun, TS↔Rust, Iframe)
tests/
  shell-harness-desktop/            # ONE shared native Rust desktop test shell harness (~300–500 LOC/OS under `native/`; exposed via tiny FFI hook for Bun M3b when >= 1 Bun OS passes M3a, and used directly by Rust M6b!)
  shell-harness-ios/                # Minimal iOS WKWebView test shell fixture (~300–500 LOC native harness code, M7b)
  shell-harness-android/            # Minimal Android WebView test shell fixture (~300–500 LOC native harness code, M7b)
```

---

## YAGNI — Explicitly Deferred Past v0.1

- **Linux desktop webview (WebKitGTK):** Deferred past v0.1 (v0.1 targets Windows WebView2, macOS WKWebView, iOS WKWebView, and Android WebView, subject to M3a/M7a platform-probe verification).
- **Production Rust client transport (WS/native):** Rust ships `TestClient` + `<Service>Client` over `MemoryPair` / `MemoryTransportFactory` for in-memory integration tests; production Rust remote WS clients are deferred past v0.1.
- **Additional iframe sandbox tokens / `allow-same-origin`:** Deferred/forbidden in v0.1 (`ipc.attachIframe` enforces strict opaque `sandbox="allow-scripts"` only, matching `frontend-authoring.md:501`).
- **DTO-embedded binary attachments (`0x02` `JSON_WITH_BIN`):** Binary data in v0.1 flows over streams (`chunk: t.bytes()`, `RpcStream<Bytes>`, `IncomingStream<Bytes>`). `t.bytes()` is allowed strictly on `stream.chunk`.
- **Configurable frame/window/cap tuning & tiny-chunk coalescing:** Fixed, tested v0.1 constants (`MAX_FRAME_BYTES = 1 MiB`, `CHUNK_SIZE = 64 KiB`, `STREAM_WINDOW = 4`, `DATA_HIGH_WATER = 2 MiB`, `CTRL_HARD_LIMIT = 4 MiB`) eliminate negotiation complexity.
- **Multi-replica pub/sub `Broker`:** Single-replica in-memory routing ships in v0.1; pluggable cross-replica brokers land in v0.2 once needed.
- **Full-duplex streams (`direction: 'duplex'`):** `s2c` and `c2s` cover all authoring journeys.
- **In-place token `reauth`, `sessionNonce`, & WS persistent `viewBindings`:** Replaced by clean reconnect on `session.reauthenticate()`, `(tenantId, userId)` session continuity, and fresh per-connection WS `viewId`s.
- **App-level `ping`/`pong` on native/memory transports & browser `bufferedAmount` stall timer:** WS server adapters use RFC 6455 `Ping`/`Pong` (`30 s` / `15 s`) plus a lightweight idle `ctrl { op: 'heartbeat' }` (`30 s`, sleep-safe browser `75 s` silence watchdog) so browser tabs detect silent NAT drops; native in-process bindings use generation-bound `$close` and OS crash/nav signals.
- **Transparent call replay across reconnects:** In-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate mutations.
