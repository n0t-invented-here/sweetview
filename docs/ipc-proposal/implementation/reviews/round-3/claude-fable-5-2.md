# Implementation Review Round 3 — Claude Fable 5.2 (`high`)

**Commit reviewed:** `218b50d`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Do not sign off** on `218b50d`. Four blockers: the outbound-queue model, native `connect()` supersede, the iframe handshake, and roadmap gates that depend on things no milestone delivers.

This was a read-only review of the ten listed files; nothing was compiled or run. Platform and library behaviours I could not confirm from the docs are marked "verify".

Citations use these short names for the implementation docs (all under `r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/`):
- `README` = [README.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/README.md)
- `wire` = [wire-and-transport.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md)
- `contracts` = [contracts-and-codegen.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md)
- `ts` = [runtime-ts-bun.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md)
- `rust` = [runtime-rust.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md)
- `roadmap` = [conformance-and-milestones.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md)

Frozen guides are cited as `guide-README`, `guide-fe`, `guide-bun` and `guide-rust`.

## Blockers

### B1. Byte-budgeted outbound queue is unimplementable in TS and kills healthy peers
- **No drain signal in the TS SPI.** `Transport.send()` is a synchronous `void` (wire:12-15), so the TS runtime cannot tell when bytes leave. "Await queue space" and the 10 s stall timeout (wire:44) have nothing to await, and the budget's release point is undefined. Only the `bufferedAmount` kill switch (wire:38) remains, and the saturated-queue test (roadmap:28) cannot be driven over `MemoryPair`.
- **Awaiting and non-awaiting producers share one budget.** Legitimate traffic can fill 2 MiB on its own:
  - 16 streams (wire:46) at 4–16 chunks of 64 KiB (wire:132) is 4–16 MiB of already-credited chunks.
  - Two maximum-size replies (wire:41) charge 2 × (1 MiB + 128), which exceeds the budget (wire:42).
  - Once pumps hold the queue full, any reader-path reply, `sub_event`, `sub_close` or `sessionRevoked` overflows and closes the connection (wire:43, wire:45). This contradicts README:27.
- **Credit grants hit the same fatal path.** They are issued from the `IncomingStream` consumer (rust:136), which is a poll function and cannot await, despite wire:44 saying grants may await.
- **Emit bursts disconnect healthy subscribers.** A handler loop emitting more than 2,048 events to one connection (wire:42, rust:153) closes it; this is deterministic on a current-thread Tokio runtime.
- **A hostile iframe child can kill the parent connection.** Rejections of child ops are reader-path replies (ts:86, wire:43), and the parent bridge enforces no per-child quota or size limit locally (ts:63-64). This violates "detach ONLY `cid`" (ts:86, roadmap:34).
- **Stall timeout measures the wrong thing.** It is written as a per-waiter wait (wire:44); on a slow but draining link, later waiters time out. It must be progress-based.

Needed: a drain or `bufferedAmount` member on the TS SPI, a reserved lane for non-awaitable control frames, and parent-side child quotas.

### B2. Native `connect()` supersede has no connection epoch (wire:171)
Supersede is a production path, not just HMR: `reauthenticate()` (wire:156) and the `sessionRevoked` reconnect (wire:161) both call `connect()` again on the same document (ts:17).
- **Stale host-to-JS frames reach the new transport.** Frames queued before the host processes the new connect arrive with unknown ids, which is a protocol error and a close (wire:52). There is no open-ack.
- **WebView2 ring slots leak.** Slabs are posted once per document and `$bin`/`$rel` carry only `docGen` (wire:179). Slots held by the superseded transport are never released; after eight leaks the FIFO rule freezes text as well.
- **WKWebView uplink sequences collide.** `seq` and the token are per document (wire:180), so in-flight POSTs from the old transport interleave with the new sequence space.
- **Two live clients ping-pong.** A superseded client auto-reconnects (wire:152) and supersedes its superseder. This happens with an HMR-retained module or two `createIpc()` calls in one document (guide-fe:55). A terminal `superseded` close reason is needed.
- **Generation bumps before commit.** `NavigationStarting` (wire:179) and `didStartProvisionalNavigation` (wire:180) fire for navigations that never commit, such as downloads, 204s and failed provisional loads. The live document is left with dead IPC. Key on commit instead.

### B3. Iframe handshake is not race-free and has an origin-check hole
- **False permanent revoke.** `awaitingInitialLoad` trusts a self-reported `readyState` (ts:59). A hello carrying `'complete'` that arrives before the element's `load` event is then treated as a post-load navigation and revoked forever (ts:67). This happens when the child initialises in its own `load` handler, or when the 50 ms retry (ts:57) fires in the gap. I expect it to be deterministic with out-of-process iframes (verify). roadmap:34 only tests the `!== 'complete'` case.
- **`parentOrigins` is waived in the default mode.** ts:60 checks it only "for non-opaque contexts". A sandboxed child still sees the parent's real `event.origin`, so the check must be unconditional (ts:15 and guide-fe:409-415 say so). As written, any embedder can hand the plugin a port.
- **Reconnect policy has no mechanism (ts:66).** The child firewall drops all `ctrl` (ts:63), wire:64 has no parent-state op, and `MessagePort` has no reliable close signal, so `onClose` (wire:37) cannot fire.
- **Server-side detach never reaches the parent.** ts:86 detaches a `cid`, but `detachChild` has no stated server-to-client direction or parent behaviour (wire:64).

### B4. Roadmap gates depend on undelivered work
- **M5 gate needs M6 types.** The M5 compile fixtures (roadmap:66) reference `Ctx`, `RpcStream`, `IncomingStream`, `SessionInfo`, `Router`, `Target`, `MemoryPair` and `TestClient` (guide-rust:113-157, 342-345, 569). All are M6 deliverables (roadmap:69).
- **The `runtime` feature split does not compile.** `#[ipc::service]` expands to `BoxFuture`, `CancellationToken` and `mpsc` (contracts:132-133, rust:33-39), but `futures` and `tokio` exist only under `runtime` (rust:15-16). So `default-features = false` (rust:22) fails for any crate with a service trait. Default-on also contradicts "zero async runtime" for contract crates (guide-rust:26), with no erratum. Cut the split.
- **Shell gates have no owner.** M3, M6 and M7 exit gates (roadmap:58, 70, 75) need working shells with windows, menus, dialogs, deep-link registration and a packaged origin. The topology delivers only adapters and mount glue (README:60-70), README:5 disclaims any shell, and the guides use placeholders (guide-bun:405, guide-rust:513).
- **M6 desktop shell is undecided and unspiked.** "`wry` / native" is left open (rust:19, rust:190, roadmap:69) and there is no M6a, although Rust re-implements the channels that M3a proves only in C++. I believe wry's custom-protocol responder is single-shot, which the streaming `ipc-bin://down` lane (wire:180) cannot use (verify).
- **Iframe attenuation is missing from M6.** It is designed (rust:84, rust:146) but absent from the M6 deliverables, gate and Layer 2 list (roadmap:18, 69-70), while the gate claims "0 frontend lines changed".

## Should-fix (real defects, not individually sign-off-blocking)

**Wire and session**
1. **Terminal frame after `cancel` is undefined** (wire:67). The iframe ID map never releases on `cancel`, and a rejected `s2c` open ends in `reply(ok=false)` (wire:129), which ts:64 scopes to calls and `c2s`. Both leak mappings.
2. **Open-frame ID rules are missing** (wire:52). An open frame is by definition `id > maxId`, yet that is listed as a protocol error. A reused retired id is silently ignored, so the call hangs. A duplicate active id is unspecified.
3. **Zombie subscriptions.** `beginPending` needs a validated topic key (ts:106), which comes after async middleware (ts:88, rust:84). A `sub_close` or `detachChild` in that gap finds nothing to cancel (ts:113, rust:155), and the sub is later committed.
4. **Single-transport re-`hello` contradicts the reconnect decision** (wire:157 against README:95). Server behaviour for a second `hello` is undefined, yet the M1 reauth tests over `MemoryPair` depend on it.
5. **Half-open connections go undetected** (README:96). Browsers cannot observe pings, and the Axum adapter specifies no ping interval or pong timeout (rust:183). Signals stop silently while state stays `'open'`.
6. **`docId` is under-specified** (wire:62): what happens when two live connections share one, how long the mapping is retained (ts:79), whether it is per document or per client (guide-fe:426-430), and input validation.
7. **`MAX_FRAME_BYTES` is configurable but never advertised** (wire:41, wire:63). A mismatch closes the connection instead of returning `PAYLOAD_TOO_LARGE`.
8. **Zero-length chunks.** They are a protocol error (wire:84), but the sender is not told to drop them (wire:135). A handler yielding an empty buffer kills the connection.

**Native and media**
9. **`MediaRouter` cannot serve picked files.** `signUrl(relPath)` plus a jail in "registered storage roots" (wire:184) has no registration API, and files from native pickers (guide-bun:416, guide-rust:528) live outside any root. The `Content-Type` source is also unspecified while `nosniff` is set, and no default TTL is given for long playback.
10. **WebView2 main-frame check is weaker than claimed** (wire:179). `get_Source()` is a URI, not a frame identity, so a subframe served from an `appOrigin` URL passes. I believe top-level `WebMessageReceived` also fires for subframe posts (verify). M3a (roadmap:55) needs a negative subframe test.
11. **`$rel` must be exempt from FIFO queueing** (wire:179). Otherwise two full rings deadlock each other.
12. **WKWebView uplink gap** (wire:180). A failed POST leaves a permanent `seq` hole; the transport must close on fetch rejection.
13. **`mountIpc` double-wires close and save** (ts:146). The frozen guide has the app wire them (guide-bun:402, 424-425).

**Contracts and Rust**
14. **Strict responses are unrecorded drift.** contracts:88 makes responses, events and errors strict; the guides freeze strict requests only (guide-README:56, guide-bun:34, guide-rust:68). Additive output fields become breaking, and handlers returning repo rows (guide-bun:154-157) fail. Decide before the M0 vectors freeze (roadmap:13).
15. **`hostService` has no written contract.** Members, schemas, `closedBy` values and optional flags appear only in fragments (ts:83, roadmap:46, guide-bun:128). TS and Rust (guide-rust:189) will author it separately.
16. **Quadratic trim regex** (contracts:76). `\p{White_Space}+$` is the classic `\s+$` pattern; a 1 MiB whitespace run stalls the single-threaded Bun router. Scan from both ends instead.
17. **`isWellFormed` floor mismatch** (wire:92, contracts:75). It needs Safari 16.4, but the stated floor is iOS 16 / macOS 13 (wire:180).
18. **Lone-surrogate parity.** `serde_json` rejects a `\ud800` escape at frame parse, which is a connection-fatal protocol error (wire:52). TS returns a per-call `INVALID_INPUT`. roadmap:13 fixes no outcome.
19. **`Self::__ipc_default_<field>` likely fails to compile** (contracts:111). serde expands the default path inside its generated visitor impl, where `Self` is not the DTO (verify with a fixture). Emit the concrete type name.
20. **Member-name rules are missing** (contracts:84). `members` is flat across kinds (ts:42), and names like `on`, `handle` or `then` collide with the proxy.
21. **No Rust primitive-to-IR table** (contracts:107-117). `u32` is used in the guide (guide-rust:81, 88), `Int53` is undefined, and `1.0` for an int53 differs between runtimes.
22. **`DialogResultStore` never evicts** (ts:83). Fire-and-forget dialogs exhaust the cap of 32, and results are consumed on enqueue rather than delivery.
23. **Golden vectors are TS-only until M5** (roadmap:42-43, 65). A minimal Rust vector runner in M0/M1 would catch parity problems before the wire ships.
24. **Smaller unrecorded drift:** `t.json()` (contracts:77) is not in the frozen helper list (guide-bun:34), and `is_capability_enabled` becomes mandatory (contracts:129) where the guide says optional (guide-rust:74).

## Nits
- README:85 says both CLI flags are "required"; they are alternative modes, and the row is not an erratum.
- roadmap:65 says `__private::BoxedService::__new`; contracts:132 and rust:41-43 put it on the public type.
- "User-triggered call" (wire:151) and "after credentials changed" (wire:154) are not observable by the library.
- `reconnected` waits on every `sub_ack` (wire:152); one hung `onSubscribe` blocks all resyncs.
- A permanently throwing deep-link handler replays forever (wire:162).
- A "visited Set" (contracts:85) would reject shared DTOs such as `TodoItem` (guide-bun:57-59); it should be an on-stack set.
- `int64` canonical form omits leading zeros and `-0` (wire:89).
- WebView2 has no minimum runtime or fail-closed check, unlike Android (wire:179 against wire:181).
- `media.app.localhost` is same-site with `app.localhost` (wire:179).
- I believe WebKit clamps `Access-Control-Max-Age` to about 10 minutes (wire:180).
- "POST body verification / fallback" (roadmap:55) reads against "rather than falling back" (wire:180).
- The host macros need `extern crate self as desktop_common_ipc`; MSRV is unstated (contracts:127).
- "Lock-serialized" is used for the TS registry (roadmap:46).
- The failure matrix has no row for retired ids, parity errors or a handshake timeout (roadmap:24-35).
- M1 bundles streams, signals, reverse calls, host service, bridges, reauth and React (roadmap:46).

## Optional YAGNI cuts
- **`NullableMarker`** (contracts:114): a plain `T::deserialize(d).map(Some)` already gives both behaviours, and marker dispatch would need specialization.
- **Configurable window, frame size and caps** (wire:41, 46, 132): make them constants in v0.1.
- **"Optional" coalescing** (wire:135): decide; token streams need it with chunk-count credit.
- **`sessionState` op** (wire:64): no trigger is defined now that reauth and revoke both reconnect.
- **Token and `seq` headers on `ipc-bin`** (wire:180): move them into the URL and the `OPTIONS` handler disappears.
- **`constructor`/`prototype` key rejection** (wire:91, contracts:77): keep `__proto__` at most.
- **`hasInt64` fast path** (contracts:89).
- **Pre-exhaustion reconnect** (wire:51).
- **Three-try boot retry with re-arm** (wire:151): reuse the normal backoff.
- **`deepLinkQueues` in core `RouterState`** (ts:79): move beside `DialogResultStore`.

## Parts with no findings
- Stream open/accept disambiguation (wire:129-130).
- `IncomingStream` terminal precedence (wire:140-143, rust:128-135).
- `sub_ack`-before-active and revoke-under-lock ordering (rust:145-154).
- `BoxedService::__new` erasure and RPITIT (rust:33-53, contracts:127).
- `MethodRouter<S>` (rust:165-181).
- `from_reader` (rust:94-120).
- Both `flushSignals` designs (ts:152, rust:193).
- The Node WS and `MediaOrigin` errata, including their line references (README:82-83).
