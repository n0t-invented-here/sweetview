# Final Sign-Off Review (`63e706a`) — Claude Fable 5.2 (`high`)

**Commit reviewed:** `63e706a`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Verdict: Sign off.**

No blockers at `63e706a`. I found no compile, type or ownership errors, no broken imports, and no cross-file contradictions. This is by reading only: nothing was compiled or run, and the library doesn't exist yet.

The findings below are all optional, in the order I'd fix them.

1. **App-defined reverse calls are advertised but not authorable.** `README.md:20` and `backend-authoring-rust.md:75` name `#[ipc::client_call]`, and `frontend-authoring.md:185` says multi-handler mode "is defined by the service contract". Neither backend guide shows a declaration, and Bun's `defineService` has no client-call key at all (`backend-authoring-bun.md:128` only describes `hostService`). Either add a 2–3 line example to each, or (YAGNI) state that reverse calls are `hostService`-only for now and drop the mentions.

2. **Subscribe-authorization default is unstated.** The hooks are shown (`backend-authoring-bun.md:145-151`, `backend-authoring-rust.md:119,206`), but nothing says what happens to a signal with no `onSubscribe` entry or no `authorize_subscribe`. The mock router at `frontend-authoring.md:464` allows by default. Add one clause saying real `createService` / `serve` is a compile error or default-deny.

3. **The int53 upload check is ceremony.** `backend-authoring-bun.md:248-250` and `backend-authoring-rust.md:309-312` spend 3–5 lines of flagship app code guarding an ~8 PB overflow that cannot trigger. Swap it for a real `MAX_UPLOAD_BYTES` (same lines, meaningful bound) or move the guard into the library.

4. **The media URL signer never reaches the code that mints URLs.** `backend-authoring-bun.md:339,345` hands app storage only `mediaServer.origin`, a string, yet promises "signed Range URLs". The same applies to `backend-authoring-rust.md:429,436` and to `shell.mediaOrigin` at `backend-authoring-bun.md:416` / `backend-authoring-rust.md:527`. Pass the handle, or say the value carries the signer.

5. **`AuthGate` has two login paths.** `frontend-authoring.md:287` (and `:450`) navigates to `/login`, while `:296-305` renders `<LoginScreen>` inline regardless of route. After a revocation the user signs in inline and lands on `/login` with children mounted. Drop the navigate, since the session change already flips the gate.

6. **The desktop dev loop is missing.** Stage 3 in both backend guides covers only the bundled `shell.appOrigin`. Add one sentence: either how HMR works inside the shell, or "develop in the browser (Stage 1); the shell is packaging-only".

7. **`README.md:67` is one ~120-word sentence.** The content is right; split it into three bullets (targets, tenant intersection, revocation).

**Checked clean against the four criteria:**
- **YAGNI / DX:** `ipc.use(...)`, the non-generic `Router`, and the connection-only `src/ipc.ts` hold across every journey. Apart from items 1 and 3, I found nothing overengineered.
- **Transport invariance and contracts:** there are no transport, WS or webview imports in frontend code, and `-ws` appears only in `apps/server` / `app-server`. Desktop and mobile mounts open no TCP, and per-service integer versioning matches between TS and Rust.
- **Safety invariants:** all are present and consistent in both backends.
  - Iframes: opaque sandbox, keyed remount, and post-load navigation revocation.
  - Network: `127.0.0.1` binding with default-deny origins.
  - ACLs: atomic `(tenant, user)` checks plus inline and out-of-band revocation.
  - Close guard: fail-closed `beforeClose` with the native "Close anyway?" confirm.
  - Uploads: EOF-only commit with abort on error.
  - Media: isolated origins.
- **Snippets:** TS/Rust wire shapes agree (`ListChangeEvent` tags, `u32` vs `int53` bounds, optional fields, error codes). The Rust ownership spots I traced are sound: the `if let Err(err) = res { return } res` pattern, the partial move of `entry.result`, `req.list_id` moved after its borrows end, and the `Option<Arc<dyn _>>` coercions.
