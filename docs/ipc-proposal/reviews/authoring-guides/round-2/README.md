# Round 2 Adversarial Reviews — Synthesis & Action Plan

Three independent, clean-slate, read-only adversarial reviews were conducted on Draft 2 (`25949f7`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Needs minor targeted polish | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Needs targeted polish (no re-architecture) | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Major design flaws remaining (wire/auth/iframe/flow holes) | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

All three reviewers confirmed the core architecture, zero-TCP desktop invariant, transport invariance, and DX layering are solid, and independently converged on a tight, localized set of protocol, security, and cross-doc defects introduced or left incomplete in Draft 2.

---

## Summary of Consensus Findings (Round 2)

### Unanimous (3/3) & Strong Consensus (2/3) Items to Fix in Draft 3

1. **Complete the Wire Protocol & Contract IR (`protocol-and-ir-spec.md`):**
   - Provide an explicit **CDDL frame grammar** (`[tag, subSessionOrNull, { ...fields }]` with explicit discriminators for `Control` and `SubSession`), schema-directed definite-length CBOR (dropping unnecessary deterministic key sorting while keeping duplicate-key rejection & strict numeric typing), and sidecar length-prefixed framing for byte-stream pipes.
   - Fix **upload & duplex stream framing**: add `StreamOpenOk { id, initialUploadCreditBytes }`, make `StreamEnd { id, ok: true, output? }` a **directional half-close** (carrying upload `output` on server reply; duplex closes when both sides send `ok: true`; `ok: false`/`Cancel` aborts both sides), define the byte-credit overrun rule (1 frame allowed whenever `credit > 0`, counting CBOR payload bytes), and add `CallOk`/`CallErr` to high-priority control scheduling.
   - Add **`HelloErr { error }`** (removing invalid `CallErr` without an `id`), `details?` on `Control::GoAway`, and **`Control::EndpointUpdate { endpoint }`** (for tab tear-off updates to `ipc.endpoint`). Remove the dangling `resumeToken` field.
   - Complete the **Contract IR**: add `streams`, `clientCalls`, reserved bridges (`_lifecycle`, `_session`, `_capabilities`), `map`/`record`, `dynamic` (`CborValue`/`CborMap`), `uint64`, rename call-level `optional` → `optionalCapability`, define `AppRoute`/`SessionInfo`/`lifecycle.state`, clarify minor-version forward compatibility (`effectiveMinor = min(clientMinor, serverMinor)`), and specify load-time rejection of non-portable Zod nodes (`.refine()`, `.transform()`, `z.date()`).
2. **Fix `SubSession` Multiplexing & Iframe Security:**
   - Carry `subSession` on **every** multiplexed frame with server-side ID/subId isolation and per-sub-session quotas (`maxConcurrentStreams`, `maxSubscriptions`).
   - Remove redundant `Hello.grantToken` and unspecified grant-minting RPC: `SubSession::Open { subSession, parentSubSession?, allow, targetOrigin, frameLabel?, docId }` runs over the authenticated parent transport, monotonically intersecting ancestor grants; `SubSession::Ready` wraps the complete `Welcome` payload. State clearly that tunneled `SubSession` `origin` is parent-asserted (`'null'` for opaque sandboxes).
   - Fix `PluginFrame`: validate origin **during render** (never after mount in `useEffect`), remove `sandbox="allow-scripts allow-same-origin"` from the default example, verify `event.source === iframeEl.contentWindow`, retry child `@mrowr/ipc:frame-ready` until `MessagePort` receipt, accept `parentOrigin: string[]` / env origin, and use `app-plugin://<id>/` (not dynamically registered schemes).
3. **Define Mid-Session Principal Changes & Complete Login Flow:**
   - Introduce monotonic `authEpoch` on every session: `session.reauthenticate`, `Control::SessionUpdate`, and `Control::SessionRevoked` increment `authEpoch`, fence/cancel old-principal calls/streams, re-authorize or purge active subscriptions, tear down attached `SubSession`s, and invalidate principal-bound handles atomically.
   - Support both token re-auth (`session.reauthenticate({ token })`, replayed on reconnect via `authProvider`) and `HttpOnly` cookie re-auth (`session.reauthenticate({ reconnect: true })`), unify `authenticate` return semantics (`null` = reject with `HelloErr`; `Principal.anonymous()` = accept anonymous session), include a concrete `auth` login path, add a pre-`Welcome` loading state to `AuthGate`, and add `router.revoke_sessions` to Rust.
4. **Fix Signal `seq` Scope, Single Ordered Feed, & Entity ACL Parity:**
   - Make `seq` **per-subscription** (`subId`) — eliminating cross-tenant gaps on `{}` topics.
   - Replace split `itemAdded`/`itemToggled` topics in `TodoListView` with a single ordered `todos.on.listChanged({ listId })` feed (eliminating cross-topic `appliedRev` drops and `coalesce` loss).
   - Normatively guarantee `lifecycle.on.reconnected` fires **only after** auto-resubscribe `SubscribeAck`s complete (making reconnect snapshot resync race-free).
   - Pass `ctx.auth.userId` into `listItems` and `renameList` (matching `onSubscribe`'s `canAccessList` ACL), treat post-commit broker emit failures as logged best-effort / outbox rather than failing a committed write, and add a same-tenant unauthorized subscriber to both isolation tests.
5. **Fix Reverse RPC Aggregation, `NO_HANDLER`, `Target` Cardinality & Window Close Safety:**
   - Add standard error code **`NO_HANDLER`** (distinct from entity `NOT_FOUND`) so an entity-missing error inside a close guard never fails open.
   - Make `mode: 'all'` return **`Output[]`** (eliminating `{ allow, reasons }` vs `{ allow, reason? }` contradiction), define `mode: 'stack'` explicitly as LIFO registration order, and publish a normative `Target` cardinality table (`Target.window` defaults to `frameId === 'main'` so hung iframes cannot veto window close).
   - Document authoritative host window-tab cohorts (missing/crashed expected view = veto), gate browser `beforeunload` on `!capabilities.has('host', 'nativeCloseGuard')` (avoiding double prompts in desktop shells), and clarify multi-device SaaS `Target.activePrimary` tie-breaking.
6. **Platform-Accurate Secure Origins, Resource URL Isolation, Handle Acquisition & Loopback Dev:**
   - Replace hardcoded `'app://main'` with `shell.appOrigin` (platform-valid secure standard origin: `https://app.localhost` via Android `WebViewAssetLoader` + `WebViewCompat.WebMessageListener`, secure registered scheme on Chromium/WebView2, honest `WKWebView` caveat).
   - Require `files.getResourceUrl` to serve user content from a **separate, unprivileged, non-allowlisted origin** with `X-Content-Type-Options: nosniff`, and add `files.createUploadHandle` so browser drag-drop / `<input type="file">` has a complete acquisition path.
   - Bind Bun dev server to `hostname: '127.0.0.1'`.
7. **Fix Modal Dialog Close Race, Deep Links & `idempotencyKey` Duplication:**
   - Replace subscribe-after-`openView` with `host.awaitViewClosed({ viewId }, { signal })` backed by an atomic completion record created in `openView` (zero lost-wakeup race, rejects on disconnect).
   - Specify deep-link delivery accurately as **at-least-once with idempotent routing**, tighten route validation beyond `startsWith`, and note Universal/App Links domain association separately from `urlScheme`.
   - Unify `idempotencyKey` as a protocol call option (`{ idempotencyKey }` → `ctx.idempotencyKey` / `ctx.idempotency_key()`) instead of duplicating it in both DTO and `Call` frame; distinguish `idempotent: true` from `idempotencyKey: true`.
8. **Cross-Doc Parity & Snippet Sweep:**
   - Unify capability enforcement at dispatch + service-level `optional: true` on `host` (gating `host.on.filesDropped` on capability; making framework own `hostContract` cleanly).
   - Unify `.on.*` return shapes (all local/lifecycle/reserved hooks return `() => void`; all server signals return `Subscription` with `ready`, `onGap`, `unsubscribe`).
   - Fix all Bun & Rust snippet bugs: `export type ItemEvent`, Zod 4 `z.record(z.string(), t.dynamic())`, strict objects, matching integer min/max constraints in Bun/Rust/IR, explicit async `writer.abort().await` in Rust `write_stream`, `#[ipc::dto]` non-null `Option<T>` deserializer note, `Send` trait bounds (`#[ipc::service]` desugaring), `BoxedHostService` / dyn dispatch for optional `host_service`, missing Rust imports (`AsyncWriteExt`, `desktop-common-ipc` in `app-server`), `--ir` check in CI, `#[ipc::signal]`/`#[ipc::client_call]` naming in `README.md`, `call_client` `&()` consistency, mid-stream Rust upload-abort test, `frontend-authoring.md` mock `ctx.emit` arity + `flushSignals()`, and `Target.view(userId, viewId)`.

### Points Rejected / Right-Sized
- **Full machine-checked executable conformance test harness / binary test-vector suite (Sol #6.3):** Out of scope for this design-only task (the prompt explicitly forbids writing implementation code). We will include crisp, normative **CDDL frame grammar + complete example `contract.ir.json`** so implementers have an unambiguous spec ready to build conformance tests against.
- **Keep hybrid desktop + remote SaaS example (`hostIpc` + `cloudIpc`):** Sol questioned `cloudIpc` using `wss://` in a desktop app; however, the non-negotiable constraint is **zero local TCP/WebSocket for desktop IPC** — connecting from a desktop app to a *remote cloud SaaS server* over `wss://` is normal outbound client networking, while local host IPC stays 100% zero-TCP native webview! We will clarify this explicitly and show `hostIpc` failing closed (no WS fallback) if native injection is absent.
