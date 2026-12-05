# `@mrowr/desktop-common-ipc` — Implementation Plan & Architecture

YAGNI, buildable implementation blueprint for the target authoring surface frozen in [`../authoring-guides/`](../authoring-guides/README.md) (`63e706a`).

**Delivery order:** **Bun / TypeScript ships first as the primary v0.1 implementation** (M0 → M4), followed by the **complete Rust implementation** (M5 → M6) sharing the exact same wire protocol, portable schema rules, and golden test vectors. Both languages are first-class in the architecture — neither is coupled to an existing app shell.

---

## Document Map

| Document | Covers |
| :--- | :--- |
| **[wire-and-transport.md](./wire-and-transport.md)** | `Transport` SPI (`send(string \| Uint8Array)`), plain JSON control/RPC/signal messages + raw binary stream chunks (zero base64), chunk-credit backpressure, slow-consumer & terminal rules, reconnect/reauth, and concrete zero-TCP native webview transports (WebView2, WKWebView, Android) |
| **[contracts-and-codegen.md](./contracts-and-codegen.md)** | Normalized portable schema IR, TS `defineService` + allowlist Zod 4 walker + `t.*` Unicode-scalar helpers, Rust proc macros (`#[ipc::dto]`, `#[ipc::service]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::error_enum]`), and deterministic `export-ts` |
| **[runtime-ts-bun.md](./runtime-ts-bun.md)** | Bun/TS implementation: `createIpc`, `ipc.use`, lazy connect, reserved bridges, React hooks & `useSyncedResource`, iframe `MessagePort` attenuation, TS `Router`, `DialogResultStore`, Bun/Node WS server + `startDevMediaServer`, `MemoryPair` + `createMockRouter` |
| **[runtime-rust.md](./runtime-rust.md)** | Rust implementation (`desktop-common-ipc`, `desktop-common-ipc-ws`, `desktop-common-ipc-webview`): non-generic `Router`, cross-crate `BoxedService` erasure, `RpcStream::from_reader`, separate-terminal `IncomingStream`, race-free `TopicRegistry`, Axum 0.8 `MethodRouter<S>`, shell mount (`wry` / custom native host) |
| **[conformance-and-milestones.md](./conformance-and-milestones.md)** | Golden JSON/binary test vectors, security & failure-mode test matrix, Bun-first roadmap (M0 → M4), and Rust roadmap (M5 → M6) |

---

## Key Architectural Decisions

| Area | Decision | Why |
| :--- | :--- | :--- |
| **Transport SPI** | Single 4-member `Transport`: `send(msg: string \| Uint8Array)`, `onMessage(cb)`, `onClose(cb)`, `close(reason?)` | Matches WebSockets (`ws.send(string \| Uint8Array)`), `MessagePort`, `MemoryPair`, and native webview bridges 1:1 — zero transport branching in client or router |
| **Wire format** | **Plain JSON (`string`)** for RPC, signals, reverse calls, and control; **raw binary (`Uint8Array` / `Bytes`)** strictly for `STREAM_CHUNK` (`[0x01,0,0,0][u32 id LE][raw bytes]`) and rare binary-field DTOs (`[0x02,0,0,0][u32 jsonLen LE][json][raw bytes]`) | Zero custom CBOR codec, native `JSON.parse`/`serde_json`, directly readable in Chrome DevTools WS tab, zero base64 on streams or binary DTOs |
| **Backpressure & overflow** | **Chunk-count credit** per stream (`4` chunks × `64 KiB` = `256 KiB` window, replenish at `2` drained chunks) + **disconnect slow consumers** on outbound queue overflow | Reader loop never awaits per-stream queues or outbound sends (zero deadlocks); rejects 0-byte chunks and credit overruns; revocations are never silently dropped |
| **Reauthentication** | `session.reauthenticate()` serializes calls and performs a **clean reconnect** (re-running `authProvider()` + fresh WS upgrade cookies) | Reuses existing `welcome` + auto-resubscribe path; works identically for token and `HttpOnly` cookie auth; eliminates in-place tenant-rekeying races |
| **Browser WS client** | Built directly into `@mrowr/desktop-common-ipc` using `globalThis.WebSocket` | Frontend installs **one** package; zero `-ws` or `-webview` imports in frontend code |
| **Native webview bindings** | Preload registers a **connection factory** `globalThis[Symbol.for('mrowr.ipc.connect')]: () => Transport` on main frame for `shell.appOrigin`; host enforces main-frame + origin natively; pre-ready `bootFatal` uses a shell-private preload hook; concrete zero-TCP binary channels per OS (C++ `webview` / WebView2 `SharedBuffer` slot ring, WKWebView token-bound `WKURLSchemeHandler`, Android `WebMessageCompat` `ArrayBuffer`, or Rust `wry`) | Zero local TCP, zero base64, safe under Vite HMR / hybrid dual clients, verifiable via an early platform smoke spike |
| **Composable contracts** | Independent per-service contracts (`name`, integer `version`) on non-generic `IpcClient` + non-generic `Router` | Zero monolithic `AppContract`; TS↔TS shares `.ts` directly with zero codegen; Rust exports identical `.ts` via `export-ts` |
| **Subscription safety** | Canonical sorted-key JSON `TopicKey` + O(in-flight) `pending` set + `sub_ack` enqueued atomically with activation | Eliminates subscribe-vs-revoke and emit-before-ACK races with zero unbounded maps and zero locks held across `.await` |

---

## Package & Crate Topology

```text
spec/
  vectors/                          # Golden JSON + binary frame + Unicode validation vectors
ts/
  packages/
    ipc/                            # @mrowr/desktop-common-ipc (zero Bun-only APIs)
      src/
        wire/                       # JSON message types, 8-byte binary chunk/attachment pack/unpack, canonical TopicKey
        contract/                   # defineService, allowlist Zod 4 walker, t.*, hostService, allowService
        transport/                  # Transport SPI, browser WS client, native factory lookup, iframe MessagePort
        client/                     # createIpc, ipc.use Proxy, call/stream/signal/reverse-call mux, reserved bridges
        router/                     # createRouter, createService, middleware, TopicRegistry, Target.*, DialogResultStore
        helpers/                    # fromReadableStream, abortable, RpcError, isRpcError
        react/                      # @mrowr/desktop-common-ipc/react (useSyncedResource, useCapability, useSession, ...)
        testing/                    # @mrowr/desktop-common-ipc/testing (createMemoryPair, createMockRouter)
    ipc-ws/                         # @mrowr/desktop-common-ipc-ws (server-only!)
      src/
        bun.ts                      # @mrowr/desktop-common-ipc-ws/bun (createBunWsHandler)
        node.ts                     # @mrowr/desktop-common-ipc-ws/node (mountNodeWsServer — pre-upgrade origin check)
        dev.ts                      # @mrowr/desktop-common-ipc-ws/dev (startDevMediaServer + HMAC signer)
        origin.ts                   # Default-deny Origin allowlist & Cookie parser
    ipc-webview/                    # @mrowr/desktop-common-ipc-webview (shell-only!)
      src/
        preload.ts                  # Main-frame connect() factory hook + shell-private pre-ready bootFatal hook
        shell-mount.ts              # shell.mountIpc wiring (view tracker, lifecycle, deep links, close confirm)
      native/                       # C++ webview binary channel glue (WebView2 SharedBuffer ring / WKWebView handler) for Bun FFI shells
rust/
  crates/
    desktop-common-ipc-macros/      # #[ipc::dto], #[ipc::newtype], #[ipc::error_enum], #[ipc::signal], #[ipc::client_call], #[ipc::service]
    desktop-common-ipc/             # Core runtime + ir module + wire/JSON/binary + Router + BoxedService + RpcStream + testing + cli::Exporter
    desktop-common-ipc-ws/          # Axum 0.8 ws_route(...).allowed_origins(...) -> MethodRouter<S> + dev::spawn_dev_media_server
    desktop-common-ipc-webview/     # Native webview mount & wry/OS binary bridge adapters (zero TCP, zero Axum)
conformance/                        # Cross-language test harness (TS↔Bun, TS↔Rust, Rust↔Rust, Iframe)
```

---

## Carry-Forward Refinements & Frozen-Guide Alignment

1. **Dev media signer handle:** `startDevMediaServer` / `spawn_dev_media_server` returns a `DevMediaServer` handle exposing both `.origin` and `.signUrl(...)` (HMAC-SHA256 with ephemeral key). *Erratum note for [`backend-authoring-bun.md:345`](../authoring-guides/backend-authoring-bun.md#L345):* pass `mediaServer` (not just `mediaServer.origin`) into `createScopedLocalStorage` so minted URLs carry valid signatures.
2. **Practical stream `maxBytes` quota:** Stream definitions accept an optional `maxBytes` enforced by the router *before* yielding chunks to `writeStream` (returning `PAYLOAD_TOO_LARGE` and aborting cleanly), alongside `int53` wire safety.
3. **Default-deny subscribe authorization:** Signals without `onSubscribe` (TS) or `authorize_subscribe` (Rust) fail at **compile time** and default-deny at runtime.
4. **Optional tenant qualifier on router-level `Target` helpers:** Hosted multi-tenant reverse calls accept `{ tenantId }` (TS) / `.in_tenant(tenant_id)` (Rust); desktop shells default to `'local'`.

---

## YAGNI — Explicitly Deferred Past v0.1

- **Multi-replica pub/sub `Broker`:** Omitted from v0.1 (single-replica in-memory routing ships first; a pub/sub broker adapter can be added once real multi-replica requirements exist).
- **Full-duplex streams (`direction: 'duplex'`):** `s2c` and `c2s` cover all authoring journeys.
- **In-place token `reauth`:** Replaced by clean reconnect on `session.reauthenticate()` (fewer opcodes, zero tenant-rekeying races).
- **App-level `ping`/`pong` control frames:** WebSockets already provide RFC 6455 ping/pong; native in-process bindings don't need heartbeats.
- **Transparent call replay across reconnects:** In-flight calls fail fast with `DISCONNECTED` (`retryable: true`) rather than risking duplicate mutations.
