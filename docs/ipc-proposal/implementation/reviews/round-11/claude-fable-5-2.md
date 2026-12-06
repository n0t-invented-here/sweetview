# Implementation Review Round 11 (`c1a0154`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r11 c1a0154 (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3Aec8005ff-9bea-452f-92ab-67a960de9716)`

---

Reading is done and line numbers are spot-checked; here is the review.

# Verdict: **Do not sign off**

One blocker: a gated mechanism has no seam in the specified SPI. The major gaps are a cross-tenant DoS lever, a likely dependency-spec build break, and three exit-gate defects. All fixes are small and mostly deletions.

Implementation paths below are under `docs/ipc-proposal/implementation/`; guide paths are under `docs/ipc-proposal/authoring-guides/`.

## Blockers

**B1. `ctx.afterReply` / `Ctx::on_after_reply` cannot be built from the specified transport seam, and its cancel path leaves inconsistent state.**
- **Claim:** `wire-and-transport.md:230` says adapters "signal per-frame delivery completion". `runtime-ts-bun.md:142,211,219` and `runtime-rust.md:191,338` build `closeView` on it.
- **Missing seam:** the TS `Transport` is exactly five members with `send(): boolean` (`wire-and-transport.md:11-19`, `README.md:25`). Rust `RawConnection` is `tx`/`rx`/`close`, where "handoff counts as adapter acceptance" (`wire-and-transport.md:29-34`). Nothing carries a per-frame delivery signal to the Router.
- **Gated anyway:** `conformance-and-milestones.md:42,73,76,77` test "delivery-verified close", including over `MemoryPair` in Branch B.
- **State bug:** `closeView` records the terminal `{ closedBy: 'app', result }` before the reply, and the pending close is cancelled if the connection drops first (`runtime-ts-bun.md:142,219`). The opener's `awaitViewClosed` then resolves "closed" while the native window stays open.
- **No value:** the only awaiter of that reply is the document being destroyed. Even "handed to `PostWebMessageAsJson`" does not mean the JS promise ran.
- **Fix:** delete `afterReply`/`on_after_reply` and the delivery barrier. Have `closeView` record the result, enqueue the unit reply, then call `deps.closeView(viewId)` unconditionally. The client treats a transport close during an in-flight `closeView` as success. Drop the matching gate items.

## Major Gaps

**M1. The router-wide `MAX_ORPHANED_TASKS = 1024` fuse is a cross-tenant DoS lever.**
- `wire-and-transport.md:57`, `runtime-ts-bun.md:152` and `runtime-rust.md:220` return `RATE_LIMITED` on new opens while the global fuse is saturated.
- A client that opens 128 slow, non-cooperative calls, disconnects, and repeats eight times saturates it for every tenant.
- This contradicts "one abusive client can NEVER starve other connections" (`wire-and-transport.md:57`) and the matrix claim at `conformance-and-milestones.md:37`, which only tests cancel-looping.
- **Fix:** key the orphan budget by `(tenantId, userId)`, with one shared anonymous bucket, and reject only that principal's opens and handshakes. Add a disconnect-loop isolation test.

**M2. `tokio-util [io, sync]` is likely not a resolvable feature set.**
- Cited at `README.md:16`, `runtime-rust.md:15`, `conformance-and-milestones.md:84`.
- As far as I recall, `tokio-util` has no `sync` feature; `tokio_util::sync::CancellationToken` is unconditional. Cargo would reject the manifest.
- This is from memory of the 0.7 manifest, not checked against the registry.
- **Fix:** write `tokio-util = { features = ["io"] }`.

**M3. The M5 exit gate has a forward dependency on M6a; M0 has a smaller one on M1.**
- `spec/vectors/codec/wire/` must run "100%" in M0 and M5 (`conformance-and-milestones.md:10-11`).
- It includes connection-stateful cases: "second `hello` in `Authenticating` rejected" and "envelope validation before retired-ID silent drop" (`:12`), plus outbound "emits" (`:14`).
- M5 delivers only the codec (`:84-85`). The matrix itself assigns Rust IDs/phases to M6a (`:34`). M0 is explicitly signal-free (`:52`).
- **Fix:** move the phase, retired-ID and emit vectors to `spec/vectors/runtime/` (M1/M6a).

**M4. The M3a dispositions do not partition the outcomes, and `native/preload/` is ungated under Branch B.**
- Branch A is "≥1 OS passes both probes"; Branch B is "both OSes fail the Bun-FFI probe" (`conformance-and-milestones.md:70-71`).
- If Windows passes OS but fails FFI, and macOS fails OS but passes FFI, neither branch applies.
- `native/preload/` is an unconditional M3b deliverable (`:73`), but the Branch B gate (`:77`) never executes it.
- **Fix:** define Branch B as "no OS passes both". Move `native/preload/` to M6b under Branch B.

**M5. The native-shell exit gates are not executable as written.**
- M3b-A, M6b and M7b reuse the "M2 Vite reference app + M4 iframe suite" (`conformance-and-milestones.md:76,91,97`). Those are specified as Playwright-driven (`:23,59,81`).
- Playwright cannot drive WKWebView. Driving WebView2 through a CDP debugging port opens a TCP listener, which conflicts with "zero TCP listeners (socket audit verified)".
- "> 30 s DevTools-pause survival" (`:76,81`) has no defined mechanism on WKWebView, iOS or Android.
- **Fix:** specify an in-page test runner that reports through a harness-private native callback. Define the pause stand-in per OS (WebView2 `CallDevToolsProtocolMethod`; elsewhere a synchronous block). Scope the socket audit to the shell process.

**M6. `authProvider()` failure is defined only for `reauthenticate()`.**
- Throw and 15 s timeout handling exist at `wire-and-transport.md:217`.
- The ordinary lazy-connect and auto-reconnect paths (`wire-and-transport.md:196-198`, `runtime-ts-bun.md:12`) also call `authProvider()` but say nothing about throw or hang.
- **Fix:** one rule for all paths: throw or timeout counts as a failed connect attempt (see Y2).

## YAGNI

**Y1. The iframe `load` suspend-and-ping fence adds no security.**
- Defined at `runtime-ts-bun.md:64,77,84-85`; gated at `conformance-and-milestones.md:43,80-81`.
- The grant is already bound to the one adopted `MessagePort` (`runtime-ts-bun.md:76`). A navigated-to document cannot hold `port2`.
- With no timer, a missing `pong` tears nothing down. The fence only pauses a healthy plugin between `load` and `pong`.
- The guides require only `pagehide`/unmount/principal-change teardown (`frontend-authoring.md:377`).
- **Fix:** delete `ping`/`pong`, `suspendedForLoadPing`, and the two load-order tests plus the DevTools-on-`load` test.

**Y2. `reauthGate` buys only rollback on `authProvider()` failure.**
- Gate, precedence over `sessionRevoked`, and rollback are at `wire-and-transport.md:211,217` and `runtime-ts-bun.md:29`.
- The guide asks only that `reauthenticate()` "opens fresh connection reading `authProvider`" (`README.md:98` in the guides).
- **Fix:** `reauthenticate()` sets `explicitReauth`, bumps `connGen`, closes, and runs the normal connect path. Existing `'reconnecting'` queueing holds new work. This also resolves M6.

**Y3. The native `≤ 4 MiB` clamp on 206 responses is redundant and risky.**
- The clamp is at `wire-and-transport.md:254` and `runtime-ts-bun.md:203`.
- The same paragraph requires bounded chunked streaming with cancellation for unranged 200 responses of any size, which already bounds memory.
- Answering an explicit range with a shorter 206 is the riskiest media behavior. The WKWebView probes do not cover it (`conformance-and-milestones.md:66,95` list only the `bytes=0-1` probe and unranged 200).
- **Fix:** drop the clamp, or add "explicit range larger than 4 MiB answered short" to the macOS/iOS probes.

**Y4. Smaller redundancies.**
- WebView2 `connNonce` duplicates `docSecret`; both are main-frame-only secrets (`wire-and-transport.md:239`). Carry `d` on every envelope instead.
- The `StackHandled` marker is auto-implemented by sniffing a sole `handled: bool` field (`contracts-and-codegen.md:163,169`). Validate at `RouterBuilder::build()`/`Exporter` like the `json`-in-topic rule.
- `CONFLICT` on a second concurrent `awaitViewClosed` (`runtime-ts-bun.md:204`) is an extra rule; allowing multiple waiters is simpler and matches "retries still succeed" (`frontend-authoring.md:360`).

## Nits

- `wire-and-transport.md:68`: `welcome` is listed as legal in `PreHello`; it can only follow `hello`.
- `runtime-ts-bun.md:139` says `attachConnection` ships in M0 "with the `recentRevocations` fence"; `conformance-and-milestones.md:55` delivers the fence and `revokeSessions` in M1.
- `wire-and-transport.md:106-107` vs `runtime-ts-bun.md:141`: state that the core Router replies `readyAck` from M1. Otherwise the M2 app's `lifecycle.ready()` depends on M3b hooks.
- `runtime-rust.md:22` and `contracts-and-codegen.md:134`: the `__private` list omits items the expansions need (`IpcDeserializeOwned`, `IpcSignalDef`/`IpcSignal`, `IpcClientCallDef`, `ServiceSpec`, `OpDescriptor`, `CallFuture`, `IntoByteStream`).
- `Authenticator::from_fn` is used at `backend-authoring-rust.md:432,464,522` but never given a signature; `CallOpts::timeout` likewise.
- `runtime-ts-bun.md:201,228`: `registerRoot` is async but `startDevMediaServer` returns synchronously (`backend-authoring-bun.md:338`). The `signUrl` `target` shape for root-relative paths is undefined.
- `wire-and-transport.md:239`: say the host validates the copied bytes, never the shared `READ_WRITE` slot.
- `wire-and-transport.md:55`: client behavior for a 17th concurrent stream (queue or `RATE_LIMITED`) is unspecified.
- `README.md:80-82`: "~300–500 LOC/OS" looks too small for a harness that hosts windows, serves assets, and fakes pickers, drops, menus and deep links.
- `conformance-and-milestones.md:60`: FIFO and symlink tests need POSIX gating or a Windows equivalent.

## What I checked, and assumptions

- **Scope:** I read exactly the ten listed files at `c1a0154`. No reviews, older docs, `src/`, or git history.
- **Method:** read-only; nothing was compiled or run. API judgments (Axum 0.8, tokio-util, serde, Zod 4, WebView2/WKWebView/androidx.webkit, Bun) are from memory.
- **Confirmed consistent:**
  - The Axum 0.8 route (`runtime-rust.md:356-381`): `Result<WebSocketUpgrade, _>` extractor, `MethodRouter<S>`, origin-before-upgrade.
  - `RpcStream::from_reader` (`runtime-rust.md:240-271`).
  - The RPITIT desugar plus `ErasedService` erasure, `strict_option`, and concrete-type default helpers.
  - Every import, call shape and test fixture in the four guides, traced to a blueprint definition. The only gaps are the nits above.
  - The guides' TS and Rust `todos`/`files`/`auth` contracts normalize to the same structural IR, so the M5 parity check is satisfiable.
  - Stream state machines, lock order, subscription admit/commit/revoke, and the `welcome` revocation fence: I found no ordering or deadlock defect beyond those listed.
- **Assumed:** the platform claims (SharedBuffer ring, `/_ipc_bin/` streaming, Android nav epochs, custom-scheme `postMessage`) hold as far as the M3a/M7a probes gate them.
