# YAGNI Final Sign-Off Review — Gemini 4 Neon (`high`)

**Commit reviewed:** `d7f390a`  
**Model:** `gemini-4-neon` (`thought_level: high`)

---

**Verdict: Sign off after tiny fixes**

The YAGNI design, DX ergonomics, composable per-service contracts (`ipc.use(...)`, non-generic `Router`), transport invariance (zero frontend WS/webview imports, zero local TCP in desktop/mobile), and safety invariants (iframe opaque-origin sandboxing + navigation revocation, `127.0.0.1` + default-deny origins, atomic `(tenant, user)` ACLs + `revokeSubscriptions`, fail-closed `beforeClose`, EOF-only staged upload commits, isolated media origins, Bun/Rust parity) are solid and free of overengineered ceremony.

Fix these 4 small issues before final sign-off:

1. **Auth vs. capability conflict in `canAccess` / `is_capability_enabled`** — `backend-authoring-bun.md:212-216`, `backend-authoring-rust.md:123-124`, `backend-authoring-rust.md:250-255`
   - Both snippets gate non-`pickFile` members on `session.auth.userId !== null` / `session.auth.user_id.is_some()` inside a hook documented as *"enforced at dispatch (returns `CAPABILITY_UNAVAILABLE`)"*, while `serviceMiddleware` (`backend-authoring-bun.md:312-317`, `backend-authoring-rust.md:373-380`) already gates auth with `UNAUTHENTICATED`.
   - This creates two bugs: (a) unless undocumented dispatch ordering runs middleware before capability checks, unauthenticated calls to `files.readText` return `CAPABILITY_UNAVAILABLE` instead of `UNAUTHENTICATED` (breaking `frontend-authoring.md:427`); (b) the `pickFile` branch omits the `userId` check, so an anonymous main-frame session with a picker reports `pickFile: true` while `readText: false`.
   - **Fix:** Return `true` in the default branch so `canAccess` / `is_capability_enabled` expresses *capabilities* only (`pickFile` checks picker + `frameId === 'main'`), and let `serviceMiddleware` own `UNAUTHENTICATED`.

2. **Self-contradiction on `beforeunload` registration** — `frontend-authoring.md:191-200` vs. `frontend-authoring.md:479`
   - Rule 479 says: *"**DO NOT** ... register `beforeunload` unconditionally when `capabilities.has(hostService, 'beforeClose')` is `true`."*
   - `DocumentEditor` at lines 192–195 *does* call `window.addEventListener('beforeunload', onBeforeUnload)` unconditionally and only checks `!capabilities.has(hostService, 'beforeClose')` inside the handler.
   - **Fix:** Either gate `addEventListener('beforeunload', ...)` on `!useCapability(ipc, hostService, 'beforeClose')`, or reword line 479 to say *"DO NOT call `e.preventDefault()` in `beforeunload` when `capabilities.has(hostService, 'beforeClose')` is `true`."*

3. **Rust `#[ipc::dto]` + `#[serde(..., rename_all)]` & stringly-typed `op: &str` footgun** — `backend-authoring-rust.md:52`, `backend-authoring-rust.md:71-72`, `backend-authoring-rust.md:250-255`
   - Line 52 states `#[ipc::dto]` already sets `camelCase`, while line 72 also writes `#[serde(tag = "kind", rename_all = "camelCase")]` on `ListChangeEvent`. Unless `#[ipc::dto]` deduplicates existing `rename_all`, `serde` fails to compile on duplicate `rename_all`. Prefer `#[serde(tag = "kind")]` (or `#[ipc::dto(tag = "kind")]`).
   - In `is_capability_enabled(&self, op: &str, ...)` (line 250), the trait method is `pick_file` (snake_case) while `op` matches `"pickFile"` (camelCase wire name). A `"pick_file"` typo compiles silently and falls into `_`. Either switch to a generated `FilesOp` enum (matching TS's typed `member` union) or explicitly note in the doc comment that `op` is the camelCase wire name.

4. **Strict-TS narrowing nit on `parentOrigins`** — `frontend-authoring.md:392`
   - `[import.meta.env.VITE_HOST_ORIGIN, 'https://app.example.com'].filter(Boolean)` does not narrow `string | undefined` to `string[]` when `ImportMetaEnv` is typed. Use `...(import.meta.env.VITE_HOST_ORIGIN ? [import.meta.env.VITE_HOST_ORIGIN] : [])` (consistent with `backend-authoring-bun.md:381`) so the snippet is copy-safe under strict TypeScript.
