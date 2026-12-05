# Implementation Review Round 1 (`588d03e`) — Synthesis

Three fresh, read-only YAGNI & Buildability reviews ran on `docs/ipc-proposal/implementation/*.md` (`588d03e`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Do not sign off | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Do not sign off | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Strong 3/3 Consensus Blockers & YAGNI Simplifications

1. **Bun-first v0.1; Rust explicitly optional (User direction + Fable Roadmap):** Ship the full Bun/TypeScript stack cleanly first (M0–M3); move Rust core/macros/Axum into a clean, self-contained optional track (R1–R2) so Bun v0.1 is never gated on Rust proc macros.
2. **Replace custom CBOR + 14 binary opcodes with plain JSON (`string`) + raw binary stream chunks (`Uint8Array` / `Bytes`) on `send(string | Uint8Array)` (3/3 CBOR traps — Sol #7, Neon #2.4/#2.5, Fable B1 + User YAGNI):**
   - All 3 reviewers exposed real CBOR/ciborium parity traps (shortest-width f16/f32 floats, integer-valued `f64`, indefinite lengths, duplicate keys, RFC 8949 §4.2.1 bytewise key sorting vs UTF-16, unit/EmptyTopic `null` vs `{}`, `int64` coercion).
   - Switching control/RPC/signal frames to **plain JSON** (`JSON.stringify`/`JSON.parse` & `serde_json`, `int64` as validated decimal string, `undefined` natively omitted, `{}` for empty/unit, 100% DevTools-readable) + **raw binary frames** (`[u32 streamId LE][raw bytes]` for `STREAM_CHUNK`, plus `[0x00][u32 jsonLen LE][utf8 json][raw bytes]` only if a DTO embeds `t.bytes()`) eliminates every CBOR bug AND cuts ~300 lines of custom codec code.
3. **Eliminate reader deadlocks, enforce receiver credit & chunk bounds, and define slow-consumer overflow policy (3/3 — Sol #2/#3, Neon #1/#2, Fable B3/B4):**
   - Connection reader **never awaits** per-stream queues or outbound sends.
   - Receiver enforces byte credit, chunk-count cap, rejects 0-byte chunks, and closes slow/stalled connections on outbound queue overflow (never silently dropping `SUB_CLOSE`/`sessionRevoked` or stalling other subscribers).
   - Separate explicit terminal EOF state from data queues so dropped producers never trigger commit; one pump per outbound stream; limit Rust `from_reader` reads to `64 KiB` explicitly via `.take(64 * 1024)`.
4. **Pin terminal frame rules & ID lifetimes (3/3 — Sol #2/#5, Neon #3, Fable B5):**
   - `s2c` never sends `REPLY(ok)`; rejected `STREAM_OPEN` (`s2c` & `c2s`) always returns `REPLY(err)`.
   - Drop client `STREAM_END(err)` (client always sends `CANCEL`); ignore late frames for closed IDs; monotonic `u32` IDs (reconnect before exhaustion); oversized outbound `REPLY` returns per-call `PAYLOAD_TOO_LARGE` instead of closing the connection; WS adapters set `maxPayloadLength` / `max_message_size = MAX_FRAME_BYTES`.
5. **Simplify `reauthenticate()` + fix `sessionRevoked` & WS 403 handling (3/3 — Sol #6, Neon #4/#5, Fable B6/B7 + YAGNI):**
   - Drop in-place `reauth`/`reauthReply` completely — `session.reauthenticate()` always serializes concurrent calls, runs a clean reconnect (re-running `authProvider()`, stripping `null`/`undefined`, sending updated cookies on WS upgrade), swaps session+capabilities atomically on `WELCOME`, and re-subscribes active signals!
   - On `sessionRevoked`, fire `session.on.revoked(reason)` first (clearing token), then downgrade/reconnect as anonymous rather than trapping `AuthGate` on `<ConnectionErrorScreen />`.
   - Document browser WS 403 (`1006`) retry/failure policy explicitly; keep `deepLink` replay on next subscriber/reconnect (never tight spin loop).
6. **Fix subscription activation/revocation ordering & `MemoryPair` `flushSignals` barrier (3/3 — Sol #4, Neon #2.3, Fable B9):**
   - Check `Ok(true)` explicitly, handle `SUB_CLOSE` while pending, enqueue `SUB_ACK` before/atomically with activation so events/revokes never beat `SUB_ACK`, return `Promise<void>` on TS `revokeSubscriptions`/`revokeSessions`, and add a processed-frame barrier to `MemoryPair` so `flushSignals()` never races `try_recv()`.
7. **Fix iframe `MessagePort` security & races (3/3 — Sol #5, Neon #6, Fable gaps):**
   - Strictly allowlist child opcodes (block `CONTROL`/`id=0`), enforce odd IDs, overwrite `cid`, wait for `childAttached` before attenuated `WELCOME`, retry `iframe-hello` until port arrives, track post-load navigation strictly after port attach, and release ID maps on terminal frames / parent disconnect.
8. **Stop reinventing OS webview bindings — define the shell-integrated transport SPI cleanly (3/3 — Sol #1, Neon #7, Fable B8 + User context):**
   - Existing shells (e.g. `@n1h/sweetview-webview-bun` on Bun; `wry` / native shell on Rust) integrate IPC tightly with their webview binding; `desktop-common-ipc` specifies ONLY the clean `Transport` (`send(string | Uint8Array)`), `Symbol.for('mrowr.ipc.connect')` **factory** (avoiding double-bind / HMR collisions), host-side main-frame + `shell.appOrigin` enforcement, and shell-private pre-ready `bootFatal` hook!
9. **Normalized structural IR + Zod allowlist + Rust macro feasibility fixes (3/3 — Sol #8/#9, Neon #2.1/#2.2, Fable B2/drift):**
   - Compare normalized structural wire semantics (inlining refs, erasing `.brand<>()`/names, single representation for `optional` & `default`) instead of impossible byte-identical nominal IR; drop `--ir`; allowlist Zod walker + recursive `.strict()` + `z.input`/`z.output` typing.
   - Rust (optional track): delete `desktop-common-ipc-ir` crate (fold into core), drop `Broker` from v0.1, expose `#[doc(hidden)] pub mod __private` (`ErasedService` + `BoxedService::new`) for cross-crate `TodosContract::serve`, RPITIT `impl Future + Send` only, `rename_all_fields = "camelCase"` on enums, require `is_capability_enabled` when `#[ipc::optional]` exists, `IntoByteStream` on `write_stream`, `MethodRouter<S>` with `::axum::`, re-export `async_trait`, and keep `#[ipc::client_call]` parity.
10. **Fidelity & YAGNI cleanups (3/3):** Move `DialogResultStore` out of core `Router` into `host` (atomic pre-open slot, per-opener cap, OS-close/crash terminal result); add `fromReadableStream`, `abortable`, internal `Subscription` reconnect symbol for `useSyncedResource` (noting dense `rev`), Node pre-upgrade `httpServer.on('upgrade')` origin check, drop `ping`/`pong`, and note dev media signer handle cleanly.
