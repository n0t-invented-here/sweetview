# Conformance Testing & Phased Build Roadmap

**Bun / TypeScript ships first (M0 → M4), followed by the complete Rust implementation (M5 → M6).** Every milestone ships a runnable vertical slice validated against shared golden wire vectors and the frozen authoring-guide examples.

---

## 1. Golden Vectors & Conformance Matrix

### Layer 1: Golden Wire & Validation Vectors (`spec/vectors/`)
Checked into git and run by both `bun test` and `cargo test`:
1. **JSON text message vectors:** Every message type (`hello`, `welcome`, `ctrl`, `call`, `reply`, `cancel`, `stream_open`, `stream_credit`, `stream_end`, `sub_open`, `sub_ack`, `sub_event`, `sub_close`), absent `i`, unit `o`, `f64` integer-valued (`1` vs `1.5`), `int53` bounds (`±9007199254740991`), `int64` decimal string (`i64::MIN`/`MAX`), `Option` rejecting explicit `null` vs `Nullable`, canonical sorted-key JSON `TopicKey`, prototype-pollution key rejection (`__proto__`), oversized `REPLY` → per-call `PAYLOAD_TOO_LARGE`.
2. **Binary frame vectors:** `0x01` `STREAM_CHUNK` (8-byte header + raw bytes; rejecting 0-byte and `> 64 KiB` chunks) and `0x02` `JSON_WITH_BIN` (zero-base64 `t.bytes()` inside DTOs).
3. **Unicode validation vectors:** Scalar lengths (`👨‍👩‍👧‍👦`, `🦀`, lone UTF-16 surrogate rejection), whitespace trimming, strict recursive unknown-field rejection (`INVALID_INPUT`), defaulted fields (`z.input` vs `z.output`).

### Layer 2: Interop & Transport Matrix
- **Bun / TS (M0–M4):** TS Client ↔ Bun Router over `MemoryPair`, Bun WS (`127.0.0.1`), Node WS (`127.0.0.1`), Iframe `MessagePort`, and Native Webview Bindings (WebView2 / WKWebView / Android).
- **Rust & Cross-Language (M5–M6):** Normalized structural IR equivalence (refs inlined, brand/newtype names erased), generated `export-ts` compiling cleanly against frozen frontend examples, TS Client ↔ Rust Axum WS, and Rust `TestClient` ↔ Rust Router (`MemoryPair`).

---

## 2. Mandatory Security & Failure-Mode Test Matrix

| Category | Required Automated Regression Tests |
| :--- | :--- |
| **Transport Invariance** | Identical RPC, `s2c` stream, `c2s` upload, signal, and reverse call across `MemoryPair`, WS, and native webview transport |
| **Origin & Loopback** | Bun, Node, and Axum WS reject missing/wrong `Origin` pre-upgrade with HTTP `403`; wildcard/empty `allowedOrigins` throws/panics at startup; desktop rejects non-`shell.appOrigin` and subframe senders natively |
| **Deadlock & Backpressure** | 50 MiB `s2c` & `c2s` streams with slow consumer stay under `<= 512 KiB` RAM; 1-byte chunks, 0-byte chunks, credit overrun, concurrent streams, and saturated outbound queues never deadlock; slow consumer disconnects cleanly |
| **Tenant & Intra-Tenant ACLs** | Multi-org user (`alice` in `t1` & `t2`) never receives cross-tenant emits; unauthorized peer (`charlie`) & cross-tenant (`bob`) get `FORBIDDEN` on `sub_open`; missing `onSubscribe` / `authorize_subscribe` fails compile/runtime |
| **Revocation Ordering** | Mid-session `revokeSubscriptions` terminates active sub (`sub.closed` resolves with `FORBIDDEN`), blocks concurrent in-flight `onSubscribe`, handles client `sub_close` while pending, and never emits ahead of `sub_ack` |
| **Upload Integrity** | Clean EOF commits and returns `sha256`; mid-stream `cancel`, transport drop, `maxBytes` overflow, and dropped producer all trigger `writer.abort()` and NEVER commit; `commit` rejects revoked handle |
| **Auth & Reconnect** | Anonymous pre-login connects cleanly; `session.reauthenticate()` serializes concurrent calls, strips `null`/`undefined`, refreshes token or `HttpOnly` cookie, and re-subscribes; `sessionRevoked` triggers `on.revoked` and reconnects as anonymous without trapping `AuthGate` |
| **Reverse Calls & Dialogs** | `beforeClose` (`all`) fails closed on veto, timeout, crashed/disconnected view, or empty view set; `saveRequested`/`backRequested` (`stack`) dispatch LIFO; `DialogResultStore` retains result across cancelled `awaitViewClosed`, enforces per-opener cap, and resolves on OS close/crash |
| **Iframe Sandboxing** | Blocks `allow-same-origin` without opt-in; drops inbound `ctrl`/`id=0` from child; overwrites `cid`; retries cached-iframe `iframe-hello`; permanently detaches on post-load navigation; parent disconnect tears down children |
| **Deep Links & Dev Media** | Cold-start link buffers until subscriber attaches; throwing callback replays on next attach/ready (never spin-loops); dev media serves `206 Range` + `nosniff`, rejecting tampered HMAC, expired URL, and `../` traversal |

---

## 3. Phased Build Roadmap

### M0 — Wire Codec, Golden Vectors, Native Binary Spike & TS Core (`MemoryPair`)
- **M0a (Core):** `spec/vectors/` golden JSON/binary/validation vectors; `@mrowr/desktop-common-ipc` JSON + `0x01`/`0x02` binary framing, `defineService` + allowlist Zod 4 walker + `t.*` helpers, `createIpc`, `ipc.use`, `createRouter`, `createService`, `serviceMiddleware`, `RpcError`/`isRpcError`, `createMemoryPair`, `createMockRouter`.
- **M0b (Platform Proof Spike — runs in parallel before locking M3):** Minimal standalone binary round-trip + isolated seekable `<video>` smoke test on WebView2 (C++ `SharedBuffer` slot ring + `WebResourceRequested`) and WKWebView (`WKURLSchemeHandler` binary POST/downlink + media scheme) proving zero TCP sockets, zero base64, and native rejection of wrong-origin/subframe traffic.
- **Exit gate:** Frozen TS `todos` CRUD + errors + `AbortSignal` cancellation + strict recursive validation green over `MemoryPair`, all golden vectors green, and M0b platform smoke tests verified.

### M1 — Streams, Signals, Reverse Calls, Helpers & React (TS)
- **Deliverables:** Chunk-credit `s2c`/`c2s` streams, separate-terminal `IncomingStream`, `maxBytes`, `fromReadableStream`, `abortable`; `TopicRegistry` (in-flight `pending` set, atomic `sub_ack` ordering, `Promise<void>` revocation, `MemoryPair` processed-frame `flushSignals` barrier); reverse calls (`stack`/`all`), `hostService`, `DialogResultStore`, `Target.*`, reserved bridges (`lifecycle` with auto-acked deep links, `capabilities`, `session` with reconnect-based `reauthenticate()`, `endpoint`); `@mrowr/desktop-common-ipc/react` (`useSyncedResource` with internal reconnect symbol, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint`).
- **Exit gate:** All frozen Bun authoring-guide §1–§6 snippets and tests (isolation, abort-on-cancel upload, fail-closed `beforeClose`, `useSyncedResource` gap-resync & revocation) green in `bun test`.

### M2 — Browser WS Client, Bun/Node WS Server & Dev Media
- **Deliverables:** Built-in browser `WebSocket` transport in `@mrowr/desktop-common-ipc` (lazy connect, `fallbackUrl` vs `url`, backoff/resubscribe, `sessionRevoked` anonymous reconnect); `@mrowr/desktop-common-ipc-ws` (`bun.ts`, `node.ts` with pre-upgrade origin rejection, `dev.ts` HMAC `startDevMediaServer` signer handle).
- **Exit gate:** Real Vite + Bun `todos` + `files` reference app runs end-to-end on `127.0.0.1` (Stage 1), Node WS parity test passes, and multi-tenant SaaS auth/cookie/revocation flow (Stage 2) passes with zero transport imports in frontend code.

### M3 — Native Webview Shell Binding (`@mrowr/desktop-common-ipc-webview`)
- **M3a (Primary Desktop — Windows WebView2 & macOS WKWebView):** Preload `Symbol.for('mrowr.ipc.connect')` factory + shell-private pre-ready `bootFatal`; C++ webview binary channels (`SharedBuffer` 8-slot ring on WebView2; token-bound `WKURLSchemeHandler` on WKWebView); `shell.mountIpc(router)` (host-enforced main-frame + `shell.appOrigin`, `ShellViewTracker`, native close confirm, isolated custom-protocol `shell.mediaOrigin`).
- **M3b (Mobile — iOS WKWebView & Android WebView):** Android `WebMessageCompat` (`TYPE_ARRAY_BUFFER`) + `shouldInterceptRequest` isolated media origin; mobile `backRequested` + `appStateChange`.
- **Exit gate:** Same M2 Vite frontend + Bun router boots inside native desktop shell with **zero TCP listeners** (socket audit verified), passing pre-`hello` `bootFatal`, `beforeClose`, `saveRequested`, `pickFile`, deep links, and `<video>` media playback.

### M4 — Sandboxed Iframe Attenuation
- **Deliverables:** `ipc.attachIframe` + `mode: 'iframe'` child `MessagePort` bridge (retryable `iframe-hello`, `childAttached` wait, strict opcode firewall, `(cid, childOpId) <-> parentOpId` remapping, post-load navigation revocation, parent disconnect teardown).
- **Exit gate:** Full iframe security & navigation-revocation regression tests green across both browser WS and desktop shell.

### M5 — Rust Wire Codec, Proc Macros & `export-ts`
- **Deliverables:** `desktop-common-ipc` wire/JSON/`0x01`/`0x02` codec + `ir` module passing `spec/vectors/`; `desktop-common-ipc-macros` (`#[ipc::dto]` with `rename_all_fields`, `#[ipc::newtype]`, `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`, `#[ipc::service]` with RPITIT + `TodosContract::serve` via `__private::ErasedService`); `cli::Exporter` (`--ts`, `--check`).
- **Exit gate:** Golden `spec/vectors/` green in `cargo test`; `export-ts` output compiles unchanged against the frozen frontend examples and matches TS normalized structural IR.

### M6 — Rust Core Runtime, Axum 0.8 WS Server & `desktop-common-ipc-webview`
- **Deliverables:** Non-generic `Router`, `ServiceMiddleware` (`async_trait`), `RpcStream::from_reader` (`.take(64 KiB)`), separate-terminal `IncomingStream`, race-free `TopicRegistry`, `DialogResultStore`, `MemoryPair` + `TestClient` (`IntoByteStream`, processed-frame `flush_signals`); `desktop-common-ipc-ws` (Axum 0.8 `ws_route(...).allowed_origins(...) -> MethodRouter<S>` + `spawn_dev_media_server`); `desktop-common-ipc-webview` (`RawConnection` mount for `wry` / native Rust shells, zero TCP).
- **Exit gate:** Frozen Rust authoring-guide tests green; M2 Vite frontend swaps Bun server for Rust Axum server with **0 frontend lines changed**; Rust desktop/mobile shell passes zero-TCP socket audit.
