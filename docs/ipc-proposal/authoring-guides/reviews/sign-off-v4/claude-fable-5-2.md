# YAGNI Final Sign-Off Review — Claude Fable 5.2 (`high`)

**Commit reviewed:** `811e16b`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Verdict: Sign off after tiny fixes.**

No non-negotiable is violated and I found no design-level blocker. Findings are from reading the four files at `811e16b` only; nothing was compiled, since the library doesn't exist.

## Tiny fixes (real snippet bugs and parity gaps)

1. **Rust tests won't build from `app-core`** — `backend-authoring-rust.md:37`. The tokio features are `io-util, sync, time, macros`, with no `rt`, but §6 uses `#[tokio::test]` and `tokio::spawn` (`:569`, `:603`, `:614`). Add a `[dev-dependencies]` tokio with `rt` + `macros`.
2. **`app-server` is missing `tracing`** — `backend-authoring-rust.md:41-47`. `prod.rs` calls `tracing::error!` at `:475` and `:486`.
3. **`Arc<dyn TodoRepo>` with awaited methods needs `async-trait` or boxed futures** — `backend-authoring-rust.md:190`, `:365-368`. Native `async fn` in traits isn't dyn-compatible, and nothing in the `app-core` deps covers it. One dep line or a comment fixes it.
4. **EOF-only invariant is implicit in Rust** — `backend-authoring-rust.md:289-291`. Bun states it outright (`backend-authoring-bun.md:240`); Rust relies on the reader inferring that `IncomingStream` yields `Err` on disconnect/cancel and `None` only on explicit EOF. Add the same one-line comment, because this is the invariant that prevents truncated commits.
5. **`write_stream` compiles only if `commit` takes `&mut self`** — `backend-authoring-rust.md:294`, `:301`. A consuming `commit(self)` moves `writer` into the async block, so the later `writer.abort()` is use-after-move. Note the receiver type in a comment.
6. **Bun revocation is fire-and-forget; Rust awaits and logs** — `backend-authoring-bun.md:386-390` vs `backend-authoring-rust.md:474`, `:485`. If the Bun calls return promises, a rejection is unhandled.
7. **"Synchronously drops" contradicts an awaited, fallible call** — `README.md:66`, `backend-authoring-bun.md:387`, `backend-authoring-rust.md:479`. It also cannot hold across replicas. Say "before resolving, on this replica".
8. **Missing import** — `frontend-authoring.md:432` uses `todos` with no import in that snippet.
9. **`backRequested` snippet contradicts the guide's own ref advice** — `frontend-authoring.md:251` vs `:179`. It closes over stale `drawerOpen`, sits outside an effect and discards the unsubscribe.
10. **`useSyncedResource` never says events must carry `rev`** — `frontend-authoring.md:160-168`. Revision-gap resync depends on it. State the constraint in one line (`Event extends { rev: number }`).
11. **Frontend test relies on undefined behaviour** — `frontend-authoring.md:461`. `createMemoryPair()` has no principal, yet `ctx.emit` "always intersects with `ctx.auth.tenantId`" (`README.md:66`). Pass `{ auth }` as the Bun guide does (`backend-authoring-bun.md:438`).
12. **Rust test client is inconsistent** — `backend-authoring-rust.md:616` passes `&cancel` to `write_stream`, while `create_list` at `:588` takes no options. Pick one shape.
13. **Generated TS has no stated entry point** — `backend-authoring-rust.md:174` writes `src/generated.ts`, but the frontend imports types from the package root (`frontend-authoring.md:116`, `:148`). Export to `src/index.ts` or mention the re-export.

## YAGNI trims (bloat, not bugs)

1. **Shell-to-router pass-through plumbing lives in app code.** `shell.mountIpc(router)` already knows its views, so it should own all of this by default:
   - Lifecycle hooks: `backend-authoring-bun.md:305-308`, `:415-416`; `backend-authoring-rust.md:372`, `:393`, `:527`.
   - Deep-link forwarding: `backend-authoring-bun.md:426-429`; `backend-authoring-rust.md:549-552`.
   - Rust makes it worse by requiring dummy `DevLifecycleHooks` and `SaasLifecycleHooks` (`:431`, `:467`), where Bun's hooks are optional.
   - It also contradicts "no manual error wiring required in app code" at `frontend-authoring.md:226`.
2. **The Redis broker is the most speculative thing in the set and appears about ten times.** A third package for an unbuilt library, threaded through `README.md:40`, `:112`; `backend-authoring-bun.md:27`, `:304`, `:378`; `backend-authoring-rust.md:44`, `:371`, `:399`, `:465`. Cut it to one footnote and drop `broker` from `AppDeps` and `createRouter`.
3. **`reauthenticate({ token?, reconnect? })` duplicates `authProvider`** — `README.md:96`, `frontend-authoring.md:287-289`. The app stores the token for `authProvider` and then passes it again. A zero-argument `session.reauthenticate()` that re-runs `authProvider` and reconnects removes both options.
4. **Rust optional capability is expressed three times** — the trait default body (`backend-authoring-rust.md:133-137`), `is_capability_enabled` (`:259`) and the guard in the impl (`:265`). Let `#[ipc::optional]` generate the default body.
5. **Rust lacks Bun's `ctx.auth.require()`** — `ctx.auth().require_tenant()?, ctx.auth().require_user()?` is repeated six times (`:204`–`:241`). A paired `require()?` matches `backend-authoring-bun.md:152`.
6. **Rust `AppDeps` ceremony** — `file_picker: None, host_service: None, plugins: vec![], broker: None` is copied into every stage (`:427-430`, `:462-466`). Items 1 and 2 remove most of it.
7. **Dead surface** — `Subscription.onError` and `useEndpoint` are declared but never used in any journey. Show one line each or drop them from the guides.

## Passes

- **Transport invariance and composability:**
  - No `-ws` or `-webview` import in any frontend snippet.
  - No local TCP in either desktop entrypoint; the only extra listener is the dev-only media server on `127.0.0.1:3001`.
  - `ipc.use(...)`, the non-generic `Router` and per-service integer versions are consistent across TS and Rust.
  - No `AppContract` anywhere.
- **Safety invariants:**
  - Iframe: sandbox, keyed remount and navigation revocation are all present.
  - Servers: `127.0.0.1` binding and default-deny origins.
  - ACLs: atomic `(tenant, user)` checks plus subscription revocation.
  - Close guards: fail-closed `beforeClose`, including the empty-result and non-`NO_HANDLER` paths.
  - Uploads: staged, EOF-only commit with abort.
  - Media: isolated origins.
- **Bun/Rust parity:** contract shapes match (`todos`, `files`, `auth`, the `kind`-tagged `ListChangeEvent`, `LIST_LIMIT_REACHED`, the `u32` bounds). The gaps are fixes 4 and 6 and trim 5.
