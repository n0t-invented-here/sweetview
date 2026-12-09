# Final Sign-Off Review (`63e706a`) — Gemini 4 Neon (`high`)

**Commit reviewed:** `63e706a`  
**Model:** `gemini-4-neon` (`thought_level: high`)

---

**Verdict: Sign off after tiny fixes**

The four guides hit an unusually high bar on YAGNI, human/AI-agent DX, strict transport invariance, composable per-service contracts (`ipc.use(...)`, non-generic `Router`), Bun/Rust 1:1 parity, and safety invariants (opaque-sandbox iframe remount + post-load navigation revocation, `127.0.0.1` + default-deny origins, atomic `(tenant, user)` ACLs + inline/out-of-band subscription revocation, fail-closed `beforeClose` with native confirm escape hatch, and EOF-only authorized upload commits with pre-write `int53` bounds checks and cancellation).

One concrete authoring-contract snag (and one small Rust API constraint to keep in mind) before final sign-off:

### Findings

1. **Signed dev media server cannot verify URLs from a bare origin string**
   - `backend-authoring-bun.md:338-345`
   - `backend-authoring-rust.md:428-436`
   - Both Stage 1 examples describe the library dev helper (`startDevMediaServer` / `spawn_dev_media_server`) as serving **"signed Range URLs + nosniff"**, yet local storage only receives the origin string (`mediaServer.origin` in Bun; a bare `media_origin` in Rust). Without passing the server's signer handle (or a shared signing key), `createScopedLocalStorage` / `LocalFsStorage` cannot mint signatures the dev media server will accept.
   - **Fix:** Pass the `mediaServer` handle itself (exposing `.origin` + `.signUrl(...)`) in Bun, and have Rust's `spawn_dev_media_server(...)` return a `DevMediaServer` handle (`let media = spawn_dev_media_server(...).await?;`) passed into `LocalFsStorage::new("./dev-workspace", media)`.

2. **Note on Axum 0.8 `MethodRouter` return type (non-blocking, design check)**
   - `backend-authoring-rust.md:441`, `backend-authoring-rust.md:499`
   - `axum::Router::route` takes a concrete `axum::routing::MethodRouter` (not `impl Into<MethodRouter>`). Calling `.route("/_ipc", ws_route(ipc_router).allowed_origins(...))` compiles cleanly *if* `allowed_origins(...)` finalizes and returns `MethodRouter` — which is actually a nice compile-time enforcement of default-deny origins, provided no additional builder methods are expected to chain after `allowed_origins(...)`. No doc change needed if that's the intended signature; if other chainable WS options are anticipated later, `.into_method_router()` / `.build()` (or passing a config to `ws_route`) would be needed.

### Verification Summary
- **Frontend transport & contract isolation** (`README.md:26-41`, `frontend-authoring.md:15-66`): Zero transport/WS/webview imports in frontend code, zero local TCP in desktop/mobile, independent versioned service contracts, and clean hybrid desktop+cloud dual-client setup.
- **Cross-file contract & bridge parity**: `todosService`, `filesService`, `authService`, `hostService`, `ErrorCode`, and all four reserved bridges (`lifecycle`, `capabilities`, `session`, `endpoint`) match 1:1 across TS and Rust.
- **TypeScript & Rust soundness**: Borrow lifetimes in Rust `write_stream` (`backend-authoring-rust.md:301-327`), closure inference in `Authenticator::from_fn`, `#[ipc::service]` vs `#[ipc::middleware]` async desugaring, and all React/TS snippets (`useSyncedResource`, `AuthGate`, `PluginFrame`, `OpenFileButton`, `VideoPlayer`, `DocumentEditor`) are consistent and bug-free.
