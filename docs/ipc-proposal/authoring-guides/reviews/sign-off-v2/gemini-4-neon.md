# Sign-Off Review v2 — Gemini 4 Neon (`high`)

**Commit reviewed:** `f5c4ea9`  
**Model:** `gemini-4-neon` (`thought_level: high`)

---

**Sign off after tiny fixes**

The four authoring guides are remarkably cohesive, YAGNI-aligned, and consistent across TypeScript/Bun, Rust, and Frontend. All core architectural goals pass cleanly, with only **2 tiny concrete snippet fixes** (plus 3 optional polish nits) before final sign-off.

---

### Evaluation Summary

1. **Composable multi-contract design — Pass.**
   Independent per-service contracts (`defineService(name, { version, ... })` in TS; `#[ipc::service(name, version)]` generating `<Service>Client` + `Exporter::new().service::<TodosClient>()` in Rust), `ipc.use(service)` on the frontend, non-generic `Router` + `.register(...)` / `.register_boxed(...)`, independent `hostService`/`HostService`, and typed `capabilities.has(service, member)` / `useCapability(ipc, service, member)` / `allowService(service, ...)` completely eliminate monolithic `AppContract` coupling across all four documents.
2. **Transport invariance & clean frontend — Pass.**
   Frontend installs only `@mrowr/desktop-common-ipc` with zero transport/WS/webview imports and zero framework sniffing. `@mrowr/desktop-common-ipc-ws` / `desktop-common-ipc-ws` are isolated to `apps/server` / `crates/app-server`. Desktop/mobile shells mount in-process via `shell.mountIpc` / `shell.mount_ipc` with zero local TCP; hybrid cloud peers use explicit `createIpc({ url, authProvider })` while local `createIpc()` fails closed outside a shell.
3. **Safety & correctness invariants — Pass.**
   Distinct-origin iframe check during render + `sandbox="allow-scripts"` + `allowOpaqueOrigin: true` + `attachIframe` navigation revocation & server-side allowlist; `127.0.0.1` + default-deny `allowedOrigins` + `authCtx.origin === shell.appOrigin`; atomic `(tenantId, userId)` repo ACLs + `Target.user(...)` / tenant-scoped topic emit + `onSubscribe`/`authorize_subscribe` + session/subscription revocation; fail-closed `beforeClose` (`NO_HANDLER`-only passthrough) + conditional browser `beforeunload`; staged EOF-only upload commits with explicit `writer.abort()`; isolated media origins across all 3 stages; full DTO/error/validation/behavior parity between Bun and Rust.

---

### Tiny Fixes Needed Before Final Sign-Off

1. **Cargo binary name (and `anyhow` dep) mismatch in Rust TS exporter snippet** — `backend-authoring-rust.md:158-168`
   - Line 158 names the binary source `crates/todos-contract/src/bin/export_ts.rs` (underscore), while lines 167–168 invoke `cargo run -p todos-contract --bin export-ts` (hyphen). Without a `[[bin]]` override, Cargo names the target `export_ts` and `--bin export-ts` fails. Align both to `export-ts.rs` or `--bin export_ts`.
   - Also, line 159 uses `anyhow::Result<()>` inside `todos-contract`, whereas the `Cargo.toml` snippet at `backend-authoring-rust.md:25-45` lists `anyhow = "1"` only under `crates/app-server/Cargo.toml ONLY`. Either return `Result<(), Box<dyn std::error::Error>>` in the exporter `main` or note `anyhow` for the exporter binary.

2. **Disallowed deep links are never acknowledged (queue wedge)** — `frontend-authoring.md:227-233`
   - `lifecycle.ackDeepLink({ deliveryId })` is currently inside `if (ALLOWED_ROUTES.some(...))`. Because deep links arrive via an acknowledged per-view queue, a rejected/unknown deep link will never be acked and can stay stuck or redeliver repeatedly. Move `lifecycle.ackDeepLink({ deliveryId }).catch(console.error)` outside the `if` (e.g., ack both handled and ignored links, logging rejected routes).

---

### Optional Minor Nits (Non-Blocking)

- `frontend-authoring.md:94`: `import type { ResourceHandle } from '@my-app/files-contract';` is unused in that snippet (can remove or annotate `handle: ResourceHandle`).
- `frontend-authoring.md:313`: Guard `if (!picked.cancelled && picked.handles[0])` so the snippet stays clean under `noUncheckedIndexedAccess`.
- `backend-authoring-rust.md:302-308`: `writer.write_chunk(..., ctx.cancel_token()).await.map_err(RpcError::from_internal)?` and `writer.commit(ctx.cancel_token()).await.map_err(RpcError::from_internal)?` could turn a mid-write/mid-commit cancellation into `INTERNAL` instead of `CANCELLED` if `writer` returns a raw `io::Error` rather than `RpcError` (using `?` directly if `writer` returns `RpcError`, or preserving cancellation, keeps error semantics exact).
