# Sign-Off Review — Claude Fable 5.2 (Claude, effort: high)

# Sign-off review: authoring guides at `476d162`

**Verdict: sign off after tiny fixes.** Streamlining did not remove any of the listed safety guarantees, and there are no architectural blockers. Fixes 1–4 are required before sign-off; 5–12 are should-fix one-liners. This was a read-only review of the four files; nothing was run.

## 1. Safety guarantees after streamlining

| Guarantee | Status |
| :--- | :--- |
| Iframe sandboxing (`sandbox="allow-scripts"`, distinct-origin check, child `parentOrigins`) | Intact; one unexplained option (fix 5) |
| `127.0.0.1` + default-deny origins | Intact in Bun and Rust code; the Rust rules section no longer states it |
| Intra-tenant ACLs (atomic `(tenant, user)` repos, subscribe authorization, `Target.user` emit) | Intact, but emit scoping is undefined (fixes 2–3) |
| Fail-closed `beforeClose` (only `NO_HANDLER` means unguarded) | Intact, Bun and Rust match |
| Upload abort-on-cancel (commit only on clean EOF) | Intact in both; only Rust has a test for it |
| Reactive capabilities / auth / deep links | Intact; one broken snippet (fix 1) |
| Zero local TCP, WS only outside the shell, Bun first | Consistent across all four files |

## 2. Required before sign-off

1. **Broken import in the capabilities snippet.** [frontend-authoring.md:253](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md:253) imports `{ capabilities, files }` but line 256 calls `useCapability(ipc, …)`. Add `ipc` to the import.

2. **`listChanged` is never emitted by any handler.** The contract has no `addItem`/`toggleItem` call, and `ctx.emit` appears only in the frontend mock ([frontend-authoring.md:366](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md:366)).
   - Both backend tests use `repo.addItemAndEmit(router, …)` ([bun:436](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md:436), [rust:497](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md:497)). That hides the emit API and has a repo calling the router, against the "pure core" layering.
   - Fix: add one `addItem` call to both guides, with `ctx.emit('listChanged', { listId }, …)` in the handler, and call it from the tests.

3. **Emit and `Target` scoping is undefined, so the safe pattern is unclear.**
   - `listAdded` authorizes any authenticated user, so privacy depends entirely on emitting via `Target.user` ([bun:158](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md:158)). The frontend mock uses bare `ctx.emit('listAdded', {}, …)`, and the guides never say what that reaches, so copying it into a real handler may publish private lists to every subscriber.
   - `Target.user(userId)` carries no tenant. Nothing says whether a user with sessions in two orgs gets org-1 events in their org-2 tab. The same applies to `router.callClient(Target.activePrimary(userId))` in SaaS.
   - Fix: one sentence in the README `Target` bullet stating that `ctx.emit`/`ctx.emitTo` are tenant-scoped to the caller and that topic emits reach only authorized subscribers, plus a comment on the mock.

4. **`useSyncedResource` snapshot shape relies on unstated convention.** At [frontend-authoring.md:122](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md:122), `load` returns `{ rev, items }` but `data` is used as `TodoItem[]` and `apply` reduces over `TodoItem[]`. Nothing says how the helper finds the data field or the event `rev`. Either add `select`/`rev` accessors or state the `{ rev, … }` convention in one line.

## 3. Should fix (one line each)

5. **`allowOpaqueOrigin: true`** at [frontend-authoring.md:306](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md:306) is unexplained and missing from the README signature (`{ frameLabel, allow }`). A sandbox without `allow-same-origin` always gives an opaque origin, so either imply the option or explain it in both places.

6. **Stage snippets are incomplete in opposite places.**
   - Bun Stage 2 creates `wsHandler` but never calls `Bun.serve` ([bun:354](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md:354)).
   - Rust Stage 1 uses an undefined `dev_deps(…)` while Stages 2–3 use an `AppDeps { … }` literal ([rust:380](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md:380)). Stage 1 is the first thing copied, so it should be the complete one.

7. **Media URLs have no home in localhost dev.** Both Stage 1 servers serve only `/_ipc`, and dev storage is given no media origin. `getResourceUrl` and `<video src>` therefore have nothing to hit until SaaS or desktop. Add a dev media origin/route or a library helper.

8. **`canCloseWindow` and `onMenuSave` are never wired in Stage 3.** It is unclear whether `shell.createHostService()` already does this or the app must hook a close-request event. Say which, in both guides.

9. **Bun uses `ctx.auth.tenantId!` / `userId!` on every ACL key** (bun:149–177), while Rust uses `require_tenant()?`. Give Bun the same helper. Also state that `Principal::local(…)` sets a tenant; otherwise every Rust dev/desktop call fails `require_tenant()`.

10. **Contract packaging gaps.**
    - `auth.ts` and `index.ts` have no imports, and `index.ts` does not re-export `todosService`, `TodoItem`, `ListChangeEvent` or `ResourceHandle`, which core and the frontend import ([bun:116](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md:116)).
    - Rust invokes an `export-ts` bin that is never shown (rust:159).

11. **Hybrid mode fails against default-deny origins.** The desktop `cloudIpc` connects from `shell.appOrigin`, but the SaaS server allows only `https://app.example.com`. Add one line saying to allow the shell origin and use token auth, not cookies.

12. **Iframe authentication on desktop is unstated.** The mandated `authCtx.origin === shell.appOrigin` check rejects plugin iframes unless they inherit the parent session. Say that `authenticate` sees only top-level connections, if that is the design.

## 4. Nits

- **Undefined or unlisted surface:**
  - `AppRoute` is never defined, yet the snippet assumes `query` and `hash` carry their `?`/`#` prefixes.
  - The `/react` and `/testing` subpaths are missing from the README package table.
  - README says "6-line `src/ipc.ts`"; it is about 8.
- **Advertised but never defined in a backend guide:** `#[ipc::client_call]` / app-defined reverse calls, and duplex streams. Show one or mark them host-only/later.
- **Rust visibility claim:** `TodosSubscribeTopic` is a macro-generated enum and `is_capability_enabled` is a magic method name, which sits awkwardly with "never invents hidden…". Name them as generated.
- **Missing default:** neither guide says what happens when `onSubscribe` / `authorize_subscribe` is omitted; it should be deny or a compile error.
- **Naming parity:** `canAccess` vs `is_capability_enabled`, `mountServer` vs `mount`.
- **Rust rules section** lacks the `127.0.0.1` + `allowed_origins` rule that Bun's has.
- **Unused or missing imports:** `isRpcError` (frontend §2), `ResourceHandle` (§3), `BoxedHostService` (rust:337), `RpcResult`/`AppDeps` in Rust `prod.rs`, and the `AppRouter`/`Logger` types in Bun.
- **Deep-link allowlist** includes `/auth/callback` with an unvalidated query, which invites login CSRF; add a "validate `state`" comment.
- **Login model is mixed:** inline `<LoginScreen>` in `AuthGate` versus `navigate('/login')` elsewhere, and no sign-out flow.
- **Upload snippet:** `contentType` is passed to both `createUploadHandle` and `writeStream`, and an explicit `contentType: undefined` conflicts with the "strict absent vs null" claim unless undefined keys are stripped.

## 5. DX read

The core journeys read cleanly: one-file bootstrap, same router across three stages, handle-based files, acked deep-link queue. Bun and Rust parity is good at the contract level (names, bounds, error codes, stream directions all line up). The weak spot for agents is where a snippet stops one step short of runnable — fixes 2, 6, 7, 8 and 10.
