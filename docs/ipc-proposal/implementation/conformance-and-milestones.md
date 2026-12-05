# Conformance Testing & Phased Build Roadmap

**Primary v0.1 ships the complete Bun/TypeScript stack first (M0 → M4).** Rust is a clean, self-contained **Optional Track (R1 → R2)** that plugs into the exact same golden wire vectors without blocking Bun v0.1.

---

## 1. Golden Vectors & Conformance Matrix

### Layer 1: Golden Wire & Validation Vectors (`spec/vectors/`)
Checked into git and run by `bun test` (and by `cargo test` when Optional Track R1 is built):
1. **JSON text message vectors:** Every message type (`hello`, `welcome`, `ctrl`, `call`, `reply`, `cancel`, `stream_open`, `stream_credit`, `stream_end`, `sub_open`, `sub_ack`, `sub_event`, `sub_close`), absent `i`, unit `o`, `f64` integer-valued (`1` vs `1.5`), `int53` bounds (`±9007199254740991`), `int64` decimal string (`i64::MIN`/`MAX`), `Option` rejecting explicit `null` vs `Nullable`, canonical sorted-key JSON `TopicKey`, prototype-pollution key rejection (`__proto__`), oversized `REPLY` → per-call `PAYLOAD_TOO_LARGE`.
2. **Binary frame vectors:** `0x01` `STREAM_CHUNK` (8-byte header + raw bytes; rejecting 0-byte and `> 64 KiB` chunks) and `0x02` `JSON_WITH_BIN` (zero-base64 `t.bytes()` inside DTOs).
3. **Unicode validation vectors:** Scalar lengths (`👨‍👩‍👧‍👦`, `🦀`, lone UTF-16 surrogate rejection), whitespace trimming, strict recursive unknown-field rejection (`INVALID_INPUT`), defaulted fields (`z.input` vs `z.output`).

### Layer 2: Interop & Transport Matrix
- **Bun v0.1 (M0–M4):** TS Client ↔ Bun Router over `MemoryPair`, Bun WS (`127.0.0.1`), Node WS (`127.0.0.1`), Iframe `MessagePort`, and Shell Native Webview Binding.
- **Optional Rust Track (R1–R2):** Normalized structural IR equivalence (refs inlined, brand/newtype names erased), generated `export-ts` compiling cleanly against frozen frontend examples, TS Client ↔ Rust Axum WS, and Rust `TestClient` ↔ Rust Router (`MemoryPair`).

---

## 2. Mandatory Security & Failure-Mode Test Matrix

| Category | Required Automated Regression Tests |
| :--- | :--- |
| **Transport Invariance** | Identical RPC, `s2c` stream, `c2s` upload, signal, and reverse call across `MemoryPair`, WS, and shell native transport |
| **Origin & Loopback** | Bun & Node WS reject missing/wrong `Origin` pre-upgrade with HTTP `403`; wildcard/empty `allowedOrigins` throws at startup; desktop rejects non-`shell.appOrigin` |
| **Deadlock & Backpressure** | 50 MiB `s2c` & `c2s` streams with slow consumer stay under `<= 512 KiB` RAM; 1-byte chunks, 0-byte chunks, credit overrun, concurrent streams, and saturated outbound queues never deadlock; slow consumer disconnects cleanly |
| **Tenant & Intra-Tenant ACLs** | Multi-org user (`alice` in `t1` & `t2`) never receives cross-tenant emits; unauthorized peer (`charlie`) & cross-tenant (`bob`) get `FORBIDDEN` on `sub_open`; missing `onSubscribe` fails compile/runtime |
| **Revocation Ordering** | Mid-session `revokeSubscriptions` terminates active sub (`sub.closed` resolves with `FORBIDDEN`), blocks concurrent in-flight `onSubscribe`, handles client `sub_close` while pending, and never emits ahead of `sub_ack` |
| **Upload Integrity** | Clean EOF commits and returns `sha256`; mid-stream `cancel`, transport drop, `maxBytes` overflow, and dropped producer all trigger `writer.abort()` and NEVER commit; `commit` rejects revoked handle |
| **Auth & Reconnect** | Anonymous pre-login connects cleanly; `session.reauthenticate()` serializes concurrent calls, strips `null`/`undefined`, refreshes token or `HttpOnly` cookie, and re-subscribes; `sessionRevoked` triggers `on.revoked` and reconnects as anonymous without trapping `AuthGate` |
| **Reverse Calls & Dialogs** | `beforeClose` (`all`) fails closed on veto, timeout, crashed/disconnected view, or empty view set; `saveRequested`/`backRequested` (`stack`) dispatch LIFO; `DialogResultStore` retains result across cancelled `awaitViewClosed`, enforces per-opener cap, and resolves on OS close/crash |
| **Iframe Sandboxing** | Blocks `allow-same-origin` without opt-in; drops inbound `ctrl`/`id=0` from child; overwrites `cid`; retries cached-iframe `iframe-hello`; permanently detaches on post-load navigation; parent disconnect tears down children |
| **Deep Links & Dev Media** | Cold-start link buffers until subscriber attaches; throwing callback replays on next attach/ready (never spin-loops); dev media serves `206 Range` + `nosniff`, rejecting tampered HMAC, expired URL, and `../` traversal |

---

## 3. Primary Build Roadmap — Bun / TypeScript v0.1 (M0 → M4)

Every milestone ships a runnable vertical slice and compiles/executes the frozen authoring-guide examples:

### M0 — Wire Codec, Contracts & TS Core (`MemoryPair`)
- **Deliverables:** `spec/vectors/` golden JSON/binary/validation vectors; `@mrowr/desktop-common-ipc` JSON + `0x01`/`0x02` binary framing, `defineService` + allowlist Zod 4 walker + `t.*` helpers, `createIpc`, `ipc.use`, `createRouter`, `createService`, `serviceMiddleware`, `RpcError`/`isRpcError`, `createMemoryPair`, `createMockRouter`.
- **Exit gate:** Frozen TS `todos` CRUD + errors + `AbortSignal` cancellation + strict recursive validation green over `MemoryPair` + all golden vectors green.

### M1 — Streams, Signals, Reverse Calls, Helpers & React
- **Deliverables:** Chunk-credit `s2c`/`c2s` streams, separate-terminal `IncomingStream`, `maxBytes`, `fromReadableStream`, `abortable`; `TopicRegistry` (in-flight `pending` set, atomic `sub_ack` ordering, `Promise<void>` revocation, `MemoryPair` processed-frame `flushSignals` barrier); reverse calls (`stack`/`all`), `hostService`, `DialogResultStore`, `Target.*`, reserved bridges (`lifecycle` with auto-acked deep links, `capabilities`, `session` with reconnect-based `reauthenticate()`, `endpoint`); `@mrowr/desktop-common-ipc/react` (`useSyncedResource` with internal reconnect symbol, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint`).
- **Exit gate:** All frozen Bun authoring-guide §1–§6 snippets and tests (isolation, abort-on-cancel upload, fail-closed `beforeClose`, `useSyncedResource` gap-resync & revocation) green in `bun test`.

### M2 — Browser WS Client, Bun/Node WS Server & Dev Media
- **Deliverables:** Built-in browser `WebSocket` transport in `@mrowr/desktop-common-ipc` (lazy connect, `fallbackUrl` vs `url`, backoff/resubscribe, `sessionRevoked` anonymous reconnect); `@mrowr/desktop-common-ipc-ws` (`bun.ts`, `node.ts` with pre-upgrade origin rejection, `dev.ts` HMAC `startDevMediaServer` signer handle).
- **Exit gate:** Real Vite + Bun `todos` + `files` reference app runs end-to-end on `127.0.0.1` (Stage 1), Node WS parity test passes, and multi-tenant SaaS auth/cookie/revocation flow (Stage 2) passes with zero transport imports in frontend code.

### M3 — Native Webview Shell Adapter (`@mrowr/desktop-common-ipc-webview`)
- **Deliverables:** Preload `Symbol.for('mrowr.ipc.connect')` factory hook + shell-private pre-ready `bootFatal` hook; `shell.mountIpc(router)` integration with the shell's native webview binding (e.g. `@n1h/sweetview-webview-bun` ring/channel — zero TCP, host-enforced main-frame + `shell.appOrigin`, `ShellViewTracker`, native close confirm, isolated custom-protocol `shell.mediaOrigin`).
- **Exit gate:** Same M2 Vite frontend + Bun router boots inside the native desktop shell with **zero TCP listeners** (socket audit verified), passing pre-`hello` `bootFatal`, `beforeClose`, `saveRequested`, `pickFile`, deep links, and `<video>` media playback.

### M4 — Sandboxed Iframe Attenuation
- **Deliverables:** `ipc.attachIframe` + `mode: 'iframe'` child `MessagePort` bridge (retryable `iframe-hello`, `childAttached` wait, strict opcode firewall, `(cid, childOpId) <-> parentOpId` remapping, post-load navigation revocation, parent disconnect teardown).
- **Exit gate:** Full iframe security & navigation-revocation regression tests green across both browser WS and desktop shell.

---

## 4. Optional Rust Track (R1 → R2 — Independent of Bun v0.1)

Built only when/if a Rust backend is wanted; shares `spec/vectors/` and exports identical `@my-app/*-contract` packages for the unchanged M2 Vite frontend:

### R1 — Rust Wire Codec, Proc Macros & `export-ts`
- **Deliverables:** `desktop-common-ipc` wire/JSON/`0x01`/`0x02` codec + `ir` module passing `spec/vectors/`; `desktop-common-ipc-macros` (`#[ipc::dto]` with `rename_all_fields`, `#[ipc::newtype]`, `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::service]` with RPITIT + `TodosContract::serve` via `__private::ErasedService`); `cli::Exporter` (`--ts`, `--check`).
- **Exit gate:** Golden `spec/vectors/` green in `cargo test`; `export-ts` output compiles unchanged against the frozen frontend examples and matches TS normalized structural IR.

### R2 — Rust Core Runtime, Axum 0.8 WS Server & Shell Mount
- **Deliverables:** Non-generic `Router`, `ServiceMiddleware` (`async_trait`), `RpcStream::from_reader` (`.take(64 KiB)`), separate-terminal `IncomingStream`, race-free `TopicRegistry`, `DialogResultStore`, `MemoryPair` + `TestClient` (`IntoByteStream`, processed-frame `flush_signals`); `desktop-common-ipc-ws` (Axum 0.8 `ws_route(...).allowed_origins(...) -> MethodRouter<S>` + `spawn_dev_media_server`); `desktop-common-ipc-webview` (`RawConnection` shell mount).
- **Exit gate:** Frozen Rust authoring-guide tests green; M2 Vite frontend swaps Bun server for Rust Axum server with **0 frontend lines changed**.
