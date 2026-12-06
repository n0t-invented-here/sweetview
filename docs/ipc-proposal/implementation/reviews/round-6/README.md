# Implementation Review Round 6 (`c5d0633`) — Synthesis

Three fresh, unbiased, read-only YAGNI & Buildability reviews ran on `docs/ipc-proposal/implementation/*.md` (`c5d0633`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Do not sign off | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Do not sign off | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Converging Root-Cause Fixes & YAGNI Simplifications for Round 7

1. **Delete Tier-2 iframe queue & ceilings — replace with per-child pending queue + normal 2-tier writer (3/3 — Fable #3 + YAGNI, Sol #2, Neon #3):**
   - Each attached child `cid` buffers inbound `port1` frames in a per-child queue bounded at `CHILD_INGRESS_LIMIT = 2 MiB` (`ADAPTER_WINDOW [1 MiB] + MAX_FRAME_BYTES [1 MiB]` in raw bytes) and forwards them asynchronously via the parent's **normal 2-tier writer** (`DATA_HIGH_WATER = 2 MiB` + full `2 MiB` control headroom up to `CTRL_HARD_LIMIT = 4 MiB`!).
   - Credit `port1` `consumedBytes` whenever a child frame leaves `child.pending` (forwarded, retired-ID dropped, or dropped on `parentDisconnected`), eliminating the `inFlightBytes` leak!
   - Add per-child S→C downlink cap `CHILD_DOWNLINK_LIMIT = 2 MiB` on `port1` (detaching only `cid` on overflow without blocking parent reader).
   - Child creates `MessageChannel` and transfers `port1` in `iframe-hello` using explicit `parentOrigins` (zero `targetOrigin = '*'` transfer!), validates complete child envelope on `port1` before rewriting, queues `attachChild` until parent reaches `'open'`, and keeps `mode: 'iframe'` `nextId` strictly monotonic across `parentReconnected`.
2. **Fix `c2s` `terminal` contradiction, TS `iterator.return()` lazy eval & `s2c` sticky `CleanEof` (3/3 — Fable #1, Sol #6, Neon Nit #1):**
   - `0x01` / `stream_end` arriving when `terminal == Some(Ok(()))` (or duplicate `stream_end` in `Opening` when `eofPending == true`) is a **protocol error**; when `terminal == Some(Err(_))` (e.g., server `maxBytes` `PAYLOAD_TOO_LARGE`), **silently discard** trailing in-flight frames!
   - Fix TS cleanup to `Promise.resolve().then(() => iterator.return?.()).catch(() => {})` (catches synchronous throws!).
   - Clarify `Committing` post-`5 s` grace uncertainty, `s2c` sticky `CleanEof` on subsequent disconnect, and TS async-generator first-pull error framing (`stream_end{e}` vs `reply(ok=false)`).
3. **100% Rust authoring-guide compile alignment + `host` Cargo feature (3/3 — Neon #1, Fable #2 + YAGNI, Sol Guide #1):**
   - Match exact Rust guide APIs: `SubscriptionFilter::topic::<S>(tenant_id, user_id, &topic)`, `SessionFilter::user(user_id)`, `desktop-common-ipc-ws` `features = ["axum"]` (`default = ["axum"]`), concise `Ctx` + `ErrorCode` (`Domain(Cow<'static, str>)`) + `EmptyTopic` (`{}` serde) API block, `target`-first `router.emitTo` / `router.emit_to`, macro-generated `stack` `{ handled: bool }` check (no unimplementable sealed trait!), M5 client dispatch handle stub, complete `IncomingState` fields, and `desktop-common-ipc` `host` Cargo feature gating `cap-std`/`hmac`/`sha2`/`tokio/fs`.
4. **Explicit per-OS native attach seam + native fixes + non-secure-context `crypto.getRandomValues()` (3/3 — Fable #4 + Major #1/#4 + YAGNI, Neon #4 + Major #4/#5, Sol Native #1–#3):**
   - Define explicit composable per-OS attach hooks (`WebView2IpcBridge::attach`, `WkWebViewIpcBridge::configure` + `try_handle_scheme_task(task) -> bool`, `AndroidIpcBridge::attach` + delegate hooks) showing exact shell vs library ownership, and note building the OS adapter once as a C-ABI library usable by both Bun FFI and Rust!
   - Always use **`crypto.getRandomValues()`** (never `[SecureContext]`-only `crypto.randomUUID()`) across browser/iframe/preload; note WKWebView `app://localhost` `isSecureContext === false` (`crypto.subtle` not expected) and Android PDF viewer note.
   - **WebView2:** one-shot `$init` per `docGen`, check `(docGen, connGen)` on every envelope, drop redundant `docToken` on envelopes.
   - **WKWebView:** apply `X-IPC-Ack` immediately on Main Thread before awaiting `raw_conn.rx`; give `app-media://` seek and fallback binary transfer explicit spike criteria.
   - **Android:** drop `onPageStarted` teardown (keep `shouldOverrideUrlLoading`, `docNonce`/`seenDocNonces` + `JavaScriptReplyProxy` identity, `pagehide` `$close`, `onRenderProcessGone`).
5. **Writer stall timer, queued-call identity fencing, simplified global `revokeSeq`, & cleaner `TopicRegistry` (3/3 — Sol #1/#4/#5/#7, Neon Major #1, Fable Major #2 + YAGNI):**
   - Arm `30 s` byte-progress stall timer whenever `adapterBackpressured || queuedBytes > 0` (adapter owns write-progress deadline in Rust).
   - Fail queued calls/streams with `UNAUTHENTICATED` on identity change; install private `reauthenticate()` admission gate before `authProvider()` (checking transport recreatability before closing single-shot transports, and suppressing `on.revoked` on voluntary sign-out); sync `meta.closed` flag in `WeakMap` for `useSyncedResource`.
   - Simplify `revokeSeq` fence: drop `recentRevocations` ring, check global `revokeSeq` + insert `ConnectionRecord` in **one atomic critical section** (1 retry, fail closed if changed again).
   - Drop opportunistic `try_canonicalize_topic`: admit revocable `PendingSub` after validation right before `onSubscribe`/`authorize_subscribe`, settle & retire immediately inside `revokeSubscriptions` (making hung authorizer return a no-op), collect TS abort callbacks until all mutations finish, and document full lock hierarchy (`RouterState -> TopicState -> active_ops -> IncomingState -> outbound` with lock-free `AtomicBool` check inside outbound!).
6. **JSON parity, `MediaRouter`, deep links & milestone polish (3/3 — Neon #2 + Major #6 + Nits, Sol #8 + Native #4 + Guide #2/#3 + Nits, Fable YAGNI + Nits):**
   - `t.json()` / `serde_json::Value` accepts all finite JSON numbers (rejecting only `NaN`/`Infinity` and `__proto__`), root envelope = depth `1`, raw incoming wire string scan for lone surrogates in TS before `JSON.parse`, integral-float normalization scoped to integer/`Int53`/`TopicKey` decode (never mutating `f64` `-0.0`), pre-check `MAX_FRAME_BYTES` & depth `64` on all outbound frames, forbid `()` fields in `#[ipc::dto]`, enforce Zod container check allowlist + `WeakMap` metadata.
   - Drop `HostFs` SPI (use `node:fs/promises` directly in `/host`), add `MAX_FILE_GRANTS = 64` LRU cap, positioned reads (`pread`) on picked-file descriptors, generation-bound HMAC signatures, loopback bind assertion on dev media servers, single `signUrl` signature.
   - Drop client deep-link local retry timers (keep unacked for reconnect replay, matching `frontend-authoring.md:235`, host drops after `3` reconnect replays); reserve reverse-call `NO_HANDLER` strictly for dispatcher; add `MemoryPair::with_auth` in Rust + `TestClient`-level `flush_signals()`; tighten M0–M7 milestone ownership and update `frontend-authoring.md:501` anti-pattern.
