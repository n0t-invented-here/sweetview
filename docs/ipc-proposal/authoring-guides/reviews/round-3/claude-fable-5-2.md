# Round 3 Adversarial Review — Claude Fable 5.2 (Claude, effort: high)

# Round 3 (Final) Design Review — Draft 3 (`c03d101`)

Short file names below: `spec` = `protocol-and-ir-spec.md`, `fe` = `frontend-authoring.md`, `bun` = `backend-authoring-bun.md`, `rust` = `backend-authoring-rust.md`.

## 1. Overall Verdict

**Ship after minor targeted fixes.** The architecture is sound and no non-negotiable constraint is violated: no local TCP in the shell, no IPC-only or WS-only protocol feature, Bun-first throughout. Every Round 2 consensus item is present in Draft 3.

Seven load-bearing defects remain. None needs re-architecture; each is a fix of a few lines to a paragraph:

- **Two canonical samples are wrong** in ways agents will copy: a same-tenant data leak (3.1) and silent client divergence after a lost signal (3.2).
- **Five places where the normative spec is not yet implementable or safe as written** (3.3–3.7).

## 2. Round 2 Fix Verification

| Round 2 item | Status | Evidence | Residual |
| :--- | :---: | :--- | :--- |
| 18-frame CDDL, tags 0–17 | ✅ | spec:59-147 | Seven referenced rules undefined (3.4) |
| `StreamOpenOk` | ✅ | spec:102-103, 151 | — |
| Directional `StreamEnd { ok, output? }` | ✅ | spec:106-110, 152-153 | No lifecycle bullet for download streams (3.5) |
| `HelloErr`; `grantToken` and `resumeToken` removed | ✅ | spec:84-85, 244 | — |
| `Control::endpointUpdate` | ✅ | spec:133; fe:502 | — |
| `subSession` on every frame | ✅ | spec:55-56, 60 | Who stamps the tag is unspecified (3.3) |
| `authEpoch` fencing | ✅ | spec:77, 134-135, 246-247; bun:560; rust:677 | State after `sessionRevoked` undefined (3.5) |
| Per-subscription `seq` | ✅ | spec:125 | Gap semantics undefined (3.2) |
| Single ordered `listChanged` feed | ✅ | fe:226; bun:65-69; rust:126-132 | Sample ignores `rev` gaps (3.2) |
| `reconnected` fires after re-acks | ✅ | spec:157; fe:255-257 | References `sub.onError`, which does not exist (4) |
| `NO_HANDLER` | ✅ | spec:179; bun:398, 429; rust:549, 568 | — |
| `mode: 'all'` → `Output[]` | ✅ | fe:279; bun:425-428; rust:542-548; spec:302 | — |
| `Target` cardinality table | ✅ | spec:215-228 | `Target.tab` is "Single/Multi" (spec:226) |
| `shell.appOrigin` | ✅ | spec:26-30; bun:576-579; rust:703-712 | — |
| Isolated `getResourceUrl` origin | ✅ | spec:252; fe:142; bun:328, 582; rust:440, 716 | — |
| `createUploadHandle` | ✅ | fe:156; bun:144-147; rust:199-206, 429-432 | — |
| `awaitViewClosed` | ✅ | fe:504-517; bun:189; rust:292 | — |
| `127.0.0.1` dev bind | ✅ | bun:521; rust:639; fe:62; spec:248 | — |
| `idempotencyKey` as call option | ✅ | spec:193; fe:80-83; bun:253; rust:363 | — |
| Rust `#[ipc::dto]`, `Send` desugaring | ✅ | rust:58-59 | — |
| `BoxedHostService` | ✅ | rust:292, 578-609, 668, 718 | — |
| Async `writer.abort().await` | ✅ | rust:499-503 | Depends on an unstated no-drop contract (3.6) |
| Mid-stream cancel test | ✅ | rust:774-808 | Final assertion is racy (3.6) |
| Intra-tenant ACL tests | ✅ | bun:614-650; rust:746-772 | Cover `listChanged` only; `listAdded` leaks (3.1) |
| Contract IR completion | ⚠️ partial | spec:260-316 | `_capabilities` named but never defined (spec:230); IR identity claim unachievable (3.7) |

## 3. Remaining Load-Bearing Issues

### 3.1 `listAdded` leaks private lists to every user in the tenant
- **Where:** bun:232-234 and bun:265-269; rust:346 and rust:372-376.
- **Defect:** `listAdded` is authorised for any authenticated user and emitted with tenant scope on topic `{}`, carrying the full `TodoList` (id, name).
- **Why it contradicts the design:** lists are per-user ACL'd everywhere else (`listLists(tenant, user)` at bun:243; `canAccessList` at bun:237). In the docs' own test, same-tenant Charlie is `FORBIDDEN` on Alice's list, yet he receives "Private" by subscribing to `listAdded({})`.
- **Test gap:** both isolation tests exercise only `listChanged` (bun:637-644; rust:764-766).
- **Fix:** emit with `ctx.emitTo(Target.user(userId), ...)` or key the topic by user, and add a `listAdded` negative assertion for Charlie in both tests.

### 3.2 Signal loss is undetectable and the canonical sample diverges silently
- **Spec gap:** `seq` is per `subId` (spec:125), so it is assigned at the delivering edge. It cannot reveal an event that never reached that edge.
- **Backends are told to create that case:** both guides instruct swallowing post-commit emit failures (bun:263-269; rust:371-376).
- **`onGap` has no trigger:** the only `slowConsumer` value shown anywhere is `disconnect_slow` (spec:286), which never skips a `seq`. No other policy is enumerated.
- **Sample defect:** `applyChange` (fe:210-212) drops `rev <= appliedRev` but accepts any forward jump. After one lost `added` event the view is wrong until the next reconnect, despite the "mathematically race-free" claim (fe:192).
- **Fix:**
  - In the spec, enumerate the `slowConsumer` policies and say which ones skip `seq`.
  - State that `seq` covers only edge-to-client delivery and that end-to-end integrity is the app-level dense `rev`.
  - In the sample, add `if (ev.rev !== appliedRev + 1) { resync(); return; }`.

### 3.3 The authority that stamps and allocates `subSession` is unspecified
- **Where:** spec:56, 140-146, 250; fe:527, 547-549.
- **Defect:** the server enforces isolation per `(sessionId, subSession)`, but child frames reach it through the parent's `MessagePort` relay on one pipe. Nothing says who writes the header slot or who allocates the numbers, including for nested `parentSubSession`.
- **Consequence:** if a child-supplied tag is forwarded verbatim, a plugin can send `[tag, null, …]` and act as the top-level session.
- **Fix:** one normative sentence. The relay owning the port MUST allocate the number and MUST overwrite the `subSession` slot on every child frame; the child always speaks as `null` and never sees its number.

### 3.4 The CDDL references seven rules that are never defined
- **Where:** `endpoint_id`, `principal`, `capability_map`, `session_limits` (spec:78-81); `rpc_error` (spec:85); `allow_spec` (spec:142); `welcome_body` (spec:144).
- **Partly covered:** `endpoint_id` and `rpc_error` have TS interfaces in §4 and §5.
- **Not covered anywhere:** `capability_map`, `session_limits`, `allow_spec` and `welcome_body` have no normative shape. A polyglot server cannot emit a `Welcome` the TS client will decode.
- **Fix:** add the seven rules, with exact `limits` field names and the `{ service: { calls, streams, signals, clientCalls } }` shape for capabilities and grants.

### 3.5 Terminal-state wire ambiguities
| Ambiguity | Where | Sentence needed |
| :--- | :--- | :--- |
| Is `Cancel` acknowledged, and what happens to a `CallOk` that crosses it? | spec:113-114; fe:106 | `Cancel` is terminal for the sender; a late terminal frame for that id MUST be discarded |
| Download stream lifecycle | spec:150-153 (only Upload and Duplex are described) | Client half is implicitly closed at `StreamOpen`; the server's `StreamEnd` closes the stream |
| Rejecting `SubSession::open` (quota, bad `allow`, id in use) | spec:141-146 | Add an error variant, or define `close` as the rejection and carry an `rpc_error` |
| Session state after `sessionRevoked` | spec:135; fe:405, 413 | Say whether the session continues as anonymous or closes with `goAway`; the frame carries no principal or capabilities |
| Unknown fields in responses and signals | spec:39 (requests only) | Decoder ignores unknown fields when the peer's minor is higher than its own |
| `Target.tab` cardinality | spec:226 | Pick one; `callClient` and `callClients` take different target types |

### 3.6 Rust async abort depends on a contract nobody states
- **Where:** rust:484-503.
- **Defect:** `writer.abort().await` only runs if the router does not drop the handler future on `Cancel`, disconnect or `authEpoch` fencing. Dropping the future is the default Tokio idiom and silently restores the abort-in-`Drop` problem Round 2 removed.
- **Fix:** state normatively that cancellation is cooperative: the router trips `cancel_token`, ends `IncomingStream` with `Err`, and drops the future only after a bounded grace period.
- **Test:** rust:804-807 asserts `was_aborted` immediately after the client-side `Cancelled`, which races the server-side abort. Use an awaitable such as `storage.wait_for_abort(&handle).await`.

### 3.7 "One identical Contract IR" is not achievable as specified
- **Where:** spec:258.
- **Type naming:** the example inlines `createList.input` (spec:275-277) while Rust names it `CreateListReq` (rust:81-85). It also uses `HandleReq` (spec:294) where Rust has `ReadStreamReq` (rust:223) and Bun has an anonymous object (bun:163).
- **Dangling refs:** `ListChangeEvent`, `HandleReq`, `WriteStreamReq` and `WriteStreamRes` are referenced but absent from `types` (spec:306-312).
- **Fix:** define equivalence as structural after `$ref` inlining, or specify a canonical naming rule, and complete or label the excerpt.

## 4. Remaining Cross-Doc / Snippet Contradictions

| Contradiction | Citations | Fix |
| :--- | :--- | :--- |
| `sub.onError` is referenced but `Subscription` is `{ ready, onGap, unsubscribe }`; the client has no surface for `subRevoked` or a failed re-subscribe | spec:157, 136 vs README:95, fe:190 | Add `onError(cb)` to `Subscription` in all docs, or remove the reference and define the alternative |
| Iframe option name differs | README:89 `parentOrigin` vs fe:572 `parentOrigins` | Use `parentOrigins: string[]` everywhere |
| `nativeCloseGuard` exists only on the Bun side and is not a call, stream, signal or clientCall, so the IR cannot express it; a Rust-backed shell would report `false` and double-prompt | bun:189; fe:281, 304, 700 vs README:49, rust:292, spec:299-303 | Add it to the Rust and README lists and give the IR a capability-flag kind, or gate on `has('host', 'beforeClose')` |
| String length parity: `z.string().min(n)` counts UTF-16 units, IR `minChars` counts Unicode scalars; an 8-unit emoji password passes Bun and fails Rust | bun:145, 179 vs spec:316, rust:201, 273-275 | Reject raw `z.string().min/max` as non-portable, or state that `defineService` re-implements them as scalar counts |
| Integer bound leftover from the Round 2 sweep: Rust `max: u32` implies an upper bound of 4294967295 (rule at rust:70), Bun and the IR have none | rust:136 vs bun:74, spec:268 | Use `Int53` in Rust or add `max` in Bun and the IR |
| `hostContract` is described as a service that apps "compose into their contract", while Bun composes `hostService` and the hybrid example passes `hostContract` to `createIpc` | README:49 vs bun:193, fe:584-589 | State that both exports exist and which is which |
| `session.ready` and `capabilities.ready` are used as booleans, while `sub.ready` is a `Promise<void>` and `lifecycle.ready()` is an RPC; none of the reserved bridges has a type definition | fe:410; README:98-99 vs fe:190, 236 | Add one normative TS `interface` block for the four reserved bridges |

No contradictions were found in transport selection, stream call shapes, reverse-call result shapes, `Target` usage, router composition, or the three deployment stages across Bun, Rust and the frontend.

## 5. Final Human & AI-Agent DX Verdict

**Human DX: ready.** One bootstrap file, synchronous proxies, a single `Subscription` shape, and zero-line stage transitions are coherent and consistently demonstrated. The DO / DO NOT checklists match the body text.

**AI-agent DX: ready once the copy-paste hazards are fixed.** Agents reproduce canonical samples verbatim, so 3.1 (ACL leak) and 3.2 (silent divergence) will propagate into every generated app, and the name mismatches in section 4 (`parentOrigin(s)`, `sub.onError`, `nativeCloseGuard`, `session.ready`) will produce confident wrong code. A typed interface block for the reserved bridges is the highest-leverage single addition.

**Implementer DX (polyglot): not yet.** A Python or Go server cannot be built from the spec alone until 3.3, 3.4 and 3.5 land; the frame grammar is otherwise complete and unambiguous.

Fix 3.1–3.7 and the section 4 table and Draft 4 can serve as the target design spec without another adversarial round.
