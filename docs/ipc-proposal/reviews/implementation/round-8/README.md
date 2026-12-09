# Implementation Review Round 8 (`0a3a790`) — Synthesis

Three fresh, unbiased, read-only YAGNI & Buildability reviews ran on `docs/ipc-proposal/implementation/*.md` (`0a3a790`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Do not sign off | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Do not sign off | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Converging Root-Cause Fixes for Round 9

1. **Delete 30 s zero-ack stall close & 5 s periodic ack on in-process/iframe legs + realistic WS liveness + WKWebView `/_ipc_bin/ack` (3/3 — Fable #2, Sol #1):**
   - Remove zero-ack stall close and `5 s` periodic ack on `MessagePort`, WebView2 text, WKWebView downlink, and Android (keeping byte-credit windows as pure backpressure so backgrounded mobile WebViews and DevTools-paused tabs are NEVER killed!).
   - Give WKWebView downlink acks an independent `POST /_ipc_bin/ack` endpoint (decoupling downlink credits from blocked uplink batches).
   - Define WS liveness honestly using observable adapter events (RFC 6455 `Ping`/`Pong` on Bun/Node/Axum + Bun `backpressureLimit = 2 MiB`; browser `75 s` idle `heartbeat` watchdog + `60 s` zero-`bufferedAmount`-decrease check).
2. **Iframe `portEpoch` `resumed` barrier, `SERVER_CHILD_TIER2_LIMIT` math, parent-observed navigation & `port_ctrl` table (3/3 — Neon #1/#2, Sol #2/#3 + Major #1, Fable Nit #8):**
   - Raise `SERVER_CHILD_TIER2_LIMIT = 1.25 MiB` (above `1 MiB + 256`) and `SERVER_ALL_CHILDREN_TIER2_LIMIT = 1.5 MiB` (leaving `512 KiB` parent reserve); charge server `detachChild` to parent Tier-2 budget.
   - Add monotonic `portEpoch` `resumed` barrier on `MessagePort` reconnect (`parentDisconnected` sets `awaitingResumeEpoch`, discards pre-resume user frames while crediting `consumedBytes`, resumes strictly on `{ t: 'port_ctrl', op: 'resumed', epoch }`!).
   - Revoke `cid` on parent-observed post-load navigation (2nd `'load'` event, plus `pagehide` fast path & React remount), document `MessagePort` browser queue scope & allowed sandbox tokens honestly, and add a crisp `port_ctrl` schema table.
3. **M0 `deriveServiceDesc`, M5 IR check, split codec vectors & Zod definition-time defaults (3/3 — Fable #1 + Nit #10, Sol #7 + M0/M5):**
   - Deliver TS `deriveServiceDesc(service)` and lazy `MemoryPair` handshaking in M0; move `export-ts` compile & IR-diff checks into M5; split `spec/vectors/codec/` into `wire/` (shared), `ts-contracts/` (M0), and `rust-macros/` (M5).
   - Evaluate & freeze Zod defaults once at `defineService` time (matching Zod 4's actual accessor API!).
4. **Rust `-0.0 -> +0.0`, O(n) depth pre-scanner, `ErasedService::prepare_subscribe`, `IpcClientCallDef::Reply` & Rust guide surface (3/3 — Neon #3 + Major #2, Sol #8 + Major #3/#4 + M5/M6a, Fable Nits #2/#3):**
   - Canonicalize `-0.0 -> +0.0` in Rust `IpcValidate::validate_and_normalize` (including inside `serde_json::Value`).
   - Run an O(n) iterative JSON-nesting depth pre-scanner (`<= 64`) before `JSON.parse` / `serde_json::from_str` in both runtimes.
   - Add `ErasedService::prepare_subscribe` (decoding, validating & canonicalizing typed topic once before `PendingSub` admission) and `ErasedService::call -> RpcResult<Option<serde_json::Value>>` (distinguishing unit omission from `null`).
   - Move `type Reply` onto `IpcClientCallDef`, document `ClientCallResult`, `RpcError::code()`, `Int53::try_from`, `#[derive(Debug)]` on test `Subscription`, cycle-safe `contains_json`, `Router::attach_connection` public seam, and `MemoryPair::with_auth_factory`.
5. **Reconnect `sub_close` on timeout, clean `session.on.revoked` policy (drop `expectedSignOut`), `Opening` cancel, post-unlock wake/cancel & `fromReadableStream` direct cancel (3/3 — Sol #4/#5/#6 + M1–M2, Fable YAGNI #3 + Nits #1/#4/#5/#6/#7, Neon Nits #1–#3):**
   - Reconnect `10 s` sub timeout sends `sub_close` (same retirement path as `unsubscribe()`, releasing iframe mapping too).
   - Delete `expectedSignOut` heuristic: `session.on.revoked` fires strictly on server `sessionRevoked` or involuntary reconnect dropping to anonymous (never ambiguously on explicit `reauthenticate()`!). Extend `reauthGate` to hold new subscriptions too and fence old disconnect during `authProvider()`.
   - Retire `c2s` `Opening` immediately on cancel/disconnect (fencing late spawn + execution guard); release locks before calling `waker.wake()` / `token.cancel()`; implement `fromReadableStream` as an explicit `AsyncIterator` calling `reader.cancel()` directly before `releaseLock()`.
   - `await` async `on.deepLink` callbacks with `(connGen, seq)` fence; fix client absent-service `NOT_FOUND` vs `VERSION_MISMATCH`; unify oversized `emit` returning error; client queues calls above 128; flush queued calls in parallel with re-subs on continuous reconnect; clarify `'superseded'` is a close reason (`lifecycle.state = 'closed'`); document TS `router.callClient` `{}`/`undefined` unit input & unit domain-error syntax.
6. **WebView2 `docSecret`, Android nav & Kotlin shim, `MediaRouter` intermediate symlinks + 4 MiB FFI clamp + lease cap, & milestone/harness clarity (3/3 — Neon Major #1, Sol #9/#10 + M3–M7, Fable Major #1–#4):**
   - WebView2 delivers random 128-bit `docSecret` in main-frame `PostSharedBufferToScript` required on `$open` BEFORE tearing down `connGen - 1` / resetting rings.
   - Add `android-shim/` (Kotlin/Java AAR) to topology & M7b, host-observed nav invalidation (`doUpdateVisitedHistory` / `onPageFinished`) in M7a spike, and explicit `Access-Control-Allow-Origin: <shell.appOrigin>` on signed `application/pdf` for Android JS PDF viewer.
   - TS `MediaRouter` resolves `await fs.realpath(candidatePath)` before opening (catching all static intermediate symlinks!), caps active leases at `MAX_ACTIVE_MEDIA_LEASES = 64` (releasing immediately on scheme-task stop / stream close), and clamps native `206` range responses to `4 MiB` across Bun FFI.
   - Document `STREAM_WINDOW = 4` WAN throughput note (~2.5 MB/s @ 100 ms RTT), size `tests/shell-harness-*/native/` test shell fixtures, assign missing M3a OS bridge work to M6b for *either* OS (and explicit Bun-FFI both-OS no-go disposition), and update `backend-authoring-rust.md:260` "zero-copy" phrasing to "bounded-memory".
