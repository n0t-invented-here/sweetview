# 06 — Normative Conformance Checklist

Every requirement below is numbered for traceability. An implementation MUST pass every test applicable to its claimed role(s) and transport profile(s) (`README.md` §3). Plain HTTP JSON implementations are NOT required to pass WebSocket, SSE, NDJSON, iframe relay, or desktop `Shell` sections.

---

## Section A — TypeScript API & Compile-Time Contracts *(Role: TypeScript Client / Backend)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-01** | Standalone strict typecheck | `tsc -p tsconfig.json` (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `skipLibCheck: false`) MUST exit `0` across `api.d.ts`, `shell.d.ts`, and `contract-checks.ts`. |
| **CONF-02** | `TargetRef` & `BoundMember` non-`any` safety | `ipc.has(42)`, `ipc.has("typo")`, `ipc.has({})`, `via(http).only("typo", {}, 17)`, `via(http).only(Notes)`, `via(sse).signals(Notes.changed)`, `backend.web({ only: [42] })`, and `ipc.relayPipe(p, { name: "x", only: ["notes.get"] })` MUST all fail compilation. |
| **CONF-03** | Positional & emit type safety | `notes.refresh({ timeoutMs: 1 })`, `notes.feed({ timeoutMs: 1 })`, `emit.notice({ to: "a" }, { to: "b" })`, `emit.changed(value)`, `emit.done({ id: "1" })` / `emitTo("c1").done({ id: "1" })` / `backend.emit(Jobs.done, { id: "1" })` / `backend.emitTo("c1", Jobs.done, { id: "1" })` (omitting explicit `undefined` on keyed `void` signal), `backend.emit(Notes.get, key)`, `onCall(Notes.get, async () => 42)`, and `WireError` missing `outcome` MUST all fail compilation. |

---

## Section B — Data Model, Naming, Errors, and Schemas *(Role: All)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-04** | Naming grammar | `defineService("a.b", {})`, `defineService("", {})`, `defineService("a", { on: call() })`, `defineService("a", { "x.y": call() })`, reserved keys (`$service`, `$members`, `then`, `toJSON`, `constructor`), and duplicate service names in `createBackend` MUST synchronously throw `CONFIG_ERROR`. |
| **CONF-05** | `void` (`undefined`) vs `null` | Over BOTH Pipe and HTTP: `undefined` input sends omitted `i` / 0-byte body; `null` input sends `"i": null` / `"null"`; `undefined` output yields `undefined` (HTTP `204`); `null` output yields `null` (HTTP `200` `"null"`). |
| **CONF-06** | Boundary isolation & non-portable input | Mutating caller input or returned output across `memoryTransport` MUST NOT mutate the peer's copy. Non-serializable inputs (circular objects, `BigInt`) MUST fail locally with `BAD_INPUT`/`not-sent`; non-serializable handler returns MUST fail with `INTERNAL`/`unknown`. |
| **CONF-07** | Canonical topic equality | Subscribing with `{ b: 2, a: 1 }` and emitting with `{ a: 1, b: 2, c: undefined }` MUST match. Array order and `null` elements MUST be preserved. `undefined` (`""`) MUST NOT match `null`, `""`, or `{}`. |
| **CONF-08** | Cross-realm `isIpcError` & custom errors | Cross-realm `IpcError` MUST pass `isIpcError(e, code?)`. Custom error codes, `message`, `outcome`, and `data` MUST survive every transport intact. Unhandled non-`IpcError` throws MUST map to `INTERNAL`/`unknown`. |
| **CONF-09** | Normative wire `outcome` & defensive revival | Every conformant backend MUST emit `outcome` (`"rejected"` or `"unknown"`) on every `WireError`. When a client revives a remote `WireError` whose `outcome` is missing, invalid, or `"not-sent"`, the client MUST normalize `outcome` to `"unknown"`. |
| **CONF-10** | Optional schemas & async FIFO order | Both `StandardSchemaV1` (sync & async) and `{ parse }` MUST pass transformed outputs onward. Client input/topic failure → `BAD_INPUT`/`not-sent` with zero wire I/O; backend input/topic failure (including by-name calls) → `BAD_INPUT`/`rejected` without running handler; client output/item/payload failure → `BAD_INPUT`/`unknown` without reaching consumer (invalid signal payload terminates that subscription). Async validation MUST preserve strict FIFO item/payload order (item 2 never overtakes item 1; `end` waits for prior item validation). |
| **CONF-11** | `current()` snapshot helper | Calls `listen` synchronously before first `read`; serializes overlapping reads; coalesces concurrent invalidations; publishes only strictly increasing finite `rev` within one registration; forwards `read` errors to `out.fail`; invokes `listen` cleanup exactly once on dispose/abort and suppresses pending results. |

---

## Section C — Positional Signatures, Explicit Ownership, Identity & Lifecycle *(Role: Client)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-12** | Positional payloads with IPC-like keys | `settings.configure({ timeoutMs: 5000, signal: "SIGTERM" })` delivers `{ timeoutMs: 5000, signal: "SIGTERM" }` verbatim with no client deadline; `settings.configure({ timeoutMs: 5000, signal: "SIGTERM" }, { timeoutMs: 50 })` applies `50ms` IPC deadline. `settings.refresh()` and `settings.refresh(undefined, { signal, timeoutMs })` succeed. |
| **CONF-13** | Positional backend `emit` / `emitTo` | `emit.notice({ to: "alice" })` broadcasts `{ to: "alice" }` verbatim; `emitTo(ctx.client.id).notice({ to: "self" })` targets ONLY `ctx.client.id`. Same for `backend.emit` / `backend.emitTo`. |
| **CONF-14** | Split service across transports & order-independence | `[via(http).only(S.get), via(ws).only(S.rename, S.export), via(sse).only(S.changed)]` routes each member to its owner; unassigned member has `ipc.has === false`. Reversing or permuting `transports` (including with `via(ws).fallback()`) MUST NOT change routing for any member. |
| **CONF-15** | Synchronous `CONFIG_ERROR` validation | Duplicate explicit owners (including `via` vs `via`, `via.all` vs `via.only`, `via.only(m, m)`, `customRoutes` vs `via`), unsupported assigned kind (e.g., `via(http).only(S.changed)` or `via(httpJsonOnly).only(S.scan)`), ambiguous wildcard fallbacks (`[http, ws]`), and conflicting explicit `clientId`s across transports MUST synchronously throw `CONFIG_ERROR`/`not-sent` before any I/O. |
| **CONF-16** | No fallback leak & no silent migration | If explicit owner `A` omits a member from its manifest, permanently closes, or fails at runtime, the client MUST NOT route or retry that member on fallback `B`. |
| **CONF-17** | Transport deduplication | Referencing the same `Transport` instance in multiple `via(t)` entries MUST invoke `connect(clientId)` and `close()` at most once. |
| **CONF-18** | Shared logical `clientId` across split transports | A client configured with `[via(http).only(S.save), via(ws).only(S.export), via(sse).only(S.changed)]` (with NO manual `clientId`) MUST present the exact same logical `ctx.client.id` on HTTP, WS, and SSE, so `emitTo(ctx.client.id)` from HTTP reaches the client's SSE listener. |
| **CONF-19** | Deadlines (`timeoutMs`) & cancellation | `timeoutMs <= 0`, `NaN`, or `Infinity` MUST fail immediately with `BAD_INPUT`/`not-sent`. Pre-aborted `AbortSignal` fails `CANCELLED`/`not-sent` without I/O. Abort/timeout during `ipc.ready` wait or async validation fails `not-sent` and prevents dispatch; after dispatch fails `unknown` and cancels remotely. |
| **CONF-20** | Partial outage & permanent transport closure | While transport `A` is `"reconnecting"`, aggregate `ipc.state` is `"reconnecting"`, `ipc.has` stays `true` for `A`'s members, and unaffected transport `B` continues serving normally. If `A` closes permanently, `A`'s capabilities drop from `ipc.has`; when all transports permanently close, client transitions to `"closed"`. |
| **CONF-21** | Synchronous, final `ipc.close()` | Calling `ipc.close()` during `connecting`, `open`, or `reconnecting` MUST synchronously reject pending `ipc.ready` with `CANCELLED`, cancel pending HTTP / GET-SSE / Pipe requests and backoff timers, close relays, prevent late reopen, set `ipc.has(...) === false`, and fail subsequent ops with `DISCONNECTED`/`not-sent`. |
| **CONF-22** | Startup failure partial cleanup | If transport `T1.connect()` succeeds and `T2.connect()` rejects during `createIpc`, `T1` MUST be closed immediately and `ipc.ready` MUST reject. |

---

## Section D — HTTP JSON-Only & Independent Web Profiles *(Profiles: HTTP JSON, NDJSON, Discovery, Range)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-23** | Pure HTTP JSON-only deployment | Backend mounted with `{ http: true, streams: false, sse: false, ws: false }` MUST serve calls via plain `POST /call/<op>` (`200`/`204`/`4xx`/`5xx`) with zero persistent connections, zero WebSockets, zero SSE, and zero streaming decoders. `ipc.has(call) === true`, `ipc.has(signal) === false`, `ipc.has(stream) === false`. |
| **CONF-24** | Explicit HTTP JSON without discovery & wildcard `has()` semantics | `createIpc({ transports: httpTransport({ baseUrl }) })` and `createIpc({ transports: customRoutes("legacy", [onCall(...)]) })` MUST work with zero `GET <base>` discovery endpoint (`streams` defaults `false`, so `ipc.has(stream) === false`). With `services === null` wildcard fallback, `ipc.has(call)` is optimistic (`true` for any call); passing a concrete `services` manifest OR binding members explicitly with `via(...)` / `customRoutes(...)` and no fallback gives exact per-member `ipc.has` (reporting `false` for omitted services like `Shell`). |
| **CONF-25** | Independent HTTP streaming (`streams: true/false`) | `GET <base>` MUST advertise `"streams": false` when HTTP NDJSON streaming is disabled and `"streams": true` when enabled. All 7 deployment combinations in `README.md` §4 MUST yield exact `ipc.has(...)` values for `call`, `signal`, and `stream`. |
| **CONF-26** | Malformed HTTP JSON & non-JSON proxy errors | Malformed non-empty JSON on `POST /call` or `POST /stream` MUST return `400 BAD_INPUT`/`rejected`; malformed `?topic=` on Pure-GET SSE MUST return `400 BAD_INPUT`/`rejected`. HTML proxy responses `502`/`503` → `DISCONNECTED`/`unknown`, `504` → `TIMEOUT`/`unknown`, `401` → `UNAUTHENTICATED`/`rejected`. |
| **CONF-27** | Path matching, Origin guard & CORS | `mount.match` MUST match `/ipc` and `/ipc/...` and MUST NOT match `/ipc-other`. Unlisted cross-origin requests MUST receive `403 FORBIDDEN`; listed origins MUST receive CORS headers and `204` on `OPTIONS`. |
| **CONF-28** | HTTP NDJSON stream & premature EOF | Over HTTP JSON + NDJSON: ordered items delivered lazily; early `break` aborts backend generator and runs `finally`; **truncated response closing after a valid item without `{"t":"end"}` MUST fail iterator with `DISCONNECTED`/`unknown`** (NEVER silent completion!). |
| **CONF-29** | Resource URLs (`fileUrl`, `Range`, `revoke`) | `GET /file/<token>/<name>` serves `200`, `206` slice (`bytes=10-19`), `206` suffix (`bytes=-64`), `416` (`bytes=999999-`, `bytes=-0`, invalid range), and `404` after idempotent `revokeFileUrl`. Without a `fileUrlProvider` or file mount, `fileUrl()` MUST fail with `UNSUPPORTED`. |

---

## Section E — Pipe Protocol, Monotonic IDs, Streams, and Multi-Connection Isolation *(Profiles: Pipe / WS)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-30** | Monotonic non-reusable operation IDs | After `call #1` times out (client removes it and sends `cancel #1`), the next call MUST receive a strictly higher ID (`>= 2`); a delayed `{ t: "ok", id: 1 }` MUST be ignored and MUST NOT settle the replacement call. |
| **CONF-31** | Independent physical attachment lifetimes | For one logical `clientId` connected via BOTH WS and SSE simultaneously: closing WS MUST tear down ONLY WS work while leaving SSE subscriptions intact; `backend.clients()` lists that logical client ONCE; `onConnect` fires on first live attachment and `onDisconnect` ONLY when the LAST live attachment departs. Stateless HTTP calls alone MUST NOT create presence entries. |
| **CONF-32** | Superseded attachment & SSE `conn` isolation | Every multiplexed SSE `hello` MUST emit a unique `conn` token required as `x-ipc-conn` on `POST /sub`, `POST /cancel`, and `POST /frame-close`. A delayed `POST /frame-close`, `/cancel`, or `/sub` carrying connection A's `x-ipc-conn` arriving after replacement SSE connection B connects MUST be rejected with `410 Gone` and MUST NOT affect connection B (nor trigger reconnect on B). Same immunity for late Pipe/WS frames, closes, and `context()` results from superseded attachments. |
| **CONF-33** | Reload second-`hello` teardown | A second `{ t: "hello", v: 1 }` on an open Pipe MUST retire all prior calls, streams, subscriptions, and relayed frames BEFORE answering the new `hello` with a fresh attachment/identity. |
| **CONF-34** | Version mismatch & malformed frames | `hello` with `v: 99` returns `error.code === "VERSION"`. Invalid JSON or unknown frame `t` is ignored without disrupting active ops. Failed initial `connect()` closes socket, sets `state = "closed"`, and spawns zero reconnect timers. |
| **CONF-35** | Single-use stream, lazy start & premature EOF | Stream starts work only on first iteration; opening a second iterator on the same run fails with `CONFIG_ERROR`. Pipe close after valid items without `{ t: "end" }` fails iterator with `DISCONNECTED`/`unknown`. |
| **CONF-36** | Stream credit pacing & multi-stream drain | Producing `80` items pauses after `32` until consumer consumes `16` and sends `{ t: "credit", n: 16 }`, delivering all `80` in order. Early `break` sends `cancel` and runs generator `finally`. Backpressured socket `drain` MUST wake **all** paused streams on that connection. Signals MUST NOT consume stream credits. |

---

## Section F — Subscription Readiness (`sub.ready`), Staged Ordering & Recovery *(Profiles: Pipe / WS / SSE / Relay)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-37** | Ordinary event signal readiness | On **Pipe, WS, Multiplexed SSE, Pure-GET SSE, and Iframe Relay**: `const sub = svc.on.plain(cb); await sub.ready;` MUST resolve even with no `onSubscribe`, no initial snapshot, and zero emissions; emitting immediately after `await sub.ready` MUST reach `cb`. |
| **CONF-38** | Sending is insufficient | With backend `onSubscribe` blocked on an async barrier, `sub.ready` MUST stay pending across **Pipe, WS, Multiplexed SSE, Pure-GET SSE, and Iframe Relay** (even after `POST /sub` sends or Pure-GET `200` + `hello` arrives) until the barrier releases and backend sends `{ t: "ok" }`. |
| **CONF-39** | Staged delivery order (`ok` before consumer callbacks) | When `onSubscribe` calls `out.next(snapshot)` during setup and succeeds: backend MUST send `{ t: "ok" }` BEFORE `{ t: "item", snapshot }`, AND client MUST resume already-attached `await sub.ready` continuations BEFORE invoking `listener(snapshot)` — across direct transports AND iframe relays. |
| **CONF-40** | Failed or cancelled registration discards staged items | When `onSubscribe` calls `out.next(snapshot)` and then throws `FORBIDDEN` (or client cancels mid-setup), ALL staged items MUST be discarded (zero consumer callbacks invoked!), `sub.ready` rejects with `FORBIDDEN` (or `CANCELLED`), and `sub.closed` resolves with `FORBIDDEN` (or `undefined`). |
| **CONF-41** | Clean one-shot staged ordering | When `onSubscribe` calls `out.next(v1); out.next(v2); out.end()` and returns cleanly, the exact order MUST be: `sub.ready` resolves → `listener(v1)` → `listener(v2)` → `sub.closed` resolves `undefined` (including through an iframe relay). If `onSubscribe` throws *after* `out.end()`, staged items MUST be discarded and ONLY `err` sent. |
| **CONF-42** | Broadcast isolation during setup | While `async onSubscribe` is pending, backend `emit` calls MUST NOT deliver any items to that unconfirmed subscriber. |
| **CONF-43** | Cancellation during async validation / setup / backoff | Calling `sub()` or aborting `opts.signal` during `ipc.ready` wait, async topic validation, async `onSubscribe`, or reconnect backoff MUST reject `sub.ready` with `CANCELLED`, resolve `sub.closed` with `undefined`, prevent subsequent activation, and invoke any late-returned disposer exactly once. |
| **CONF-44** | Zero unhandled promise rejections | Ignoring `sub.ready` on failing (`FORBIDDEN`, `UNSUPPORTED`) and early-cancelled subscriptions MUST produce `0` unhandled promise rejections in Bun, Node, and browsers. `onError` MUST fire at most once (terminal failure only, never on normal unsub or reconnect retries). |
| **CONF-45** | Transient disconnect before initial confirmation | Dropping WS, Multiplexed SSE, Pure-GET SSE, or parent WS (behind iframe relay) BEFORE initial `{ t: "ok" }` leaves `sub.ready` pending across backoff until the recovered connection receives `{ t: "ok" }`. Staged items from the lost attempt MUST NOT leak into its replacement. |
| **CONF-46** | Post-ready reconnect independently re-confirms & recovers | After `sub.ready` resolves: `sub.ready` stays resolved across disconnects; reconnect re-subscribes with fresh monotonic ID and independently confirms `{ t: "ok" }` before delivering items from the new attempt. Refused re-registration (`FORBIDDEN`) terminates `sub.closed` with `FORBIDDEN`. Permanent prior rejection is NEVER restored. Subscriptions created inside `onState("open")` are NOT restored twice. |
| **CONF-47** | Calls never replay & streams never restart on reconnect | Forced disconnect fails in-flight `call` and `stream` with `DISCONNECTED`/`unknown`, fails new calls/streams while `"reconnecting"` with `OFFLINE`/`not-sent`, and NEVER replays calls (`startCount === 1`) or restarts streams (`startCount === 1`) while restoring active WS, SSE, and iframe signals. |
| **CONF-48** | Permanent `hello` error & auth re-evaluation on reconnect | `auth()` MUST be re-invoked on each reconnect attempt. Permanent reconnect `hello` rejection (`UNAUTHENTICATED`/`FORBIDDEN`/`VERSION`) stops recovery, closes transport, removes its `ipc.has` capabilities, and closes active subs with that error. |
| **CONF-49** | Multiplexed SSE lost control request & early-cancel race | A transient failure or `410` on `POST /sub` while SSE is still open MUST actively retry / trigger SSE channel recovery rather than hanging indefinitely. Unsubscribing while `POST /sub` is in flight MUST send `POST /cancel` on completion so zero server subs leak. |

---

## Section G — Multi-Window, Iframe Relays, and Optional Desktop `Shell` *(Profiles: Iframe Relay / Desktop)*

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-50** | N windows × 3 iframes & split-transport targeting | 3 windows × 3 iframes (12 views) sharing 1 backend have distinct `ClientInfo`s, share 1 connection per window, isolate colliding local IDs, and support exact frame (`emitTo(ctx.client.id)` including HTTP→SSE), window, and main-frame-only targeting. Duplicate live sibling name in `relayPipe` throws `CONFIG_ERROR`. |
| **CONF-51** | Iframe `only` allowlist & kind preservation | Allowlist intersects parent routes preserving exact `MemberKind` (`call`/`signal`/`stream`), sets `ipc.has` accurately inside iframe, rejects raw disallowed ops at parent with `FORBIDDEN` without reaching backend, and prevents child from silently bypassing relay. |
| **CONF-52** | Single-iframe `frame_close`, reload identity & name reuse | Detaching, removing, or reloading `w1:f2` sends `frame_close` with `(f, fd)` retiring ONLY that document while siblings and parent keep running. Reloading `f2` while the parent stays open MUST assign a fresh `frameDocId` (fresh `client.id = "${rootId}:f2:${newFd}"`) while preserving `client.frame = "f2"`: a delayed `emitTo(oldClientId)` from pre-reload async work MUST NOT reach the replacement document, while `emitTo((c) => c.frame === "f2")` reaches the live replacement, and a delayed `frame_close(f2, oldFd)` MUST NOT retire the replacement. |
| **CONF-53** | Real browser `MessageChannel` handshake | Real DOM `<iframe>` connects via `MessageChannel` (`{ sweetipc: "connect" }` / `"__sweetipc_ready__"`), verifies `event.origin` and `event.source`, shares parent's single WS or multiplexed SSE stream, and passes `CONF-37`–`CONF-41` end-to-end. |
| **CONF-54** | Window 1 close survival | Closing the first native window opened while Window 2 remains open MUST leave Window 2 and the shared backend completely operational. |
| **CONF-55** | Optional `Shell` windows, keys, close guard & dialogs | Web backend omitting `Shell` from its manifest (or client using explicit bindings without `Shell`) has `ipc.has(Shell) === false`. Desktop host implementing `Shell`: `thisWindow()` works from relayed iframes; `openWindow` keyed reuse activates existing window without resetting route; declined `setCloseGuard` rejects `closeWindow` with `CANCELLED`/`rejected` and clears on reload; `dialog` resolves `undefined` on user dismissal and accepts `finishDialog` ONLY from that dialog. |
| **CONF-56** | Optional `Shell` launch inbox, commands & file picks/drops | `takeLaunches` drains FIFO only for designated recipient window and `launched` prompts drain if entries are already pending upon registration; `command` is not replayed on reconnect; `pickFiles` user dismissal resolves `{ cancelled: true, files: [] }`; `filesDropped` reports CSS viewport pixels and closing another window does not invalidate surviving recipient's `fileUrl`s. |
| **CONF-57** | Single-instance `{ argv, cwd }` handoff | Primary claims `appId` (`isPrimary: true`); secondary forwards exact `argv` (preserving order, empty strings, Unicode) and `cwd` over Windows named pipe / POSIX Unix socket, awaits `"OK\n"`, returns `isPrimary: false`, and cannot release primary's claim. |
