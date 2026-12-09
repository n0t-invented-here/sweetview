# Implementation Review Round 8 (`0a3a790`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r8 0a3a790 (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A088c7f36-cfed-4e71-b640-a92d2894b097)`

---

**Do not sign off.**

Two defects block the plan as written, and it carries more mechanism than the authoring guides need. The core protocol itself held up on paper. Nothing was compiled or run; OS API claims were checked from knowledge only.

## Blockers

1. **The M1 and M5 exit gates depend on something no earlier milestone delivers.**
   - M1's runtime vectors include the canonical `hostService` descriptor, which is a structural `ServiceDesc` IR ([conformance-and-milestones.md:16](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:16)).
   - M5's gate requires `export-ts` output to match the "TS derived structural `ServiceDesc` IR" ([conformance-and-milestones.md:71](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:71)).
   - A TS-side IR derivation appears in no M0–M4 deliverable list ([:46](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:46), [:50](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:50)); the IR-equivalence check and the generated-TS compile check are both assigned to `conformance/`, "shipped in M6a" ([:20](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:20)).
   - **Fix:** add a TS `deriveServiceDesc(service)` to M0 deliverables, and move the IR-diff and generated-TS compile check into M5. Leave only runtime interop in M6a.

2. **The 30 s zero-ack stall close disconnects healthy but suspended pages on in-process legs.**
   - On WebView2 text, the WKWebView downlink, Android and `MessagePort`, the sender closes with `'stalled'` when `inFlightBytes > 0` sees no ack for 30 s. Acks depend on the receiving page running JS and a 5 s timer ([wire-and-transport.md:43](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:43)).
   - A backgrounded iOS/Android webview or a page paused at a DevTools breakpoint cannot ack. The host's own `appState` frame ([:96](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:96)) is enough to leave bytes in flight at backgrounding.
   - Result: any background or breakpoint pause over 30 s with bytes in flight drops the connection, fails in-flight calls and forces a full resync. WebSockets do not behave this way, so it breaks transport invariance.
   - The same rule detaches an honest iframe child whose 1 MiB frame waits more than 30 s for Tier-1 space on a slow parent link ([runtime-ts-bun.md:69](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:69)).
   - **Fix:** delete the zero-ack stall close and the 5 s periodic ack on these four legs. Keep the ack window as pure backpressure; threshold acks alone cannot deadlock, since the sender only blocks at the full window. Dead pages are already reported by `ProcessFailed`, `webViewWebContentProcessDidTerminate`, `onRenderProcessGone` and navigation, as [README.md:91](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/README.md:91) itself says.

## Major gaps

1. **Media bodies across Bun FFI are unspecified.** The TS `MediaRouter` reads with `node:fs/promises` and "completes back" on the UI thread ([runtime-ts-bun.md:175](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:175)). Nothing says how an open-ended `Range: bytes=0-` on a multi-GB video crosses FFI without buffering it all or blocking `IStream::Read` on JS. Minimal fix: clamp every `206` to a fixed maximum (say 4 MiB) with a correct `Content-Range`, so each request is one bounded buffer.

2. **The Bun test shell is a small native shell with no owner.** `tests/shell-harness-bun` must create windows, a WebView2 controller, a `WKWebView` with `WKURLSchemeHandler` and navigation delegate classes, pickers, menus and URL-scheme registration ([conformance-and-milestones.md:62](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:62)). `native/webview-bridge` is channels-only ([runtime-ts-bun.md:174](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:174)). Name where that native code lives and size it. Also state what happens if the Bun-FFI event-loop probe fails on both OSes ([:60](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:60)); that case would leave Bun Stage 3 undeliverable.

3. **Android needs a Java/Kotlin shim nobody lists.** `WebViewCompat.WebMessageListener` and `WebViewClient` are Java types; `AndroidIpcBridge::attach(env, webview, …)` cannot implement them from JNI alone ([runtime-rust.md:294](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:294)). Add the shim (AAR or dex) to the M7b deliverables and the topology.

4. **The fixed stream window caps WAN throughput.** Four 64 KiB chunks in flight ([wire-and-transport.md:50](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:50)) allows roughly one window per round trip. By my estimate that is about 1–2.5 MB/s at 100 ms RTT, so the guide's 100 MiB upload takes around a minute on hosted SaaS. Either raise the constant (16 chunks) or state the limit.

## YAGNI

1. **Server-side iframe enforcement adds no trust boundary.** The parent page asks for the grant and tags `cid` on the same connection, so the server only checks what the parent claims. The `port1` firewall already validates every child frame ([runtime-ts-bun.md:64](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:64)). Enforcing the allowlist and child quotas there would delete:
   - three `ctrl` ops and `cid` on four message types ([wire-and-transport.md:99](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:99));
   - server per-child buckets and Tier-2 shares ([:51](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:51), [:58](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:58));
   - the whole Rust-side reimplementation ([runtime-rust.md:123](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:123)).

   The cost is that handlers lose the child `EndpointId` and the guides' "enforced server-side" wording must change.

2. **Zero-copy native binary channels are the largest schedule risk and no guide journey needs them.**
   - This covers the WebView2 SharedBuffer ring with `$rel`, and the WKWebView `/_ipc_bin` fetch duplex with sentinel, token and `X-IPC-Ack` ([wire-and-transport.md:220](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:220)).
   - Large media already bypasses IPC through `MediaRouter`, and Android has native `ArrayBuffer` messages.
   - The plan already names adapter-internal base64 as the WKWebView fallback ([:221](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:221)). Shipping that on WebView2 and WKWebView for v0.1 keeps raw bytes at the API, makes text/binary FIFO trivial, and removes most of M3a and M7a. The zero-copy channels can land later behind the same `Transport` SPI.

3. **Smaller cuts:**
   - `expectedSignOut` and client-inferred `on.revoked` ([wire-and-transport.md:189](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:189), [:200](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:200)). Fire it only on server `sessionRevoked`; apps can watch `session.on.change`. The heuristic is already wrong for cookie auth, where `authProvider` always returns `{}`.
   - Retained-handle LRU, ref-counted leasing and grant generations in `MediaRouter` ([:226](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:226)). Path plus reopen-per-request is enough for v0.1.
   - `t.int64()` / `Int64` ([contracts-and-codegen.md:86](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md:86)). No guide example uses it, yet it threads bigint transcoding through codecs, defaults, error details and topic keys.
   - The shared `WeakMap<Subscription, SubMeta>` and its bundling test ([runtime-ts-bun.md:33](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:33)). A synchronous closed flag on the `Subscription` does the same job.
   - The full-tree well-formed-string walk on every inbound TS message ([wire-and-transport.md:124](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:124)). Check strings in the compiled request codec instead.

## Nits

- **Absent service code:** the client pre-check yields `VERSION_MISMATCH` for an unregistered service such as `hostService` in a browser ([runtime-ts-bun.md:23](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:23)), while the server says `NOT_FOUND` ([:104](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:104)). Pick one.
- **`type Reply` placement:** it sits on `IpcClientCall` ([runtime-rust.md:59](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:59)), which `#[ipc::service]` generates without seeing the call's `mode`. Move it to `IpcClientCallDef` ([contracts-and-codegen.md:154](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md:154)).
- **Rust surface the guide relies on but the spec never defines:**
  - `ClientCallResult { endpoint, result }` and an owned `RpcError::code()` ([backend-authoring-rust.md:348](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md:348));
  - `Int53: TryFrom<u64>` ([:310](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md:310));
  - `Debug` on the test subscription type ([:600](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md:600)).
- **Oversized emit:** logged and dropped in [wire-and-transport.md:48](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:48), returned as `Err` in [runtime-rust.md:230](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:230).
- **Call cap:** the 128-call cap ([wire-and-transport.md:51](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:51)) surfaces `RATE_LIMITED` to an honest `Promise.all` fan-out and counts long-poll `awaitViewClosed`. Queue client-side at the cap.
- **Reconnect ordering:** queued calls wait behind every re-subscribe ack, up to 10 s each ([:191](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:191)). Flush calls first.
- **`'superseded'`:** treated as a state in [:180](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:180) but absent from `LifecycleBridge.state` ([authoring README.md:81](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md:81)).
- **Iframe message schema:** `port_ctrl` and `iframe-hello` exist only in prose ([runtime-ts-bun.md:61](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:61)). Add a table like the `ctrl` one.
- **Bun backpressure:** set `backpressureLimit` explicitly above `MAX_FRAME_BYTES` ([:165](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md:165)) so a legal max-size frame is never dropped.
- **Vector tagging:** the codec suite "run in M0 by `bun test`" lists Rust-only cases such as `()` on `#[ipc::dto]` fields ([conformance-and-milestones.md:14](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md:14)). Tag vectors per language.

## Checked and found sound

- **Stream state machines:** no credit deadlock, and `stream_end` cannot overtake a chunk.
- **Outbound queue:** atomic ID allocation inside enqueue holds under the two-tier rules; neither reader ever awaits.
- **`TopicRegistry`:** lock order is consistent across admission, commit, emit, both revocations and retirement.
- **Auth:** the `revokeSeq` fence closes the welcome/revoke race.
- **Rust snippets:** the guide code type-checks on paper against the declared surface, including RPITIT traits with `async fn` impls, the Axum 0.8 `Result<WebSocketUpgrade, _>` extractor, and `RpcStream::from_reader`.
- **Guide alignment:** apart from the nits above, guide APIs, imports and names match the implementation docs.
