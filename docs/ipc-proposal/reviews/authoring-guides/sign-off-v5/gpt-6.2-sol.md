# YAGNI Final Sign-Off Review — GPT-6.2 Sol (`high`)

**Commit reviewed:** `1fc4406`  
**Model:** `gpt-6.2-sol` (`reasoningEffort: high`)

---

**Do not sign off**

- **The iframe grant can reach a redirected document.** The render check validates the requested URL. An opaque sandbox hides the loaded document’s origin, and `event.source === el.contentWindow` identifies the frame across navigations. Define how the library verifies the initial document before granting the port and how it permanently revokes that grant on subsequent navigation. `frontend-authoring.md:375`
- **ACL revocation leaves a delivery race.** Both guides commit the ACL change and then revoke cached subscriptions. A concurrent publish can reach a revoked subscriber between those operations, and peer replicas have the same window until they receive the revocation. Define how delivery is ordered against the committed ACL change. `backend-authoring-bun.md:132` · `backend-authoring-rust.md:189`
- **A failed final signal can leave the UI stale indefinitely.** Both backends log and swallow publish failures. `useSyncedResource` only detects the missing revision when another event arrives or the client reconnects. Document that limit and give callers a simple way to refresh. `backend-authoring-bun.md:189` · `backend-authoring-rust.md:242` · `frontend-authoring.md:148`
- **The documented deep link can be silently dropped.** In `my-app://workspace/42/doc/9`, `workspace` is the URL authority and the pathname is `/42/doc/9`. The allowlist expects `/workspace/42/doc/9` and auto-acks rejected routes. Show the exact normalized route for the documented URL. `frontend-authoring.md:232`
- **Embedded media has a missing setup step.** Both shell snippets pass a media origin to storage. Neither shows how authorized Range requests at that origin reach storage through the native shell. Show the mount or name the shell API that provides it so the zero-TCP example is complete. `backend-authoring-bun.md:409` · `backend-authoring-rust.md:520`
- **`VideoPlayer` can render the previous file after `handle` changes.** The reset runs in an effect, after the component has rendered with the old URL. Key the player by handle or store the handle with the URL and render only a match. `frontend-authoring.md:119`
- **The Rust manifests omit directly imported workspace crates.** `app-core` needs all three contract crates. `app-server` needs `app-core` and `todos-contract`. The shown manifests leave those imports unresolved unless the reader adds the dependencies. `backend-authoring-rust.md:33` · `backend-authoring-rust.md:47`
- **The close policy adds copy-paste risk to every shell.** Both backends ask app authors to reproduce the same fail-closed aggregation, including the distinction between an unguarded view and an unavailable one. Put that default in the shell bridge so apps only supply their guards. `backend-authoring-bun.md:280` · `backend-authoring-rust.md:336`
