# Conformance Testing & Phased Build Roadmap

Because the library spans two languages (TypeScript/Bun and Rust) and four transports (WebSocket, native webview, iframe `MessagePort`, in-memory), correctness depends on **wire-level conformance tests** rather than hoping two implementations stay in sync by eye.

---

## 1. Cross-Language Conformance Suite (`conformance/`)

### Layer 1: Golden Binary Vectors (`spec/vectors/`)
Checked into git and executed by BOTH `bun test` and `cargo test`:
1. **Frame envelope vectors:** Every opcode (`0x01`..`0x33`), flags, odd/even IDs, 8-byte alignment, oversized-frame rejection.
2. **CBOR codec vectors:** `int53` boundaries (`±9007199254740991`, rejecting `9007199254740992` as `int53`), `int64` (`i64::MIN`, `i64::MAX`, small ints decoded to JS `bigint`), raw `Uint8Array`/`Bytes`, `Option::None` (absent) vs `Option` rejecting explicit `null` vs `Nullable::Null`, canonical sorted-key `TopicKey` equality, prototype-pollution key rejection (`__proto__`), nesting-depth cap (32).
3. **Validation vectors:** Unicode scalar length (emoji `👨‍👩‍👧‍👦` / `🦀` counting scalar values identically in TS `t.trimmedString` and Rust `#[ipc(trim, min_chars, max_chars)]`), strict unknown-field rejection (`INVALID_INPUT`), default values, `#[ipc::error_enum]` wire code mapping.
4. **Schema IR parity:** Export Rust `TodosContract` / `FilesContract` / `AuthContract` via `export-ts --ir` AND evaluate TS `defineService` IR — assert **byte-identical canonical JSON IR**!

### Layer 2: 2×2 Interop Matrix (`conformance/`)
Run the exact same behavioral test suite against all 4 combinations:

| Client | Backend | Transport |
| :--- | :--- | :--- |
| TS Client (`@mrowr/desktop-common-ipc`) | Bun Router (`@mrowr/desktop-common-ipc`) | `MemoryPair` + Bun WS (`127.0.0.1`) |
| TS Client (`@mrowr/desktop-common-ipc`) | Rust Router (`desktop-common-ipc`) | Axum WS (`127.0.0.1`) |
| Rust `TestClient` (`desktop-common-ipc`) | Rust Router (`desktop-common-ipc`) | `MemoryPair` + Axum WS (`127.0.0.1`) |
| TS Client (Iframe `MessagePort`) | Bun Router & Rust Router | Parent WS / Memory + `MessageChannel` |

---

## 2. Mandatory Security & Invariant Test Matrix

Every item below must have an automated regression test before M5 sign-off:

| Category | Required Test Cases |
| :--- | :--- |
| **Transport Invariance** | Identical RPC, s2c stream, c2s upload, parameterized signal, and reverse call results across `MemoryPair`, WS, and mock `NativeWebviewBridge` |
| **Origin & Loopback** | WS rejects missing `Origin`, wrong `Origin`, wildcard config error; desktop `authenticate` rejects non-`shell.appOrigin` |
| **Tenant & Intra-Tenant ACLs** | Multi-org user (`alice` in `t1` and `t2`) never receives cross-tenant emits; unauthorized tenant peer (`charlie`) gets `FORBIDDEN` on `SUB_OPEN`; cross-tenant (`bob`) gets `FORBIDDEN` |
| **Revocation Races** | Mid-session `revokeSubscriptions` terminates active sub (`sub.closed` resolves with `FORBIDDEN`) AND blocks concurrent in-flight `onSubscribe` from committing; `revokeSessions` disconnects and triggers `session.on.revoked` |
| **Upload Integrity** | Clean EOF commits and returns exact `sha256`; mid-stream `CANCEL`, WS drop, and `maxBytes` overflow all trigger `writer.abort()` and NEVER commit; `commit` rejects revoked handle |
| **Backpressure** | 50 MiB `s2c` and `c2s` streams with slow consumer stay bounded under `<= 512 KiB` in-flight memory (credit pauses producer until consumer drains) |
| **Reverse Calls & Fail-Closed Close** | `beforeClose` (`all`) returns `allow: false` on veto, timeout, crashed/disconnected view, or empty view set; only reachable `NO_HANDLER` passes; `saveRequested`/`backRequested` (`stack`) dispatch LIFO |
| **Iframe Sandboxing** | Rejects `allow-same-origin` without opt-in; rejects non-allowlisted call/signal server-side (`FORBIDDEN`); post-load navigation permanently detaches `MessagePort` and drops child subs; parent disconnect tears down children |
| **Deep Links & Auth** | Cold-start link buffers until subscriber attaches; throwing callback replays link; clean return auto-acks; anonymous SaaS handshake connects cleanly without 401 reconnect loop; `session.reauthenticate()` upgrades session + capabilities reactively |
| **Dev Media Isolation** | Valid signed URL serves `206 Partial Content` + `nosniff`; tampered signature, expired URL, and `../` traversal return `403`/`404` |

---

## 3. Phased Build Roadmap (M0 → M5)

Build vertically — ship a working end-to-end vertical slice at every milestone instead of building horizontal layers in the dark:

### Milestone 0 — Wire Codec, Schema IR & TS Core (`MemoryPair`)
- **Deliverables:**
  - `spec/vectors/` golden frame + CBOR + validation vectors.
  - `@mrowr/desktop-common-ipc`: 8-byte frame codec, zero-dep CBOR codec, `defineService` + Zod 4 walker + `t.*` helpers, `createIpc`, `ipc.use`, `createRouter`, `createService`, `serviceMiddleware`, `RpcError` + `isRpcError`, `createMemoryPair`, `createMockRouter`.
- **Exit gate:** Full TS `todos` CRUD + errors + `AbortSignal` cancellation + strict validation passing over `MemoryPair` + golden vectors green.

### Milestone 1 — Streams, Signals, Reverse Calls & Reserved Bridges (TS)
- **Deliverables:**
  - Credit-based `s2c` & `c2s` binary streaming (`STREAM_OPEN`/`CHUNK`/`CREDIT`/`END`), `maxBytes`, EOF-only commit/abort invariant.
  - `TopicRegistry`, canonical CBOR `TopicKey`, `onSubscribe`, `ctx.emit` / `ctx.emitTo`, race-free `revokeSubscriptions` / `revokeSessions`, `Subscription { ready, closed, unsubscribe }`.
  - Bidirectional reverse calls (`single`, `stack`, `all` + `NO_HANDLER`), `hostService`, `Target.*`, `lifecycle` (auto-acked deep links), `capabilities`, `session` (anonymous + `reauthenticate()`), `endpoint`.
  - `@mrowr/desktop-common-ipc/react`: `useSyncedResource`, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint`.
- **Exit gate:** All Bun authoring guide §1–§6 tests (including isolation, abort-on-cancel upload, fail-closed `beforeClose`, and `useSyncedResource` gap-resync) green in `bun test`.

### Milestone 2 — TS WebSocket Server, Dev Media & Iframes
- **Deliverables:**
  - Built-in browser `WebSocket` transport inside `@mrowr/desktop-common-ipc` (lazy connect, `fallbackUrl` vs explicit `url`, reconnect + auto-resubscribe).
  - `@mrowr/desktop-common-ipc-ws`: Bun handler (`createBunWsHandler`), Node handler (`mountNodeWsServer`), default-deny origin enforcement, `startDevMediaServer` (HMAC signer + `Range` + `nosniff`).
  - `ipc.attachIframe` + `mode: 'iframe'` child `MessagePort` tunnel + server-side `childAllowlist` + post-load navigation revocation.
- **Exit gate:** Real Vite + Bun `todos` + `files` reference app runs end-to-end on `127.0.0.1` (Stage 1) and multi-tenant auth mode (Stage 2) with zero transport imports in frontend code.

### Milestone 3 — Rust Core, Proc Macros & `export-ts`
- **Deliverables:**
  - `desktop-common-ipc-ir` + `desktop-common-ipc-macros` (`#[ipc::dto]`, `#[ipc::newtype]`, `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::service]`, `#[ipc::middleware]`).
  - `desktop-common-ipc`: non-generic `Router`, `BoxedService`, `Ctx`, `RpcStream::from_reader`, `IncomingStream`, `TopicRegistry`, `host::HostService`, `MemoryPair`, `TestClient`, `cli::Exporter` (`--ts`, `--check`, `--ir`).
- **Exit gate:** All golden `spec/vectors/` green in `cargo test`; Rust `todos` + `files` tests (isolation + mid-stream upload abort) green; `export-ts` generates the exact `@my-app/*-contract` packages consumed unchanged by the M2 Vite frontend.

### Milestone 4 — Rust Axum WS Server & 2×2 Conformance Suite
- **Deliverables:**
  - `desktop-common-ipc-ws`: Axum 0.8 `ws_route(router).allowed_origins(...) -> MethodRouter`, `spawn_dev_media_server`.
  - Full `conformance/` harness running identical tests across TS↔Bun, TS↔Rust, and Rust↔Rust.
- **Exit gate:** M2 Vite frontend swaps Bun server for Rust Axum server with **0 lines changed** on the frontend; full security & backpressure matrix green across both backends.

### Milestone 5 — Native Webview Binding (`ipc-webview`) & Shell Integration
- **Deliverables:**
  - `@mrowr/desktop-common-ipc-webview` (Bun desktop shell adapter + preload script) and `desktop-common-ipc-webview` (Rust `NativeWebviewBridge` + `mount_ipc`).
  - Preload injection (`Symbol.for('mrowr.ipc.nativeTransport')`, main-frame `shell.appOrigin` only, pre-ready `bootFatal` hook).
  - Zero-TCP binary transport adapters (WebView2 `SharedBuffer` / native ring buffer, WKWebView in-process `WKURLSchemeHandler` bridge, Android `WebMessageCompat` `ArrayBuffer`) + isolated custom-protocol media handler.
- **Exit gate:** Same Vite frontend + same Bun or Rust router boots inside native desktop shell with **zero TCP listeners** (verified via `netstat`/socket audit) and full `beforeClose`, `saveRequested`, `pickFile`, deep-link, and `<video>` media functionality.
