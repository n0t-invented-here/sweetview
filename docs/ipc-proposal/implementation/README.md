# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

Concrete implementation blueprint for the target authoring surface frozen in [`../authoring-guides/`](../authoring-guides/README.md) (`63e706a`).

Everything here is designed to be **YAGNI, minimal-dependency, and buildable incrementally** across TypeScript/Bun and Rust with strict transport invariance (WebSockets identical to in-process native webview bindings, **zero local TCP inside desktop/mobile shells**).

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | 8-byte binary frame envelope, 14 opcodes, RFC 8949 CBOR subset, credit-based stream backpressure, reconnect/resubscribe, `FrameTransport` SPI, WebSocket framing, native webview bindings (WebView2 / WKWebView / Android), zero-TCP custom-protocol media |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Portable Schema IR, TS `defineService` + Zod 4 introspection + `t.*` helpers, Rust proc macros (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::error_enum]`), deterministic Rust → TS `export-ts` codegen |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | `@mrowr/desktop-common-ipc` client (`createIpc`, `ipc.use`, lazy handshake, reserved bridges, React hooks & `useSyncedResource`, iframe `MessagePort` attenuation), TS router, `@mrowr/desktop-common-ipc-ws` (Bun/Node + `startDevMediaServer`), testing utilities |
| **[runtime-rust.md](./runtime-rust.md)** | `desktop-common-ipc` non-generic `Router`, `BoxedService`, middleware, `Ctx`, `RpcStream::from_reader`, `IncomingStream`, race-free subscription revocation, `desktop-common-ipc-ws` (Axum 0.8 + `spawn_dev_media_server`), `desktop-common-ipc-webview` shell mount |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Golden wire test vectors, TS↔Rust 2×2 interop conformance suite, security/failure test matrix, phased M0 → M5 build plan with concrete exit criteria |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Wire envelope** | Fixed **8-byte binary header** (`u8 type`, `u8 flags`, `u16 reserved`, `u32 id`) + **CBOR** body for control/RPC/signal frames, **raw bytes** (`frame[8..]`) for `STREAM_CHUNK`, 4-byte `u32` for `STREAM_CREDIT` | Zero base64 ever; O(1) zero-copy slicing on bulk streams (`Bytes::slice(8..)` / `Uint8Array.subarray(8)`); 8-byte aligned payload; identical over binary WebSockets, shared memory, `MessagePort`, and `MemoryPair` |
| **Structured codec** | Deterministic **RFC 8949 CBOR subset** (`ciborium` in Rust; ~220-line zero-dep TS codec in `@mrowr/desktop-common-ipc`) | Native byte strings (`Uint8Array` / `Bytes`), 64-bit ints, distinct `null` vs absent key, tiny browser bundle (<15 KB gzipped total core), no schema compiler step |
| **Transport abstraction** | Single 4-member `FrameTransport` SPI (`send`, `onFrame`, `onClose`, `close` in TS; bounded `mpsc::Sender<Bytes>` + `Receiver<Bytes>` channel pair in Rust) | Guarantees strict transport invariance: client/router never branch on WebSocket vs webview vs iframe vs memory |
| **Browser WS client** | Built directly into `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` (`binaryType = 'arraybuffer'`) | Zero extra frontend packages; frontend never imports `-ws` or `-webview`; `createIpc()` without `fallbackUrl` tree-shakes/skips WS cleanly |
| **Native shell discovery** | Shell preload injects frozen `FrameTransport` onto `globalThis[Symbol.for('mrowr.ipc.nativeTransport')]` strictly on main frame for `shell.appOrigin` | Zero framework sniffing (`window.__...`); works before app JS executes; fails closed if absent |
| **Contract composability** | Independent per-service `ServiceDescriptor` (`name`, integer `version`) on non-generic `IpcClient` + non-generic `Router` | Zero monolithic `AppContract`; feature packages and plugins version, register, and bind independently; Rust `<Service>Contract::serve(impl_) -> BoxedService` is orphan-rule sound |
| **TS↔TS vs Rust→TS** | TS↔TS shares `packages/*-contract` directly (zero codegen); Rust→TS exports the identical TS module via `Exporter::new().service::<...>().run()` | Zero intermediate IDL (`.proto`/`.thrift`) to maintain; `--check` catches drift in CI; frontend code is 100% backend-agnostic |
| **Flow control** | Byte-credit pull backpressure per stream (default 256 KiB window, 64 KiB chunks, 128 KiB replenish watermark) | Prevents OOM on fast disk/S3 reads over slow consumers; transport-independent |
| **Subscription safety** | Canonical CBOR `TopicKey` + in-flight `pending` set (`entry.revoked = true`) checked atomically when `onSubscribe` completes | Eliminates in-flight `onSubscribe` vs `revokeSubscriptions` races on the same replica with O(in-flight) memory and zero locks held across `.await` |

---

## Repository & Package Topology

Keep TypeScript and Rust implementations in one workspace so golden wire vectors and cross-language interop tests run in every CI build:

```text
desktop-common-ipc/
  spec/
    vectors/                        # Golden binary frame + CBOR + validation JSON/bin test vectors
  ts/
    packages/
      ipc/                          # @mrowr/desktop-common-ipc
        src/
          codec/                    # Zero-dep deterministic CBOR + 8-byte frame pack/unpack
          contract/                 # defineService, Zod 4 walker, t.*, hostService, allowService
          transport/                # FrameTransport SPI, browser WS transport, native symbol lookup, iframe MessagePort
          client/                   # createIpc, ipc.use Proxy, call/stream/signal/reverse-call mux, reserved bridges
          router/                   # createRouter, createService, middleware, topic registry, Target.* dispatch
          react/                    # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
          testing/                  # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMockRouter)
      ipc-ws/                       # @mrowr/desktop-common-ipc-ws (server-only!)
        src/
          bun.ts                    # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
          node.ts                   # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer)
          dev.ts                    # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer + HMAC signer)
          origin.ts                 # Default-deny origin validation & cookie parsing
      ipc-webview/                  # @mrowr/desktop-common-ipc-webview (shell-only!)
        src/
          preload.ts                # Main-frame native transport shim + pre-ready bootFatal hook
          shell-mount.ts            # ShellHostAdapter + shell.mountIpc wiring (lifecycle, deep links, close confirm)
  rust/
    Cargo.toml
    crates/
      desktop-common-ipc-ir/        # Shared IR types (TypeDescriptor, ServiceDescriptor) — zero async deps
      desktop-common-ipc-macros/    # Proc macros: #[ipc::dto], #[ipc::error_enum], #[ipc::signal], #[ipc::service], #[ipc::middleware]
      desktop-common-ipc/           # Core runtime: wire/CBOR, Router, BoxedService, Ctx, RpcStream, host, testing, cli::Exporter
      desktop-common-ipc-ws/        # Axum 0.8 ws_route + allowed_origins + dev::spawn_dev_media_server
      desktop-common-ipc-webview/   # NativeWebviewBridge trait + mount_ipc shell wiring (zero TCP)
  conformance/                      # Cross-language test harness (TS↔Bun, TS↔Rust, Rust↔Rust)
```

---

## Carry-Forward Refinements (From Final Sign-Off Review)

Four tiny improvements noted during authoring-guide sign-off are baked directly into the implementation without breaking any authoring API:

1. **Dev media signer handle:** `startDevMediaServer` / `spawn_dev_media_server` returns a `DevMediaServer` handle carrying both `.origin` and `.signUrl(...)` (HMAC-SHA256 with ephemeral per-process key), and local dev storage accepts that handle directly so minted URLs actually verify.
2. **Real per-stream `maxBytes` quota:** Stream definitions accept an optional `maxBytes` limit enforced by the router *before* passing chunks to `writeStream` (returning `PAYLOAD_TOO_LARGE` and aborting cleanly), in addition to underlying `int53` wire safety.
3. **Default-deny missing subscribe auth:** Defining signals without `onSubscribe` (TS) or `authorize_subscribe` (Rust) is a **compile-time error** plus runtime default-deny fallback.
4. **Optional tenant qualifier on router-level `Target` helpers:** Hosted multi-tenant reverse calls can scope `Target.activePrimary(userId, { tenantId })` / `Target::active_primary(user_id).in_tenant(tenant_id)`; desktop shells default to `'local'`.

---

## YAGNI — Explicitly Deferred Past v0.1

These are intentionally **not** built in v0.1 (the protocol and interfaces leave clean extension points without carrying dead code):

- **Full-duplex streams (`direction: 'duplex'`):** Server→client and client→server streams cover 99% of apps; duplex can reuse the exact same `STREAM_CHUNK` + `STREAM_CREDIT` frames later.
- **Custom app-defined reverse calls (`#[ipc::client_call]`):** Built-in `hostService` covers `beforeClose`, `saveRequested`, and `backRequested`. The wire protocol already supports bidirectional `CALL`/`REPLY`, so exposing user-authored client-call syntax is additive later.
- **Built-in Redis / NATS broker crate:** `Router` exposes a tiny 2-method `Broker` trait/interface (`publish`, `subscribe`) for multi-replica SaaS, while shipping single-replica in-memory routing out of the box.
- **Non-TS/Rust language codegen (Python / C++):** The canonical JSON `ServiceDescriptor` IR makes additional targets trivial later without touching core crates.
- **Transparent RPC call replay across reconnects:** Reconnect automatically re-subscribes signals and fires `lifecycle.on.reconnected`; in-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate non-idempotent mutations.
