# Implementation Review Round 11 (`c1a0154`) — Synthesis

Three fresh, unbiased, read-only YAGNI & Buildability reviews ran on `docs/ipc-proposal/implementation/*.md` (`c1a0154`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Do not sign off (4 blockers) | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Do not sign off (1 blocker) | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off (9 blockers) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Summary of Remaining Blockers at Round 11

1. **`ctx.afterReply` / `Ctx::on_after_reply` lacks a `Transport` / `RawConnection` delivery seam (3/3 — Fable B1, Neon B1, Sol B1):** Neither TS `Transport.send(): boolean` nor Rust `RawConnection.tx: mpsc::Sender<WireMessage>` signals per-frame OS delivery completion, and cancelling `deps.closeView` after recording the result in `DialogResultStore` can leave the dialog open while the opener sees it closed.
2. **Rust `Cargo` features cannot build as listed (3/3 — Sol B6, Fable M2):** `tokio-util` has no `sync` feature (`CancellationToken` is unconditional or gated under `rt`, not `sync`), and `desktop-common-ipc-webview` requires `tokio/rt-multi-thread` for its background multi-threaded runtime.
3. **Iframe `load` ping/pong, `iframe-hello` retry race, and unbounded downlink replies (3/3 — Neon B4, Sol B2 & B3, Fable Y1):** Keeping the parent `message` listener active to detach on a second `iframe-hello` causes an honest retry to detach its own freshly adopted port (and contradicts the guides' immediate init-listener removal); `ping`/`pong` on `load` cannot prove document identity if a port was transferred; and charging only `sub_event`s to `CHILD_DOWNLINK_LIMIT` allows completed RPC replies to accumulate unboundedly when a child withholds `ack`s.
4. **Push-only `WKURLSchemeTask` cannot satisfy the M3a/M7a stalled-consumer pull-backpressure probe (2/3 — Neon B3, Sol MG9):** `WKURLSchemeTask` has no pull/drain callback for unranged `> 4 MiB` `200 OK` responses when a consumer stalls without cancelling.
5. **Missing Rust `Router` shell control hooks (`set_control_hooks`, `send_deep_link`, `send_app_state`) (Neon B2):** Needed across crate boundaries by `desktop-common-ipc-webview` in M6b/M7b.
6. **Axum `select!` I/O liveness, detached-task / global orphan cap isolation, reverse-call unit `all` contradiction, Bun guide fixture compile bug, and milestone partitioning (Sol B4, B5, B7, B8, B9; Fable M1, M3, M4, M5):**
   - Blocking socket write / full `rx` channel inside Axum's `select!` stops polling Ping/Pong and `close.cancelled()`.
   - Global `MAX_ORPHANED_TASKS = 1024` allows cross-tenant DoS via disconnect loops; cancelling 128 active calls immediately exceeds `MAX_DETACHED_PER_CONN = 32`.
   - Reverse-call `mode: 'all'` with `unit` output contradicts the omit-`o` vs non-empty-array rules (should be rejected at `defineService`/macro time).
   - `authoring-guides/backend-authoring-bun.md:475` reads `ev.item.text` without narrowing `ev.kind === 'added'` on `ListChangeEvent`.
   - `spec/vectors/codec/wire/` includes runtime/stateful tests (`Authenticating` second `hello`, retired IDs, emits) in M0/M5; M3a Branch A/B does not partition disjoint single-probe passes; M7b exit gate requires Android-only checks even when shipping iOS alone; and native shell exit gates need an in-page harness callback rather than Playwright/CDP TCP debugging.
