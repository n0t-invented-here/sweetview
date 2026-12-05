# YAGNI Final Sign-Off Reviews (`1fc4406`) — Synthesis & Final 5-Item Polish

Three fresh, read-only YAGNI & DX-first sign-off reviews were run on `1fc4406`:

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | **Sign off** | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | **Sign off after tiny fixes** (no blockers) | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

Gemini 4 Neon gave unconditional **Sign off**, and Claude Fable 5.2 cleared every invariant and Rust ownership check with 5 tiny documentation fixes (no blockers). Applying those 5 tiny fixes + small copy-paste/parity wins below before recording final verification on HEAD:

1. **`Subscription` termination channel (`closed: Promise<RpcError | undefined>`)** + pre-handled `ready` rejection note (Fable #1).
2. **Rust desktop file picker adapter** `Some(Arc::new(NativeFilePicker::new(shell.dialogs())))` + workspace crate deps in `app-core` / `app-server` manifests + `testing` explicit imports + reserved hook note for `authorize_subscribe` / `is_capability_enabled` (Fable #2, nits + Sol #7).
3. **Fail-closed close confirmation escape hatch** ("on deny, the shell shows a native 'Close anyway?' prompt listing `reasons`") + consistent menu Save error handling (Fable #3, nit).
4. **Concrete `ctx.revokeSubscriptions` / `ctx.revoke_subscriptions` call shapes** (Fable #4).
5. **Media-server attribution** in Stage 1 (`startDevMediaServer` / `spawn_dev_media_server` imported from `@mrowr/desktop-common-ipc-ws/dev` / `desktop_common_ipc_ws::dev`) and shell custom-protocol media handler note in Stage 3 (Fable #5 + Sol #5).
6. **Tiny copy-paste & wording fixes:** `VideoPlayer` `{ handle, url }` match (Sol #6), `my-app:///workspace/42/doc/9#section-3` / `normalizeDeepLink` note (Sol #4), `useSyncedResource` exposes `refresh()` (Sol #3), post-load navigation wording on opaque iframes (Sol #1 + Fable nit), Bun pre-write `isSafeInteger` check matching Rust (Neon optional #1), split merged code fences, destructure `ctx.auth` in `onSubscribe.listChanged`, and note `serviceMiddleware` runs across calls, streams, and subscriptions (Fable nits).
