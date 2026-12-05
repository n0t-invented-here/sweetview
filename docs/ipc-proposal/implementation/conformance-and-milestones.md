# Conformance Testing & Phased Build Roadmap

**Bun / TypeScript ships first (M0 → M4), followed by the complete Rust implementation (M5 → M6) and Rust-backed Mobile Shells (M7).** Every milestone ships a runnable vertical slice validated against shared golden wire vectors and the frozen authoring-guide examples.

---

## 1. Golden Vectors & Conformance Matrix

### Layer 1: Golden Wire & Validation Vectors (`spec/vectors/`)
Checked into git and run by both `bun test` and `cargo test`:
1. **JSON text message vectors:** Every message type (`hello` with `docId`, `welcome`, `ctrl` including `childAttached` with `endpoint`/`services`, `call`, `reply`, `cancel`, `stream_open`, `stream_credit`, `stream_end`, `sub_open`, `sub_ack`, `sub_event`, `sub_close`), absent `i`, unit `o`, `f64` integer-valued (`1` vs `1.5`), `int53` bounds (`±9007199254740991`), `int64` decimal string (`i64::MIN`/`MAX`, rejecting leading `+`/whitespace), `Option<T>` rejecting explicit `null` vs `Option<Nullable<T>>` accepting missing/`null`/value, `t.json()` finite values + prototype-pollution key rejection (`__proto__`, `constructor`, `prototype`), string `enum` & `literal` nodes, oversized outbound `call`/`reply` → per-call `PAYLOAD_TOO_LARGE`.
2. **Binary frame vectors:** `0x01` `STREAM_CHUNK` (`[0x01,0,0,0][u32 id LE][1..=65536 bytes]`; rejecting 0-byte, `> 65,536`-byte, and unknown binary kind bytes).
3. **Unicode & strict validation vectors:** Scalar lengths (`👨‍👩‍👧‍👦`, `🦀`), lone UTF-16 surrogate rejection on **every** string type, exact Unicode `White_Space` trim parity (`\u0085` trimmed, `\uFEFF` NOT trimmed), strict recursive unknown-field rejection (`INVALID_INPUT`), defaulted fields (`z.input` vs `z.output` including `bigint` `t.int64()`).
4. **In-process `TopicKey` vectors (per language):** Key-order invariance and `-0` == `0` numeric equivalence inside each runtime's `TopicRegistry`.

### Layer 2: Interop & Transport Matrix
- **Bun / TS (M0–M4):** TS Client ↔ Bun Router over `MemoryPair`, Bun WS (`127.0.0.1`), Node WS (`127.0.0.1`), Desktop Native Webview Bindings (WebView2 / WKWebView), and Iframe `MessagePort`.
- **Rust & Cross-Language (M5–M7):** Normalized structural `ServiceDesc` IR equivalence (refs inlined, brand/newtype names erased), generated `export-ts` compiling cleanly against frozen frontend examples, TS Client ↔ Rust Axum WS (unit and non-unit Axum state `S`), Rust `TestClient` ↔ Rust Router (`MemoryPair`), Rust Desktop Shells (WebView2 / WKWebView), and Rust Mobile Shells (iOS WKWebView / Android WebView).

---

## 2. Mandatory Security & Failure-Mode Test Matrix

| Category | Required Automated Regression Tests |
| :--- | :--- |
| **Transport Invariance** | Identical RPC, `s2c` stream, `c2s` upload, signal, and reverse call across `MemoryPair`, WS, and native webview transports; strict FIFO across text + binary (no `stream_end` overtaking `0x01` chunks) |
| **Origin & Loopback** | Bun, Node (`httpServer.on('upgrade')`), and Axum WS reject missing/wrong `Origin` pre-upgrade with HTTP `403`; wildcard/empty `allowedOrigins` throws/panics at startup; native hosts verify main-frame + `origin(source) == shell.appOrigin` + `docGeneration` |
| **Deadlock & Backpressure** | 50 MiB `s2c` & `c2s` streams with slow consumer keep **router + stream buffered payload bytes** `<= 512 KiB` on a 256 KiB window; 1-byte chunks, 0-byte chunks, credit overrun, invalid credit grants (`<= 0` or `> MAX_WINDOW`), 256-sub emit bursts, and saturated `2 MiB` outbound queues never deadlock; slow consumer disconnects cleanly via `close` |
| **Tenant & Intra-Tenant ACLs** | Multi-org user (`alice` in `t1` & `t2`) never receives cross-tenant emits; unauthorized peer (`charlie`) & cross-tenant (`bob`) get `FORBIDDEN` on `sub_open`; typed `RpcError` from `authorize` preserved; missing `onSubscribe` / `authorize_subscribe` fails compile/runtime |
| **Revocation Ordering** | Mid-session `revokeSubscriptions` terminates active sub (`sub.closed` resolves with `FORBIDDEN`), blocks concurrent in-flight `onSubscribe`, guarantees zero `sub_event` enqueued after revoke resolves, handles client `sub_close` while pending, and never emits ahead of `sub_ack` |
| **Upload Integrity** | Clean EOF (including at `remainingTxChunks == 0`) commits and returns `sha256`; mid-stream `cancel` (even with hung producer `next()`), transport drop, `maxBytes` overflow (stream-scoped `PAYLOAD_TOO_LARGE`), and server fail-after-credit all trigger `writer.abort()` and NEVER commit; `commit` rejects revoked handle |
| **Auth & Reconnect** | Anonymous pre-login connects cleanly; `session.reauthenticate()` serializes overlapping calls, keeps `session.ready = true` + `state = 'reconnecting'` (`AuthGate` stays mounted), queues new calls, preserves `docId`/`viewId`, refreshes token or `HttpOnly` cookie, and fires `reconnected` after replacement `sub_ack`s; `sessionRevoked` catches throwing listeners, clears auto-resubscribe table, and reconnects as anonymous without trapping `AuthGate` |
| **Reverse Calls & Dialogs** | `beforeClose` (`all`) fails closed on veto, timeout, crashed/disconnected view, or empty view set; `saveRequested`/`backRequested` (`stack`) dispatch LIFO; `DialogResultStore` binds to opener `viewId`, rolls back on open failure, rejects duplicate concurrent waits (`CONFLICT`), retains result across cancelled `awaitViewClosed`, enforces per-opener cap, and resolves atomically on `closeView`/OS close/crash |
| **Iframe Sandboxing** | Blocks `allow-same-origin` without opt-in; tolerates initial `load` when `iframe-hello` arrives early (`readyState !== 'complete'`), permanently detaches on any subsequent `load`; drops inbound `ctrl`/`id=0`; retains `c2s` ID map past `stream_end` until `reply`; server-computed child `endpoint`/`services`; child protocol violation detaches ONLY `cid`; `detachChild` cancels all child ops/subs; parent reconnect re-attaches active iframes |
| **Deep Links & Isolated Media** | Cold-start link buffers until subscriber attaches; throwing callback replays on next attach/ready (never spin-loops); dev & native `MediaRouter` serve `206 Partial Content` + `Content-Range` + `nosniff` + `sandbox` CSP, rejecting tampered HMAC, expired URL, unknown paths (`404`/`403`), and `../` traversal |

---

## 3. Phased Build Roadmap

### M0 — Wire Codec, Golden Vectors & TS Core (`MemoryPair`)
- **Deliverables:** `spec/vectors/` golden JSON/`0x01`/Unicode vectors; `@mrowr/desktop-common-ipc` JSON + `0x01` framing, `defineService` + allowlist Zod 4 walker + `t.*` helpers (`t.int64()` `bigint` codec, `t.json()`, `t.trimmedString()` Unicode `White_Space`, recursive `.strict()`), `createIpc`, `ipc.use`, `createRouter`, `createService`, `serviceMiddleware`, `Principal`, `RpcError`/`isRpcError`, `createMemoryPair`, `createMockRouter`.
- **Exit gate:** Frozen TS `todos` CRUD + errors + `AbortSignal` cancellation + strict recursive validation green over `MemoryPair`; all `spec/vectors/` golden vectors green in `bun test`.

### M1 — Streams, Signals, Reverse Calls, `hostService`, Helpers & React (TS)
- **Deliverables:** Unified stream state machine (configurable chunk-credit `s2c`/`c2s`, separate-terminal `IncomingStream`, `maxBytes`, `fromReadableStream`, `abortable`); `TopicRegistry` (pending set counted in caps, lock-serialized `sub_ack`/`sub_event`/`sub_close`, `Promise<void>` revocation, `MemoryPair` per-connection watermark `flushSignals`); reverse calls (`stack`/`all`), `hostService` (using `t.json()` & `z.enum`), `DialogResultStore`, `Target.*`, reserved bridges (`lifecycle` with auto-acked deep links + `docId`, `capabilities`, `session` with `AuthGate`-safe `reauthenticate()`, `endpoint`); `@mrowr/desktop-common-ipc/react` (`useSyncedResource`, `useCapability`, `useSession`, `useLifecycleState`, `useEndpoint`).
- **Exit gate:** Frozen Bun authoring-guide §1–§4 & §6 in-memory tests (tenant/ACL isolation, abort-on-cancel upload, fail-closed `beforeClose`, dialog result retention, `useSyncedResource` gap-resync & revocation) green in `bun test`.

### M2 — Browser WS Client, Bun/Node WS Server & Dev Media
- **Deliverables:** Built-in browser `WebSocket` transport in `@mrowr/desktop-common-ipc` (lazy connect, `fallbackUrl` vs `url`, boot retry + re-arm, backoff/resubscribe, `sessionRevoked` anonymous reconnect); `@mrowr/desktop-common-ipc-ws` (`bun.ts`, `node.ts` with `httpServer.on('upgrade')` pre-upgrade HTTP `403`, `dev.ts` HMAC `startDevMediaServer` returning `MediaOrigin`).
- **Exit gate:** Real Vite + Bun `todos` + `files` reference app runs end-to-end on `127.0.0.1` (Bun Stage 1), Node WS pre-upgrade `403` & parity test passes, and multi-tenant SaaS auth/cookie/revocation flow (Bun Stage 2) passes with zero transport imports in frontend code.

### M3 — Desktop Native Webview Shell Binding (`@mrowr/desktop-common-ipc-webview`)
- **M3a (Desktop Platform Proof Spike — gates M3b):**
  - Standalone smoke harness proving: (1) **WebView2** `8 × 65,552`-byte `SharedBuffer` ring with strict text+binary FIFO, `origin(get_Source())`, per-document slab reclamation, and `WebResourceRequested` seekable `<video>` (`206` + `Content-Range`); (2) **WKWebView** single ordered `ipc-bin://down` + `seq`-ordered `ipc-bin://up` (Main-Thread `WKURLSchemeTask`, CORS `OPTIONS`, POST body verification / fallback) + `app-media://` seekable `<video>`; (3) packaged `shell.appOrigin` SPA path routing + hybrid outbound WS `Origin`; and (4) **Bun-FFI main-thread event-loop coexistence** (proving AppKit / Win32 GUI message pumps never starve Bun async IPC handlers).
- **M3b (TS Desktop Shell Adapter & Mount):**
  - Preload `Symbol.for('mrowr.ipc.connect')` superseding factory + `docGeneration`-bound `bootFatal`; TS host-side SPI (`ShellTransportAdapter`, `ShellViewTracker`, `MediaRouter`, `mountIpc`).
- **Exit gate:** Same M2 Vite frontend + Bun router (Bun Stage 3) boots inside native Windows & macOS desktop shells with **zero TCP listeners** (socket audit verified), passing pre-`hello` `bootFatal`, `beforeClose`, `saveRequested`, `pickFile`, deep links, and seekable `<video>` media playback.

### M4 — Sandboxed Iframe Attenuation
- **Deliverables:** `ipc.attachIframe(el, opts): () => void` + `mode: 'iframe'` child `MessagePort` bridge (`readyState`-aware initial-`load` handling, `childAttached` server-computed `endpoint`/`services`, strict opcode/`0x01` firewall, `c2s` half-close ID map retention until `reply`, per-child isolation & quotas, post-load navigation revocation, automatic re-attach on parent reconnect).
- **Exit gate:** Full iframe security, child-isolation, and navigation-revocation regression tests green across both browser WS and desktop shell.

### M5 — Rust Wire Codec, Proc Macros & `export-ts`
- **Deliverables:** `desktop-common-ipc` lightweight contract core + `Int64` serde newtype + `strict_option` (`Option<Nullable<T>>`) + `ir` module passing `spec/vectors/`; `desktop-common-ipc-macros` (`#[ipc::dto]` with `rename_all_fields` and `Self::__ipc_default_<field>`, `#[ipc::newtype]`, `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]` with `mode = "all"` `Vec<Output>`, `#[ipc::service]` with RPITIT + `TodosContract::serve` via `__private::BoxedService::__new`); `cli::Exporter` (`--ts <path>`, `--check <path>`).
- **Exit gate:** Golden `spec/vectors/` green in `cargo test`; downstream compile fixtures green for frozen contracts, host-service factories, reverse-call helpers, typed error guards, and testing entry points; `export-ts` output compiles unchanged against frozen frontend examples and matches TS normalized `ServiceDesc` IR.

### M6 — Rust Core Runtime, Axum 0.8 WS Server & Rust Desktop Shell
- **Deliverables:** `desktop-common-ipc` `runtime` feature (non-generic `Router`, `ServiceMiddleware` via `async_trait`, `ReaderStream`-based `RpcStream::from_reader`, separate-terminal `IncomingStream`, lock-serialized `TopicRegistry`, `DialogResultStore`, `RawConnection` with `close` `CancellationToken`, `MemoryPair` + `TestClient` with `IntoByteStream` and per-connection watermark `flush_signals`); `desktop-common-ipc-ws` (Axum 0.8 `ws_route(...).allowed_origins(...) -> MethodRouter<S>` compile-tested with both `()` and custom `S` state + `spawn_dev_media_server` returning `MediaOrigin`); `desktop-common-ipc-webview` desktop mount (`wry` / native WebView2 & WKWebView + `MediaRouter`, zero TCP).
- **Exit gate:** Frozen Rust authoring-guide tests green; M2 Vite frontend swaps Bun server for Rust Axum server with **0 frontend lines changed**; Rust desktop shell passes zero-TCP socket audit.

### M7 — Rust Mobile Shells (iOS WKWebView & Android WebView)
- **M7a (Mobile Platform Proof Spike — gates M7b):** Proves **iOS WKWebView** (`ipc-bin://down` + `seq`-ordered `ipc-bin://up` + `app-media://`) and **Android WebView** (`WebViewCompat.addWebMessageListener` + `JavaScriptReplyProxy` bidirectional `TYPE_ARRAY_BUFFER` round-trip, `WEB_MESSAGE_ARRAY_BUFFER` feature floor / fail-closed boot check, `shouldInterceptRequest` `206` + `Content-Range` media seeking, and packaged `shell.appOrigin` SPA path routing + hybrid WS `Origin`).
- **M7b (Mobile Shell Mount):** Wires mobile `desktop-common-ipc-webview` adapters, `backRequested` (`stack`), `appStateChange` (`active`/`background`/`suspended`), deep links, and isolated `MediaRouter`.
- **Exit gate:** Same M2 Vite frontend + Rust router runs inside native iOS & Android shells with **zero TCP listeners** (socket audit verified), passing streaming, seekable media, `backRequested`, and `appStateChange` tests.
