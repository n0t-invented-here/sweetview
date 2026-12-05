# YAGNI Final Sign-Off Review — GPT-6.2 Sol (`high`)

**Commit reviewed:** `811e16b`  
**Model:** `gpt-6.2-sol` (`reasoningEffort: high`)

---

**Do not sign off**

- **The browser iframe grant lacks a document identity check.** With `sandbox="allow-scripts"`, messages arrive from the opaque origin `"null"`. The iframe’s `contentWindow` identifies the frame across navigations, and validating `src` only checks the requested URL. The browser path still needs a way to establish which document loaded before granting the port. `frontend-authoring.md:364`
- **ACL revocation can lag the access change.** Both SaaS examples wire revocation through a separate listener. An existing subscription can still receive private events after the ACL commits and before the listener runs. Give authors one operation that orders the ACL change with invalidation of live and pending grants. `README.md:66` · `backend-authoring-bun.md:386` · `backend-authoring-rust.md:479`
- **Rust can publish an upload and then return `PAYLOAD_TOO_LARGE`.** It converts the byte count to `Int53` after `commit` publishes the object. Validate the count before publication, as Bun does. `backend-authoring-rust.md:286` · `backend-authoring-bun.md:239`
- **The dialog example still depends on a missing guarantee.** A dialog can close between `openView` and `awaitViewClosed`. Specify that the host retains the terminal result for its authorized opener, or expose a single open-and-await call. `frontend-authoring.md:346`
- **The media player can keep showing the previous file.** Changing `handle` aborts the old request but leaves its URL in state. If the new request fails, the previous file stays visible indefinitely. Tie the rendered URL to the current handle and ignore stale completions. `frontend-authoring.md:119`
- **Two copy-paste paths break.** The standalone UI package example imports the consuming app’s `@/ipc` alias. Show the package accepting an IPC client and binding its own contract. The Rust manifest also repeats `[dependencies]` in one block and omits Tokio’s `rt` feature for isolated `app-core` tests. `frontend-authoring.md:39` · `backend-authoring-rust.md:25`
- **The first Rust router asks authors to wire options they may never use.** `AppDeps` requires plugin, broker, and lifecycle fields even for a single-replica server with one service. Start with `Router::builder().register(...)` and add those options where their deployment needs them. `backend-authoring-rust.md:353`
