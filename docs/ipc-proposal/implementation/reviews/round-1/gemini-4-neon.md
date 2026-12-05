# Implementation Review Round 1 — Gemini 4 Neon (`high`)

**Commit reviewed:** `588d03e`  
**Model:** `gemini-4-neon` (`thought_level: high`)

---

### Verdict: **Do not sign off**

The core architecture is **genuinely strong, lean, and YAGNI-aligned** (8-byte header + CBOR, `FrameTransport`, non-generic `Router`, orphan-rule-sound `<Service>Contract::serve`, race-free `TopicRegistry` pending set, vertical M0→M5 slices). It does **not** need a redesign. However, there are concrete **protocol/deadlock, iframe security, Rust/TS compiler feasibility, and authoring-guide drift blockers** that will break M0–M5 unless resolved in the blueprint before coding starts.

---

## 1. Protocol, Concurrency & Failure-Mode Blockers

1. **Connection-wide deadlock in `c2s` stream backpressure (`mpsc` message count vs byte credit)**
   - **Refs:** `wire-and-transport.md:L109-L111`, `runtime-rust.md:L139-L141`
   - **Bug:** Credit is tracked in **bytes** (256 KiB window), while `IncomingStream` is backed by a **message-count-bounded** `mpsc::Receiver<RpcResult<Bytes>>` fed by the connection reader task. An honest sender emitting 1-byte chunks (or a hostile peer ignoring credit) fills the channel count long before 256 KiB. If the connection reader `.await`s on `tx.send()`, the **entire connection deadlocks** (even `CANCEL` and `STREAM_CREDIT` for other streams stop being read). If it uses `try_send()`, honest small-chunk streams fail spuriously.
   - **Fix:** Never `.await` on a per-stream queue inside the connection reader loop. Enforce **both** `chunk.len() <= remaining_rx_credit` (closing/failing on credit violation) **and** a per-stream chunk-count cap (or charge `max(chunk.len(), MIN_CREDIT_CHARGE)` / use an in-memory `VecDeque` bounded strictly by byte credit + max-chunks-per-window). Also use saturating/bounded `u32` addition on `STREAM_CREDIT` so hostile peers cannot wrap/panic `remaining_credit`.

2. **Slow-consumer handling on `RawConnection` (`tx` full drops `SUB_CLOSE` / `sessionRevoked`)**
   - **Refs:** `wire-and-transport.md:L149`, `runtime-rust.md:L156`
   - **Bug:** `TopicRegistry::revoke` sends `SUB_CLOSE(FORBIDDEN)` to each subscriber's bounded `mpsc::Sender<Bytes>(64)` with *"non-blocking / bounded timeout"*. If a slow/stalled client's `tx` is full and `SUB_CLOSE` is dropped, the client never learns its subscription was revoked. Meanwhile, blocking `ctx.emit` on one slow subscriber stalls all other subscribers.
   - **Fix:** Define explicit overflow policy: if a connection's outbound queue cannot accept a **control/revocation** frame (`SUB_CLOSE`, `sessionRevoked`)—or overflows on `SUB_EVENT`—**close/disconnect that slow connection** so it fails closed rather than silently dropping revocations or stalling peers.

3. **Ambiguous `s2c` `STREAM_OPEN` rejection & lifecycle**
   - **Refs:** `wire-and-transport.md:L40-L45`
   - **Bug:** Line 40 says `REPLY` matches `CALL`/`STREAM_OPEN`, and line 45 says `STREAM_END (flags=1)` carries `RpcError`. It is unspecified whether a rejected `s2c` `STREAM_OPEN` returns `REPLY(flags=1)` or `STREAM_END(flags=1)`, and whether an accepted `s2c` stream sends `REPLY(flags=0)` before `STREAM_CHUNK`s or goes straight to chunks.
   - **Fix:** Pin it explicitly: `s2c` never sends `REPLY(flags=0)`; rejected `STREAM_OPEN` (both `s2c` and `c2s`) replies with `REPLY(flags=1, RpcError)` (or always `STREAM_END(flags=1)` for `s2c` and `REPLY(flags=1)` for `c2s`—pick one and test it in M0/M1 vectors).

4. **`sessionRevoked` → `lifecycle.state = 'closed'` breaks `AuthGate` login flow**
   - **Refs:** `wire-and-transport.md:L127`, `frontend-authoring.md:L285-L296`
   - **Bug:** In `frontend-authoring.md:L293`, `AuthGate` renders `<ConnectionErrorScreen />` whenever `connState === 'closed'`, and only renders `<LoginScreen />` when `!principal?.userId` and not `closed`. If `sessionRevoked` sets `lifecycle.state = 'closed'`, navigating to `/login` leaves the user permanently trapped on `<ConnectionErrorScreen />`.
   - **Fix:** On `revokeSessions`, server drops active subs, cancels in-flight calls, sends `sessionRevoked { reason }`, and either: (a) downgrades the connection in-place to `Principal.anonymous()` + sends `sessionState` (when anonymous mode is active), or (b) closes the WS with a specific code/flag while the client runs `session.on.revoked(reason)` synchronously *first* (letting app clear its token) and reconnects cleanly as anonymous—transitioning to `'closed'` **only** if the subsequent `WELCOME` rejects.

5. **In-place `reauth` omits subscription re-authorization & tenant re-keying**
   - **Refs:** `wire-and-transport.md:L128-L130`, `runtime-ts-bun.md:L107-L132`, `runtime-rust.md:L145-L157`
   - **Bug:** `wire-and-transport.md` promises in-place `reauth` *"re-authorizes active subscriptions without dropping the socket"*, yet neither router's `TopicRegistry` stores the original topic CBOR / `(service, signal)` needed to re-run `onSubscribe`/`authorize_subscribe`, nor handles re-keying `active` when `tenantId` changes (`null` → `'t1'` or `'t1'` → `'t2'`), nor specifies what happens when `authenticate` returns `null` during `reauth`. Also, JS `{ token: undefined }` has `Object.keys().length === 1` even though it encodes as empty `{}`—define the cookie-vs-token branch on *defined* entries (`Object.values(auth).some(v => v !== undefined)`).

6. **Iframe `MessagePort` security holes & handshake/reconnect races**
   - **Refs:** `runtime-ts-bun.md:L58-L74`, `conformance-and-milestones.md:L41`
   - **Security bug:** Parent bridge does not explicitly block inbound `CONTROL` frames (`id = 0`) from the untrusted iframe (a hostile plugin could send `attachChild` with elevated scopes, `reauth`, or `bootFatal`), nor enforce that child-originated `id`s are odd and unconditionally overwrite `cid` in decoded open frames.
   - **Race 1 (Cached iframe deadlock):** In React `useEffect`, `<iframe src=... />` can load from cache and emit its one-time `mrowr-ipc:iframe-hello` *before* `ipc.attachIframe` registers its `message` listener, hanging forever. Child (`mode: 'iframe'`) must retry `iframe-hello` until `MessagePort` arrives.
   - **Race 2 (`load` event ordering):** If initial `load` fires *before* `useEffect` attaches the `load` listener, the first listener firing is actually a *post-load navigation* and would be misclassified as initial load.
   - **Race 3 (`attachChild` & parent reconnect):** Child frames must queue until `childAttached { cid, ok: true }` completes (triggering parent's lazy connect if `idle`). And on parent transient WS reconnect, either re-send `attachChild` + forward `sessionState`/`sessionRevoked` to the child, or explicitly specify that parent WS drop permanently detaches children (currently `wire-and-transport.md` §5 ignores children).

7. **WKWebView & WebView2 native binary bridges hand-wave real platform constraints**
   - **Refs:** `wire-and-transport.md:L9, L159-L161`, `conformance-and-milestones.md:L88`
   - **WKWebView:** `WKURLSchemeHandler` is **unidirectional HTTP request/response**, not a bidirectional frame pipe. Pushing `SUB_EVENT`/reverse `CALL`s from Rust→JS requires a long-lived streaming `fetch` downlink with an **outer 4-byte length prefix** (contradicting `wire-and-transport.md:L9`), per-document auth token so untrusted page scripts can't hit `ipc-bridge://`, careful `stopURLSchemeTask` cancellation locking (calling `didReceiveData` after stop crashes WebKit), and verifying `WKURLSchemeTask.request.httpBody`/`httpBodyStream` for `POST` binary uploads on target macOS/iOS WebKit versions.
   - **WebView2:** `postMessageWithAdditionalObjects` does **not** transfer arbitrary `Uint8Array`s; it transfers pre-allocated `CoreWebView2SharedBuffer`s (requiring a host-managed buffer pool/ring + JSON control message + `chrome.webview.releaseBuffer` to avoid virtual memory leaks). Specify the actual framing/buffer lifecycle before M5.

8. **Underspecified `deepLink` replay semantics**
   - **Refs:** `wire-and-transport.md:L53-L54`, `conformance-and-milestones.md:L42`
   - *"throwing callback replays link"* has no defined trigger (tight loop? next `on.deepLink` attach? next `ready` after reload?). Specify: keep unacked on server (`deepLinkQueues`) and client buffer; replay when a subsequent `lifecycle.on.deepLink` listener attaches or on reconnect/`ready`—never in an immediate spin loop.

---

## 2. Rust & TypeScript Language Feasibility Bugs

1. **Rust `#[ipc::dto]` on tagged enums misses `rename_all_fields = "camelCase"`**
   - **Refs:** `contracts-and-codegen.md:L102`, `backend-authoring-rust.md:L92-L98`
   - In `serde`, `#[serde(rename_all = "camelCase")]` on an `enum` renames **variant tags only**, NOT fields inside struct variants (e.g. `list_id` stays `"list_id"` instead of `"listId"`). `#[ipc::dto]` on enums must emit **both** `rename_all = "camelCase"` and `rename_all_fields = "camelCase"`.
   - Also: `#[ipc(default = 50)]` / `#[ipc(default = false)]` requires `#[ipc::dto]` to synthesize a helper function (`#[serde(default = "__ipc_default_limit")]`), since `serde` does not accept literal defaults; and `IpcValidate::validate_and_normalize(&mut self)` must recurse through `Option<T>`, `Nullable<T>`, `Vec<T>`, and enum variants (e.g. `#[ipc(min = 0)] pub expires_at: Option<Int53>` in `backend-authoring-rust.md:L137`).

2. **Rust `#[ipc::service]` — two impossible claims in the macro spec**
   - **Refs:** `contracts-and-codegen.md:L127, L131`, `backend-authoring-rust.md:L205, L271`
   - **Desugaring:** Remove the parenthetical `"(or Pin<Box<dyn Future + Send + '_>>)"`—`impl TodosService for TodosImpl` in the authoring guide has **no macro attribute**, so the trait **must** desugar via native RPITIT (`-> impl Future<Output = RpcResult<...>> + Send`), with `Box::pin(...)` only inside the generated `ErasedService` adapter in `<Service>Contract::serve`.
   - **`is_capability_enabled` default:** *"defaults to returning `true` for all implemented ops if omitted"* is **impossible in Rust**—a trait cannot detect whether an `#[ipc::optional]` default method was overridden. Fix: either make `is_capability_enabled` a compile-time error to omit whenever a trait has `#[ipc::optional]` methods (mirroring `authorize_subscribe`), or default `#[ipc::optional]` ops to `false` (fail-closed) when omitted.

3. **Rust `TestClient` & `MemoryPair` compile traps against frozen authoring guide**
   - **Refs:** `contracts-and-codegen.md:L137`, `runtime-rust.md:L224-L226`, `backend-authoring-rust.md:L580-L595, L616-L620`
   - `files.write_stream(WriteStreamReq { handle }, rx)` passes a raw `tokio::sync::mpsc::Receiver<Bytes>`, which does **not** implement `futures::Stream`. Generated client `write_stream` must accept an `IntoByteStream` trait implemented for `mpsc::Receiver<Bytes>` (and `RpcStream<Bytes>` / boxed streams).
   - `p.mount(&router)` and `alice1.client_transport()` both take `&self`, so `MemoryPair` must wrap its non-`Clone` `RawConnection`s in `Mutex<Option<RawConnection>>`.
   - `router.flush_signals().await` followed immediately by `sub_a2_lists.try_recv().unwrap()` races with `TestClient`'s separate background reader task decoding the `SUB_EVENT` frame. `MemoryPair` must coordinate a delivery barrier with `TestClient` (in both Rust and TS) so `flush_signals()` waits until client-side callbacks/channels have actually received the frames.

4. **Rust `ciborium` does NOT enforce your strict CBOR subset or RFC 8949 §4.2.1 sorting**
   - **Refs:** `wire-and-transport.md:L62, L78, L80`
   - `ciborium::from_reader` accepts indefinite-length items, `NaN`/`Infinity`, depth > 32 (defaults to 128), and duplicate keys in maps; and `ciborium` does **not** sort map keys on serialize.
   - Furthermore, RFC 8949 §4.2.1 sorts map keys by **CBOR-encoded byte order** (shortest UTF-8 byte length first: `"b"` before `"aa"`), NOT JS `Array.prototype.sort()` UTF-16 order (`"aa"` before `"b"`).
   - **Fix:** Specify a ~100-line `ciborium_ll` pre-validator on decode (definite lengths only, depth ≤ 32, finite floats, unique map keys) plus an explicit RFC 8949 §4.2.1 canonicalizer on both TS and Rust `TopicKey` encoding.

5. **TS↔Rust wire & IR gaps: `z.brand`/`z.object` name erasure, `undefined` omission, unit `()`/`EmptyTopic`, `int64` client output decode**
   - **Refs:** `contracts-and-codegen.md:L16-L32, L81`, `conformance-and-milestones.md:L14`, `wire-and-transport.md:L68`, `runtime-ts-bun.md:L24`
   - **IR parity impossibility:** In Zod 4, `z.string().brand<'ResourceHandle'>()` erases `'ResourceHandle'` at compile time, and `export const TodoList = z.object(...)` has no runtime name. TS `defineService` cannot produce `{ kind: 'newtype', name: 'ResourceHandle' }` or named `types`/`ref` entries, so *"assert byte-identical canonical JSON IR"* (`conformance-and-milestones.md:L14`) will always fail unless normalized structurally (inlining `ref`, unwrapping `newtype`, stripping optional `name`). Also remove duplicate `default` from `int53`/`int64` `SchemaNode`—keep defaults solely in `FieldDesc.defaultValue`.
   - **`undefined` omission in TS CBOR encoder:** `frontend-authoring.md:L107` passes `{ contentType: file.type || undefined }`. The TS CBOR encoder must explicitly **omit** `undefined` map entries (never encode as CBOR `null`), or Rust `strict_option` rejects it.
   - **Unit `()` & `EmptyTopic` wire mismatch:** Rust `serde` serializes `()` and unit struct `EmptyTopic` as CBOR `null` (`0xf6`), whereas TS normalizes omitted inputs and `z.object({})` to empty map `{}` (`0xa0`). Pin canonical wire encodings: `EmptyTopic` must serialize/deserialize as `{}` (`0xa0`) with `deny_unknown_fields`, and unit call inputs/outputs must specify one wire form across both languages (`i` omitted on `CALL`, empty/null `REPLY` for unit).
   - **`int64` on TS client responses:** Because CBOR encodes `42i64` as small int `42` (decoded to JS `number`), the TS client **must** run output/event schema coercion (at least when the schema contains `int64`) so callers receive `bigint`, not `number`.
   - **Client `z.input` vs Server `z.output`:** Explicitly type `ipc.use(svc)` args with `z.input` (so defaulted fields like `limit`/`multiple` are optional for callers) and `createService` handlers with `z.output`.

---

## 3. Fidelity Gaps vs. Frozen Authoring Guides (`63e706a`)

1. **`useSyncedResource` cannot access `lifecycle.on.reconnected` without an internal `Subscription` back-reference**
   - **Refs:** `runtime-ts-bun.md:L51-L55`, `frontend-authoring.md:L166-L174`
   - `useSyncedResource({ key, load, subscribe, apply })` does **not** take `ipc`. Specify a non-enumerable internal symbol on `Subscription` pointing to its owning client's `lifecycle.on.reconnected` so `useSyncedResource` can hook reconnects without changing the frozen signature. Also note: keep `load`/`subscribe`/`apply` in a ref (effect keyed only on `key`), abort prior loads on gap-reload/`refresh()`, and catch `sub.ready` rejection without invoking `load`.
2. **Missing frozen-guide exports:** `fromReadableStream` (`frontend-authoring.md:L95`) and `abortable` (`backend-authoring-bun.md:L212`) are absent from `runtime-ts-bun.md` and M1 deliverables.
3. **`TopicRegistry.revoke` / `router.revokeSubscriptions` return type:** `runtime-ts-bun.md:L127` types `revoke` as `void`, whereas `backend-authoring-bun.md:L134, L386-L390` awaits `ctx.revokeSubscriptions(...)` and chains `.catch(...)` on `router.revokeSubscriptions(...)` and `router.revokeSessions(...)`. Ensure public router/`ctx` methods return `Promise<void>` (mutating local state synchronously before awaiting any optional broker).
4. **Incomplete `Target` & `capabilities.has` coverage:** `runtime-ts-bun.md` / `runtime-rust.md` omit `Target.caller()`, `Target.view(userId, viewId)`, and `Target.user(userId)` details, and should state that `capabilities.has(service, member?)` returns `false` on service version mismatch and includes `clientCalls` (e.g. `hostService`, `'beforeClose'`) in `WELCOME.services[s].members`.
5. **Dev media signer note:** `README.md:L83` refines `startDevMediaServer` to return a signer handle, which works cleanly in Rust (`backend-authoring-rust.md:L436`), but note `backend-authoring-bun.md:L345` passes `mediaServer.origin` (a string) to `createScopedLocalStorage`—document that dev storage needs the `mediaServer` handle (or `mediaServer.signUrl`) when signature verification is enabled.

---

## 4. YAGNI Trim Recommendations

1. **Delete the `desktop-common-ipc-ir` crate** (`README.md:L69`, `runtime-rust.md:L12`): `desktop-common-ipc-macros` only emits `quote!` paths and doesn't need to link the IR crate, while contract crates already depend on `desktop-common-ipc` (`backend-authoring-rust.md:L28`). Fold the ~80 lines of IR structs into `desktop-common-ipc::ir` (4 crates instead of 5).
2. **Move `pendingDialogs` out of core `RouterState` / `TopicRegistry`** (`runtime-ts-bun.md:L86`, `runtime-rust.md:L158`): Dialog result retention is strictly a `hostService` / shell concern. Put a small reusable `DialogResultStore` in the `host` module rather than coupling core `Router` to dialogs.
3. **De-risk M5 by splitting platform bridges** (`conformance-and-milestones.md:L84-L89`): Landing `ipc-webview` preload/SPI + one primary desktop target (e.g. WebView2 or WKWebView) as **M5a** and remaining OS bridges (macOS/iOS/Android) as **M5b** avoids blocking end-to-end shell verification behind three distinct OS IPC mechanisms simultaneously.
4. **Either specify or drop `ping`/`pong`** (`wire-and-transport.md:L53-L54`): Currently listed in the `CONTROL` table with no heartbeat interval or timeout rule—specify a 2-line WS keepalive rule or drop it from v0.1.
