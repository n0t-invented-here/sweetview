# Implementation Review Round 9 (`6dbd02c`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r9 6dbd02c (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A55460699-0326-425c-90b9-294a5ef04ea1)`

---

**Do not sign off** — one blocker in the iframe handshake, plus ten major gaps, most of them small to fix.

## Scope and assumptions

- I read the 10 listed files in full at `6dbd02c` and nothing else (no reviews, older docs, `src/ipc*`, or git history).
- This was read-only; nothing was compiled or run.
- API claims (Axum 0.8, tokio-util, serde, Zod 4, WebView2, WKWebView, androidx.webkit) were checked from my own knowledge, not against a compiler or vendor docs.
- All citations are under `docs/ipc-proposal/`.

## Blockers

**B1. The parent's `load` listener revokes the initial document's own grant.** [runtime-ts-bun.md:76](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:76)
- The spec says that once `port1` is adopted, any subsequent `load` on the iframe element invalidates the grant.
- The child connects lazily on its first operation ([runtime-ts-bun.md:74](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:74)), which normally happens during script execution, before the document's own `load` event.
- So the usual sequence is `iframe-hello` → adopt → `accepted` → initial `load` → revoke. The child receives no `detached` on this path and has stopped retrying, so it hangs.
- The "2nd-`load`" wording in [conformance-and-milestones.md:43](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:43) suggests counting loads from attach instead. That reading misses a real navigation whenever `attachIframe` runs after the first load.
- The M4 gate can pass its navigation test while the basic flow is timing-dependent.
- **Fix:** have `iframe-hello` carry `loaded: document.readyState === 'complete'`; when false, the parent ignores exactly one later `load`. A false claim only harms the child. Add a test for "first call before `load`, with a slow image".

## Major Gaps

1. **A failed deep link blocks the queue until a reconnect.** [wire-and-transport.md:206](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:206)
   - A throwing callback leaves `seq` unacked, there is one in-flight link per view, and replay happens only on the next connection or `ready`.
   - Native in-process connections rarely drop, so one rejected `navigate()` stalls every later link for that document.
   - **Fix:** add a nack (`deepLinkAck { seq, ok: false }`) or a host redelivery timer, counted toward the 3-delivery poison limit.

2. **The server `s2c` pump never calls `return()` on the handler's iterable.** [wire-and-transport.md:165](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:165)
   - On cancel it "stops pump". A generator suspended at `yield` while waiting for credit then never runs its `finally`.
   - The guide's `readStream` relies on that `finally` to close the reader ([backend-authoring-bun.md:232](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md:232)), so file handles leak.
   - **Fix:** on cancel, disconnect, detach or `maxBytes` abort, call `iterator.return?.()` in the same guarded form the client `c2s` path already uses.

3. **Call cancellation accounting and the "router-wide detached-task cap" are undefined.** [wire-and-transport.md:54](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:54), [runtime-ts-bun.md:109](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:109)
   - The client frees its slot on abort or timeout. Whether the server frees its slot on `cancel` or on handler completion is not stated.
   - If on completion, an honest client hits `RATE_LIMITED`, contradicting line 54.
   - If on `cancel`, one client can loop open-and-cancel against a slow handler and exhaust a router-wide cap for every tenant.
   - The cap has no value and no error on saturation, and is missing from the constants list.
   - **Fix:** state the slot rule, give the cap a number and an error, and scope it so one connection cannot starve others.

4. **The global `revokeSeq` makes every revocation invalidate every in-flight handshake.** [wire-and-transport.md:179](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:179)
   - A second mismatch closes the transport, and the client gives up after three retries.
   - Under steady logout traffic with a slow `authenticate()`, unrelated users land in `'closed'`.
   - **Fix:** keep a short list of `(seq, filter)` and re-run only when a revocation after `seqBefore` matches the returned principal.

5. **A stale `resumed` permanently detaches an honest child.** [runtime-ts-bun.md:82](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:82)
   - If the parent drops again before `resumed(1)` arrives, `awaitingResumeEpoch` is 2 and the wrong-epoch rule detaches the child.
   - **Fix:** ignore `epoch < awaitingResumeEpoch`; detach only on `epoch > portEpoch` or a malformed message.

6. **Three seams that gates depend on have no interface.**
   - `ShellViewTracker` is named but never defined, and how it is installed is not stated ([runtime-ts-bun.md:111](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:111)).
   - TS has no equivalent of Rust's `attach_connection`, though `-ws` and `-webview` are separate packages ([runtime-rust.md:136](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:136)).
   - Nothing defines the router hooks `mountIpc` uses to send `deepLink`/`appState` and observe `ready`/`deepLinkAck` ([runtime-ts-bun.md:198](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:198)).
   - TS `AuthContext` is also unwritten.
   - **Fix:** write these four signatures.

7. **`MemoryPair::with_auth_factory` contradicts its own type.** [runtime-rust.md:329](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:329)
   - It is described as multi-connection, but `mount` and `client_transport` are take-once and Rust has no reconnecting client.
   - The M6a gate and the auth matrix row rely on it.
   - **Fix:** drop it, or define a `connect()` that returns a fresh client transport per call.

8. **Full `200` responses over Bun FFI are unspecified.** [wire-and-transport.md:236](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:236)
   - Only `206` is clamped to 4 MiB, yet [runtime-ts-bun.md:195](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:195) claims each request transfers one bounded buffer.
   - Images and many PDF loads send no `Range`.
   - **Fix:** define the `200` path (chunked pulls across the C ABI, or a documented size cap) and add a no-`Range` file over 4 MiB to the M3a probe.

9. **A lone surrogate in server output is connection-fatal on the client.** [wire-and-transport.md:127](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:127)
   - Emit pre-validation covers finiteness, size and depth only ([runtime-ts-bun.md:115](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:115)).
   - One bad stored string then causes a reconnect loop on every refetch.
   - **Fix:** run the same check on every outbound text frame (replies, emits, `t.json()` strings and keys) and fail that operation.

10. **An M0-owned matrix row tests emits, which ship in M1.** [conformance-and-milestones.md:34](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:34)
    - **Fix:** move the emit pre-check to an M1 row.

## YAGNI

1. **Hand-written JSON pre-scanner in both languages.** [wire-and-transport.md:52](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:52)
   - Schemas are finite DAGs, so depth is unbounded only inside `t.json()`, which the codec already walks.
   - `serde_json` has its own recursion limit, and decoded strings can be checked with `isWellFormed()` in the codec.
   - Dropping it removes a per-frame scan and a string-literal state machine, and turns these cases into per-operation `INVALID_INPUT`.

2. **`IpcDeserialize` as a parallel deserialization trait.** [contracts-and-codegen.md:144](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md:144)
   - It exists so Rust accepts `1.0` for integers, which no conforming sender emits.
   - A plain `deserialize_with` calling `T::deserialize(d).map(Some)` keeps null-rejecting `Option`. Rust would then be stricter than TS only on non-conforming input.

3. **`-0.0 → +0.0` on every Rust output, recursively through `Value`.** [wire-and-transport.md:125](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:125)
   - It is not byte-canonical anyway: Rust still emits `1.0` where JS emits `1`.
   - It forces a clone of every `&S::Payload` on emit. It matters only inside `TopicKey`, so confine it there.

4. **A Rust structural IR (`to_service_desc()`).** [contracts-and-codegen.md:173](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md:173)
   - The M5 check can run `deriveServiceDesc` on the generated `.ts` and on the hand-authored `.ts`, both in Bun. That leaves one normaliser instead of two.

5. **Re-running `authenticate()` once on a `revokeSeq` mismatch.** ([wire-and-transport.md:179](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:179)) With major gap 4 fixed, close and let the client retry.

6. **Browser 60 s `bufferedAmount` stall close.** ([wire-and-transport.md:44](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:44)) The 75 s heartbeat watchdog already covers a dead socket.

7. **Three separate per-child byte budgets** (ingress, downlink, server Tier-2 share with an aggregate). ([wire-and-transport.md:54](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:54)) The guides require server-side allowlisting, not this isolation level; one per-child cap may be enough.

## Nits

- **Sandbox tokens:** the denylist ([runtime-ts-bun.md:71](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:71)) misses `allow-top-navigation-by-user-activation` and `allow-popups-to-escape-sandbox`. Use a token allowlist, and say how apps opt in to extras.
- **M3b fallback gate:** if no Bun OS passes M3a, the exit gate at [conformance-and-milestones.md:71](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:71) is empty as written. Restate the fallback tests from line 68 there.
- **Spike order:** M3a and M7a depend on nothing earlier and carry the largest risk; run them first.
- **Reverse-call replies in Rust:** `Output: DeserializeOwned` ([runtime-rust.md:74](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:74)) skips `#[ipc(...)]` validation on client-supplied replies. Add an `IpcValidate` bound.
- **Tokio runtime:** `attach_connection` and `mount_ipc` spawn tasks, but the guide's desktop `main` is synchronous. Say who owns the runtime.
- **Re-arm from `'closed'`:** any operation re-arms with no minimum interval ([wire-and-transport.md:184](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:184)). Only a WS 1006 close before `welcome` is specified; native and memory closes are not.
- **Reverse-call targets:** `allowService` has no client calls, so state that these targets always exclude child frames, and drop `cid?` from the server-to-client `call`.
- **Liveness tests:** the 30/60/75 s tests need injectable timers, and the browser automation harness is never named as a deliverable.
- **Smaller omissions:**
  - `useSyncedResource.refresh()` on a closed subscription is undefined.
  - `react` should be an optional peer dependency.
  - Rust `Target` constructors and tenant options are unspecified.
  - `Subscription<T>` is listed under macros in M5.

## What held up

- **Axum 0.8 handler:** the `Result<WebSocketUpgrade, _>` extractor, the `MethodRouter<S>` return type and the `::axum` paths look right.
- **`RpcStream::from_reader`:** the body looks compilable as written.
- **Service macro design:** RPITIT with `async fn` impls, `BoxedService::__new` erasure, the associated-type `SubscribeTopic` enum and `strict_option` are all sound.
- **Concurrency:** the lock hierarchy is used consistently, and the stream and adapter credit arithmetic cannot deadlock.
- **Guide alignment:** every import, call shape and test fixture in the four guides maps to a blueprint item, apart from the seams in major gap 6.
