# Implementation Review Round 2 (`89b8da9`) — Synthesis

Three fresh, unbiased, read-only YAGNI & Buildability reviews ran on `docs/ipc-proposal/implementation/*.md` (`89b8da9`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Do not sign off | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Do not sign off | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Strong Consensus Findings (3/3 and 2/3)

1. **WKWebView dual-channel reordering, Main-Thread rule, and CORS preflight (3/3 — Neon #1, Fable #1, Sol #10):**
   - Text (`WKScriptMessageHandler` / script eval) and binary (`WKURLSchemeHandler`) travel on two unsynchronized WebKit channels, so `stream_end` can overtake `0x01` chunks and commit truncated uploads or truncate downloads.
   - `WKURLSchemeTask` callbacks (`didReceiveResponse`/`didReceiveData`/`didFinish`) and `stopped` checks must run on the Main Thread; `fetch('ipc-bin://up', { headers: { 'X-IPC-Token': ... } })` triggers a CORS `OPTIONS` preflight; minimum WebKit version / POST-body fallback and native document-generation binding for token + `bootFatal` must be specified.
2. **WebView2 `SharedBuffer` ring sizing, FIFO across text/binary, and `get_Source()` origin normalization (3/3 — Neon #2, Fable #2, Sol #9):**
   - Max `0x01` `STREAM_CHUNK` is `8 + 65,536 = 65,544` bytes (overflows a 64 KiB slot by 8 bytes); `0x02` frames up to `1 MiB` cannot fit in 64 KiB or 512 KiB; exhausting the 8 slots needs FIFO queueing across text + binary (never letting text overtake queued binary) and explicit post-copy `$rel` + per-document re-posting/reclamation; `get_Source()` returns a full document URL (must normalize to origin + enforce main-frame provenance).
3. **`0x02` `JSON_WITH_BIN` complexity vs frozen guides (3/3 — Neon #3/#5, Fable #2/YAGNI, Sol #3):**
   - `0x02` lacked checked header/attachment bounds, iframe JSON-slice firewalling, disallowed-placement rules (`topic`/`error`), and a Rust `bytes::Bytes` serde bridge around `strict_option`. Must verify whether frozen guides require DTO-embedded `t.bytes()`/`Bytes` and either defer `0x02` (Fable YAGNI) or specify the full cross-language/iframe/WebView2 contract cleanly.
4. **Portable IR & Zod allowlist cannot express frozen `hostService` (3/3 — Neon #4, Fable #7, Sol #12):**
   - Missing opaque JSON (`{ kind: 'json' }` / `t.json()`) for `closeView({ result })` / `awaitViewClosed().result`, missing string enum (`{ kind: 'enum' }`) for `target: 'dialog'` / `closedBy`, missing literal node (`{ kind: 'literal' }`), and undefined `VariantDesc` / service-level IR; reconcile strict-object rule across IR, TS walker, and Rust; reject recursive DTOs explicitly.
5. **TS `t.int64()` `z.input` mismatch, Rust `Int64` newtype, and string/trim parity (3/3 — Neon #6/#12, Fable Should-fix/YAGNI, Sol #12/#13):**
   - `t.int64()` must expose `z.input = bigint` and `z.output = bigint`, transcoding decimal strings in the wire codec; Rust `Int64` should be a serde newtype so `Vec<Int64>` / `Option<Int64>` work automatically; align Unicode `trim` whitespace set (Unicode `White_Space`, excluding `\uFEFF` in TS) and reject lone UTF-16 surrogates on all TS strings.
6. **Iframe initial-`load` revocation bug, child firewall isolation, server-computed child `endpoint`/`services`, and reconnect policy (3/3 — Neon #3/#9, Fable #4/#5/#6, Sol #7/#8):**
   - Child `iframe-hello` frequently arrives before initial `load`, causing premature permanent revocation; track `document.readyState` / initial load explicitly.
   - Do not release `c2s` ID mapping on half-close `stream_end`; enforce child op firewall (including any `0x02` if retained); tag child ops/subs with `cid` for full server teardown on `detachChild`; child protocol violations detach only `cid` (never killing parent) with per-child admission quotas; `childAttached` / `sessionState` carry server-computed child `endpoint` and attenuated `services`; commit to one reconnect policy (re-issuing `attachChild` on parent reconnect) and `targetOrigin = '*'` for opaque sandbox.
7. **Byte-budgeted outbound queue, Rust `RawConnection` active disconnect, and `TopicRegistry` emit-vs-revoke race (3/3 — Fable #8/#9, Sol #1/#5, Neon #3):**
   - A 128-message `try_send` queue clashes with `128 calls + 16×4 chunks + 256 subs` while allowing `128 MiB` at 1 MiB/frame; bound by bytes with non-blocking reader enqueue and stall-timeout awaiting for pumps/replies/credit; give Rust `RawConnection` an active close/abort hook; perform `sub_ack`/`sub_event`/`sub_close` enqueues under `TopicState` lock (disconnecting overflowed peers after unlock) so zero events leak past `revoke_subscriptions`; count `PendingSub` against caps and preserve typed auth errors.
8. **Single stream state machine, sender credit clamping, `c2s` rejection wake, `RpcStream::from_reader` fix, and `IntoByteStream` semantics (3/3 — Neon #8, Fable Should-fix, Sol #2/#14):**
   - Unify stream acceptance, credit, terminal precedence, retired-ID high-water mark, and stream-scoped (`maxBytes`) vs connection-fatal errors; validate/clamp `chunks >= 1` and `MAX_WINDOW = 16` on sender; allow configurable credit window up to `MAX_WINDOW`; client pre-checks outbound frame size; wake `c2s` on `reply(ok=false)` / `AbortSignal`; fix Rust `from_reader` temporary-borrow trap; document close-means-EOF for bare `mpsc::Receiver<Bytes>`.
9. **Reauth/`AuthGate` state, `sessionRevoked` cleanup, stable `docId`, native `connect()` superseding, and `DialogResultStore` lifecycle (3/3 — Neon #7, Fable #3/Should-fix, Sol #4/#6):**
   - Keep `session.ready = true` and `lifecycle.state = 'reconnecting'` during `reauthenticate()`, queue calls cleanly, suppress close backoff timer; clear auto-resubscribe table before anonymous reconnect on `sessionRevoked`; send per-document `docId` in `hello` to preserve `viewId` across WS reconnects; define latest-`connect()`-supersedes-prior on single-channel native webviews; bind `DialogResultStore` slots to opener `viewId` with single atomic terminal transition.
10. **Rust macro/crate polish & `flushSignals` per-connection watermark (3/3 — Neon #11, Fable Nits/Should-fix, Sol #13/#15/#16):**
    - Unify `BoxedService::__new` across docs, keep `tokio` out of lightweight contract crates, scope `#[ipc(default = ...)]` to `Self::__ipc_default_<field>`, document `strict_option` + `Nullable`, recursive `IpcValidate`, `mode = "all"` (`Vec<Output>`), runtime `assert!` (not compile-time) for Axum allowlist, and replace global in-flight counter in `flushSignals` with per-connection accepted-frame watermark.
11. **Roadmap sequencing, Android/platform spike gaps, and complete Frozen-Guide Errata (3/3 — Neon #10/#12, Fable #10/#11, Sol #11/#16/#17):**
    - Move Mobile Shells after Rust M6 (frozen guides state mobile is Rust-only); align M0/desktop/mobile spike gates (including Android `WebMessageCompat` `ArrayBuffer` + Bun-FFI main-thread coexistence + TS host SPI + media resolver/`Content-Range`); move M1 fixtures to milestones that provide their dependencies; record all frozen-guide errata cleanly (`mountNodeWsServer`, shared `MediaOrigin` handle for Bun & Rust, v0.1 `Broker` deferral, `export-ts --check <path>`).
