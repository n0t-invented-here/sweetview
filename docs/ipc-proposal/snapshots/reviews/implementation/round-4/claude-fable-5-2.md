# Implementation Review Round 4 — Claude Fable 5.2 (`high`)

**Commit reviewed:** `af2172c`  
**Model:** `claude-fable-5-2` (`effort: high`)

---

**Do not sign off.**

The core protocol holds up, but six defects would either break a milestone gate or fail when built as written. Blockers 1–3 affect M0–M3; 4–5 affect M4; 6 affects only M7.

This was a read-only review; nothing was edited or run. Citations are to files under `docs/ipc-proposal/implementation/` unless prefixed `authoring-guides/`.

## Blockers

1. **Milestone gates depend on later milestones.**
   - M1's gate needs fail-closed `beforeClose` on crashed/loading views, OS-close/crash dialog arbitration and cold-start deep links (`conformance-and-milestones.md:34`, `:36`, `:47-48`).
   - `Target.window` reads a `ShellViewTracker` that only `mountIpc` installs (`runtime-ts-bun.md:88`, `:141`, `:158-160`), and both ship in M3b (`conformance-and-milestones.md:58`).
   - The tracker's home is contradictory: core `host/` (`README.md:50`) versus the webview package (`runtime-ts-bun.md:154-158`).
   - M0 and M5 require "all golden vectors green" (`conformance-and-milestones.md:44`, `:67`), but the set includes the `hostService` descriptor, `TopicKey` and Router behaviours from M1/M6 (`:11`, `:14`).
   - Fix: move the SPI interfaces plus a test fake into M1, and tag vectors by milestone.

2. **Open-frame ID order is unprotected.**
   - Open frames must be strictly increasing or the connection closes (`wire-and-transport.md:58`).
   - Only pumps, handler replies and a fixed control list are classified for the queue (`:51-52`). `call`, `stream_open`, `sub_open`, `cancel`, reverse `call` and handshake/ctrl frames are not.
   - If opens ever await drain, or the cloneable Rust client or concurrent `call_clients` allocate an ID on one task and enqueue on another (`contracts-and-codegen.md:162`), two opens reorder and a healthy connection dies.
   - Fix: allocate IDs inside the enqueue critical section, and classify every frame type.

3. **Flow control is undefined where there is no drain signal.**
   - `onDrain` is optional. Android, iframe `MessagePort`, the host side of the WKWebView downlink and WebView2 text are not among its implementers (`wire-and-transport.md:14`, `:41`, `:217-219`).
   - On those legs `queuedBytes` stays near zero, so `DATA_HIGH_WATER`, `CTRL_HARD_LIMIT` and the stall timeout never engage. Signal bursts to a frozen renderer buffer without bound, contradicting "bounds RAM strictly" (`README.md:27`).
   - The only saturation tests use `MemoryPair` (`conformance-and-milestones.md:29`).
   - The spec does not say what a writer does when `send()` returns false and there is no `onDrain`.
   - Rust inbound has the mirror gap: `rx` is bounded at 64 (`wire-and-transport.md:31`), but WebView2 and Android deliver on UI-thread callbacks that cannot await (`runtime-rust.md:199`).
   - Fix: either record this as an accepted limit and scope the claim and test, or add a transport-level ack. State that an adapter without `onDrain` always returns true, and define the UI-thread ingress policy.

4. **A child iframe can take down or starve its parent.**
   - Child frames are forwarded into the parent's single FIFO from a `port1` handler that cannot await.
   - A child within quota (32 calls of up to 1 MiB, `wire-and-transport.md:45`, `:47`) can push the parent past `CTRL_HARD_LIMIT` and close the whole connection (`:52`).
   - Four children's streams exhaust the parent's 16-stream cap (`:47`).
   - Both contradict "detach ONLY that `cid`" (`runtime-ts-bun.md:68`).
   - Fix: a per-child outbound byte budget that detaches only the child, with child ops counted separately from connection caps.

5. **The iframe handshake's 50 ms timer can permanently revoke a legitimate plugin.**
   - When the child says it is loaded but the parent has not seen `load`, the parent waits 50 ms and transfers with `armedForRevocation = true` (`runtime-ts-bun.md:63`).
   - If the initial `load` arrives later (busy main thread, slow out-of-process hop), it hits "any load once armed permanently revokes" (`:75`).
   - The load bookkeeping also does not bind the grant to the initial document. `loaded` is child-supplied (`:59`, `:62`). If the first document loads without handshaking and then navigates, the next document gets the port and can avoid revocation by never finishing its load (`:61`).
   - The port is handed out once (`:64`) and dies with its document, so load-based revocation is cleanup, not the security control.
   - Fix: drop the timer. On any `load` after transfer, probe the port; a destroyed document cannot answer, so revoke only on silence.

6. **Android's `docGen` signal fires after the new document is already running.**
   - `onPageCommitVisible` (`wire-and-transport.md:208`, `:219`) is a visual-state callback, delivered once the response body is in the DOM. That is after document-start scripts.
   - A new document's `$open` therefore arrives under the old `docGen`. Either it is rejected, because `connGen` restarts per document but must exceed `activeConnGen` (`:209`, `:219`), and stalls 5 s; or it is accepted and then killed when the bump lands.
   - Fix: derive document identity from the main-frame `JavaScriptReplyProxy` instance.

## Major gaps (fix before the owning milestone)

- **WebView2 main-frame check has no mechanism.** `origin(get_Source())` is derived from the document URI, not the frame's security origin. After `$open`, `$t`/`$bin`/`$rel` carry only guessable counters (`wire-and-transport.md:217`). The negative subframe test is mandated (`conformance-and-milestones.md:28`, `:56`) with nothing named that could pass it. Put the token on every envelope. I could not confirm whether subframe messages reach the top-level handler.
- **WebView2 floor is one major too low.** `SharedBuffer` shipped in SDK 1.0.1661.34, which I map to Runtime 111, so `>= 110` (`wire-and-transport.md:217`) is wrong. Feature-detect instead.
- **One client per document per peer is an unstated invariant.** WS supersedes on a per-document `docId` (`wire-and-transport.md:182`), and native `connect()` terminally supersedes (`:209`). A second `createIpc()` to the same peer silently kills the first (compare `authoring-guides/frontend-authoring.md:24` and `:426`).
- **Bun-FFI event-loop go/no-go has no "no-go" branch** (`conformance-and-milestones.md:56`). All of M3 hangs on it.
- **`TopicKey` source is ambiguous** (`wire-and-transport.md:121`, `runtime-rust.md:152`). If Rust keys the raw subscribe value, `1` and `1.0` differ and emits never match. Specify decode, normalise, re-encode on both paths, and add vectors (`conformance-and-milestones.md:14`).
- **"Exact parity" claims that cannot hold** (`wire-and-transport.md:113`):
  - TS accepts `1.0` as `int53`; serde rejects it (`:114`, `contracts-and-codegen.md:130`).
  - `serde_json` stops at depth 128, and that failure is connection-fatal; `JSON.parse` does not (`wire-and-transport.md:117`).
  - Lone surrogates are both connection-fatal (`:118`) and `INVALID_INPUT` (`contracts-and-codegen.md:88`, `:99`).
- **`MediaRouter`/`MediaOrigin` have no decided home.**
  - Core has types only (`README.md:50`), yet both `dev.ts` and `shell-mount.ts` implement it (`:58`, `:63`).
  - In Rust, `hmac`/`sha2` are listed only for the ws crate while the webview crate verifies (`runtime-rust.md:17-18`, `:193`).
  - The `signUrl` target shape is undefined (`wire-and-transport.md:224`, `runtime-ts-bun.md:150`).
  - `CSP: sandbox` on every response (`wire-and-transport.md:226`) likely breaks Chromium's PDF viewer, though the guide promises PDFs (`authoring-guides/frontend-authoring.md:113`). No CORS is specified.
- **Revocation and deep-link holes.**
  - Revoking pending subs whose `topicKey` is still null (`runtime-ts-bun.md:131-133`, `runtime-rust.md:162`) returns spurious `FORBIDDEN` for unrelated topics. It is unnecessary, because `onSubscribe` has not run yet.
  - `revokeSessions` filter semantics are undefined (`wire-and-transport.md:191`). If it mirrors the `'local'` default (`runtime-ts-bun.md:140`), the guide's call is a no-op in SaaS (`authoring-guides/backend-authoring-bun.md:386`).
  - The host counts three deep-link "throws" (`runtime-ts-bun.md:93`) with no nack op (`wire-and-transport.md:88-96`). The queue is keyed by principal before any principal exists.
- **Rust core will not compile as listed.** `tokio [sync, io-util, time]` (`runtime-rust.md:15`) lacks `macros` for `select!` (`:108`) and `rt` for spawned tasks (`:53`, `:125`).
- **Exit gates require four mini-shells** with windows, menus, dialogs, pickers and deep links (`README.md:73`, `conformance-and-milestones.md:58`, `:71`, `:76`). M6b also bundles runtime, Axum and desktop shell under one gate.

## Fidelity drift

- The prelude (`runtime-rust.md:21`) omits `OperationMeta`, `Next`, `Response` and `Authenticator`, which the guide uses from `prelude::*` alone (`authoring-guides/backend-authoring-rust.md:381-398`).
- `maxBytes` exists only in the implementation (`contracts-and-codegen.md:50`, `wire-and-transport.md:159`). The guides do not show it, and its Rust syntax is never defined.
- `appOrigin` differs per platform (`wire-and-transport.md:227`), but the guides use one `DESKTOP_ORIGIN` and one host origin (`authoring-guides/backend-authoring-bun.md:381`, `authoring-guides/frontend-authoring.md:411-414`).
- `hostService` references the app-owned `ResourceHandle` (`contracts-and-codegen.md:71`).
- `flush_signals` is "error / panicking" (`runtime-rust.md:202`), but the guide discards the result (`authoring-guides/backend-authoring-rust.md:593`).
- The guide lists "AI tokens" as a stream use (`authoring-guides/README.md:51`), yet a 4-chunk window (`wire-and-transport.md:46`) caps small chunks at about four per round trip.
- Unrecorded additions: `loading` (`runtime-ts-bun.md:50`), `createMemoryTransportFactory` (`:169`), `wss?` (`:149`).

## Minor nits

- `connGen` is minted by JS (`wire-and-transport.md:209`) but by the host on WKWebView (`:218`).
- The bridge "rejects `id = 0` frames" yet answers the child's `hello` (`runtime-ts-bun.md:67-68`).
- `welcome(ok=false)` handling other than version mismatch is unspecified for initial connect and reconnect (`wire-and-transport.md:71`, `:185-186`).
- The 10 s hello timeout would close lazily connected `MemoryPair`s (`wire-and-transport.md:48`, `runtime-ts-bun.md:167`).
- "2 MiB always reserved" is off by one maximum-size reply (`wire-and-transport.md:51-52`).
- The unit of `MAX_FRAME_BYTES` for text is unspecified (`wire-and-transport.md:45`).
- IR normalisation of implicit integer bounds and field order is unspecified (`contracts-and-codegen.md:9`, `:129-130`).
- Rust `deny_unknown_fields` on outputs conflicts with TS stripping (`contracts-and-codegen.md:103`, `:142`).
- An `mpsc::Receiver` upload commits a truncated file if the producer panics (`runtime-rust.md:142`).
- `cid` format is unvalidated, including `'main'` (`wire-and-transport.md:94`, `:99`).
- `Target.activePrimary`/`window` are undefined without a tracker (`runtime-ts-bun.md:88`, `:141`).
- `DialogResultStore` TTL start is ambiguous, and "reply sent" is not "delivered" (`runtime-ts-bun.md:92`).
- A browser WS cannot observe HTTP `403` (`wire-and-transport.md:185`).
- Linux is missing from the deferred list (`README.md:78-86`).
- The Rust webview crate needs the JS preload, and embedding is unspecified (`runtime-rust.md:199`).

## Optional YAGNI cuts

- **Ship native binary as base64 on the existing ordered text channel for v0.1.** Treat the `SharedBuffer` ring and `ipc-bin://` as later optimisations behind the same SPI (`wire-and-transport.md:217-218`, `README.md:26`). The guides promise raw bytes at the API, not on the wire, and large media already uses `MediaRouter`. This removes most of M3a/M6a/M7a risk at the cost of about 33% overhead on local stream chunks.
- Drop the duplicate parent-side quotas and monotonic checks (`runtime-ts-bun.md:68` versus `:97`).
- Drop `stream_open.credit`, which has one legal value per direction (`wire-and-transport.md:76`).
- Drop the `literal` IR kind, which has no Rust mapping (`contracts-and-codegen.md:16`).
- Drop the Electron mention (`wire-and-transport.md:3`).
- Collapse Zod strict-parse, the compiled codec and the post-parse string walk into one owner per rule (`contracts-and-codegen.md:102-104`, `wire-and-transport.md:118`).
- Drop the `viewBindings` TTL and principal-keyed `DeepLinkQueue` (`runtime-ts-bun.md:86`, `:93`).

## Checked and holding

- The `c2s` termination machine (`wire-and-transport.md:153-169`) and retired-ID rule (`:59`).
- The split-threshold queue itself; I found no deadlock on transports that do report drain.
- Sub admission and five-branch commit ordering (`runtime-ts-bun.md:120-126`, `runtime-rust.md:153-159`).
- `strict_option` and concrete-type default helpers (`contracts-and-codegen.md:144-145`).
- RPITIT with adapter erasure (`runtime-rust.md:31-50`).
- Axum `MethodRouter<S>` (`runtime-rust.md:174-190`).
- `White_Space` trim parity (`contracts-and-codegen.md:89`).
- WebView2 slot maths and the `$rel` exemption.
- WKWebView token, CORS and main-thread rules.
- Range semantics (`wire-and-transport.md:226`).
- `reauthenticate()` against `AuthGate`.
- The `hostService` member set against the guides.

## What was checked externally

Three platform claims were checked against vendor documentation: the `onPageCommitVisible` contract, the `SharedBuffer` introduction SDK version, and `get_Source` returning a URI. Other platform behaviour is from knowledge, not tests.
