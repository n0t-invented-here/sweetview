# Implementation Review Round 2 — Claude Fable 5.2 (`high`)

**Commit reviewed:** `89b8da9`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Verdict: Do not sign off.**

The core TS/JSON design is close, but the native transports break the EOF-only commit invariant, the iframe revocation rule kills valid attaches, the portable IR cannot express the frozen `hostService`, and three API drifts are unrecorded. Read-only review: nothing was compiled or run, so compile and OS-behaviour claims below are from reading and are marked where unsure.

Refs are `file:line` in [wire-and-transport.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md) (wire), [contracts-and-codegen.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md) (contracts), [runtime-ts-bun.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md) (ts), [runtime-rust.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md) (rust), [conformance-and-milestones.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md) (conf), [implementation/README.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/README.md) (impl-README), and the guides [authoring-guides/README.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/README.md) (guide-README), [frontend-authoring.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md) (fe), [backend-authoring-bun.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md) (bun), [backend-authoring-rust.md](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-rust.md) (rs).

## Blockers

1. **WKWebView splits text and binary across two unordered channels (wire:162).** Text goes via `messageHandlers.postMessage` / script dispatch; binary goes via `fetch` POST and a streaming downlink. Nothing orders them, so `stream_end` can overtake the final `0x01` chunks and the server commits a truncated upload as clean EOF (the client likewise sees a truncated download as clean). This defeats wire:119 and wire:126-127. Fix: a per-direction adapter sequence number with hold-back, or carry text on the same channel.

2. **WebView2 slot ring cannot carry the protocol's own frames (wire:161 vs wire:72, wire:33).**
   - A max `STREAM_CHUNK` is 8 + 65,536 bytes, which does not fit a 64 KiB slot.
   - A `0x02` frame may be up to 1 MiB, which does not fit the whole 512 KiB slab.
   - Behaviour when all 8 slots await `$rel` is unspecified (16 streams × 4 credits can be in flight). If binary queues while text keeps flowing, you get blocker 1's reordering; if it "overflows", you get spurious closes.
   - "Posted once" must be once per document (reload/HMR).

3. **Per-call `connect()` transports have no demux (wire:153).** Each native webview has one channel, and wire messages carry no connection id. Either add a connection envelope or specify "latest `connect()` supersedes and closes the previous".

4. **Iframe post-load revocation fires on the initial load (ts:54, ts:60).** The child posts `iframe-hello` from script, normally before the iframe element's `load` event. The parent sets `attached = true`, then the initial document's own `load` arrives and permanently revokes. `event.source === el.contentWindow` is a WindowProxy and cannot tell documents apart. Fix: child reports `document.readyState` in hello and the parent tolerates exactly one pending initial `load`.

5. **A sandboxed child can kill or starve the parent connection (ts:57-58, wire:40, wire:122, wire:34).** The firewall filters opcodes only. A forwarded credit overrun or 0-byte chunk is a protocol error that closes the parent's connection, and children share the parent's 128/16/256 caps. Fix: violations on child-owned ops detach that `cid`, and add per-child quotas.

6. **`childAttached { cid, ok, error? }` carries no child endpoint or services (wire:52, ts:56).** The parent computes the child's `welcome` as its own `services ∩ allow`, but capabilities are per-endpoint (`session.endpoint.frameId === 'main'`, bun:220). A child would be advertised `pickFile` and then denied. The server must return the child `endpoint` and `services`, including on `sessionState`.

7. **The portable IR and allowlist cannot express the frozen `hostService` (contracts:12-30, contracts:55-56).**
   - There is no string-enum kind, and `z.union`/`z.enum` are rejected or absent. This is needed for `target: 'dialog'` (fe:368) and `closedBy` (ts:76).
   - There is no opaque-JSON kind, and `z.any`/`z.unknown`/`z.record` are rejected. This is needed for `closeView({ result })` / `awaitViewClosed().result` (fe:369-373).
   - Standalone `z.literal` is allowed but has no IR node.
   - `VariantDesc` and the service-level IR (calls, streams, signals, errors, client calls, modes, `maxBytes`) are undefined.

8. **Outbound overflow policy contradicts the admission caps (wire:27, wire:34, wire:129, rust:119, rust:133).** A 128-message `try_send` queue sits under caps of 128 calls + 16×4 chunks + 256 subs. One emit matching more than 128 subs on a connection disconnects a healthy client deterministically, as does a no-yield emit loop under current-thread `#[tokio::test]`. Only the reader loop must never await; pumps, handler replies and credit grants can `send().await` with a stall timeout. Bound by bytes, not message count. Native `postMessage` has no buffered-amount signal, so "adapters enforce bounded egress" (wire:12) is not implementable there as written.

9. **Rust emit-vs-revoke race (rust:148).** Revoke drains under the lock and enqueues `sub_close` after unlock; the emit enqueue point is unspecified. An emit that snapshotted subscribers before the revoke can put a private `sub_event` on the wire after `revoke_subscriptions` resolved, contradicting guide-README:67. Since `try_send` never awaits, do all `sub_ack`/`sub_event`/`sub_close` enqueues under the `TopicState` lock.

10. **Roadmap sequencing.**
    - M3b mobile (conf:55) precedes any backend that runs on mobile; the guides say mobile is Rust-only (bun:5, guide-README:115), which lands in M6.
    - The M0 exit gate requires M0b (conf:43) while M0b is described as "parallel before locking M3" (conf:42).
    - M0b omits Android entirely.
    - M0b does not prove the Bun-FFI shell: AppKit and Bun's event loop both want the main thread, and a blocking webview run loop starves async handlers.
    - No shell deliverable or TS host-side SPI exists for the M3 exit gate (conf:56); Rust at least names `RawConnection` + `ShellViewTracker` (rust:183).

11. **Unrecorded drift from the frozen guides.**
    - `mountNodeWsServer(router, { httpServer, path, allowedOrigins })` (ts:127) vs frozen `{ wss, allowedOrigins }` (bun:359).
    - `createRouter({ broker })` / `.broker(...)` (guide-README:42, rs:375) is deferred (impl-README:86) with no erratum.
    - The media-signer erratum (impl-README:77) changes a frozen snippet (bun:345) and is asymmetric: `shell.mediaOrigin` stays a string (bun:416). In Rust, `LocalFsStorage::new` takes the dev handle (rs:436) and `shell.media_origin()` (rs:527), so both need one shared type.
    - Who authorises and resolves desktop media URLs is unspecified; wire:161-163 lists headers only.

## Should fix

- **Reauth by reconnect (wire:135-140).** Every token refresh kills in-flight calls and uploads, fails new calls with `DISCONNECTED`, and reloads every `useSyncedResource`. Queue calls during a deliberate reauth, and specify `lifecycle.state` and `session.ready` during it: `'connecting'` would unmount children under `AuthGate` (fe:294).
- **`hello` has no client `docId` (wire:50).** WS clients get a new `viewId` on every reconnect or reauth, which breaks `Target.view`, `ready()` idempotence and dialog opener identity. `DialogResultStore` GC on opener disconnect (ts:76) then loses results; key it on the view.
- **Trim parity (contracts:46, contracts:83).** JS `trim()` strips U+FEFF but not U+0085; Rust `str::trim()` does the reverse. Pin an explicit whitespace set and add vectors.
- **Plain `z.string()` parity (contracts:55).** It accepts lone surrogates in TS, while `serde_json` rejects them. Enforce well-formedness on every string.
- **`t.int64` typing (contracts:44, contracts:61).** If it is a string→bigint transform, `z.input` types client args as `string`. Make it `z.bigint()`-typed with IR-driven wire transcoding, and add `hasInt64` beside `hasBytes` (contracts:58).
- **Strictness contradiction.** The IR says objects are always strict (contracts:22), the walker says request/topic only (contracts:57), and Rust `deny_unknown_fields` applies to every DTO (contracts:78).
- **`RpcStream::from_reader` (rust:105).** `&mut (&mut reader).take(..)` is a temporary borrowed by a future inside `select!`; I expect E0716 but did not compile it. It is also redundant given sender auto-slicing (wire:123): use `ReaderStream::with_capacity` plus the cancel token.
- **Fixed 256 KiB window caps throughput at window/RTT (wire:122).** That is about 2.5 MiB/s at 100 ms, and tiny chunks (AI tokens) cost one control frame per two chunks. Make the window configurable up to `MAX_WINDOW` and coalesce small chunks. The `MAX_WINDOW` clamp belongs on the sender, not the receiver.
- **Terminal precedence (wire:127, rust:131-132).** Unspecified when `stream_end` is followed by cancel or disconnect before the consumer sees EOF.
- **Client outbound size check (wire:33).** Only server replies are pre-checked; an oversized client `call` gets the whole connection closed.
- **Connect retry (wire:136).** A server that is simply down at boot leaves the client permanently `closed` after about 1.75 s; specify re-arm.
- **Native specifics (wire:161-163).**
  - WebView2: `get_Source()` is a URI and cannot distinguish a same-origin subframe.
  - WKWebView: needs CORS and `OPTIONS` preflight handling for `X-IPC-Token`, and a minimum OS for POST bodies.
  - Android: no behaviour is defined when `WEB_MESSAGE_ARRAY_BUFFER` is unsupported.
  - Media: `Content-Range` is missing from the 206 responses.
- **Child teardown (ts:59).** "Must re-attach, or parent re-runs `attachChild`" is an undecided "or"; the init listener was already removed (ts:54).
- **`flushSignals` linkage (ts:134, rust:186).** The barrier lives on the pair but is awaited on the router; the registration hook is unspecified.

## YAGNI cuts

- **Defer `0x02` JSON_WITH_BIN.** No frozen example puts `t.bytes()` in a DTO. Cutting it removes `hasBytes`, `JsonOrBin`, the Rust out-of-band serde problem, the iframe `0x02` re-encode and half of blocker 2.
- **Drop cross-language `TopicKey` vectors (wire:87, conf:11).** The key never crosses the wire and the broker is deferred.
- **Make `Int64` a serde newtype (contracts:82).** A macro field rewrite misses `Vec<Int64>` and `Option<Int64>`.

## Nits

- contracts:99 says `__private::BoxedService::new`; rust:39-46 says `BoxedService::__new`.
- rust:161 says "compile time" for a runtime `assert!`.
- conf:27's "≤ 512 KiB RAM" is unmeasurable; say buffered bytes.
- `--check` takes a path (rs:186 vs contracts:106).
- Recursive DTOs are unsupported under "refs inlined"; say so.
- Core pulls tokio into contract crates (rust:15) despite rs:26.
- Late-vs-unknown frames (wire:40) need an id high-water mark.
- TS `Principal` and the `attachIframe` cleanup return are unlisted.

## Holds up

JSON plus `0x01` over a 4-member `Transport`, odd/even ids, the separate-terminal `IncomingStream`, pending-set `sub_ack` ordering, transport resolution order, `ErasedService`/`Adapter<T>` erasure, RPITIT with bare `async fn` impls, `IpcSignalDef`/`IpcSignal` same-crate binding, `strict_option`, `rename_all_fields`, `async_trait` as `ipc::middleware`, and Axum `MethodRouter<S>`.
