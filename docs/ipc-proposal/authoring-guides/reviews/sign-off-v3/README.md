# YAGNI Final Sign-Off Reviews (`d7f390a`) — Synthesis & YAGNI Trims

Three fresh, read-only YAGNI & DX-first sign-off reviews were run on `d7f390a`:

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | **Sign off after tiny fixes** | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | **Sign off after tiny fixes** | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off (7 concrete DX/safety/Cargo items) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

Asking explicitly for YAGNI & DX critique surfaced both real compiler/consistency bugs AND high-value YAGNI cuts that make the guides **shorter, cleaner, and harder to misuse**.

---

## YAGNI Trims Applied (Net Shorter & Cleaner)

1. **Auto-ack deep links (Fable B1 + Sol #5):** Drop manual `deliveryId` and `lifecycle.ackDeepLink(...)` from the public surface — cold-start links buffer until the first subscriber attaches and auto-ack once the callback completes cleanly (replaying if the callback throws/rejects).
2. **Single-replica SaaS default (Sol #7):** Make Stage 2 single-replica out of the box and show optional Redis multi-replica broker as a 1-line comment.
3. **Slick Rust streams (Sol #7 + Fable B4):** Replace the 17-line manual `BytesMut`/`select!`/`yield` download loop with `RpcStream::from_reader(reader, ctx)`, and move SHA-256 hashing into the staged writer so `write_stream` foregrounds stream → EOF → authorized commit → abort.
4. **Drop unnecessary ceremony & speculative surface (Fable A7, B2, B3, B8, B9, B10, B11):**
   - Opaque iframe sandbox (`sandbox="allow-scripts"`) is now the default for `ipc.attachIframe` (drop mandatory `allowOpaqueOrigin: true` and unexplained `frameLabel`).
   - Drop `duplex` streams from v1, `lifecycle.reportError`, unused `Target.active`/`tab`/`frame`, string overload on `capabilities.has`, duplicate `contentType` on `writeStream`, `ctx.testPrincipal` leak on production auth context, and speculative Python/C++/NATS asides.
   - Provide consistent React hooks (`useSession`, `useLifecycleState`, `useCapability`, `useEndpoint`) instead of mixing `useCapability` with raw `useSyncExternalStore`.
   - Omitted optional handlers imply unavailable: `canAccess` / `is_capability_enabled` express capability policy only (fixing the auth-vs-capability bug in Neon #1) and Rust uses a typed `FilesOp` enum instead of stringly `op: &str` (Neon #3 + Fable B6).
   - Use neutral `TodosContract::serve(...)` / `Exporter::new().service::<TodosContract>()` in Rust instead of `TodosClient::serve(...)` (Fable B5).

## Concrete Bug Fixes Applied

1. **`beforeunload` rule vs. snippet (3/3):** Reword rule to *"DO NOT call `e.preventDefault()` in `beforeunload` when `capabilities.has(hostService, 'beforeClose')` is `true`."*
2. **Iframe remount on URL change & verified initial load (Sol #1 + Fable A3):** Add `key={resolved.href}` on `<iframe>` and state that `attachIframe` verifies the initial loaded document before granting a `MessagePort` and revokes permanently on any navigation/redirect.
3. **Rust `AppDeps` + Cargo `src/bin/` + `#[serde(tag = "kind")]` + mobile back hook (Sol #6, Fable A1, A8, Neon #3):** Show the 10-line `AppDeps` struct using `Arc<dyn ...>`, move dev/prod entrypoints to `src/bin/dev.rs` & `src/bin/prod.rs`, drop duplicate `rename_all`, split contract vs. core Cargo deps, and wire `BackRequestedCall` in Stage 3.
4. **TS/Rust parity & strict TS hygiene (Fable A2, A5, A6, C; Neon #4; Sol #2, #3, #4):** Integer `version: 1` in TS matching Rust, `type ReactNode` import, strict-TS `parentOrigins`, `AuthGate` handling post-ready `closed`, `t.trimmedString` for scalar-consistent validation, starting dev `:3001` media listener, atomic `(tenant, user)` check on upload `commit`, non-empty tracked top-level view set on `Target.window`, logging Rust revocation errors + synchronous revocation guarantee, and removing `await` from bare JSX body.
