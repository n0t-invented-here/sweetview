# Implementation Review Round 1 — Claude Fable 5.2 (`high`)

**Commit reviewed:** `588d03e`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Verdict: Do not sign off** at `588d03e`. The architecture is sound and needs no redesign, but the plan has cross-language parity traps, one unachievable exit gate, an unspecified outbound-queue policy and an undecided M5 transport. One doc revision pass over the blockers below gets it to sign-off.

This is a read-only review: nothing was compiled or run, and the ciborium, WebView2 and WKWebView claims are from memory, so confirm each with a vector or spike.

## Blockers

**B1. CBOR parity with `ciborium` is assumed, not designed** (`wire-and-transport.md:62-79`)
- **Floats:** `ciborium` emits shortest-width floats (f16/f32), while the table says "float64" only (`:70`). A strict TS decoder will reject Rust's `1.5`.
- **Integer-valued `f64`:** a schema-less TS encoder writes JS `1` as a major-0 int. As far as I recall, `ciborium`'s `deserialize_f64` rejects integer headers. Either make the TS encode schema-directed or have `#[ipc::dto]` inject a lenient f64 deserializer.
- **Unit and absent input:** `RpcResult<()>` serializes as CBOR `null`. The TS encoding for `signOut: {}` output and for an omitted `i` is never stated.
- **Strictness:** `ciborium` accepts indefinite-length items, tags and non-minimal ints. "Both speak the exact same strict subset" needs either a `ciborium-ll` pre-scan or relaxing to "encoders MUST, decoders MAY".
- **Vectors:** `conformance-and-milestones.md:12` has no f64, unit or absent-input vectors.

**B2. The "byte-identical canonical JSON IR" gate is unachievable** (`conformance-and-milestones.md:14`, `contracts-and-codegen.md:81`)
- Zod 4 `.brand()` is type-only, so the walker cannot emit `newtype`.
- `const TodoList = z.object(...)` carries no name, so TS `types` is empty while Rust's is full.
- `default` lives both on `int53`/`int64` nodes (`:16-17`) and on `FieldDesc.defaultValue` (`:32`); `optional` lives both on `FieldDesc` and as `{kind:'option'}`.
- Fix: compare a normalized structural IR (refs inlined, names and newtypes erased) and keep one representation each for default and optional.

**B3. No outbound-queue or slow-consumer policy, and the reader loop can deadlock** (`wire-and-transport.md:140,149`, `runtime-rust.md:156,224`)
- Calls, replies and `SUB_EVENT`s are not credit-controlled, and one bounded 64-frame `tx` carries everything.
- Nothing says what `ctx.emit` does when a subscriber's queue is full: await (cross-tenant head-of-line blocking), drop, or disconnect.
- If the reader task ever awaits `tx.send` (for `STREAM_CREDIT`, an error `REPLY`, `pong`) while the peer is doing the same, both sides hang. `MemoryPair(64)` on both ends reproduces this.
- Fix: the reader never awaits outbound; a full queue closes the connection, and reconnect plus resync recovers.
- `runtime-rust.md:136` reads as one writer task pulling all `RpcStream`s; it must be one pump per stream.

**B4. The receiver never enforces credit** (`wire-and-transport.md:109-113`, `runtime-rust.md:139-141`)
- A hostile sender can ignore credit entirely.
- 1-byte chunks fill the frame-count-bounded per-stream `mpsc` while byte credit remains, so the reader blocks and `CANCEL` stalls, violating invariant 5.
- Zero-length chunks cost no credit.
- Fix: credit overrun and empty chunks are protocol errors; the reader uses `try_send`.

**B5. Stream and frame terminal rules are ambiguous**
- An s2c open failure could be `REPLY(err)` or `STREAM_END(flags=1)`; `wire-and-transport.md:40,45` allow both.
- Late frames for closed ids, unknown opcodes, unknown flag bits and non-zero `reserved` have no rule.
- An oversized outbound `REPLY` (for example `readText` over 1 MiB) must become a per-call `PAYLOAD_TOO_LARGE`, not the connection close at `:28`.
- The WS adapters must set `maxPayloadLength` / `max_message_size` to `MAX_FRAME_BYTES`.

**B6. Origin rejection contradicts itself** (`wire-and-transport.md:127` vs `runtime-ts-bun.md:150`, `runtime-rust.md:190`)
- A pre-upgrade HTTP 403 is invisible to a browser `WebSocket`, which only sees close 1006.
- The client therefore cannot reach `closed` for "`FORBIDDEN` origin" and will reconnect forever.
- Pick one: upgrade and then reject in `WELCOME`, or document the infinite `reconnecting` state.

**B7. Auth-mode detection breaks on the frozen bootstrap** (`wire-and-transport.md:129-130` vs `frontend-authoring.md:25`)
- `authProvider` returns `{ token: null }` before login. That is a non-empty map, so it takes the in-place token path with a null value.
- Define it: strip null and undefined entries, and treat an empty result as cookie mode.
- "`sessionRevoked` (when no anonymous mode applies)" (`:127`) gives the client no way to decide. As written, `AuthGate` shows `ConnectionErrorScreen` instead of login.

**B8. Native bindings are three unchosen mechanisms** (`wire-and-transport.md:159-161`, `runtime-rust.md:203-218`, M5 at `conformance-and-milestones.md:84-89`)
- **WebView2:** `postMessageWithAdditionalObjects` carries File and FileSystemHandle objects, not `ArrayBuffer`. `SharedBuffer` is a plain `ArrayBuffer` with no `Atomics`, so it needs a wake channel and a hand-rolled ring. The "or" list means this is undecided.
- **WKWebView:** `WKURLSchemeHandler` has a history of dropping POST bodies. Server push needs a streaming or long-poll response with its own re-framing. Any frame can fetch `ipc-bridge://`.
- **Main-frame-only** (`README.md:29`) is stated only as preload injection. It needs host-side enforcement per platform: `Source` or frame APIs on WebView2, a per-document token on WKWebView, `isMainFrame` plus a `WEB_MESSAGE_ARRAY_BUFFER` feature check on Android.
- **`bootFatal`** (`wire-and-transport.md:53`) fires before the lazy `HELLO`, so it cannot be an in-protocol `CONTROL` op without a pre-auth exception on native only. Make it a shell-private preload message.
- **Double bind:** two `createIpc()` calls (hybrid setups, Vite HMR of `src/ipc.ts`) share one transport object (`runtime-ts-bun.md:17`), giving a double `HELLO` and id collisions. Inject a `connect()` factory instead.
- **Topology:** the package layout has no native code, so say whether the library ships the adapters or only the SPI.
- Fix: a one-platform spike before the M0 wire freeze, and split M5 per platform.

**B9. `flush_signals` cannot satisfy the frozen Rust test** (`runtime-rust.md:226` vs `backend-authoring-rust.md:593-595`)
- It is defined as "pushed into `MemoryPair` receivers", but the test calls `try_recv()` on the client subscription immediately after.
- That needs the client task to have dispatched the frame. `MemoryPair` must track processed frames.

## Fidelity drift against `63e706a`

- **`#[ipc::client_call]` deferred** (`README.md:95`), but it is named in the frozen surface (`authoring-guides/README.md:20`, `backend-authoring-rust.md:75`). TS still walks `clientCalls` (`contracts-and-codegen.md:50,79`), so Rust parity breaks. It is the same size as `#[ipc::signal]`; implement it or drop it from both languages.
- **Trait desugaring** (`contracts-and-codegen.md:127`): the "or `Pin<Box<dyn Future>>`" alternative is incompatible with the guide's bare `async fn` impls. Make it `impl Future + Send` only.
- **`#[ipc::dto]` on enums** (`:102`) must also inject `rename_all_fields = "camelCase"`, and must strip `#[ipc(...)]` field attributes.
- **Capability default** (`:131`): "true for all *implemented* ops" is impossible, because Rust cannot detect an un-overridden default method. Say "all ops".
- **Subscribe-topic variants** (`:133`): the macro sees only the `ListAddedSignal` ident, not `name = "listAdded"`. The ident-to-variant and `subscribe_*` naming rule is unspecified, as is the same-crate constraint on signals.
- **`write_stream(req, rx)`** takes an `mpsc::Receiver<Bytes>` (`backend-authoring-rust.md:620`), which is not a `Stream`. The client needs an `IntoByteStream`-style parameter (`:137`).
- **Dev media** (`README.md:83` vs `backend-authoring-bun.md:345`): the frozen example passes only `mediaServer.origin`, so its URLs cannot be signed. The reference app must deviate from the guide, or the guide needs an erratum.
- **Missing exports:** `abortable` and `fromReadableStream` appear in no deliverable list.
- **`useSyncedResource` gap rule** (`runtime-ts-bun.md:55`): `ev.rev > lastRev + 1` assumes dense per-topic revs, while the guide promises only "monotonic" (`frontend-authoring.md:150`). Sparse revs cause a reload storm. State density as a requirement.

## Smaller correctness gaps

- **Iframe bridge** (`runtime-ts-bun.md:59-73`):
  - There is no opcode or id allowlist on the child port; a child must not send `CONTROL` or touch unmapped ids.
  - A child-supplied `cid` must be overwritten.
  - The parent's emulation of id-0 frames is undefined (`ready`, session and capability updates, revocation).
  - Parent reconnect needs re-`attachChild` and a child-visible disconnect.
  - Map-entry release needs per-kind terminal tracking, which depends on B5.
  - The "initial load" rule at `:71` cannot tell whether load fired before attach. Specify who speaks first and how it retries.
- **`SUB_ACK` ordering** (`runtime-rust.md:153`): an emit between unlock and the ACK enqueue puts `SUB_EVENT` before `SUB_ACK`. Enqueue under the lock, or specify client tolerance.
- **Topic key** (`wire-and-transport.md:80`): "sorted UTF-8" is not the same as RFC 8949 §4.2.1 bytewise order on encoded keys. The key must also be computed from the validated value, after trim and defaults.
- **Dialogs** (`runtime-rust.md:158`): closing via the OS or a crash must synthesize a terminal result, or `awaitViewClosed` hangs. This state belongs in the shell's host service, not core `RouterState` (`runtime-ts-bun.md:86`).
- **Zod walker** (`contracts-and-codegen.md:82`): it is a denylist; make it an allowlist. `z.string().min()`, `z.number()`, `z.enum`, `z.record` and `z.union` are undefined. `:84` is a no-op, since `.optional()` already rejects null. Deep `.strict()` (`:83`) must recurse through nested objects and unions.
- **Axum** (`runtime-rust.md:176`): return `MethodRouter<S>` generic over state, or it will not mount on a stateful router. A crate-root `mod axum` shadows the extern crate, so use `::axum::`.
- **Unspecified limits:** handler panic to `INTERNAL`, handshake timeout, per-connection caps on calls, subs and streams, and call behaviour during `reconnecting`.

## YAGNI trims

- **In-place token reauth** (`wire-and-transport.md:129`): it needs re-partitioning subs by tenant and re-running `onSubscribe` mid-flight. Make reauth always a reconnect, reusing the existing resubscribe path, and delete `reauth`/`reauthReply`.
- **`Broker`** (`README.md:96`, `runtime-rust.md:57,157`): an untested two-method interface with no implementation, which cannot express revocation or `emitTo` as drawn. Omit it from 0.1.
- **`desktop-common-ipc-ir` crate** (`runtime-rust.md:12`): macros emit tokens and do not need IR types at compile time. Fold it into core.
- **`NativeWebviewBridge`** (`runtime-rust.md:203`): a second transport SPI beside `RawConnection`. Hand the shell a channel pair.
- **`#[ipc::middleware]`**: re-export `async_trait` rather than hand-rolling it.
- **Wire surplus:** client `STREAM_END(flags=1)` duplicates `CANCEL`, and the `single` reverse-call mode is dead without custom client calls.
- **Interop matrix** (`conformance-and-milestones.md:19-24`): it is three combinations plus iframe, not 2×2. Drop Rust↔Rust over WS.
- **Zero-copy claims** (`README.md:25`): they hold on receive only; send needs a header-plus-payload copy. Do not test for it.

## Roadmap

- Rust first touches the wire in M3, after TS, WS and iframes are built on it. Move a Rust frame and CBOR golden-vector spike (about 200 lines, no macros) into the M0 exit gate; it would catch all of B1.
- Move iframes out of the M2 gate into their own milestone after M4.
- M3 is one gate for six macros, router, streams, topics, client and exporter. Split it into codec and macros plus `export-ts`, then runtime.
