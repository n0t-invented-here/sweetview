# Implementation Review Round 8 (`0a3a790`) — Gemini 4 Neon (`gemini-4-neon`, `thought_level: high`)

Thread: `[Implementation Review r8 0a3a790 (Gemini 4 Neon)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A1f2a0bd7-dabb-4238-b6c3-8d7824b1becc)`

---

**Do not sign off**

Overall, the blueprint is remarkably coherent, well-aligned with the authoring guides, and disciplined on YAGNI. The wire framing, `c2s`/`s2c` stream state machines, lock-ordered `TopicRegistry`, atomic `revokeSeq` + `welcome` fence, Rust `IpcDeserialize` / `strict_option` / `BoxedService::__new` erasure, Axum 0.8 `Result<WebSocketUpgrade, WebSocketUpgradeRejection>` origin check, `MediaRouter` design, and M0–M7 milestone ordering are all genuinely sound and buildable.

However, there are **3 concrete blockers** (one child-iframe queue-budget arithmetic bug, one causal-ordering zombie-mutation race on iframe `MessagePort` reconnect, and one Rust `serde_json` `-0.0` conformance bug) plus **2 major hardening/implementation gaps** and **3 minor nits** that should be fixed before signing off.

---

### Blockers

#### 1. `SERVER_CHILD_TIER2_LIMIT` (`512 KiB`) and `SERVER_ALL_CHILDREN_TIER2_LIMIT` (`1 MiB`) reject legal child `sub_event`s up to `MAX_FRAME_BYTES` (`1 MiB`)
- **Where:** [wire-and-transport.md:48-58](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L48-L58), [runtime-rust.md:123](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L123), [runtime-rust.md:217](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md#L217)
- **Problem:**
  - `MAX_FRAME_BYTES = 1 MiB` (`1,048,576` bytes), and the Outbound Writer charges `utf8OrRawByteLength + 256` per frame (`1,048,832` bytes for a max-size frame).
  - `sub_event` is a Tier-2 frame, and on the server writer every frame tagged with `cid` checks `serverChildQueuedBytes[cid] + nextFrameBytes <= 512 KiB` and `totalServerChildQueuedBytes + nextFrameBytes <= 1 MiB`.
  - In Rust (where `OutboundWriter` always queues into the FIFO before the writer task pops into `raw_conn.tx`) and in TS whenever any frame is queued, **every legal `sub_event` between `524,033` bytes and `1 MiB` unconditionally overflows `512 KiB`** — even on a completely idle, healthy connection — and detaches the child iframe. Even a single `1 MiB` frame also exceeds the `1 MiB` aggregate child cap because of the `+ 256` per-frame charge.
  - Additionally, the spec should explicitly note that server-originated `ctrl { op: 'detachChild', cid }` is charged to the parent Tier-2 budget (not `serverChildQueuedBytes[cid]`), otherwise enqueuing `detachChild` when `cid` is at its cap would fail.
- **Minimal fix:** Raise `SERVER_CHILD_TIER2_LIMIT` to at least `1 MiB + 256` (e.g. `1.25 MiB`) and `SERVER_ALL_CHILDREN_TIER2_LIMIT` to `1.5 MiB` (still leaving `512 KiB` of the `2 MiB` Tier-2 reserve strictly for parent control frames), and state explicitly that `ctrl { op: 'detachChild', cid }` is accounted as a parent control frame.

#### 2. Sandboxed iframe `MessagePort` reconnect has a causal-ordering race that can execute pre-disconnect child calls as zombie mutations after `DISCONNECTED`
- **Where:** [runtime-ts-bun.md:75-76](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-ts-bun.md#L75-L76), [implementation/README.md:92](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/README.md#L92)
- **Problem:** `MessagePort` is FIFO per direction, **not** causally ordered across opposite directions:
  1. Child calls a mutating RPC and posts `call { id: 5 }` to `port2`.
  2. Parent transport drops, clears `child.pending` (which does not yet hold `call { id: 5 }` because it is still in transit in the `MessagePort` queue), suspends forwarding, and posts `{ t: 'port_ctrl', op: 'parentDisconnected' }` to `port1`.
  3. `call { id: 5 }` arrives at `port1.onmessage` (while suspended or even after `parentReconnected` is posted) and is pushed into `child.pending`.
  4. Child processes `parentDisconnected` and rejects `id: 5` with `DISCONNECTED` (caller may retry).
  5. After `parentReconnected`, `port1`'s forwarder resumes, sees `5 > childMaxId`, assigns a new `parentOpId`, and **forwards the already-failed pre-disconnect call to the server**, silently executing a duplicate/zombie mutation (violating the no-replay-on-reconnect guarantee).
- **Minimal fix:** Add a monotonic `portEpoch` resume barrier:
  1. On parent disconnect, bump `portEpoch`, set `awaitingResumeEpoch = portEpoch`, discard `child.pending` (crediting `consumedBytes`) and `child.downlink`, and post `{ t: 'port_ctrl', op: 'parentDisconnected' }`.
  2. While `awaitingResumeEpoch != null`, `port1.onmessage` discards all incoming child user frames (still crediting `consumedBytes` for `ack`!) instead of buffering them in `child.pending`.
  3. On same-principal reconnect, post `{ t: 'port_ctrl', op: 'parentReconnected', epoch: portEpoch, endpoint, services }`.
  4. Child processes `parentDisconnected` then `parentReconnected` in strict `port2` FIFO order, sends `{ t: 'port_ctrl', op: 'resumed', epoch }`, and then replays active `sub_open`s / new calls.
  5. Parent clears `awaitingResumeEpoch = null` and resumes forwarding only upon receiving `{ t: 'port_ctrl', op: 'resumed', epoch }` matching `awaitingResumeEpoch`. Because `port2 -> port1` is FIFO, every pre-disconnect frame arrives before `resumed` and is guaranteed to be discarded.

#### 3. Rust `serde_json` emits `"-0.0"` for `-0.0_f64`, contradicting the wire spec and failing M5 codec vectors
- **Where:** [wire-and-transport.md:122](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L122), [contracts-and-codegen.md:131](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L131), [contracts-and-codegen.md:149](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L149), [conformance-and-milestones.md:12](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/conformance-and-milestones.md#L12)
- **Problem:** `wire-and-transport.md:122` states *"standard JSON serialization normalizes `-0` to `0`"* and `conformance-and-milestones.md:12` requires *"standard JSON `-0 -> 0` serialization"* in `spec/vectors/codec/` (run by both TS in M0 and Rust in M5). While JS `JSON.stringify(-0)` emits `"0"`, Rust's `serde_json::to_string(&(-0.0_f64))` emits **`"-0.0"`** (via `ryu`). Neither `contracts-and-codegen.md` nor `runtime-rust.md` specifies `-0.0 -> +0.0` normalization in Rust's `IpcValidate` or serializer.
- **Minimal fix:** Specify in `wire-and-transport.md:122` and `contracts-and-codegen.md:131,149` that Rust's `IpcValidate::validate_and_normalize` explicitly canonicalizes `-0.0` to `+0.0` (`if *v == 0.0 { *v = 0.0; }`, recursively inside `serde_json::Value` too) on both decode and encode before `serde_json` serialization.

---

### Major Gaps

1. **WebView2 `$open` lacks a main-frame secret, allowing a sandboxed `shell.appOrigin` / `blob:` subframe to DoS the main frame's IPC connection** ([wire-and-transport.md:220](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L220)):
   - `$openAck`'s `connNonce` prevents hijacking by subframes whose `args.get_Source()` derives `shell.appOrigin`, because `PostWebMessageAsJson` targets only the main frame. However, `$open` (`{"$open":1,"g":docGen,"c":connGen}`) carries only predictable integers, so a sandboxed `blob:` or `shell.appOrigin` subframe can send `{"$open":1,"g":1,"c":2}` to tear down `connGen - 1` and reset the 8 ring slots.
   - **Minimal fix:** Include a random 128-bit `docSecret` (`"d": docSecret`) in `PostSharedBufferToScript`'s `additionalDataAsJson` (delivered strictly to the main frame) and require `"d": docSecret` on `$open`.
2. **`MAX_JSON_DEPTH = 64` requires an iterative depth pre-scanner before `JSON.parse` / `serde_json::from_str`** ([wire-and-transport.md:49](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L49), [wire-and-transport.md:119](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L119)):
   - `serde_json`'s built-in recursion limit is hardcoded to `128` (not configurable to `64`), and JS `JSON.parse` accepts arbitrary depth until engine stack overflow on a pathological `1 MiB` `[[[[...` payload.
   - **Minimal fix:** Specify an O(n) iterative JSON-nesting depth pre-scanner (counting `{`/`[`/`}`/`]` outside strings, rejecting at depth `> 64`) before `JSON.parse` and `serde_json::from_str` in both runtimes.

---

### Minor Nits & Authoring-Guide Alignment Notes

1. **`expectedSignOut` behavior on `HttpOnly`-cookie apps** ([wire-and-transport.md:189](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L189), [wire-and-transport.md:200](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md#L200), [frontend-authoring.md:25](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/frontend-authoring.md#L25)):
   - `expectedSignOut` is `true` only when `authProvider != null && Object.keys(cleanedAuth).length === 0`. A cookie-auth app that omits `authProvider` will fire `session.on.revoked('Session expired')` on voluntary logout (`POST /logout` + `reauthenticate()`), while one passing `authProvider: () => ({})` will suppress `on.revoked` if `reauthenticate()` hits an expired cookie. Not fatal (since `AuthGate` checks `!principal?.userId`), but worth either adding an optional `reauthenticate({ signOut?: boolean })` or documenting the cookie-auth behavior explicitly.
2. **TS `router.callClient` / `router.callClients` unit-input ergonomics** ([backend-authoring-bun.md:277](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md#L277), [backend-authoring-bun.md:285](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/authoring-guides/backend-authoring-bun.md#L285), [contracts-and-codegen.md:71-73](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L71-L73)):
   - `hostService` declares `saveRequested` / `beforeClose` / `backRequested` with `unit` input (`i` omitted on wire), while `backend-authoring-bun.md` passes `{}` before options. Explicitly specify in `runtime-ts-bun.md` that `router.callClient` / `router.callClients` accept `{}` (or `undefined`) for `unit`-input client calls and omit `i` on the wire (matching client RPC calls).
3. **Unit domain-error syntax in TS `defineService`** ([contracts-and-codegen.md:42](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L42), [contracts-and-codegen.md:98-100](file:///r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/contracts-and-codegen.md#L98-L100)):
   - Line 42 allows `errors` values to be *"object details (or unit)"*, but the Zod walker allowlist does not specify what TS schema value represents a unit domain error (e.g. `z.object({})`, `z.void()`, or `undefined`). Clarify that explicitly (e.g., `z.object({})` or `undefined` in the `errors` map).

---

### Summary of Areas Checked Clean

- **Authoring-guide 1:1 alignment:** Every import, symbol, hook, error guard, Rust macro attribute, `RouterBuilder` method, Axum 0.8 `ws_route(...).allowed_origins(...)` signature, `TestClient` / `MemoryPair` / `flush_signals()` API, and `hostService` member across all 3 authoring guides aligns cleanly with the implementation docs.
- **Milestone order (M0–M7):** Every milestone exit gate is executable using strictly deliverables from itself and earlier milestones, including standalone `native/webview-bridge` in M3b and standalone compiling/linking Rust contract crates (`Arc<dyn ClientDispatcher>`) in M5.
- **YAGNI:** Deferrals (Linux WebKitGTK, prod Rust WS client, `allow-same-origin` iframes, `0x02` `JSON_WITH_BIN`, configurable window/cap negotiation, multi-replica brokers, duplex streams, in-place `reauth`, transparent call replay) are well-chosen; sharing `native/webview-bridge` across Bun FFI and Rust avoids duplicate OS channel implementations, and M3a/M7a spike gates appropriately de-risk WKWebView streaming and Bun-FFI event-loop coexistence.
