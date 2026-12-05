# Sign-Off Reviews (`476d162`) — Synthesis & Final Fixes

Three fresh, unbiased, read-only sign-off reviews were run on the streamlined YAGNI DX-first guides (`476d162`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | **Sign off after tiny fixes** | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | **Sign off after tiny fixes** | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off (5 localized fixes + copy fixes) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

Two of three reviewers signed off pending tiny snippet/clarity fixes, and every reviewer confirmed that streamlining kept all non-negotiable architectural and safety invariants intact (zero local TCP in desktop/mobile, strict transport invariance, iframe sandboxing, `127.0.0.1` + default-deny origins, atomic `(tenant, user)` ACLs, fail-closed `beforeClose`, EOF-only upload commits, isolated media origins, Bun-first / Rust parity).

---

## Consensus Tiny Fixes Applied (Zero Bloat Re-Introduced)

1. **`OpenFileButton` import & reactive usage (3/3):** Add `ipc` to `import { capabilities, files, ipc } from '@/ipc'` and use the boolean returned by `useCapability(ipc, 'files', 'pickFile')` in the button JSX.
2. **Tenant scoping of `ctx.emit` / `ctx.emitTo(Target.user(...))` & live ACL revocation (3/3):** Clarify in `README.md` that `ctx.emit` / `ctx.emitTo` always intersect with `ctx.auth.tenantId` (multi-org users never receive cross-org events) and note `router.revokeSubscriptions(...)` for mid-session entity ACL revocation.
3. **Hybrid mode hosted `allowedOrigins` & explicit transport precedence (3/3):** Clarify in `frontend-authoring.md`, `backend-authoring-bun.md`, and `backend-authoring-rust.md` that an explicit `transport` on `createIpc` takes precedence over any injected native transport and that hybrid cloud servers allowlist the packaged desktop origin alongside token auth.
4. **`useSyncedResource` return shape (2/3):** Map `load` to `{ rev, data: items }` so `data` cleanly infers as `TodoItem[]`.
5. **`AuthGate` transient reconnect, `closed` state, token clearing & lazy-connect trigger (2/3):** Keep `{children}` mounted while showing `<Banner>Reconnecting...</Banner>`, handle `connState === 'closed'` before `!session.ready`, clear the in-memory token on `session.on.revoked`, and note that subscribing to `session.on.change` / `lifecycle.ready()` initiates the lazy connection.
6. **Wire `canCloseWindow` & `onMenuSave` into Stage 3 shell setup (2/3):** Add `shell.onCloseRequested(...)` and `shell.onMenuSave(...)` in both Bun and Rust Stage 3 examples, and note that `authenticate` runs on top-level views (attached iframes inherit attenuated grants from their parent session).
7. **Runnable Stage 1/2/export snippets (2/3):** Add `Bun.serve` to Bun Stage 2, replace `dev_deps(...)` in Rust Stage 1 with an explicit `AppDeps` literal (noting `Principal::local` sets `tenant_id = "local"`), show the 3-line Rust `export-ts` bin, add missing imports/re-exports in Bun `auth.ts`/`index.ts`, and include dev `mediaOrigin` in Stage 1.
8. **Real `addItem` handler emitting `listChanged` (Fable #2 — genuine copy-paste fix):** Add `addItem` to `todos` in Bun & Rust (`ctx.emit('listChanged', { listId }, ...)`) so tests call `cA1.todos.addItem(...)` instead of a `repo.addItemAndEmit(router, ...)` layering shortcut.
9. **Small contract & snippet hygiene (2/3):** Add `PAYLOAD_TOO_LARGE` to `README.md`, align `allowOpaqueOrigin: true` + navigation revocation note in `README.md` & `frontend-authoring.md`, pass cancellation signals into staged upload write/commit + `.catch(() => {})` on Bun `writer.abort()`, remove unused `isRpcError` in `frontend-authoring.md` §2, add `tracing = "0.1"` + `<Service>SubscribeTopic` + `127.0.0.1` rule in Rust guide, and acknowledge deep links only after route acceptance (with PKCE `state` check comment).
