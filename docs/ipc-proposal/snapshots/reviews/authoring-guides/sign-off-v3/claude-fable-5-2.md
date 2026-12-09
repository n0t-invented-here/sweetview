# YAGNI Final Sign-Off Review — Claude Fable 5.2 (`high`)

**Commit reviewed:** `d7f390a`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Sign off after tiny fixes.** All non-negotiables and safety invariants hold across the four files, with one iframe caveat (A3). Nothing was compiled or run; every finding is from reading.

Files: `README.md`, `frontend-authoring.md` (FE), `backend-authoring-bun.md` (Bun), `backend-authoring-rust.md` (Rust).

## A. Fix before sign-off (all small)

1. **Rust stage snippets cannot type-check against one `AppDeps`** (Rust:412-423, 448-458, 495-509).
   - `build_app_router(deps: AppDeps)` is non-generic (Rust:382), and `TodosImpl` holds `Arc<dyn TodoRepo>` (Rust:183).
   - The same fields receive different bare concrete types per stage: `SqliteTodoRepo` vs `PostgresTodoRepo`, `LocalFsStorage` vs `S3Storage`, three auth drivers, three lifecycle hook types.
   - `broker: Some(RedisBroker::connect(..))` (Rust:456) also needs a type `app-core` is not allowed to name (Rust:37-41).
   - Fix: wrap in `Arc::new(...)` at call sites and show the roughly 10-line `AppDeps` struct once. It is the only undefined type that every Rust snippet depends on.

2. **`React.ReactNode` without a `React` import** (FE:256). Only `{ useEffect, useSyncExternalStore }` is imported (FE:251), so this is TS2686 under `react-jsx`. Use `import { type ReactNode, ... }`.

3. **`PluginFrame` contradicts its own revocation rule** (FE:371-380). The prose says a grant is permanently revoked on navigation and needs a remount to re-grant (FE:356). The snippet instead re-runs `attachIframe` on the same element when `src` changes, racing the pending navigation. Add `key={resolved.href}` to the `<iframe>`.

4. **Rule contradicts snippet on `beforeunload`** (FE:479 vs FE:192-195). The rule says do not register it unconditionally; the snippet registers unconditionally and gates `preventDefault()`. The snippet is right, since capabilities are reactive. Reword the rule to "do not `preventDefault()` when…".

5. **Service version type differs across languages.** TS uses `version: '1'` (README:58, Bun:64, 93, 118); Rust uses `version = 1` (Rust:90, 121, 148). Pick the integer in both.

6. **Dev media origin is never started.** Both dev snippets hand `http://127.0.0.1:3001` to storage (Bun:343, Rust:417) but only serve `:3000`. Copied as-is, `getResourceUrl` returns dead URLs. Either state that the driver serves it or add the second listener.

7. **Duplex streams are advertised with no backend surface.** They appear in README:52 and FE:111, but neither backend guide shows a contract or handler form. Cut from v1 (the YAGNI answer) or add one signature line per backend.

8. **The mobile backend journey is a heading only** (Rust:485). The snippet is `DesktopShell` plus `fn main()` with close and menu hooks. Nothing on the backend ever issues `backRequested`, although the frontend handles it (FE:244) and Bun:5 sends mobile readers here. Add a three-line back-button wiring, or say the shell's host service does it.

## B. YAGNI / DX trims (recommended, not blocking)

- **Manual deep-link ack** (FE:226-235, README:83): `deliveryId` plus `ackDeepLink(...).catch(...)` is app-side ceremony where a missed ack wedges the queue. Auto-ack when the callback returns and drop both from the public surface, in line with README:32.
- **Unused targeting surface** (README:68): `Target.active` (never distinguished from `activePrimary`), `Target.tab` and `Target.frame` appear in no snippet. The string overload `capabilities.has(serviceName: string, ...)` (README:94) also defeats the typed overload. Cut all four.
- **`lifecycle.reportError`** (README:82, FE:217, Bun:305): this is general telemetry, not IPC. `reportBootFatal` "called by the shell" (FE:217) arguably does not belong on the app-facing bridge either.
- **Rust download loop** (Rust:274-295): 17 lines of `select!`/`is_err`/`yield` against 6 in Bun (Bun:228-235), then promoted to a rule (Rust:612). Ship `RpcStream::from_reader(reader, ctx)` as the default and demote the manual loop to a note.
- **`TodosClient::serve(TodosImpl)`** (Rust:53, 385-387): one type is the client handle, the server adapter and the export descriptor. "Client::serve" misreads for humans and agents; use a neutral marker name.
- **Rust magic names and stringly ops**: `authorize_subscribe` and `is_capability_enabled` are recognised by name (Rust:98, 124), and `op: &str` matches `"pickFile"` unchecked (Rust:251-252), where Bun's `member` is typed. `WireValue` also leaks into app middleware (Rust:374).
- **Optional capability declared three times per backend**:
  - Bun: `optionalCapability` (Bun:96), `Boolean(storage.pickFile)` in `canAccess` (Bun:214), and an `undefined` handler (Bun:219).
  - Rust: attribute plus default body (Rust:126-130), a gate arm (Rust:252), and an impl guard (Rust:258).
  - Let "no handler" imply unavailable, so the gate carries only the real policy (`frameId === 'main'`).
- **`allowOpaqueOrigin: true`** (FE:374) is mandatory in the only recommended configuration. Make opaque the default and the weaker mode the opt-in. `frameLabel` (FE:375) is never explained.
- **Double capability check** (FE:309, 313): `useCapability` and `capabilities.has` for the same member in one component. There is also a hook for capabilities but raw `useSyncExternalStore` for session, lifecycle and endpoint (FE:258-259, 339). Pick one style.
- **`contentType` sent twice**, on `createUploadHandle` and `writeStream` (FE:103-107, Bun:101, 109, Rust:111, 118).
- **`ctx.testPrincipal` on the production auth context** (Bun:444): have `createMemoryPair({ auth })` bypass `authenticate`, as the Rust `MemoryPair::new(Principal)` does (Rust:548).

## C. Nits

- `isRpcError` takes a contract in FE:425 and a code string in Bun:273; this overload is undocumented.
- Empty input is `{}` or omitted on the client (FE:78) but `undefined` on the server (Bun:271, 279).
- Password and email lengths use `z.string().min(n)`, which counts UTF-16 units (Bun:101, 120); Rust `min_chars` counts scalars (Rust:111, 145). The claim that `defineService` re-measures (Bun:34) cannot hold for an opaque "Standard Schema" either. Use `t.*` string helpers or drop the claim.
- "Forward-compatible" (README:57) conflicts with strict request decode (Bun:34, Rust:52): a newer client's added optional field is rejected by an older server.
- `const [tA1, tA2, tCh, tBob] = [...].map(...)` (Bun:457) yields `T | undefined` under `noUncheckedIndexedAccess`, which is the `bun init` default as far as I recall.
- `Logger` is used but not imported (Bun:140).
- `AppRoute` is never defined (README:85); FE:229 assumes `query` and `hash` are pre-delimited strings.
- `await` sits in a component body (FE:117).
- `AuthGate` shows nothing when the state is `closed` after `session.ready` (FE:271-272).
- One dependency block lumps `sha2`, `hex`, `tokio` and `tracing` onto contract crates (Rust:26-35).
- `signal(service = "todos")` repeats what `signals = [...]` already binds (Rust:84-90).
- The Python/C++ aside (README:22) and "Redis/NATS" (Bun:301) are speculative.

## Verified intact

- **Transport:** zero ws/webview imports in frontend code; no TCP in either desktop entrypoint.
- **Composition:** independent per-service contracts on a non-generic `Router` in both languages.
- **Network:** `127.0.0.1` binding with default-deny origins in both dev servers.
- **ACLs:** atomic `(tenant, user)` checks plus session and subscription revocation.
- **Close guards:** `beforeClose` fails closed; only `NO_HANDLER` passes.
- **Uploads:** commit only on clean EOF, abort on error or cancel.
- **Media:** isolated media origin in every stage.
- **Parity:** Bun and Rust todos/files/auth contracts match field for field, apart from the two parity nits above.
