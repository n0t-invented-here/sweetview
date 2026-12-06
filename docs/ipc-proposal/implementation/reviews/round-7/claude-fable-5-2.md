# Implementation Review Round 7 (`4ba48f4`) — Claude Fable 5.2 (`claude-fable-5-2`, `effort: high`)

Thread: `[Implementation Review r7 4ba48f4 (Claude Fable 5.2)](t3-thread://v2/39cedbf1-774b-4265-98a9-a9efe5147253/thread:delegated-task:command%3Amcp%3Ada549ccb-2126-4f6d-97b6-3248c858ce80%3Adelegate-task%3A0b83ff94-83ad-4e06-b6af-b46c227aa4fa)`

---

**Do not sign off**

The core protocol is sound, but three places cannot be built as written, and several gaps and YAGNI items should be closed first. This was a read-only review of the ten in-scope docs at `4ba48f4`; nothing was compiled. I also checked three OS/runtime facts against vendor docs (WebView2 `get_Source`, WebView2 top-level `PostWebMessageAsJson`, Bun `ws.send`/`drain`).

Paths below: `impl/` = `docs/ipc-proposal/implementation/`, `guides/` = `docs/ipc-proposal/authoring-guides/`.

## Blockers

1. **Rust `emit` / `emit_to` signatures contradict the guide (compile error).**
   - [runtime-rust.md:97](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:97), `:98` and `:103` declare synchronous `fn emit…(…)` returning `()`.
   - `guides/backend-authoring-rust.md:224` and `:247` write `if let Err(err) = ctx.emit_to::<…>(…).await`.
   - The block is headed "Aligned 1:1" (`impl/runtime-rust.md:46`), and the M6a gate requires the guide fixtures to compile (`impl/conformance-and-milestones.md:75`).
   - Fix: make all three `async fn … -> RpcResult<()>`, or drop `.await` and the `Err` arm from the guide.

2. **Rust `call_clients` return type cannot type-check `mode = "all"`.**
   - [runtime-rust.md:106](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/runtime-rust.md:106)–`:107` return `C::Output` and `Vec<ClientCallResult<C::Output>>`.
   - `Output` is the per-handler type (`impl/contracts-and-codegen.md:56`, `:151`), but `guides/backend-authoring-rust.md:348`–`:349` iterates `guards.into_iter()` over a `Vec<BeforeCloseRes>`.
   - Fix: add `type Reply` to `IpcClientCall` (`Output` for single/stack, `Vec<Output>` for all) and return `C::Reply` from both functions.

3. **The TS 30 s stall deadline cannot be implemented through the 5-member `Transport` SPI.**
   - [wire-and-transport.md:59](r:/Repos/GitHub/n0t-invented-here/sweetview/docs/ipc-proposal/implementation/wire-and-transport.md:59) resets the timer on "decreasing `bufferedAmount`" and "completed frame write on Bun", but assigns ownership to adapters only in Rust.
   - M1 puts the timer in the TS writer (`impl/conformance-and-milestones.md:50`), which sees only `send()`'s boolean and `onDrain` (`impl/wire-and-transport.md:11`–`:19`).
   - A browser WS link under about 35 KiB/s takes more than 30 s to drain from 2 MiB to the 1 MiB resume mark, so a progressing link is closed. That violates `impl/conformance-and-milestones.md:32`.
   - Bun exposes only `drain`, with no per-frame completion callback (`impl/runtime-ts-bun.md:164`).
   - Fix: make the deadline adapter-owned in TS as well (the adapter calls `close('stalled')`) and delete the writer-level timer.

## Major gaps

4. **WebView2 origin check may not reject sandboxed frames.** `impl/wire-and-transport.md:221` claims `origin(args.get_Source())` rejects opaque sandboxed iframes. `get_Source` is the document URI, so a sandboxed frame loaded from a `shell.appOrigin` URL or a `blob:` of it derives the app origin, and `(g, c)` are guessable counters. Whether subframe posts reach the top-level handler is ambiguous in the docs. Fix: have the host return a random per-connection nonce in `$openAck` (delivered to the top-level document only), require it on every page-to-host envelope, and add both frame variants to the negative tests at `impl/conformance-and-milestones.md:31` and `:59`.

5. **No client-side half-open detection on WS.** Liveness is server-side RFC 6455 ping only (`impl/README.md:91`, `impl/wire-and-transport.md:52`), which browsers cannot observe. An idle subscribed client on a dead path stays `'open'` and silently misses events. Fix: add one server-to-client heartbeat `ctrl` op on WS, plus a client watchdog that reconnects on silence.

6. **Global `revokeSeq` fence fails unrelated users terminally.** Two revocations of anyone during one handshake yield `welcome(ok=false, UNAUTHENTICATED)` (`impl/wire-and-transport.md:179`), which the client treats as terminal `'closed'` (`:183`). Fix: on the second mismatch, close without `welcome` so the client retries, or fence only on revocations whose filter matches the authenticated principal.

7. **A burst of emits disconnects healthy subscribers.** `emit` is a non-blocking enqueue, and exceeding 4 MiB closes the connection (`impl/wire-and-transport.md:58`, `impl/runtime-rust.md:224`). A handler that emits more than 4 MiB without yielding hits this deterministically in Rust, where the writer task is asynchronous. Fix: document the bound in both backend guides, or let `emit` await drain per connection.

8. **Iframe hello breaks with more than one `parentOrigins` entry.** `impl/runtime-ts-bun.md:60` posts one `port1` once per origin, but a port is detached by the first `postMessage` even if the target origin mismatches. The guide configures several origins (`guides/frontend-authoring.md:411`–`:414`). Fix: one fresh `MessageChannel` per origin per attempt; adopt the `port2` that receives `accepted` and close the rest.

9. **Rust integer leniency contradicts `strict_option`.** `impl/contracts-and-codegen.md:128` says `u8..i32` fields accept `1.0`, but `:144` delegates `Option<T>` to `T::deserialize`, and `Vec<u32>` has no hook. No conforming sender emits `1.0` (`impl/wire-and-transport.md:120`). Fix: have Rust reject fractional tokens on plain integer fields, keeping leniency only inside `Int53` if wanted.

10. **`'closed'` has no retry API.** `impl/wire-and-transport.md:183` relies on "explicit Retry", but `LifecycleBridge` (`guides/README.md:80`–`:89`) offers none, and three attempts in about 1.75 s is easy to hit in dev. Fix: state that any new operation re-arms connect, or add `lifecycle.reconnect()`.

11. **Exit gates depend on unowned deliverables.**
    - The Vite + Bun reference app (`impl/conformance-and-milestones.md:55`) and its Rust twin (`:75`) appear in no deliverables list.
    - `conformance/` (`impl/README.md:74`) has no owning milestone.
    - `tests/shell-harness-bun` must supply windows, pickers, menus, deep-link registration and multi-view dialogs to pass `:63`, which is a shell rather than a "minimal harness".
    - M3a has a fallback only for macOS (`:60`), not for Bun FFI failing on Windows.

12. **The WKWebView fallback is not zero-base64.** `impl/wire-and-transport.md:222` and `impl/conformance-and-milestones.md:60`, `:80` describe a script-message `ArrayBuffer` transfer. As far as I recall (the Apple page did not render when I tried to confirm), `WKScriptMessage` bodies carry only numbers, strings, dates, arrays, dictionaries and null. Say so, so the spike measures the real cost.

13. **The guides never mention the fixed 1 MiB call/reply limit** (`impl/wire-and-transport.md:48`). `files.readText` on a larger file (`guides/frontend-authoring.md:337`) returns `PAYLOAD_TOO_LARGE`.

## YAGNI

- **Three bespoke zero-copy native binary channels** (`impl/wire-and-transport.md:221`–`:223`). This is the largest lever. An adapter-internal base64 text envelope would work on all three OSes behind the same `Transport` SPI. It would remove the SharedBuffer ring, `$rel`, `/_ipc_bin` streaming, the sentinel, `X-IPC-Ack` and most M3a/M7a risk, and large media already bypasses streams via `MediaRouter`. The catch is about 33% overhead on native streams. The zero-copy channels can follow later with no wire change.
- **Server-side iframe attenuation** (`impl/wire-and-transport.md:99`–`:101`, `impl/runtime-ts-bun.md:101`, `impl/runtime-rust.md:117`). The trust boundary is parent to child, and the parent's `port1` firewall already validates every frame. The server only sees what the parent tags with `cid`, so it adds no independent enforcement. Enforcing the allowlist and quotas in the parent drops three `ctrl` ops, child quota buckets and the Rust router's child logic.
- **c2s `Committing` reply forwarding** (`impl/wire-and-transport.md:149`–`:154`). The client retires the id when it sends `cancel` (`:157`) and ignores late replies (`:64`), so server replies after a cancel or disconnect are unobservable. Keep cancel-ctx plus the 5 s grace; `routerError` is then needed only for `maxBytes`.
- **`PendingSub.revoked` / `.cancelled` and commit branches 1–2** (`impl/runtime-ts-bun.md:123`–`:124`, `impl/runtime-rust.md:216`–`:220`). Revoke and retire both remove the entry first (`impl/runtime-rust.md:226`, `:228`), so commit never sees those flags set.
- **Raw pre-`JSON.parse` surrogate scan** (`impl/wire-and-transport.md:124`). A post-parse `isWellFormed()` check differs only inside shadowed duplicate keys.
- **`hello.docId` on WS** (`impl/wire-and-transport.md:75`, `:176`). It is ignored on native shells, and on WS nothing consumes it server-side now that `viewId` is per-connection.
- **Smaller items:** the `axum` feature on an Axum-only crate (`impl/runtime-rust.md:18`), the Node WS adapter (`impl/runtime-ts-bun.md:165`), and `mode: 'single'` (`impl/contracts-and-codegen.md:54`), which no contract uses.

## Nits

- `impl/conformance-and-milestones.md:29` assigns stream and subscription retired-ID tests to M0; those opcodes land in M1.
- `https://media.app.localhost` (`impl/wire-and-transport.md:221`, `:223`) is same-site with `app.localhost`; a sibling such as `media.localhost` isolates better.
- The module-private `WeakMap`s (`impl/contracts-and-codegen.md:91`, `impl/runtime-ts-bun.md:32`) break if the package or zod is duplicated or `/react` is bundled separately. Require ESM-only, shared chunks and a zod peer dependency.
- `impl/wire-and-transport.md:51` says waiting producers are bounded by one 64 KiB chunk each; 128 pending replies of up to 1 MiB are not.
- `impl/wire-and-transport.md:196` nulls `session.current`, while `:187` compares against `prev`; say which principal `prev` is.
- `guides/backend-authoring-rust.md:428` passes a `&str` where `impl/runtime-rust.md:279` calls `bind_addr.ip()`.

## What held up

- **Flow control:** stream credit arithmetic, the 2-tier queue, and atomic ID allocation showed no deadlock or reordering.
- **Concurrency:** the Rust lock hierarchy and the subscription commit ordering (ack before insert, immediate retire on revoke) are consistent.
- **Rust snippets:** `RpcStream::from_reader` and the Axum 0.8 route look compile-plausible.
- **TS alignment:** the TS guides match the implementation docs.
- **Milestones:** M0–M7 ordering works apart from items 1, 2 and 11.
