# Sign-Off Review v2 — GPT-6.2 Sol (`high`)

**Commit reviewed:** `f5c4ea9`  
**Model:** `gpt-6.2-sol` (`reasoningEffort: high`)

---

**Do not sign off**

The per-service design removes `AppContract` coupling across TypeScript and Rust. Connections and routers compose independent contracts, Rust exports each service independently, and `capabilities.has` and `allowService` take the service directly. The frontend uses the same IPC primitives across native and browser deployments, with zero transport imports and zero shell TCP listeners. Both dev servers bind to `127.0.0.1` with explicit origin allowlists, and both backends use isolated media origins. `README.md:28`

- **Iframe reattachment can grant access to an unapproved document.** The render check validates the requested URL. After a redirect or navigation, `event.source` still identifies the frame and the sandbox reports an opaque origin. Revoke the old grant on navigation and require fresh verification of the loaded document before granting access again. `frontend-authoring.md:351`
- **Live ACL revocation is missing from both backend examples.** Atomic repository checks and tenant-scoped emits are in place. The README names `revokeSubscriptions`, while the backend guides show only user-level session revocation. Show how a tenant-scoped ACL change invalidates the affected live subscriptions and prevents further delivery to them. `README.md:68` · `backend-authoring-bun.md:372` · `backend-authoring-rust.md:452`
- **State the shared fail-closed close rule.** Bun says crashed or unresponsive top-level tabs remain in the target set as failures. Make that guarantee shared with Rust, since both helpers allow close when the outcome list is empty. Reserve `NO_HANDLER` for a reachable view with no guard. `backend-authoring-bun.md:254` · `backend-authoring-rust.md:333`
- **Upload parity needs two small fixes.** Both examples stage writes through clean EOF. Bun should check the `int53` byte count before publishing, as Rust does. Rust should preserve `CANCELLED` when a write or commit observes the cancellation token, since those error paths currently map through `from_internal`. `backend-authoring-bun.md:228` · `backend-authoring-rust.md:294`
- **Fix two copy-paste errors.** Cargo names the shown `src/bin/export_ts.rs` target `export_ts`, while both commands request `export-ts`. The exporter also uses `anyhow`, which the shown manifest lists only for `app-server`. In the picker, `cancelled: false` does not guarantee a nonempty `handles` array under either contract. Check the first handle before calling `readText`. `backend-authoring-rust.md:25` · `backend-authoring-rust.md:158` · `frontend-authoring.md:311`

Reviewed only the four guides at `f5c4ea9` by inspection. No files changed.
