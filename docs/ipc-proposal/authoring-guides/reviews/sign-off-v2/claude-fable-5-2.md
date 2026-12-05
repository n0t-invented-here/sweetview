# Sign-Off Review v2 — Claude Fable 5.2 (`high`)

**Commit reviewed:** `f5c4ea9`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Sign off after tiny fixes**

I read only the four guides at `f5c4ea9`, nothing was compiled or run, and no files were modified. The design holds on all three axes; the findings below are small doc edits, and only the first two would stop a reader's code from building.

## Verdict per criterion

1. **Composable contracts:** yes. No `AppContract` remains anywhere, and the TS side (`defineService` → `createService` → `router.register` → `ipc.use`) is clean end to end. The Rust side has one registration gap (finding 1).
2. **Transport invariance:** passes. No frontend snippet imports a transport or webview package, `-ws` appears only in `apps/server` / `app-server`, and neither desktop entrypoint opens a socket. The hybrid cloud peer uses `createIpc({ url })` with no extra import.
3. **Safety invariants:** pass as written, with two gaps (findings 3 and 4). All of these are present and match across Bun and Rust:
   - iframe sandbox with navigation revocation
   - `127.0.0.1` binding with origin allowlists
   - tenant-scoped emit
   - fail-closed `beforeClose`, where only `NO_HANDLER` is ignored
   - staged uploads that commit only on clean EOF and abort otherwise
   - isolated media origins
4. **Snippet bugs and contradictions:** listed below.

## Fix before sign-off

1. **Rust `.register(TodosImpl::new(..))` is not expressible as written** — `backend-authoring-rust.md:378` (also lines 379–380, with the plain impls at 185 and 249).
   - A non-generic `Router::register(x)` needs one library trait implemented for `TodosImpl`. The contract crate cannot provide it: a blanket `impl<T: TodosService> LibTrait for T` breaks the orphan rule and overlaps with the same impl for `FilesService`.
   - Nothing at the impl site generates it either, since `impl TodosService for TodosImpl` carries no attribute (unlike `#[ipc::middleware]` at line 365).
   - Fix (one line per snippet): name the descriptor the guide already uses elsewhere, e.g. `.register::<TodosClient>(TodosImpl::new(..))` or `.register(TodosClient::serve(..))`. Alternatively put an `#[ipc::service_impl]` attribute on the impl blocks.

2. **Bin name mismatch** — `backend-authoring-rust.md:158` vs lines 167–168 and 595.
   - `src/bin/export_ts.rs` is auto-discovered as `export_ts`, so `cargo run --bin export-ts` fails.
   - Fix: rename the file to `export-ts.rs` or change the commands.
   - Related: that bin returns `anyhow::Result`, but `anyhow` is missing from the contract-crate deps at lines 26–35.

3. **Subscription revocation is promised but never shown** — `README.md:68`.
   - `router.revokeSubscriptions(...)` appears only in the README. Both backend guides show `revokeSessions` / `revoke_sessions` only.
   - The ACL-changes-mid-session case therefore has no authoring example. Fix: add a one-liner in each backend guide, for example in an unshare path.

4. **Bun service depends on app middleware for its null-safety** — `backend-authoring-bun.md:150` through 188, vs the middleware at 302–307.
   - Handlers use `ctx.auth.tenantId!` / `userId!`. The middleware checks only `userId`, and it lives in the app's router, not in the service.
   - A todos service registered in another router, or a principal with a null tenant, passes `null` into the repo. The Rust version fails closed with `require_tenant()?` / `require_user()?` (lines 197–234).
   - Fix: add a throwing helper (e.g. `ctx.auth.require()` returning `{ tenantId, userId }`). That restores parity and removes the `!` noise.

## Nits (non-blocking)

- **`yield` inside `tokio::select!`** — `backend-authoring-rust.md:282`. A proc macro generally cannot rewrite `yield` inside another macro's token tree; I believe `async-stream` has this limitation but did not check. Safer shape: let `select!` return a value, then `match` and `yield` outside it.
- **Rejected deep links are never acked** — `frontend-authoring.md:227`. A route that fails `ALLOWED_ROUTES` stays in the acknowledged queue, which could mean redelivery. Ack in both branches.
- **`!isReady` is undefined** — `frontend-authoring.md:218`. `LifecycleBridge` in the README has no such member.
- **Domain errors have no per-service narrowing** — `frontend-authoring.md:421`. With no app contract, `isRpcError(err)` cannot type `err.details?.max`. A service-scoped form such as `isRpcError(err, todosService)` would keep the README's "typed domain error codes" promise.
- **Two `register` shapes** — `frontend-authoring.md:436`. `createMockRouter().register(contract, partialImpl)` differs from `register(createService(...))` everywhere else. Add a sentence saying the mock form is deliberate.
- **Unused import** — `frontend-authoring.md:94`: `ResourceHandle`.
- **Stringly-typed Rust capability member** — `backend-authoring-rust.md:124`. `op: &str` loses the typing TS gets, and a typo falls into `_ =>` and advertises the capability. A generated enum, like `TodosSubscribeTopic`, would match.
- **Iframe re-grant wording** — `README.md:69`. With `allowOpaqueOrigin`, the post-navigation document cannot be origin-verified. Say that the re-handshake re-issues only the same attenuated allowlist.
