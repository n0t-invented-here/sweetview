# Implementation Review Round 7 (`4ba48f4`) — Synthesis

Three fresh, unbiased, read-only YAGNI & Buildability reviews ran on `docs/ipc-proposal/implementation/*.md` (`4ba48f4`):

| Reviewer | Model & Effort | Verdict | Full Review |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** | `gemini-4-neon` (`thought_level: high`) | Do not sign off | [gemini-4-neon.md](./gemini-4-neon.md) |
| **Claude Fable 5.2** | `claude-fable-5-2` (`effort: high`) | Do not sign off | [claude-fable-5-2.md](./claude-fable-5-2.md) |
| **GPT-6.2 Sol** | `gpt-6.2-sol` (`reasoningEffort: high`) | Do not sign off | [gpt-6.2-sol.md](./gpt-6.2-sol.md) |

---

## Converging Root-Cause Fixes for Round 8

1. **Rust `emit`/`emit_to` & `call_clients` `C::Reply` compile alignment (3/3 — Neon #1, Fable #1/#2, Sol #8):**
   - Update `Ctx::emit`, `Ctx::emit_to`, and `Router::emit_to` to `pub async fn ... -> RpcResult<()>`.
   - Add `type Reply` to `IpcClientCall` (`Self::Output` for `single`/`stack`, `Vec<Self::Output>` for `all`) and return `C::Reply` from `call_client` / `call_clients`.
   - Accept `&str` / `impl AsRef<str>` in `spawn_dev_media_server` (`addr.ip().is_loopback()`), wrap `Arc<dyn ClientDispatcher>` in M5 `__private::ClientHandle`, keep `TestClient` driver `Arc`-shared with `<Service>Client`, and emit `const _: () = assert!(!<Sig as IpcSignalDef>::OPTIONAL)` when `is_capability_enabled` is omitted.
2. **Iframe multi-`parentOrigins`, Tier-1 child forwarding & atomic enqueue (3/3 — Neon #2, Fable Major #8, Sol #1/#2/#3):**
   - Allocate one fresh `MessageChannel` per `parentOrigin` per attempt (zero `DataCloneError`), retain pending `port2` candidates until first `accepted`, adopt winner and `.close()` others.
   - Forward ALL child frames through **Tier 1** (`DATA_HIGH_WATER [2 MiB]`) on parent's writer AND cap each child's server Tier-2 share (`512 KiB` per child / `1 MiB` total) so child `sub_open`/`sub_close` churn or `sub_event` bursts can NEVER close the parent connection!
   - Commit `(cid, childOpId) <-> parentOpId`, `parentOpId`, `activeOps`, and FIFO entry **atomically inside the enqueue critical section** after rechecking `(parentConnGen, childAttachGen)`; discard both ingress & downlink queues on disconnect; handle `port_ctrl` `ack` directly in `port1.onmessage` validating `0 < bytes <= outstandingInFlightBytes`; reject unexpected JS objects on `port1`; state exact port-bound provenance + CSP `frame-src` prerequisite honestly.
3. **Adapter-owned 30 s stall deadline, periodic congested byte-ack & WS client heartbeat (3/3 — Fable #3 + Major #5, Sol #7):**
   - Move the `30 s` stall deadline into each transport adapter in BOTH TS and Rust (deleting the writer-level timer!); flush pending `consumedBytes > 0` every `5 s` while congested on byte-credit legs so even slow `8 KiB/s` progressing peers never trip the deadline.
   - Add a 10th `ctrl` op `{ t: 'ctrl', op: 'heartbeat' }` sent by WS servers on idle sockets every `30 s` (browser WS client reconnects after `75 s` of total inbound silence — solving browser half-open zombie detection!).
4. **Rust `IpcDeserialize<'de>` integer parity & codec precision (3/3 — Neon #3, Fable Major #9, Sol #9 + Major #5):**
   - Add hidden `desktop_common_ipc::__private::IpcDeserialize<'de>` for `u8..i32` (`1.0`/`-0.0`), `Int53`, `Int64`, `Vec`, `Nullable`, `#[ipc::dto]`/`#[ipc::newtype]`, wired into `#[ipc::dto]` fields and `strict_option::deserialize`.
   - Drop `-0.0` `JSON.stringify` round-trip claim, forbid `t.json()` inside signal `topic` schemas, reject Zod coercing leaves / `.passthrough()` / `.catchall()` / dynamic default functions, register inner base schema in `WeakMap` for defaulted `t.int53()`/`t.int64()`, require ESM-only + shared internal module + `zod` peerDependency.
5. **Auth `welcome` atomicity, non-terminal `revokeSeq` retry, complete reconnect/pending-sub rules & stream precision (3/3 — Sol #4/#5/#6 + Major #2/#3, Fable Major #6/#7/#10/#13 + YAGNI #3/#4, Neon Major #2):**
   - Atomically enqueue `welcome(ok=true)` + publish `ConnectionRecord` under `RouterState -> outbound` lock; on 2nd `revokeSeq` mismatch close cleanly without `welcome(ok=false)` so unrelated users retry instead of hitting terminal `'closed'`.
   - Separate bootstrap (`session.ready === false`) from known-anonymous (`session.ready === true`) queued calls; scope `expectedSignOut` strictly to empty `authProvider()` sign-out; allow any new op or `online` to re-arm from `'closed'`; retain cold-start deep links locally when 0 listeners are attached; auto-resubscribe pending `sub.ready` across transient `'reconnecting'`; clarify `reauthenticate()` cookie semantics.
   - Check `activeOps` + child attachment under lock at `PendingSub` insertion, remove redundant `revoked`/`cancelled` flags (3-branch commit!), and bound hung authorizers via `inFlightAuthorizers`.
   - Make first `c2s` `routerError` sticky, reject `reply(ok=true)` before client enqueues `stream_end`, rely cleanly on retired-ID silent drop after `s2c` `CleanEof`, cancel `fromReadableStream` reader BEFORE `releaseLock()`, and document the `1 MiB` RPC limit & `4 MiB` slow-consumer emit bound in both backend authoring guides.
6. **WebView2 `connNonce` in `$openAck`, sibling `https://media.localhost`, honest WKWebView spike, `MediaRouter` leasing & milestone ownership (3/3 — Fable Major #4/#11/#12 + Nit #2, Neon Major #3 + Nit #1, Sol Major #1/#4 + Milestone Table + Nit #3):**
   - WebView2 host returns random 128-bit `connNonce` in top-level `$openAck` and verifies `(g, c, n)` on every envelope (defeating sandboxed `shell.appOrigin`/`blob:` iframes); change media origin to sibling `https://media.localhost`; validate `X-IPC-Token` + `(g, c)` on WKWebView `/_ipc_bin/close`; state honestly that WKWebView script-message fallback would use adapter-internal base64 if streaming `/_ipc_bin/` fails, requiring independent passing probes per feature; note Bun FFI async `ICoreWebView2Deferral`/`WKURLSchemeTask` deferral for `MediaRouter`; add handle leasing on `MediaRouter` LRU eviction, `HEAD` full-representation semantics, and Android PDF CORS note; own reference apps & `conformance/` explicitly in M2/M6a and cover Windows/macOS Bun-FFI no-go cleanly in M3a/M6b.
