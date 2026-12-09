# YAGNI Final Sign-Off Reviews (`811e16b`) — Synthesis & Final Polish

Three fresh, read-only YAGNI & DX-first sign-off reviews were run on `811e16b`:

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | **Sign off after tiny fixes** | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | **Sign off after tiny fixes** | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off (7 concrete items) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Final Consensus Fixes & YAGNI Trims Applied

1. **Rust `write_stream` validates `Int53` BEFORE `writer.commit(...)` (3/3):** Track and check `Int53` bounds during the chunk loop prior to commit, add explicit EOF-only invariant comment, and note `&mut self` receiver on `commit`.
2. **Rust manifests & `AppDeps` YAGNI cleanup (2/3 — Sol & Fable):** Separate the 3 Cargo manifest blocks cleanly; add `[dev-dependencies] tokio = { version = "1", features = ["rt", "macros"] }` and `async-trait` note to `app-core`; add `tracing = "0.1"` to `app-server`; replace `AppDeps` ceremony with a clean `router_builder(...)` returning `RouterBuilder` so stages only wire what they use.
3. **Shell owns view lifecycle & deep-link forwarding by default (Fable YAGNI #1):** `shell.mountIpc(router)` / `shell.mount_ipc(router)` wires ready, boot-fatal, and deep-link delivery automatically — eliminating `onViewReady`, `onViewBootFatal`, `DevLifecycleHooks`, `SaasLifecycleHooks`, `ShellLifecycleHooks`, and manual `onDeepLink` pass-through boilerplate.
4. **Cut speculative Redis broker ceremony & simplify auth/Rust ergonomics (Fable YAGNI #2–#7):** Drop `broker` / `-redis` package rows to a single scale footnote; make `session.reauthenticate()` zero-arg (re-runs `authProvider` / cookies); add paired `ctx.auth().require()?` in Rust; let `#[ipc::optional]` generate default `CAPABILITY_UNAVAILABLE` body; drop unused `Subscription.onError` and show `useEndpoint` in one line.
5. **Exact small correctness & copy-paste fixes (consensus + single-line wins):**
   - Bun `onSubscribe`: check both `tenantId` & `userId` on `listAdded`, `await repo.canAccessList(...)` on `listChanged`, and await/log revocation errors; fix Rust `ServiceMiddleware` comment typo.
   - ACL revocation ordering: clarify "before resolving on this replica" and show calling `revokeSubscriptions` immediately after the ACL commit inside the mutation handler (not only in an async listener).
   - Dialog `awaitViewClosed` retention guarantee (host retains terminal result for opener until awaited), `VideoPlayer` clearing stale URL on `handle` change, standalone UI package accepting `ipc: IpcClient` instead of `@/ipc`, `backRequested` inside `useEffect` + ref, `useSyncedResource` `Event extends { rev: number }` note, `todos` import in §9 Errors, `{ auth }` in frontend `createMemoryPair` test, `src/index.ts` Rust TS export path, uniform Rust test-client cancellation (`write_stream(...).with_cancel(&cancel)`), and iframe mount-token verification note.
