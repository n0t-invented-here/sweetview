# Final Sign-Off Review (`63e706a`) — GPT-6.2 Sol (`high`)

**Commit reviewed:** `63e706a`  
**Model:** `gpt-6.2-sol` (`reasoningEffort: high`)

---

**Do not sign off**

- **ACL revocation leaves a delivery race.** Both guides commit the ACL change and then revoke subscriptions. A concurrent publish can deliver private data through an existing grant in that gap, and replica fan-out extends the gap. Require grant invalidation at commit or authorization at delivery. `backend-authoring-bun.md:134` · `backend-authoring-rust.md:195`
- **Hosted reverse calls lack a tenant boundary.** Handler emissions inherit the caller’s tenant, but router-level reverse calls select views by user alone. A multi-org user’s active view can belong to a different tenant. Bind server-initiated targets to a tenant and user. The shell can supply the local tenant automatically. `README.md:67` · `backend-authoring-bun.md:276` · `backend-authoring-rust.md:358`
- **The opaque iframe handshake cannot verify the loaded origin.** The render check covers the requested URL, and `event.source` identifies the frame across navigations. A redirect or document-initiated navigation before attachment can select a different document before post-load revocation applies. Require the entire initial navigation to stay on the approved origin, or authenticate the document before granting access. `frontend-authoring.md:376`
- **The upload examples bound the counter at roughly 8 PiB.** Both check integer representability before writing, but neither shows a practical upload limit. Give staged storage a per-upload byte limit and enforce it before each write. Pass the abort signal to `createUploadHandle` as well so cancellation covers allocation. `backend-authoring-bun.md:242` · `backend-authoring-rust.md:301` · `frontend-authoring.md:104`
- **The deep-link example acknowledges navigation dispatch.** With the prescribed `BrowserRouter`, `navigate()` returns `void`, so `await navigate(...)` can auto-ack before the destination processes the link. State that boundary explicitly and show replay-sensitive work being awaited inside the callback. `frontend-authoring.md:234`
- **Apps have to copy the same fail-closed close reducer in two languages.** The shell already owns the expected view set and native confirmation. Give the built-in host service one default aggregation policy so authors only register their `beforeClose` handlers. `backend-authoring-bun.md:285` · `backend-authoring-rust.md:342`
