# Implementation Review Round 5 (`322c3b1`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r5 322c3b1 (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A68a364a3-62fc-4fc9-9bf9-14b510d7ba3b)`

---

**`Do not sign off`**

The wire framing, stream state machines and guide-to-implementation alignment are mostly sound, but five defects block a build. This was a read-only review: nothing was compiled or run. I checked three external API claims against vendor docs (Axum 0.8.4 on docs.rs, WebView2 on MS Learn, androidx.webkit release notes); everything else is reasoning from the ten files.

Paths below are relative to `docs/ipc-proposal/`: `impl/` = `implementation/`, `guides/` = `authoring-guides/`.

## Blockers

1. **Non-drain legs have hard-kill byte caps but give the sender no backpressure.**
   - `impl/wire-and-transport.md:43` says `MessagePort`, Android and WebView2 text always return `true` from `send()`, so the sender's writer never holds anything back.
   - A child iframe using its documented allowance (4 streams × 4-chunk window, `:51`) puts 16 × (65,544 + 256) = 1,052,800 bytes in the parent queue whenever the parent socket is backpressured. That exceeds `CHILD_OUTBOUND_LIMIT` = 1,048,832 (`:58`, `impl/runtime-ts-bun.md:66`), so a well-behaved child is detached.
   - Two 600 KiB child calls do the same. A child is also detached when the parent's own frames push the queue past the 3 MiB ceiling.
   - On WebView2 text and Android (JS to host), 128 legal calls × 1 MiB race a 4 MiB ingress buffer whose overflow closes the connection (`:44`).
   - Fix: give each non-drain leg a byte-ack (`port_ctrl`/`$ack` with consumed bytes) so its adapter implements `onDrain`; the caps then trip only on misbehaving peers.

2. **`sessionNonce` is unspecified and breaks live views on every server restart.**
   - `impl/wire-and-transport.md:76`, `:170` and `:175-177` never say how the server identifies a "session"; `authenticate` returns only a principal.
   - Any in-memory nonce changes on restart, and on anonymous reconnect. The client then treats it as a session change: it clears the resubscribe table, closes subs with `UNAUTHENTICATED`, and fires neither `reconnected` nor `revoked` (same `userId`). Every `useSyncedResource` view is left dead after a deploy.
   - It is also unnecessary, because every replayed `sub_open` is re-authorized by `onSubscribe`.
   - Fix: delete it and define continuity as `(tenantId, userId)` equality.

3. **The Axum adapter does not compile on 0.8.**
   - `impl/runtime-rust.md:184` extracts `Option<WebSocketUpgrade>`. Axum 0.8 requires `OptionalFromRequestParts` for that, which is implemented only for `Path`, `MatchedPath` and `Extension` (confirmed on docs.rs 0.8.4).
   - Fix: extract `Result<WebSocketUpgrade, WebSocketUpgradeRejection>` and return 426 on `Err`.

4. **`MediaRouter`'s "zero-TOCTOU confined open" cannot be built as specified.**
   - `impl/wire-and-transport.md:211` requires it, and the test matrix mandates it at M1 (`impl/conformance-and-milestones.md:38`).
   - Node and Bun have no `openat` or `RESOLVE_BENEATH`; `O_NOFOLLOW` guards only the final path component and does not exist on Windows.
   - The code sits in the core package that is declared "standard Web APIs only" and is the frontend's single import (`impl/runtime-ts-bun.md:5`, `:93`).
   - The Rust core dependency list (`impl/runtime-rust.md:15`) has no `cap-std` or equivalent, and no `tokio/fs`.
   - Fix: move it to a server-only `/host` subpath; use `cap-std` in Rust; in TS specify realpath containment plus a post-open identity check, and state the residual race.

5. **The 10 s stall timer closes slow links that are still making progress.**
   - `impl/wire-and-transport.md:57` resets the timer per flushed frame, but drain-aware adapters only signal after 1 MiB of hysteresis (`:42`, `impl/runtime-ts-bun.md:151`).
   - Any link under about 0.84 Mbit/s that crosses 2 MiB buffered is closed mid-transfer. Ten concurrent uploads on a weak uplink is enough.
   - Fix: reset on byte progress (`bufferedAmount` decreasing or partial writes), or drop the timer and rely on Ping/Pong.

## Major gaps

- **Iframe revocation is timing-based and permanent.** `impl/runtime-ts-bun.md:57-63` is headed "timer-free" but uses a 500 ms pong timeout and a 500 ms claim window. A child busy at `load`, or one that calls `createIpc` from a lazy chunk, is locked out for good. The claim window also fails when the first `load` fired before `attachIframe` ran. Handing out `port2` at most once already gives the safety property; drop the probe and the window.
- **The shell boundary is undefined.** `impl/runtime-ts-bun.md:158-160` and `impl/runtime-rust.md:204` give no SPI for `shellAdapter`, the `createHostService(deps)` dependencies, or who owns windows, asset serving, URL-scheme registration, pickers and menus. The M3 gate (`impl/conformance-and-milestones.md:61`) needs all of these from a "minimal harness".
- **M1 is overloaded with shell-only code.** `impl/conformance-and-milestones.md:49` builds `DialogResultStore`, `DeepLinkQueue`, `createHostService` and `MediaRouter` against fakes. Their first real consumers are M2 (media) and M3 (the rest), after a spike that may reshape them. Move them there.
- **The M3a no-go branch is missing from the gates.** `impl/conformance-and-milestones.md:58` allows Bun FFI on macOS to fail, but the M3 and M4 exit gates (`:61`, `:65`) still require `shell-harness-bun`.
- **Out-of-handler emit is unspecified.** Only `ctx.emit` exists (`impl/runtime-rust.md:154`), yet host `filesDropped` (`impl/contracts-and-codegen.md:72`) must emit with no `ctx`.
- **Reconnect behaviour has holes.** `impl/wire-and-transport.md:173-174` does not say whether calls queue or fail during involuntary `'reconnecting'`, and an initial connect gives up permanently after about 1.75 s.
- **The `revokeEpoch` fence cannot be evaluated as written.** `impl/wire-and-transport.md:170` reads a per-user epoch before `authenticate` has returned the user. Hitting the fence also ends in terminal `'closed'` rather than the login screen. Use a global sequence snapshot and re-run `authenticate` once.
- **Pending revokes are too wide.** Matching on `(service, signal)` (`impl/runtime-rust.md:156`) gives a spurious `FORBIDDEN` to a racing subscription on an unrelated topic. Compute the topic key at reader admission instead.

## YAGNI

- **WS view bindings:** the `(origin, tenantId, userId, docId) → viewId` table with TTL and supersede (`impl/wire-and-transport.md:169`) has no browser consumer.
- **`allowSameOrigin` iframe mode:** it doubles the handshake paths (`impl/runtime-ts-bun.md:55`), and the guide tells authors not to use it.
- **Two native implementations:** C++ for Bun FFI and Rust each implement the same three platform channels (`impl/README.md:66`). One Rust core with a C ABI would serve both.
- **Rust `TestClient` and generated clients:** these amount to a second full client mux used only by tests (`impl/contracts-and-codegen.md:162`).
- **Smaller items:**
  - c2s producer read-ahead (`impl/wire-and-transport.md:152`): the credit arithmetic cannot deadlock without it.
  - Cross-scheme `ipc-bin://` with CORS (`impl/wire-and-transport.md:205`): the same-origin fallback is simpler.
  - `DialogResultStore`'s 30 s retry grace (`impl/runtime-ts-bun.md:91`).
  - `t.int64` (`impl/contracts-and-codegen.md:88`): no authoring journey uses it.

## Nits

- `impl/runtime-rust.md:109`: `from_reader` takes an unused `_ctx`.
- `guides/backend-authoring-rust.md:450`: `SessionFilter` and `SubscriptionFilter` are never defined in the implementation docs.
- `impl/conformance-and-milestones.md:46`: the M0 gate tests open-ID atomicity, but the writer is an M1 deliverable (`:49`).
- `impl/conformance-and-milestones.md:50`: the 0-byte and abort upload tests it cites exist only in the Rust guide.
- `impl/contracts-and-codegen.md:11`: implicit-bound normalization is stated only for `u32`, so `Int53` and `t.int53` can differ in the IR.
- `impl/wire-and-transport.md:59`: `stream_open` is non-blocking, so a few large-input opens close the connection instead of waiting.
- `impl/runtime-ts-bun.md:65`: the child `welcome` exposes the parent principal to the plugin.

## What holds up

- Credit arithmetic and both stream state machines.
- The 5-branch subscription commit and its lock order.
- Atomic ID allocation.
- `strict_option`, RPITIT and the erasure design.
- The Zod walker.
- Guide-to-implementation alignment: no API-level mismatches beyond the nits above.
- The native API floors I checked are correct: `CreateSharedBuffer` in SDK 1.0.1661.34, and androidx.webkit 1.8.0 with WebView 116.
