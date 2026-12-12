# 06 — Normative Conformance Checklist

An implementation claiming conformance to SweetIPC 1.0 MUST pass every test requirement applicable to its conformance role (`README.md` §2). Every test case below specifies exact preconditions and required observable outcomes.

---

## A. Contracts, Naming, Serialization, and Schemas (`01`)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-01** | Invalid service/member names | `defineService("a.b", {})`, `defineService("", {})`, `defineService("a", { on: call() })`, `defineService("a", { "x.y": call() })`, and reserved names (`$service`, `$members`, `then`, `toJSON`, `constructor`) MUST throw synchronously. |
| **CONF-02** | `void` (`undefined`) vs `null` round-trip | Over BOTH Pipe and HTTP `POST /call`: calling with `undefined` sends omitted `i` / 0-byte body; calling with `null` sends `"i": null` / `"null"`; returning `undefined` yields `undefined` (HTTP `204`); returning `null` yields `null` (HTTP `200` `"null"`). |
| **CONF-03** | Canonical topic equality | Subscribing with `{ b: 2, a: 1 }` and emitting with `{ a: 1, b: 2, c: undefined }` MUST match and deliver the payload. Zero-topic (`undefined`) MUST NOT match `null`, `""`, or `{}`. |
| **CONF-04** | Cross-realm `isIpcError` | Plain object `{ __ipcError: true, code: "CONFLICT", message: "x", outcome: "rejected" }` MUST return `true` for `isIpcError(x)` and `isIpcError(x, "CONFLICT")`, and `false` for `isIpcError(x, "NOT_FOUND")`. |
| **CONF-05** | Custom app error preservation | Backend throwing `new IpcError("QUOTA", "limit", { outcome: "rejected", data: { max: 5 } })` MUST arrive on client with identical `code`, `message`, `outcome`, and `data` over Pipe, WS, HTTP, SSE, and Iframe Relay. |
| **CONF-06** | Unhandled exception conversion | Backend throwing `new Error("secret")` MUST arrive on client as `IpcError` with `code === "INTERNAL"` and `outcome === "unknown"`. |
| **CONF-07** | Standard Schema v1 & `{ parse }` validation | Both `~standard` (sync and async) and `{ parse }` schemas MUST transform values (e.g., `.trim()`) before handlers receive them; client input/topic failure MUST fail with `BAD_INPUT` + `outcome: "not-sent"` without sending over the wire; server input/topic failure MUST return `BAD_INPUT` + `outcome: "rejected"` without running the handler; client output/item failure MUST fail with `BAD_INPUT` + `outcome: "unknown"`. |
| **CONF-08** | `current()` race-free snapshot | Mutation occurring while initial `read()` is pending MUST trigger exactly one follow-up `read()`, deliver strictly increasing `rev` values (dropping stale/equal `rev`), and stop cleanly on dispose/abort. |

---

## B. Strict Positional Invocation & Backend Emits (`02` §2, `04` §3)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-09** | App payload with IPC-like keys | `settings.save({ timeoutMs: 5000, signal: "SIGTERM" })` MUST deliver `{ timeoutMs: 5000, signal: "SIGTERM" }` verbatim to the handler with NO client timeout applied. |
| **CONF-10** | Positional `(input, opts)` separation | `settings.save({ timeoutMs: 5000 }, { timeoutMs: 50 })` MUST deliver `5000` to the handler while applying `50ms` as the IPC timeout. |
| **CONF-11** | Void-input positional rule | `settings.refresh()` and `settings.refresh(undefined, { signal, timeoutMs })` MUST succeed; passing `{ timeoutMs: 5000 }` in argument 0 MUST be a TypeScript compile-time error (`@ts-expect-error`) and MUST NOT be treated as `CallOpts` at runtime. |
| **CONF-12** | Positional backend `emit` / `emitTo` | Emitting `{ to: "alice" }` via `emit.routed({ id: "r1" }, { to: "alice" })` MUST broadcast `{ to: "alice" }` verbatim (NEVER treated as a target filter). `emitTo(ctx.client.id).routed({ id: "r2" }, { to: "self" })` MUST deliver `{ to: "self" }` ONLY to `ctx.client.id`. Same for `backend.emit` / `backend.emitTo`. |

---

## C. Explicit Per-Member Transport Ownership & Discovery (`02` §4–§5)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-13** | Split single service across transports | `[via(http).only(S.get), via(ws).only(S.rename, S.export), via(sse).only(S.changed, S.notice)]` MUST route each member to its assigned transport, and `ipc.has(S.unassigned)` MUST be `false`. |
| **CONF-14** | Order-independence | Reversing or permuting `transports: [...]` (both explicit-only plans and `[via(http).only(S.get), via(ws).fallback()]` vs `[via(ws).fallback(), via(http).only(S.get)]`) MUST execute every op on the exact same transport. |
| **CONF-15** | Duplicate explicit owner rejection | Two explicit bindings claiming the same member (including `via` vs `via`, `via.all` vs `via.only`, and `customRoutes` vs `via`) MUST synchronously throw `IpcError("CONFIG_ERROR", { outcome: "not-sent" })` from `createIpc(...)`. |
| **CONF-16** | Capability mismatch rejection | Assigning a signal to `httpTransport` (`via(http).only(S.changed)`) or a call to `sseTransport` (`via(sse).only(S.get)`) MUST synchronously throw `IpcError("CONFIG_ERROR", { outcome: "not-sent" })`. |
| **CONF-17** | Ambiguous fallback rejection | `[httpTransport(...), wsTransport(...)]` (both claim fallback `call` + `stream`) MUST synchronously throw `IpcError("CONFIG_ERROR")`; disjoint fallbacks `[httpTransport(...), sseTransport(...)]` MUST succeed. |
| **CONF-18** | No fallback leak / no silent migration | If `S.get` is explicitly assigned to transport `A` and `A`'s backend omits `S.get` (or fails at runtime), `createIpc` MUST NOT route or retry `S.get` on wildcard fallback `B`. |
| **CONF-19** | Transport deduplication | Referencing the same `Transport` instance across multiple `via(ws)` bindings MUST call `connect()` and `close()` at most once on that instance. |
| **CONF-20** | Auto-discovery across all 4 web mounts | `createIpc({ url })` MUST adapt automatically to: WS mount (`ws`), HTTP+SSE mount (`http` + multiplexed `sse`), HTTP-only mount (`http`, `ipc.has(signal) === false`), and SSE-only mount (pure-GET `sse`, `ipc.has(call) === false`). |
| **CONF-21** | `ipc.has` stability during reconnect | While a transport is `"reconnecting"`, `ipc.has(Member)` MUST remain `true` for structurally supported members while `ipc.state === "reconnecting"`. |
| **CONF-22** | Legacy `customRoutes` composition | `customRoutes` with `onCall`/`onSignal`/`onStream` MUST compose cleanly alongside `sseTransport`/`wsTransport` and participate in conflict rejection. |

---

## D. Calls, Streams, Backpressure, Cancellation, and Wire Protocol (`03` §1–§3)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-23** | Pre-aborted call/stream | Passing an already-aborted `AbortSignal` MUST fail with `CANCELLED` + `outcome: "not-sent"` without sending any frame or HTTP request. |
| **CONF-24** | In-flight call abort & timeout | Aborting or timing out an in-flight call MUST send `cancel` (or abort HTTP fetch), abort backend `ctx.signal`, and reject with `CANCELLED`/`TIMEOUT` + `outcome: "unknown"`. |
| **CONF-25** | Pipe stream credit backpressure | Producing `80` items over a pipe (`INITIAL_STREAM_CREDITS = 32`) MUST pause the producer after `32` items until the consumer consumes items and sends `credit` refills, then deliver all `80` items in exact order without dropping or overflowing. |
| **CONF-26** | Early stream cancel (`break`) | Breaking out of `for await` after 2 items over BOTH HTTP NDJSON and Pipe MUST cancel the upstream stream, abort backend `ctx.signal`, and execute the backend generator's `finally` block. |
| **CONF-27** | Reload second-`hello` teardown | Sending a second `{ t: "hello", v: 1 }` on an already-open Pipe MUST abort all prior calls/streams and dispose all prior subscriptions (main + relayed frames) before answering the new `hello`. |
| **CONF-28** | Version mismatch | Client sending `hello` with `v: 99` MUST receive `{ t: "hello", v: 1, error: { code: "VERSION", outcome: "rejected" } }` and MUST NOT establish a session. |
| **CONF-29** | Malformed / unknown frames | Sending invalid JSON or `{ t: "future_frame_v2" }` MUST be silently ignored without closing the pipe or corrupting active operations. |
| **CONF-30** | Failed initial `connect()` leaves no zombie reconnect | When initial `hello` rejects with `UNAUTHENTICATED`, `connect()` / `ipc.ready` MUST reject, the socket MUST be closed, `state` MUST become `"closed"`, and shutting down the server later MUST NOT trigger a background reconnect loop. |

---

## E. Reconnection and Recovery Semantics (`03` §3.3)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-31** | In-flight `call` never replays | Forced WS disconnect while `slowCall` is executing MUST reject the call with `DISCONNECTED` + `outcome: "unknown"`, and MUST NOT re-invoke `slowCall` after reconnect (`slowCallStartCount === 1`). |
| **CONF-32** | Calls/streams while reconnecting fail fast | Invoking a `call` or `stream` while `state === "reconnecting"` MUST reject immediately with `OFFLINE` + `outcome: "not-sent"` without queueing or replaying after reconnect. |
| **CONF-33** | In-flight `stream` never restarts | Forced WS disconnect mid-stream MUST fail the iterator with `DISCONNECTED` + `outcome: "unknown"` and MUST NOT restart the generator after reconnect (`exportStartCount === 1`). |
| **CONF-34** | Active WS signal auto-restores | Forced WS disconnect with an active snapshot-first signal MUST keep the subscription logically active, restore it automatically on reconnect, deliver the post-outage snapshot, and continue delivering subsequent live emits. |
| **CONF-35** | Relayed iframe signal auto-restores | Forced parent WS disconnect MUST automatically restore active relayed iframe subscriptions on reconnect without the iframe re-subscribing. |
| **CONF-36** | Multiplexed & Pure-GET SSE auto-restore | Forced SSE stream drop MUST automatically reconnect with backoff, restore active subscriptions, and deliver updated snapshots and live emits. |
| **CONF-37** | Permanent rejection does NOT restore | A subscription rejected with `NOT_FOUND`/`FORBIDDEN` MUST NOT be re-subscribed upon subsequent reconnects. |
| **CONF-38** | Permanent `hello` error stops reconnect | If a reconnect handshake returns `UNAUTHENTICATED`, `FORBIDDEN`, or `VERSION`, the transport MUST stop reconnecting, set `state = "closed"`, and close all active subscriptions with that error. |

---

## F. Subscription Readiness (`sub.ready`) Across All Transports (`03` §4, `04` §4)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-39** | Ordinary event signal (no snapshot, zero emissions) | On **Desktop Pipe, WS, Multiplexed SSE, Pure-GET SSE, and Iframe Relay**: `const sub = svc.on.plain(cb); await sub.ready;` MUST resolve even though no `onSubscribe` exists and zero events have been emitted; an event emitted immediately after `await sub.ready` MUST be received. |
| **CONF-40** | Sending is insufficient (gated async `onSubscribe`) | With a backend `onSubscribe` blocked on an external barrier, `sub.ready` MUST remain pending on **Desktop Pipe, WS, Multiplexed SSE, Pure-GET SSE, and Iframe Relay** (even after `POST /sub` is sent or HTTP `200` + `hello` arrive on Pure-GET SSE) until the barrier releases and backend sends `{ t: "ok" }`. |
| **CONF-41** | Registration failure rejects `ready` and resolves `closed` | Throwing `FORBIDDEN` / `NOT_FOUND` in `onSubscribe`, invalid `topic` (`BAD_INPUT`), unmounted op (`UNSUPPORTED`), or iframe allowlist denial MUST reject `sub.ready` with that exact `IpcError` AND resolve `sub.closed` with that same `IpcError`, and MUST NOT send `{ t: "ok" }`. |
| **CONF-42** | Broadcast isolation during async `onSubscribe` | While an `async onSubscribe` is still pending (before returning or throwing `FORBIDDEN`), calling `emit.<signal>(...)` on the backend MUST NOT deliver any `item` frame to that unconfirmed subscriber. |
| **CONF-43** | Early unsubscribe / AbortSignal before confirmation | Calling `sub()` or aborting `opts.signal` while backend registration is still pending MUST reject `sub.ready` with `IpcError("CANCELLED")` AND resolve `sub.closed` with `undefined`, and abort backend `ctx.signal`. |
| **CONF-44** | Ignoring `sub.ready` produces ZERO unhandled rejections | Subscribing to a failing signal (`FORBIDDEN`, `UNSUPPORTED`) AND early-unsubscribing before confirmation WITHOUT ever touching `.ready` MUST produce `0` `unhandledRejection` / `unhandledrejection` events in Bun, Node, and browsers. |
| **CONF-45** | Transient disconnect before initial confirmation | Dropping WS, Multiplexed SSE, Pure-GET SSE, or parent WS (behind an iframe relay) BEFORE initial `{ t: "ok" }` arrives MUST leave `sub.ready` pending across reconnect backoff until the recovered connection receives `{ t: "ok" }`. |
| **CONF-46** | Resolved `ready` stays resolved; reconnect independently re-confirms | After initial `sub.ready` resolves, forcing a disconnect leaves `sub.ready` resolved immediately (`await sub.ready` resolves), while reconnect MUST independently await `{ t: "ok" }` on the new connection — if the backend rejects re-registration on the new connection (`FORBIDDEN`), `sub.closed` MUST resolve with `FORBIDDEN`. |
| **CONF-47** | Clean one-shot signal (`out.end()` in `onSubscribe`) | Backend calling `out.next(v); out.end()` inside `onSubscribe` MUST emit `ok` before `end` (including through an iframe relay), so `await sub.ready` resolves, `v` is delivered, and `await sub.closed` resolves `undefined`. |
| **CONF-48** | Subscribing before `ipc.ready` settles | Calling `const sub = ipc.use(S).on.plain(cb); await sub.ready;` before awaiting `ipc.ready` MUST wait for initialization and backend confirmation cleanly (and reject `CANCELLED` if unsubscribed before `ipc.ready` finishes). |
| **CONF-49** | Multiplexed SSE early-unsub race safety | Unsubscribing while `POST /sub` is still in flight MUST send `POST /cancel` once `POST /sub` completes so no orphaned subscription remains on the backend. |

---

## G. HTTP, SSE, Range Files, Auth, and Proxy Handling (`03` §5, `04` §5–§6)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-50** | HTTP + SSE caller correlation | Over HTTP + multiplexed SSE, invoking a call that emits `emitTo(ctx.client.id)` MUST deliver the event ONLY to the invoking client's SSE stream (not other connected clients). |
| **CONF-51** | HTTP Range file serving & revocation | `GET /file/<token>/<name>` MUST serve `200` (full), `206` (slice `bytes=10-19` with exact `Content-Range` & `Content-Length`), `206` (suffix `bytes=-64`), `416` (`bytes=999999-`, `bytes=-0`, invalid range), and `404` after `revokeFileUrl(url)`. |
| **CONF-52** | Origin guard & CORS | Cross-origin requests from unlisted origins MUST receive `403 FORBIDDEN`; listed origins MUST receive `Access-Control-Allow-Origin` + `Vary: Origin` and `204` on `OPTIONS`. |
| **CONF-53** | Auth `context()` across HTTP, SSE, and WS | Missing/bad credentials MUST fail HTTP/SSE with `401 UNAUTHENTICATED` and WS `hello` with `error.code === "UNAUTHENTICATED"`; valid Bearer token via `auth()` MUST populate `ctx` across all transports. |
| **CONF-54** | Non-JSON proxy error mapping | Client receiving HTML `502 Bad Gateway` / `504 Gateway Timeout` / `401 Unauthorized` MUST revive `DISCONNECTED`/`unknown`, `TIMEOUT`/`unknown`, and `UNAUTHENTICATED`/`rejected` respectively rather than crashing with a `SyntaxError`. |
| **CONF-55** | Malformed Pure-GET SSE `?topic=` | `GET /events/notes.changed?topic=%7Bbad` MUST return `400 BAD_INPUT` cleanly. |

---

## H. Multi-Window, Iframe Relays, Desktop `Shell`, and Single-Instance (`05`)

| ID | Requirement | Required Observable Outcome |
|---|---|---|
| **CONF-56** | N windows × 3 iframes (no cross-talk) | 3 windows × 3 iframes (12 views) sharing 1 backend MUST assign distinct `ClientInfo`s (`<rootId>:<frame>`, preserving `window`), keep colliding local operation IDs isolated, and share 1 connection per window (verified over Pipe, WS, and HTTP+SSE). |
| **CONF-57** | Frame-level targeting | `emitTo((c) => c.window === "w1" && c.frame === "f2")`, `emitTo((c) => c.window === "w2")`, and `emitTo((c) => !c.frame)` MUST deliver strictly to the matching subset of views. |
| **CONF-58** | Iframe `only` allowlist enforcement | Iframe attached with `only: [Notes.get, Notes.changed]` MUST report `ipc.has(Notes.rename) === false`; attempting a raw `{ t: "call", op: "notes.rename" }` or `{ t: "sub", op: "notes.notice" }` on the iframe pipe MUST be rejected by the parent with `FORBIDDEN` without reaching the backend. |
| **CONF-59** | Single-iframe `frame_close` & reload isolation | Detaching, removing, or reloading one iframe (`w1:f2`) MUST send `frame_close` for `f2`, abort ONLY `w1:f2`'s ops/subs on the backend, and leave `w1` main frame, `w1:f1`, `w1:f3`, and all other windows completely uninterrupted. |
| **CONF-60** | Real browser DOM `MessageChannel` handshake | Real browser `<iframe>` calling `createIpc({ url })` MUST connect to parent `relayIframe` / `enableIframeBridge` via `MessageChannel` without opening a second WebSocket or SSE connection, and verify `event.origin` + `event.source`. |
| **CONF-61** | Optional `Shell` partial degradation | Web backend omitting `Shell` MUST report `ipc.has(Shell) === false` and reject `shell.pickFiles(...)` with `UNSUPPORTED` + `outcome: "not-sent"`; desktop host using `implement.partial(Shell, ...)` MUST report `ipc.has(Shell.<member>) === true` ONLY for registered members. |
| **CONF-62** | Single-instance `{ argv, cwd }` forwarding | First `acquireSingleInstance` returns `isPrimary: true`; second call with the same `appId` forwards `{ argv, cwd }` over Windows named pipe or Unix socket, receives `OK\n`, returns `isPrimary: false`, and delivers exact `{ argv, cwd }` to the primary's `onSecondLaunch` callback. |
