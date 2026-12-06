# Implementation Review Round 6 (`c5d0633`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r6 c5d0633 (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3Aa85ba766-67ff-4b56-8037-a63efa2d97fb)`

---

**Do not sign off**

The core wire design is sound, but four blockers remain: one stream state-machine contradiction, Rust guide APIs that don't exist in the implementation docs, an iframe byte budget that detaches honest children, and an undefined native-webview attach seam. This is a read-only review at `c5d0633`; nothing was compiled or run, so the Rust findings are from reading the snippets.

## Blockers

**1. `c2s` state machine contradicts itself after a server-set terminal error.**
- `implementation/wire-and-transport.md:142` makes any chunk a protocol error when `terminal.is_some()`, and `:144` does the same for `stream_end`.
- `:143` sets `terminal = Err(PAYLOAD_TOO_LARGE)` on `maxBytes` overflow and says trailing `0x01`/`stream_end` frames are discarded.
- A legal client still has up to 3 credited chunks in flight, so the literal rule closes its connection instead of returning the per-stream `PAYLOAD_TOO_LARGE` reply. `implementation/runtime-rust.md:157-158` repeats the literal rule.
- Fix: protocol error only when `terminal == Some(Ok(()))`; silently discard when `terminal == Some(Err(_))`, in both docs.

**2. Rust guide does not match the implementation docs, so the M6a "authoring-guide compile fixtures" gate (`conformance-and-milestones.md:74`) fails as written.**
- `authoring-guides/backend-authoring-rust.md:486` uses `SubscriptionFilter::topic::<S>(&tenant, &user, &topic)`; `runtime-rust.md:72` defines `SubscriptionFilter::for_signal::<S>(&topic).tenant(t).user(u)`.
- `backend-authoring-rust.md:477` uses `SessionFilter::user(..)`; `runtime-rust.md:68` has only public fields.
- `backend-authoring-rust.md:56` requests `features = ["axum"]` on `desktop-common-ipc-ws`; `runtime-rust.md:17` declares no such feature, which is a Cargo resolution error.
- `ctx.revoke_subscriptions::<S>(&topic, user_id)` (`backend-authoring-rust.md:194`) and the rest of the Rust `Ctx` surface have no signatures anywhere in `runtime-rust.md`.
- Fix: pick one spelling for each, drop the feature flag, and add a short `Ctx` API block to `runtime-rust.md`.

**3. Iframe Tier-2 budgets detach honest children.**
- `wire-and-transport.md:43`: `send()` adds the frame first, then returns `false` at `ADAPTER_WINDOW`. Honest in-flight is therefore up to about `1 MiB + MAX_CHILD_FRAME_BYTES`.
- `:51` and `:58` cap the child at `1 MiB + 64 KiB` (1,114,112 bytes), charged at `+256` per frame, and the parent only acks on dequeue.
- Two legal 600 KiB calls behind a briefly busy parent queue total 1,228,800 bytes, so the child is detached.
- The aggregate `CHILD_QUEUE_CEILING` of `3 MiB + 256 KiB` is also below 4 honest children at about 1 MiB each, against a cap of 16.
- This contradicts `runtime-ts-bun.md:65` ("only a rogue child…") and the M4 gate at `conformance-and-milestones.md:37`.
- Fix (also removes Tier 2): hold child frames in a per-child pending queue bounded at `ADAPTER_WINDOW + MAX_FRAME_BYTES` raw bytes, forward them through the normal Tier-1 awaited enqueue, and ack on forward. Delete `CHILD_QUEUE_CEILING` and the 768 KiB headroom maths.

**4. The native shell attach seam is undefined and conflicts with OS constraints (M3b, M6b, M7b).**
- `runtime-ts-bun.md:168-169` says the shell owns asset serving on `appOrigin` and the library owns the OS channel adapters.
- `wire-and-transport.md:212` puts `/_ipc_bin/*` on the same `WKURLSchemeHandler` as the app assets. WebKit allows one handler per scheme, registered before the webview is created.
- `wire-and-transport.md:213` needs `onPageStarted`, `shouldInterceptRequest` and `shouldOverrideUrlLoading`, but Android allows one `WebViewClient` per WebView.
- `runtime-ts-bun.md:176` has the shell hand the library a finished `Transport`, which contradicts library ownership of the adapters.
- `ShellTransportAdapter` (`implementation/README.md:65`) is never specified, and the Rust `ShellAdapter` (`runtime-rust.md:240`) has no definition.
- Fix: specify per-OS attach hooks, for example `attach(ICoreWebView2*)`, `configure(WKWebViewConfiguration)` plus `handle_scheme_task(task) -> bool`, and Android client delegate functions. State which side owns the app-scheme handler.

## Major gaps

- **Native transports are built twice.** The Bun FFI "thin native bridge" in M3 (`implementation/README.md:66`) is re-implemented in Rust in M6b (`conformance-and-milestones.md:75`). Build the OS adapter layer once as a Rust cdylib with a C ABI and load it from Bun.
- **`revokeSeq` fence atomicity is unstated.** `wire-and-transport.md:174` and `:185` do not say the post-`authenticate()` check and the connection registration share one critical section. The lock hierarchy at `runtime-rust.md:168` omits the connections and revocation state. Without this a revoked user can slip in between check and insert.
- **Parent-to-child downlink queue has no cap.** `runtime-ts-bun.md:65` bounds child-to-parent only; a child that never acks lets `sub_event`s pile up in the parent page.
- **Android has two overlapping invalidation mechanisms.** `wire-and-transport.md:213` uses both `onPageStarted` teardown and `docNonce`. If `onPageStarted` fires after the new document's `$open`, it kills the fresh connection. Make `docNonce` the only authority.
- **Slow-consumer policy is implicit.** A burst of `sub_event`s over 4 MiB closes the connection (`wire-and-transport.md:59`), and a single 1 MiB Tier-3 frame exceeds the 768 KiB headroom at `:58`. State this as the policy.
- **M0 gate cannot use the guide's todos service.** `conformance-and-milestones.md:46` says "TS todos CRUD", but `authoring-guides/backend-authoring-bun.md:165` calls `ctx.emitTo` and `Target`, which land in M1. Say "signal-free subset".

## YAGNI

- **Tier-2 queue and ceilings:** removed by the fix to blocker 3.
- **WebView2 `docToken` on every envelope** (`wire-and-transport.md:211`): a same-origin subframe can already call the main frame's `connect()` directly, so the token adds no protection beyond origin, main-frame and `docGen` checks.
- **Opportunistic `try_canonicalize_topic` at reader admission** (`runtime-rust.md:37`, `:171`; `runtime-ts-bun.md:100`): admit the revocable `PendingSub` after validation, immediately before `onSubscribe`. Middleware-window cancels are already covered by `activeOps`.
- **Deep-link local retry timers** (`wire-and-transport.md:193`): ack once the callback settles and log on throw.
- **`HostFs` SPI with one implementation** (`runtime-ts-bun.md:149`): call `node:fs/promises` directly.
- **Reconnect before `u32` ID wrap** (`wire-and-transport.md:55`): just close.
- **`cap-std`, `hmac`, `sha2` and `tokio/fs` in the core crate** (`runtime-rust.md:15`): every contract crate inherits them, against the "minimal deps" claim at `backend-authoring-rust.md:26`. Put `host` behind a Cargo feature.

## Nits

- `runtime-ts-bun.md:43` says lifecycle exposes `on.change`; `authoring-guides/README.md:86` uses `on.stateChange`.
- `runtime-ts-bun.md:58-59` claims "timer-free" but the child "retries while unclaimed".
- `ShellViewTracker` is placed in `/host` at `implementation/README.md:15` and in `router/` at `:51`.
- The `IncomingState` struct at `runtime-rust.md:148-154` lacks `router_error`, `eof_pending`, `cancelled` and the byte count that the prose uses.
- `ctx.emitTo` takes the target first; `router.emitTo` takes it last (`runtime-ts-bun.md:94`, `runtime-rust.md:53`).
- `authoring-guides/frontend-authoring.md:235` says a throwing deep-link handler stays unacked for replay; `wire-and-transport.md:193` auto-acks after 3 throws.
- `wire-and-transport.md:161-162` does not say whether a TS async-generator error on first pull is `reply(ok=false)` or `stream_end{e}`.
- `wire-and-transport.md:123` should define the `json` bound as "integral value beyond ±(2^53−1)", not "raw integer token".
- Voluntary sign-out fires `session.on.revoked('Session expired')` under the rule at `wire-and-transport.md:182`.

## What held up

- **Wire and flow control:** FIFO, ID parity and the credit windows are consistent, and I found no circular wait in any ack path (WebView2 `$rel`/`$ack`, WKWebView `X-IPC-Ack`, `MessagePort`).
- **Subscriptions:** the 5-branch commit and ack-before-insert ordering is sound.
- **Rust snippets:** `RpcStream::from_reader`, the Axum 0.8 `Result<WebSocketUpgrade, _>` handler, the RPITIT desugaring and `strict_option` read as compilable.
- **Contracts:** the TS and Rust guide contracts are structurally equivalent.
- **Milestones:** M0–M2 and M5 gates are self-contained apart from the M0 wording above.
