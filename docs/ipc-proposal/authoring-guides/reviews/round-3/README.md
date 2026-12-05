# Round 3 (Final) Adversarial Reviews — Synthesis & Final Polish Plan

Three independent, clean-slate, read-only adversarial reviews were conducted on Draft 3 (`c03d101`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | **Ship after minor targeted fixes** (no Round 4 needed) | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | **Ship after minor targeted fixes** (no Round 4 needed) | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Remaining wire/auth/iframe/delivery precision fixes (within current architecture) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

All three reviewers confirmed that the core architecture, zero-local-TCP desktop/mobile invariant, strict transport invariance, Bun-first / Rust trait parity, and human DX are solid. Two of three explicitly declared the design ready to freeze as v1 once a small, localized set of consensus fixes land.

---

## Consensus Items to Apply in Final Polish (Draft 4)

### 3-of-3 Unanimous Consensus
1. **Parent `MessagePort` relay framing & server reserved-bridge enforcement for `SubSession`s:** Normatively require the parent relay to allocate `subSession`, unconditionally overwrite `frame[1]` on every child frame (child always speaks `null`), drop child-authored `Hello`/privileged `Control`/raw `SubSession` frames, close the prior `SubSession` immediately on iframe navigation, and require servers to reject (`FORBIDDEN`) `_session.*` and top-level `_lifecycle.*` whenever `subSession !== null`.
2. **Add `Subscription.onError(cb)` to `README.md` & `frontend-authoring.md`:** Surfaces `Control::subRevoked` and failed reconnect re-subscriptions consistently alongside `ready`, `onGap`, and `unsubscribe`.
3. **Standardize `parentOrigins` across `README.md` and `frontend-authoring.md`.**
4. **Fix async assertion race in Rust `mid_stream_aborted_upload_aborts_staged_write`:** Await `storage.wait_for_abort(&handle).await` before asserting `was_aborted` / `!was_committed`.

### 2-of-3 Strong Consensus
5. **Complete the CDDL & wire terminal rules (`protocol-and-ir-spec.md`):**
   - Define `frame` as the exact 18-variant union and add the 7 referenced helper rules (`endpoint_id`, `principal`, `capability_map`, `session_limits`, `rpc_error`, `allow_spec`, `welcome_body`).
   - Add `contractVersion: tstr` to `SubSession::open` and `{ kind: "err", error: rpc_error }` to `sub_session`.
   - Specify per-variant legal sender for `Control`, `Cancel` racing-reply discard, download-stream lifecycle, post-`sessionRevoked` state (drops to anonymous or `goAway`), symmetric forward-compat unknown-field ignoring for responses/signals (`serverMinor > clientMinor`), `Target.tab` as strictly **Single**, and enumerate `slowConsumer` policies (`disconnect_slow`, `drop_oldest`, `coalesce`).
6. **Fix `listAdded` intra-tenant leak, entity ACL atomicity, and `TodoListView` dense-`rev` gap detection:**
   - Emit `listAdded` via `ctx.emitTo(Target.user(userId), ...)` (or authorized user scope) and assert same-tenant Charlie does NOT receive Alice's private `listAdded` in both Bun and Rust tests.
   - Pass `userId` directly into atomic repository operations (`renameListAtomic`, `listItemsWithRev`) and note `router.revokeSubscriptions(...)` for live entity ACL revocation.
   - In `TodoListView`, check `if (ev.rev > appliedRev + 1) { resync(false); return; }` and note that `seq` catches edge drops while dense `rev` catches end-to-end loss.
7. **Eliminate undeclared `'nativeCloseGuard'` flag:** Gate browser `beforeunload` on `capabilities.has('host', 'beforeClose')` (already declared in `hostService`, `HostService`, and `contract.ir.json`).
8. **Align `LIST_LIMIT_REACHED.details.max` (`Int53` with `min = 1` in Rust, Bun, and IR) and Bun/Rust string scalar-length rule (`defineService` enforces Unicode scalar count for `.min()`/`.max()`).**
9. **Cooperative cancellation contract & commit fence:** Document that server cancellation is cooperative (trips `cancel_token`, terminates `IncomingStream` with `Err`, allows bounded async cleanup for `writer.abort().await`), checks cancel/`authEpoch` before `commit()`, and fences in-flight work on role reductions as well as user/tenant changes.
10. **Complete the `contract.ir.json` types & structural equivalence rule:** Resolve all `$ref`s in the IR example (`ListChangeEvent`, `HandleReq`, `WriteStreamReq`, `WriteStreamRes`), define IR cross-language equivalence as structural equivalence after `$ref` inlining, and add one normative TypeScript `interface` block for the four reserved bridges (`lifecycle`, `capabilities`, `session`, `endpoint`) plus `hostService` vs `hostContract` clarity.
11. **Clean up `authProvider` placement, hybrid cross-origin wording, and close-cohort `(viewId, docId)` binding:** Put `authProvider` on `createIpc` (protocol layer, keeping `Transport` a pure byte pipe), clarify explicit `allowedOrigins` admission for desktop hybrid clients alongside auth, and bind window close cohorts to expected `(viewId, docId)` pairs.

---

## Closing Note
This completes the 3-round adversarial review cycle (maximum 3 loops). All consensus items above will be applied in Draft 4 and pushed as the final v1 design specification.
