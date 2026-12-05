# Round 2 Adversarial Review — Claude Fable 5.2 (Claude, effort: high)

# Round 2 Review — Draft 2 (`25949f7`)

Read-only review of the six scoped files; no shell, no edits. Three external facts were checked on the web (sources at the end). File shorthand: **spec** = `protocol-and-ir-spec.md`, **FE** = `frontend-authoring.md`, **Bun** = `backend-authoring-bun.md`, **Rust** = `backend-authoring-rust.md`.

## 1. Overall Verdict

**Needs targeted polish — not ship-as-is, and not minor, but no re-architecture.**

The architecture is right, and the non-negotiables hold in every document: zero TCP in the shell, WS only outside it, and no IPC-only or WS-only primitive. What remains is four design-level holes, about ten real snippet and parity bugs, and a set of smaller specification gaps. The four design-level holes are:

- sub-session frame ownership,
- a wire spec that is not yet byte-level,
- undefined semantics when a session's principal changes in place,
- signal `seq` scope and the snapshot recipe built on it.

One more focused revision closes all of it.

## 2. Round 1 Fix Verification

| R1 item | Status | What remains |
| :-- | :-- | :-- |
| 1. Reactive capabilities | Frontend fixed; backend parity still broken | Bun and Rust derive capabilities differently, and enforcement is unspecified (§3.8) |
| 2. Iframes | Partial | Child-initiated handshake and reattach are sound; the canonical snippet is unsafe and sub-session isolation is unspecified (§3.1, §3.5) |
| 3. `EndpointId` / `Target` | Mostly fixed | The identity split is clean; target cardinality and endpoint updates are undefined (§3.10, §3.2e) |
| 4. Wire protocol and IR | Partial | Codec, limits, credits, `int53`/`int64`, optional vs nullable are sound; frames are not byte-specifiable (§3.2) |
| 5. Reverse RPC | Mostly fixed | Fail-closed, ref pattern, `callClient`/`callClients`, `ClusterBroker` are sound; aggregation shape and `NOT_FOUND` overload remain (§3.9) |
| 6. Deep links | Fixed | Only `AppRoute` is never defined, and the Android origin caveat applies (§3.14) |
| 7. Auth lifecycle | Partial | Anonymous `Hello`/`Welcome` and `FORBIDDEN` vs `UNAUTHENTICATED` are sound; live principal change and the login path are not (§3.3, §3.12) |
| 8. Signals | Partial | `onSubscribe`, `SubscribeAck`, slow-consumer policy are sound; `seq` scope contradicts delivery scoping and the recipe drops events (§3.4) |
| 9. Streams | Fixed | Commit-on-`StreamEnd{ok:true}` is correct in both backends; the new Rust cancel test is vacuous and the upload result has no frame (§4, §3.2c) |
| 10. Cross-doc / files / media | Mostly fixed | `createIpc`, `waitForReady`, `define_contract!`, `host` naming, `isRpcError`, `ResourceHandle` are unified; new snippet bugs are in §4 |

## 3. Remaining Critical Flaws & Edge Cases

### Design-level

1. **Sub-session isolation rests on an unspecified client relay.** Only `Call`, `StreamOpen`, and `Subscribe` carry `subSession` (spec:54, 57, 62). `CallOk`/`CallErr`, `StreamData`, `StreamEnd`, `Credit`, `Cancel`, `Unsubscribe`, and `Control` do not (spec:55-66), and no relay or ID-translation rule exists.
   - Failure: with a transparent relay, a plugin iframe sends `CallOk { id: 4, output: { allow: true } }` and answers the parent's `beforeClose`. It can equally `Cancel` or `Unsubscribe` the parent's ids, or inject `StreamData` into the parent's upload, which the parent then commits.
   - This contradicts spec:154 ("never enforce iframe permissions solely in client JS").
   - Fix: either carry `subSession` on every frame with server-side ownership checks, or make relay ID-remapping normative. Per-sub-session quotas are also missing, so a plugin can exhaust the parent's `maxConcurrentStreams` and `maxSubscriptions`.

2. **The "normative" wire spec cannot be implemented from the text.** This blocks the Python/C++ journey.
   - a. Frames are "`[tag, ...fields]`" (spec:48) but the fields are shown as maps. If positional, optional fields have no encoding, since null is not absent (spec:39-41). Variant discriminators for `Control`, `SubSession`, and `StreamEnd` are undefined (spec:59, 66, 67).
   - b. Reserved bridges have no wire or IR definition: `lifecycle.ready`, `reportBootFatal`, `ackDeepLink`, deep-link delivery, `session.reauthenticate`, grant minting.
   - c. A client-to-server stream's `output` (Bun:168) has no frame; `StreamEnd` carries no output (spec:59).
   - d. `Hello` rejection is "`CallErr`/`GoAway`" (spec:140), but `CallErr` needs an `id` that `Hello` lacks, and `GoAway` has no `details` for `minClientVersion`.
   - e. No frame updates `EndpointId`, yet `endpoint` "updates automatically on tab tear-off" (README:106); `SessionUpdate` carries only principal and capabilities.
   - f. `resumeToken` appears in spec:52-53 and is never defined, although teardown purges everything (spec:133).
   - g. Encoding must be schema-directed and the spec does not say so. A JS `100` for a `float64` field would otherwise go out as a CBOR integer and fail a strict Rust `f64` decode.
   - Fix: a CDDL appendix plus test vectors.

3. **In-place principal change has no defined effect on live state.** `session.reauthenticate`, `SessionUpdate`, and `SessionRevoked` (spec:151) say nothing about existing subscriptions, in-flight calls and streams, issued `ResourceHandle`s, or iframe grants.
   - Grants are scoped to `parentSessionId` (spec:154), which survives re-authentication. An iframe granted under user A keeps working after logout or a switch to user B.
   - Subscriptions authorized once in `onSubscribe` (Bun:263-273) are never re-checked after a role change.
   - It is also unstated whether the token is re-sent in `Hello.auth` on reconnect; if not, every WS reconnect silently drops to anonymous.

4. **Signal `seq` scope contradicts delivery scoping, and the canonical recipe loses events.**
   - a. `seq` is per `(service, signal, topic)` (spec:65, 72), but delivery is tenant-filtered (spec:152) and `emitTo` targets one view (Bun:454). Every tenant shares topic `{}` for `listAdded`, so Bob sees a gap on each of Alice's emits: a resync storm and a cross-tenant activity side channel. `seq` must be per subscription.
   - b. FE:199-200 keeps one `appliedRev` high-water mark across two independently ordered signals. `itemToggled` rev 6 arriving before `itemAdded` rev 5 permanently drops the add.
   - c. `itemToggled` is `coalesce` (Bun:121) on topic `{listId}`, so a slow consumer loses item A's toggle when B's follows. Only `subAdded.onGap` is wired (FE:244).
   - d. `sub.ready` is one-shot. The resync on `reconnected` (FE:243) reads the snapshot without waiting for re-subscription acks.
   - Fix: one `itemChanged` signal per list, per-subscription `seq`, and a rule that `reconnected` fires after re-acks.

### Security

5. **The canonical iframe snippet is unsafe and breaks the three-stage journey.**
   - FE:531 ships `sandbox="allow-scripts allow-same-origin"`, the exact combination FE:498 warns about. The origin check runs in `useEffect` (FE:511-513), after the iframe is committed and loading. A same-origin `src` has already escaped; validate during render.
   - FE:544 hard-codes `parentOrigin: 'https://app.example.com'`. The same plugin hangs forever on localhost (`http://localhost:5173`) and desktop (`app://main`).
   - The per-plugin scheme `app-plugin-<id>://` (spec:157, FE:498) is, from my knowledge of Chromium and WebView2 and not checked here, not registrable for dynamically installed plugins, because schemes are fixed at startup. Use `app-plugin://<id>/`.

6. **`getResourceUrl` has no origin-isolation rule.** The desktop form is a "scoped host scheme URL" (FE:138). If it is served under `app://main/`, a user-supplied HTML file opened top-level runs in the allowlisted origin and receives the host transport (spec:146). The spec should require a distinct non-allowlisted origin, `nosniff`, and attachment or sandbox headers.

7. **The Bun dev server listens on all interfaces with an owner principal.** `Bun.serve({ port: 3000 })` (Bun:531) defaults to `0.0.0.0`, and `authenticate` returns owner unconditionally (Bun:528). `Origin` only constrains browsers, so any LAN client forging it gets owner over `./dev-workspace`. Rust binds `127.0.0.1` (Rust:623). Add `hostname: '127.0.0.1'`.

### Semantics

8. **Capability derivation still diverges between Bun and Rust** (R1 item 1, not closed).
   - Bun uses an `undefined` handler plus `canAccess` (Bun:333-339). Rust uses only `is_capability_enabled`, which defaults to `true` (Rust:223-226) and is absent from `HostService` (Rust:294-310).
   - Failure: a Rust host impl that does not override `open_view` advertises `host.openView`. `openQuickAdd` (FE:479) then throws `CAPABILITY_UNAVAILABLE` instead of falling back.
   - It is unspecified whether the filter is enforced at dispatch or only advertised.
   - Stages 1 and 2 leave `host` unmounted (Bun:476, Rust:641), but the contract has no service-level `optional`. `host.on.filesDropped` (FE:462) is ungated.

9. **Composition modes hard-code field names and the output shape is inconsistent.** `mode: 'all'` "aggregates `{ allow, reasons }`" (FE:266), while the contract output is `{ allow, reason? }` (Bun:212, Rust:263). It is undefined how two guards reduce to one output. Separately, `NOT_FOUND` means both "no handler" and "entity missing" (spec:94) and is treated as allow (Bun:438, Rust:544). A guard whose inner RPC throws `NOT_FOUND` therefore closes a dirty window. Add a distinct `NO_HANDLER` code.

10. **`Target` cardinality is undefined.**
    - `active` vs `activePrimary` is never defined in any guide.
    - No guide says which constructors are single-target.
    - No guide says whether `view` or `window` includes iframe sub-sessions.
    - No rule resolves `activePrimary(userId)` in SaaS with two focused devices.
    - "Server-deduplicated in browsers" for `windowId` (spec:121) is unexplained.
    - Browser `viewId` durability is unspecified: a duplicated tab copies `sessionStorage`, so two sessions can share one `viewId`.

11. **Emit-after-commit propagates broker failure as RPC failure.** Bun:298 awaits the emit and Rust:393 uses `?`. A Redis blip returns `INTERNAL` for a committed write. An idempotent retry then sees `created = false` and never emits. With per-subscription `seq`, nothing detects the loss. Make it best-effort with logging, or use an outbox.

12. **The login journey has no end-to-end path.**
    - Middleware exempts a phantom `auth` service (Bun:499, Rust:577) that is in no contract.
    - Cookie login cannot use `reauthenticate({ token })` with HttpOnly cookies.
    - `AuthGate` renders `LoginScreen` before `Welcome` (FE:401), so it flashes on every load, including desktop.
    - `authenticate` returns `null` on desktop (Bun:604, Rust:687) but an anonymous object on WS (Bun:563). Whether `null` means reject or anonymous is undefined.
    - Rust shows no `revoke_sessions` and no signature for `verify_session_in_hello` (Rust:650).

### Smaller gaps

13. **Unconditional `beforeunload`** (FE:291-294) also runs in the shell, alongside the host's `beforeClose`, with engine-dependent double prompts. No capability tells the app that the host owns close.
14. **`app://main` as a standard secure origin** (spec:158) is, per secondary sources, not achievable on the stock Android System WebView, which treats only `https`, `http://localhost`, and `file` as secure. This is moot if the framework bundles its own engine. Otherwise `'app://main'` must not be hard-coded (Bun:604, Rust:686); expose `shell.appOrigin`.
15. **Hybrid mode** (FE:556-559): SaaS `allowedOrigins` (Bun:558) rejects `app://main`. `createIpc(hostContract)` in a plain browser with no fallback has undefined behaviour.
16. **Dialog result** (FE:483-490) subscribes to `viewClosed` after `openView` returns. That is a lost-wakeup race against the guide's own subscribe-first rule, and the promise never rejects on disconnect.
17. **`host` contract ownership**: it is app-authored (Bun:173) yet implemented by the framework (`createDesktopHostService(shell)`, Bun:595). The framework has to own and export it.
18. **`idempotencyKey`** exists both as a DTO field (Bun:82) and a `Call` frame field (spec:54). Nothing says which is canonical or whether the client auto-retries.

## 4. Remaining Cross-Document Contradictions & Snippet Bugs

| Where | Bug |
| :-- | :-- |
| Bun:64-67 vs FE:185 | `ItemEvent` is exported as a const only; `import type { ItemEvent }` used as a type is TS2749 |
| Bun:181 | `z.record(z.unknown())` is invalid in Zod 4; single-argument form was removed |
| spec:202 vs Bun:181, 187, 194, 199 and Rust:254, 259, 270 | The IR has no `unknown`, `record`, or JSON type, and no mapping for `z.number()`, yet the canonical `host` contract uses all of them |
| FE:623 vs Bun:298, 397 | Mock calls `ctx.emit('listAdded', payload)` with two arguments; the API takes `(signal, topic, payload)` |
| FE:637-639 vs spec:73, Bun:652 | The test asserts the signal arrived before `CallOk` with no flush barrier, the ordering the spec says not to assume |
| FE:348/357 vs 243/248 vs 391-395 | `.on.*` return types disagree: `lifecycle.on.deepLink` returns `{ unsubscribe }`, while the others must return functions for `useSyncExternalStore` and `useEffect` |
| spec:72 vs FE:244 | `on.gap` vs `sub.onGap` |
| README:88 vs FE:542 | `pluginContract` vs `appContract` |
| FE:459 | `Target.view(scope, viewId)` is a leftover; everywhere else it is `userId` |
| Bun:65, 71, 95, 110, 168 vs Rust:101, 119, 125, 131, 216 | Constraints differ (`min: 1`/`min: 0` vs unconstrained `Int53`/`u32`), so the two "identical" contracts emit different IR |
| Rust:742-761 | `aborted_upload_never_commits` cancels before sending, so the server-side abort path may never run; cancel mid-stream and assert the staged write was aborted |
| spec:177 vs 181 | The IR key `optional` means capability-optional on a call and absent-allowed on a field |
| spec:70 | The priority list omits `CallOk`/`CallErr`; a reverse-call reply can queue behind bulk `StreamData` and trip the 3 s fail-closed timeout |
| Bun:311-313, Rust:402-404 vs Bun:267-272 | `listItems` checks tenant only, while the matching signal checks `canAccessList`: the intra-tenant leak the signal fix was for |
| Rust:592, 641, 679 | `AppDeps.host_service: Option<_>` in `app-core` needs a concrete type that lives in `app-desktop`; `None` in prod cannot infer, and async-fn traits are not dyn-compatible |
| FE:392-400; README:99; Rust:223 | `lifecycle.state` values, `AppRoute`, and `SessionInfo` are used but never defined |

## 5. DX Assessment (Humans & AI Agents)

- **Strong:** the single bootstrap file, proxy shape, `isRpcError`, and commit-on-clean-`StreamEnd` are easy to get right. The fail-closed close guard and the checklists help too. An agent can produce a correct CRUD and stream app from these guides.
- **Agent traps:** the canonical snapshot recipe and the iframe snippet are the two most-copied blocks, and both are wrong (§3.4, §3.5). The three `.on.*` return shapes and the two `emit` arities will be reproduced verbatim.
- **Ambiguity:**
  - Nothing says what happens when a non-portable Zod node such as `.refine()` or `z.date()` reaches `defineContract`: a type error, a load-time throw, or silent divergence.
  - Reserved names (`session`, `endpoint`, `lifecycle`, `capabilities`) colliding with app services are not addressed.
  - In `stack` mode, "most recently focused/registered" (FE:265) names two different orders.
- **Rust:** `authorize_subscribe(signal: &str, topic: &TopicValue)` (Rust:169) trades the Bun typed map for string dispatch. A typo fails closed, so it is safe but silent.
- **Over-engineering:**
  - Deterministic CBOR buys nothing here, since nothing hashes or signs frames, and costs per-frame key sorting. Ordinary definite-length CBOR with duplicate-key rejection would do.
  - `grantToken` round-trips to the server that minted it. `SubSession.Open { allow }` would suffice outside nested frames.
  - "Default-deny `lifecycle`/`handle.*`" is vacuous when `allow` is already an allowlist.

## 6. Prioritized Recommendations

**P0 — before calling the spec normative**
1. Add CDDL and test vectors covering frame layout, discriminators, reserved bridges, upload-result frame, `Hello` rejection, endpoint update, and `resumeToken` (or delete it) (§3.2).
2. Put `subSession` on every frame with server ownership checks, or specify relay ID-remapping and per-sub-session quotas (§3.1).
3. Define principal-change semantics: purge or re-authorize subscriptions, cancel calls and streams, revoke grants and handles, and state how auth is replayed on reconnect (§3.3).
4. Make `seq` per subscription and rewrite the recipe around one ordered change signal, `onGap` on every subscription, and `reconnected` after re-acks (§3.4).

**P1 — security and parity**
5. Fix the iframe snippet (render-time validation, no `allow-same-origin` by default, non-hard-coded `parentOrigin`, host-based plugin origins) (§3.5).
6. Require resource-URL origin isolation (§3.6) and bind the Bun dev server to loopback (§3.7).
7. Use one capability rule in both backends, enforced at dispatch, and add service-level `optional` (§3.8).
8. Define the `all`/`stack` reducer and output shape, add `NO_HANDLER` (§3.9), and publish a `Target` cardinality table (§3.10).
9. Provide a real login path, a pre-`Welcome` loading state, and one `authenticate` shape with explicit reject vs anonymous (§3.12).

**P2 — snippet sweep**
10. Fix every row in §4, then the smaller gaps in §3.11 and §3.13-18.

Sources:
- [Zod 4 changelog — `z.record()` single-argument removal](https://zod.dev/v4/changelog)
- [Bun HTTP server docs — `hostname` default](https://bun.com/docs/runtime/http/server)
- [tauri-apps/wry #1709 — Android secure context](https://github.com/tauri-apps/wry/issues/1709)
- [water-rs/waterui #586 — Android local asset origin](https://github.com/water-rs/waterui/issues/586)
- [androidx `WebViewAssetLoader` source](https://android.googlesource.com/platform/frameworks/support/+/f2e05c341382db64d127118a13451dcaa554b702/webkit/webkit/src/main/java/androidx/webkit/WebViewAssetLoader.java)