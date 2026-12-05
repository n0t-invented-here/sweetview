# Sign-Off Reviews v2 (`f5c4ea9`) — Synthesis & Final Fixes

Three fresh, unbiased, read-only sign-off reviews were run on the composable per-service contract + zero-frontend-WS guides (`f5c4ea9`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | **Sign off after tiny fixes** | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | **Sign off after tiny fixes** | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off (5 small concrete fixes) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

All three reviewers confirmed that the refactor cleanly eliminated monolithic `AppContract` coupling across TypeScript and Rust, removed transport/WebSocket imports from frontend code, and preserved zero local TCP in desktop/mobile shells alongside all security invariants.

---

## Tiny Fixes Applied (Zero Bloat)

1. **Cargo exporter bin name & `anyhow` dep (3/3):** Rename `src/bin/export_ts.rs` → `src/bin/export-ts.rs` (matching `--bin export-ts`) and return `Result<(), Box<dyn std::error::Error>>` so contract crates don't need `anyhow`.
2. **Rust `Router::register` orphan-rule soundness (Fable #1 — real Rust compiler bug):** Register via `TodosClient::serve(TodosImpl::new(...))` returning `BoxedService` so one unified `.register(...)` method handles static services, `host_service`, and dynamic plugins cleanly without violating Rust's orphan rule.
3. **Live tenant-scoped ACL subscription revocation example (2/3 — Sol & Fable):** Add a one-liner in both Bun and Rust Stage 2 showing `router.revokeSubscriptions(...)` / `router.revoke_subscriptions(...)` when a user loses access to a list mid-session.
4. **Iframe navigation revocation — fail closed instead of silently re-granting (2/3 — Sol & Fable):** Clarify in `README.md` and `frontend-authoring.md` that `ipc.attachIframe` revokes the `MessagePort` grant permanently on any navigation/redirect (never silently re-granting an unverified opaque-origin document); a fresh grant requires explicit host re-verification/remount.
5. **Acknowledge rejected deep links (2/3 — Neon & Fable):** Move `lifecycle.ackDeepLink({ deliveryId })` outside the `if (ALLOWED_ROUTES.some(...))` branch so rejected links are logged and acked instead of wedging the queue.
6. **Upload parity (2/3 — Sol & Neon):** Check `Number.isSafeInteger(bytesWritten)` before commit in Bun, and let Rust `writer.write_chunk` / `writer.commit` propagate `RpcResult` (`?`) so `CANCELLED` is preserved instead of mapped to `INTERNAL`.
7. **Picker empty-handles guard (2/3 — Sol & Neon):** Guard `if (!picked.cancelled && picked.handles[0])` in `OpenFileButton`.
8. **Small clarity/soundness polish:** Replace `ctx.auth.tenantId!` / `userId!` in Bun `todos.ts` with `ctx.auth.require()` (Fable #4); state the shared fail-closed `Target::window` / `NO_HANDLER` rule in Rust (Sol #3); move `yield` outside `tokio::select!` in Rust `read_stream` (Fable nit); use service-scoped `isRpcError(err, todosService)` in `frontend-authoring.md` (Fable nit); replace `!isReady` with "before `lifecycle.ready()` completes" and remove the unused `ResourceHandle` import (Neon & Fable).
