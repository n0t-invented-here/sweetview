# Sign-Off Review — Gemini 4 Neon (Antigravity, thought_level: high)

Requested model gemini-4-neon; the provider reported running gemini-4-neon-high.

### Verdict: **Sign off after tiny fixes**

Streamlining preserved every architectural non-negotiable and safety invariant (zero local TCP/WS in desktop/mobile, strict transport invariance, iframe sandboxing, `127.0.0.1` + default-deny origins, atomic `(tenantId, userId)` ACLs, fail-closed `beforeClose`, EOF-only upload commits with abort-on-cancel, isolated media origins, and Bun/Rust parity). Human and AI-agent DX is genuinely slick and YAGNI.

There are **4 small concrete snippet/contract bugs** to fix before shipping, plus a few optional polish nits.

---

### Required Tiny Fixes (Before Sign-Off)

1. **`useSyncedResource` return-shape type mismatch** — [frontend-authoring.md:121-128](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L121-L128)
   - `todos.listItems` returns `{ rev, items }` (matching both Bun and Rust contracts), yet `useSyncedResource` destructures `data: items = []` as `TodoItem[]` and passes `TodoItem[]` into `applyListChange(items, ev)`.
   - TypeScript cannot infer that the payload field inside `{ rev, items }` is named `items`.
   - **Fix:** Either map `load` to `{ rev, data }`:
     ```ts
     load: async (signal) => {
       const { rev, items } = await todos.listItems({ listId }, { signal });
       return { rev, data: items };
     },
     ```
     or add an explicit `select: (snap) => snap.items` option.

2. **`AuthGate` unmounts the entire app on transient `reconnecting` (and hangs on `closed`)** — [frontend-authoring.md:225-228](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L225-L228)
   - `if (connState === 'reconnecting') return <Banner>Reconnecting...</Banner>;` unmounts `{children}` on any brief WebSocket drop—wiping local editor state, `DocumentEditor` handlers, and `useSyncedResource` subscriptions, defeating automatic reconnect-resubscribe.
   - Also, if `connState === 'closed'` while `!session.ready` (e.g., rejected handshake), `!session.ready` traps the UI on `<Splash />` forever.
   - **Fix:** Handle `connState === 'closed'` explicitly before `!session.ready`, and render the reconnecting banner *alongside* `{children}` (e.g., `return <>{connState === 'reconnecting' && <Banner>Reconnecting...</Banner>}{children}</>;`). Also clear the in-memory token in `session.on.revoked(...)` before navigating to `/login`.

3. **Broken import + unused hook return in `OpenFileButton`** — [frontend-authoring.md:253-256](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L253-L256)
   - Line 253 imports `{ capabilities, files } from '@/ipc'` (not `ipc`), then line 256 calls `useCapability(ipc, 'files', 'pickFile')` → `ReferenceError` if copied verbatim.
   - Line 256 also discards `useCapability`'s return value even though the button JSX never changes based on capability (`handleOpen` already reads `capabilities.has(...)` live on click).
   - **Fix:** Import `ipc` (or pass `capabilities` consistently across lines 256 & 272) and actually use the returned boolean in the example (e.g., conditional label/title or showing the native-drop example).

4. **`PAYLOAD_TOO_LARGE` missing from standard `RpcError` codes** — [README.md:58](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md#L58) vs [backend-authoring-rust.md:286](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L286)
   - Rust `write_stream` uses `RpcError::payload_too_large("Too large")`, but `PAYLOAD_TOO_LARGE` is absent from the standard code list in `README.md`.
   - **Fix:** Add `PAYLOAD_TOO_LARGE` to the standard `RpcError` codes in [README.md:58](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md#L58).

---

### Optional Polish Nits (Non-Blocking)

- **Multi-org `Target.user` scoping:** [README.md:66](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md#L66), [backend-authoring-bun.md:158](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md#L158), [backend-authoring-rust.md:196](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L196) — If a SaaS user can hold simultaneous sessions in two tenants (`org_1` and `org_2` in different tabs), clarify in one clause that `ctx.emitTo` implicitly scopes within `ctx.auth.tenantId` (or that `Target.user` is tenant-scoped).
- **Bun `writeStream` abort safety:** [backend-authoring-bun.md:230](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md#L230) — Change `await writer.abort();` to `await writer.abort().catch(() => {});` (matching Rust's `let _ = writer.abort().await;`) so cleanup errors don't mask `CANCELLED`/`DISCONNECTED`.
- **`attachIframe` option parity:** [README.md:67](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md#L67) omits `allowOpaqueOrigin: true` while [frontend-authoring.md:306](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L306) includes it for `<iframe sandbox="allow-scripts" />`. Align the two.
- **Minor snippet hygiene:**
  - Unused `isRpcError` import in [frontend-authoring.md:42](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L42).
  - Add a 6-word note in [backend-authoring-rust.md:49](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md#L49) that `signals = [...]` generates `<Service>SubscribeTopic` (used on line 91), and add `tracing = "0.1"` to `Cargo.toml` (used on line 197).

---

### Safety & DX Checklist Summary

| Check | Status |
| :--- | :--- |
| Zero local TCP/WS inside desktop/mobile apps | Pass |
| Strict transport invariance (WS ≡ native webview) | Pass |
| Iframe sandboxing (`sandbox="allow-scripts"`, distinct-origin render check, `mode: 'iframe'`, server allowlist, `frameId === 'main'` guard) | Pass |
| `127.0.0.1` loopback + default-deny `allowedOrigins` + `shell.appOrigin` check | Pass |
| Intra-tenant `(tenantId, userId)` ACLs + multi-user/multi-tenant test parity | Pass |
| Fail-closed `beforeClose` (`NO_HANDLER`-only passthrough, iframes excluded from `Target.window`) | Pass |
| Upload EOF-only commit + abort-on-cancel (Bun & Rust) | Pass |
| Isolated media origin (`getResourceUrl` + `nosniff`) | Pass |
| Reactive `capabilities` / `session` / `endpoint` / deep-links | Pass after fixes #2 & #3 |
| Cross-doc type/snippet consistency | Pass after fixes #1–#4 |
