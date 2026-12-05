# YAGNI Final Sign-Off Review — Claude Fable 5.2 (`high`)

**Commit reviewed:** `1fc4406`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Verdict: Sign off after tiny fixes.**

No blockers. The non-negotiables hold across all four files: no frontend transport/WS/webview imports, no local TCP in the desktop/mobile entrypoints, per-service contracts with integer versions in both TS and Rust, and a non-generic `Router`. Nothing was compiled (the API doesn't exist), so snippet findings are from reading only.

## Tiny fixes (do before sign-off)

1. **A revoked subscription is unobservable through the public `Subscription` type.**
   - `README.md:75` and `frontend-authoring.md:138` define it as `{ ready, unsubscribe }` only.
   - `frontend-authoring.md:148` claims `useSyncedResource` handles "revocation errors", but its `subscribe` (line 170) returns that same shape, so there is no channel for a post-`ready` termination.
   - The "Simple Subscription" at `frontend-authoring.md:142` never touches `sub.ready`, which rejects on denial (`backend-authoring-bun.md:469`), so it risks an unhandled rejection.
   - Fix: add one member (e.g. `closed: Promise<RpcError | undefined>`) and one sentence saying `ready` is pre-handled.

2. **Rust desktop file picker cannot type-check as designed.**
   - `backend-authoring-rust.md:521` passes `Some(shell.native_file_picker())` where `router_builder` expects `Option<Arc<dyn FilePicker>>` (line 396).
   - `FilePicker::pick_file` takes and returns the app's `PickFileReq`/`PickFileRes` (lines 274–275), so a third-party shell crate cannot implement it.
   - Fix: wrap it in an app-side adapter, e.g. `Some(Arc::new(NativeFilePicker::new(shell.dialogs())))`, matching Bun's `createLocalStorageWithNativePickers(shell.dialogs, …)` at `backend-authoring-bun.md:409`.

3. **Fail-closed close guard has no stated escape hatch.**
   - Crashed, hung, loading and disconnected views all produce `allow: false` (`backend-authoring-bun.md:280`, `backend-authoring-rust.md:336`).
   - Neither guide says what `shell.onCloseRequested` does with `{ allow: false, reasons }`. As written, a crashed view makes its window unclosable.
   - Fix: one sentence, e.g. "on deny, the shell shows a native 'Close anyway?' confirm listing `reasons`".

4. **`ctx.revokeSubscriptions(...)` is mandated five times and never shown with arguments.**
   - Mentions: README:67, Bun:132 and :377, Rust:189 and :466. No contract call mutates an ACL, so the in-request form is always literally `(...)`.
   - Fix: show one concrete line, or state that it takes the `router.revokeSubscriptions` filter (`backend-authoring-bun.md:383`) with tenant implied.

5. **Stage 1 media-server helpers are unattributed.**
   - `startDevMediaServer` (`backend-authoring-bun.md:332`) and `spawn_dev_media_server` (`backend-authoring-rust.md:422`) have no import.
   - A signed-URL, Range-capable, `nosniff` server is the hardest and most security-sensitive part of the localhost journey.
   - Fix: say whether it is a library export (give the import) or app-owned.

## YAGNI trims (recommended, non-blocking)

- **Int53 upload guard bounds nothing real.** `backend-authoring-bun.md:247` and `backend-authoring-rust.md:302`–306 (plus the `unwrap()` at 312) only trip at about 8 PiB. Replace with a real quota, ideally a `maxBytes` on the stream contract that the library enforces, or delete. If kept, Bun checks after `write` and Rust before; align them.
- **The `frameId === 'main'` check duplicates the iframe allowlist.** Iframes can only call what `allowService` grants, enforced server-side. Dropping the check removes `canAccess` from the Bun guide entirely (`backend-authoring-bun.md:216`) and reduces Rust's to `self.picker.is_some()` (`backend-authoring-rust.md:268`).
- **`NO_HANDLER → handled: false` is hand-written three times.** See `backend-authoring-bun.md:271` and `backend-authoring-rust.md:352`–366. For `stack` calls an empty stack already means "not handled"; letting the library return `{ handled: false }` deletes the helpers. Keep `NO_HANDLER` for `all`/`beforeClose`.

## Nits

- **Blocks that merge two modules are not paste-safe.** `frontend-authoring.md:42`–54 and `backend-authoring-bun.md:84`–124 repeat imports, which is a duplicate-identifier error if pasted whole. Split the fences.
- **"Zero app imports" contradicts its own import.** `frontend-authoring.md:49`–51 has `@my-org/todos-ui` importing `@my-app/todos-contract`.
- **Non-null assertions in `onSubscribe.listChanged`.** `backend-authoring-bun.md:145`–147 uses `!` twice; destructure `ctx.auth` into locals instead.
- **Rust reserved hook names are undocumented.** `authorize_subscribe` (line 113) and `is_capability_enabled` (line 139) are magic-by-name inside the service trait but missing from the generated-items list at `backend-authoring-rust.md:63`–69. Say they are hooks, not exported RPCs.
- **Rust test imports are implicit.** `backend-authoring-rust.md:556` pulls `MemoryPair`, `TestClient` and `CancellationToken` from the prelude, while TS uses `/testing`. Import them explicitly.
- **Menu Save error handling differs.** Bun's `shell.onMenuSave` (`backend-authoring-bun.md:417`) propagates `TIMEOUT` rejections; Rust swallows them (line 537).
- **Iframe "redirect" revocation is overclaimed.** `README.md:69` and `frontend-authoring.md:375`: with an opaque sandbox, an HTTP redirect of the initial document is invisible to the parent. The `pluginOrigin` check validates the requested URL only; reword to "post-load navigation".
- **Middleware coverage of subscribe/stream is unstated.** `backend-authoring-bun.md:309` does not say whether `serviceMiddleware` runs for those operations. If it doesn't, anonymous subscribers get `FORBIDDEN` rather than `UNAUTHENTICATED`.

## Checked clean

- **Rust ownership:** the `write_stream` borrow/abort flow, the partial move in `can_close_window`, the move-guard arms, and the `Authenticator::from_fn` closures all read as valid.
- **Contract parity:** Bun and Rust agree on field names, ranges, defaults, error codes, signal topics and stream directions.
- **Principals:** dev and desktop principals are consistent (`local` tenant) across both backends.
- **Safety invariants present:** `127.0.0.1` binds with default-deny origins, the desktop origin check, EOF-only commit with abort on error, isolated media origins, and iframe sandbox with keyed remount.
