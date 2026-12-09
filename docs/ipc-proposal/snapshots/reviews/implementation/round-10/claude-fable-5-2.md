# Implementation Review Round 10 (`c7845a8`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r10 c7845a8 (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A90c1619b-38ef-4e60-b56b-d987d37ff465)`

---

**Do not sign off**

Two public-API signatures in the blueprint contradict guide code that must compile, and several gaps would fail honest workloads or leave exit gates vacuous. The core protocol (framing, stream state machines, lock order, revocation fence, Axum 0.8 handler, `RpcStream::from_reader`) held up: I found no deadlock or auth-bypass hole.

## Blockers

1. **`RpcError::domain` cannot compile against the Rust guide.**
   - `runtime-rust.md:66` specifies `domain(code: &'static str, message, details: Option<Value>)`, and `contracts-and-codegen.md:156` has `into_rpc_error(self)` with no message source.
   - `backend-authoring-rust.md:221` calls `RpcError::domain(TodosError::ListLimitReached { max }, "Maximum of 100 lists.")`: two arguments, the first an enum value.
   - The M6a gate (`conformance-and-milestones.md:86`) compiles this fixture.
   - Fix: `pub fn domain<E: IpcErrorEnum>(err: E, message: impl Into<String>) -> Self`, with `IpcErrorEnum` exposing `code()` and `details()`; keep the raw three-argument form `#[doc(hidden)]`.
   - Also specify the `error = TodosError` service argument (`backend-authoring-rust.md:111`), which `contracts-and-codegen.md:160` never defines.

2. **The `isRpcError` surface contradicts the guides.**
   - `contracts-and-codegen.md:110` defines only `isRpcError(err)` and `isRpcError(err, service)`, the latter narrowing `err.code` to the service's declared `errors` union.
   - The code-string overload is missing, but `guides/README.md:59` and `backend-authoring-bun.md:279` use `isRpcError(err, 'NO_HANDLER')`.
   - `frontend-authoring.md:448-452` compares `err.code` to `'UNAUTHENTICATED'`, `'FORBIDDEN'` and `'CANCELLED'` after the service guard. With domain-only narrowing those are TS2367 errors, and a domain-only runtime guard would rethrow standard errors.
   - Fix: add `isRpcError<C extends string>(err, code: C)`, and make the service overload narrow to `StandardCode | keyof S['errors']` with per-code `details`.

## Major Gaps

1. **Iframe `ping`/`pong` has a 500 ms kill timer on a leg that promises no stall timers.**
   - `runtime-ts-bun.md:64,79` detaches if `pong` misses 500 ms on the first `load`.
   - `wire-and-transport.md:46` and `conformance-and-milestones.md:37` promise DevTools-paused or slow pages are never disconnected.
   - A breakpoint or long task in the plugin at load detaches a healthy child, which then goes terminal `'closed'` (`runtime-ts-bun.md:70`).
   - Fix: on `load`, suspend forwarding and ping; resume on `pong`; detach only on `closing`, unmount, or a new `iframe-hello`.

2. **Child byte caps detach honest children on legal workloads.**
   - `runtime-ts-bun.md:90` applies `CHILD_DOWNLINK_LIMIT = 2 MiB` to all server-to-child frames, but a child may have 32 calls with 1 MiB replies (`wire-and-transport.md:56`) and replies have no per-child flow control. About 4 MiB of replies arriving in one reader task (one WKWebView downlink chunk) overflows and detaches.
   - The aggregate child Tier-2 cap of 1.5 MiB (`wire-and-transport.md:56,66`) fits one max-size event, so one roughly 800 KiB emit to a topic with two child subscribers detaches the second.
   - Fix: count only `sub_event` bytes toward the downlink cap. For the aggregate cap, drop the server child shares (see YAGNI 7) or document the limit.

3. **`MemoryPair.clientTransport` is a method in the blueprint and a property in the guides.**
   - `runtime-ts-bun.md:257` declares `clientTransport(): Transport` and misquotes the guide as calling it.
   - `frontend-authoring.md:477` and `backend-authoring-bun.md:457-460` pass `pair.clientTransport` uncalled.
   - That type-checks only as the factory form, where an unbound method breaks if it uses `this`, and the single-shot `reauthenticate()` protection (`runtime-ts-bun.md:14`) is silently bypassed.
   - Fix: `readonly clientTransport: Transport`.

4. **`mountIpc` cannot build `PeerMeta`.**
   - `ShellHostHooks.onViewConnected` (`runtime-ts-bun.md:244`) carries no origin.
   - `router.attachConnection` needs `PeerMeta.origin` and an `EndpointId` with `origin` (`runtime-ts-bun.md:110-114`), and the guide authenticates on it (`backend-authoring-bun.md:411-412`).
   - Fix: add `origin: string` to the view payload.

5. **The spikes are not dependency-free.**
   - `conformance-and-milestones.md:3` says M3a and M7a depend on no earlier milestone.
   - The probes at `:64` and `:92` run "via `MediaRouter`", which ships in M2 for TS and M6a for Rust (`wire-and-transport.md:239`).
   - Fix: have the spikes use a throwaway fixed-file Range responder, or drop the "run early" claim.

6. **The M6b and M7b gates can be vacuous.**
   - They are quantified over "every supported / M7a-passing OS" (`conformance-and-milestones.md:88,94`) while failing floors are "bumped or deferred" (`:66,87,92`). Zero passing OSes passes the gate.
   - `impl/README.md:89` says all four OSes ship in v0.1.
   - Fix: require at least one desktop OS for M6b and at least one mobile OS for M7b, or make the deferral an explicit scope decision.

7. **Branch B breaks guide alignment and its own gate.**
   - "Rebaseline Bun Stage 3 to Rust M6b" (`conformance-and-milestones.md:68`) leaves `backend-authoring-bun.md:400-427` and the Bun-desktop cell of `guides/README.md:115` undeliverable. Fix: state that Branch B requires amending those.
   - The Branch B gate runs the dialog flow "over Bun/Node WS" (`conformance-and-milestones.md:74`). WS assigns a fresh `viewId` per connection (`wire-and-transport.md:185`), so `closeView` (`runtime-ts-bun.md:219`) can never match the reserved id. Fix: restrict the dialog part to `MemoryPair` with `endpoint`.

8. **No TS-phase gate compiles the frontend guide.**
   - M1 compiles only the Bun guide (`conformance-and-milestones.md:56`); "frontend examples" first appear in M5 (`:82`).
   - Blocker 2 would have been caught otherwise.
   - Fix: add `tsc --noEmit` on `frontend-authoring.md` §1–7 and §9 to M1, and §8 to M4.

9. **Android navigation fence rests on an unprobed assumption with no recovery.**
   - `wire-and-transport.md:236` assumes `onPageStarted` fires only for navigations that replace the document.
   - If it fires for a non-committing navigation (download, HTTP 204, cancelled load), the live proxy is marked `departing`, torn down at `onPageFinished`, and can never `$open` again.
   - Whether that happens depends on WebView behaviour I could not verify from these files, and M7a (`conformance-and-milestones.md:92`) has no such probe.
   - Fix: add the negative probe, and clear `departing` when no new proxy opens.

## YAGNI

1. **`IpcDeserialize` and `1.0`-as-integer parity** (`wire-and-transport.md:132`, `contracts-and-codegen.md:148-151`). Library senders never emit `1.0`, so this custom trait and its per-field hooks exist for non-conforming peers. Use serde `Deserialize` plus a `strict_option` over `T: Deserialize`, and document that Rust rejects fractional tokens.
2. **`IpcSerialize` wire normalisation of `-0.0`** (`wire-and-transport.md:134`, `contracts-and-codegen.md:150`). `-0.0` is valid JSON and numerically equal; only `TopicKey` needs it. Drop the trait and `serialize_with` hooks.
3. **`inFlightAuthorizers` cap** (`wire-and-transport.md:55-56`, `runtime-rust.md:289`). It is already bounded by pending-plus-active subs (256) and detached-execution permits, which list "authorizer" (`wire-and-transport.md:57`).
4. **Iframe extras beyond the guides.**
   - The `loaded` flag (`runtime-ts-bun.md:62,78-79`) is redundant once every `load` pings.
   - Re-arming after navigation (`runtime-ts-bun.md:78`) extends the grant to whatever document loads next, against the "one-time" wording at `frontend-authoring.md:377`.
   - `allowSandboxTokens` (`runtime-ts-bun.md:72`) contradicts "`allow-scripts` only" at `frontend-authoring.md:501`.
5. **`reauthGate`** (`wire-and-transport.md:213`). The normal `'reconnecting'` queue already holds work and runs `authProvider()`. The gate adds a second path with a 15 s timer and rollback for a window that is near zero with the guide's synchronous provider.
6. **`s2cBufferedStreams` permits** (`wire-and-transport.md:55,177`). The iterator already owns at most four chunks, and how the permit is acquired is unspecified.
7. **Server per-child Tier-2 shares** (`wire-and-transport.md:56,65-66`). No guide requires them and they cause Major Gap 2. Consider one shared 5 MiB policy for v0.1.
8. **Android `departing` flag** (`wire-and-transport.md:236`). It appears redundant with the frozen `docNavEpoch` teardown.

## Nits

- **Slow-consumer budget:** the guides say 4 MiB (`backend-authoring-bun.md:493`, `backend-authoring-rust.md:641`); the blueprint says 5 MiB (`wire-and-transport.md:67`).
- **Deep links:** the poison drop after three attempts (`wire-and-transport.md:107`) differs from "keep unacked for replay" (`frontend-authoring.md:235`).
- **Stale or wrong references:**
  - `contracts-and-codegen.md:115` cites bun `:284`; the line is `:289`.
  - `contracts-and-codegen.md:171` names a non-existent `ListListsRes`.
  - The `__private` lists disagree between `contracts-and-codegen.md:123` and `runtime-rust.md:22`.
- **`cid` wording:** `wire-and-transport.md:71` says `cid` is client-to-server only, but `childAttached` and `detachChild` carry it the other way (`:112-113`).
- **WebView2 `$rel`:** it is posted at copy time (`wire-and-transport.md:234`), not when the frame drains into `raw_conn.rx` (`:47`).
- **Unassigned deliverables:** `setControlHooks`, `sendDeepLink` and `sendAppState` (`runtime-ts-bun.md:142`) belong to no milestone.
- **`filesDropped` seam:** `HostServiceDeps` (`runtime-ts-bun.md:209-216`) has no enable flag or emit path for it.
- **Tenant default:** an out-of-handler `Target` silently defaults to tenant `'local'` (`runtime-ts-bun.md:193`), so SaaS emits deliver to nobody. Prefer throwing.
- **Signed URL expiry:** the 15-minute default (`wire-and-transport.md:240`) stops long `<video>` playback as written at `frontend-authoring.md:121-133`.
- **Empty-file Range:** `bytes=-N` on a 0-byte file returns 416 (`wire-and-transport.md:248`), but RFC 9110 treats a non-zero suffix range as satisfiable.
- **Browser watchdog:** the 75 s check (`wire-and-transport.md:44`) should ignore silence measured across a timer stall.
- **M3a dispositions:** `conformance-and-milestones.md:66` names only WKWebView failures.

## What was read and assumptions

I read all ten files in full at `c7845a8` and nothing else: no reviews, older docs, `src/ipc*`, or git history. The review was read-only; nothing was compiled or run. Rust, TS, Axum 0.8, Zod 4 and platform API claims were checked by reading against my own knowledge of those APIs. Where a finding depends on unverified platform behaviour (Major Gap 9), I said so.

Files:
- [guides/README.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md)
- [frontend-authoring.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md)
- [backend-authoring-bun.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md)
- [backend-authoring-rust.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md)
- [impl/README.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/README.md)
- [wire-and-transport.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md)
- [contracts-and-codegen.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md)
- [runtime-ts-bun.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md)
- [runtime-rust.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md)
- [conformance-and-milestones.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md)
