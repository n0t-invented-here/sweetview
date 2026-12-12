# Synthesis: What We Kept, Why the 25-Round Spec Blew Up, and What We Cut

This is a candid postmortem comparing the prior snapshots in `docs/ipc-proposal/` (`bun-cpp-webview`, `node-electron`, `rust`, and `astra-6-3`) so nobody accidentally drags the old over-engineering back in.

---

## Why the 25-Round Spec (`@mrowr/desktop-common-ipc`) Stalled Out

Reading `reviews/authoring-guides/final-sign-off/` and `reviews/implementation/round-11/` makes the failure mode unmistakable:

1. **Adversarial review ratchet:** Every review round treated a personal/desktop-first IPC library like an internet-facing, hostile-multi-tenant cloud broker. One reviewer pointed out a theoretical multi-org ACL race or an unread-socket DoS amplification path; the next revision added 200 lines of formal machinery (`revokedUserIds` fences, `subSlots` held until `sub_ack` leaves the writer, `OUTBOUND_HARD_LIMIT = 16 MiB` unsolicited-vs-solicited accounting, `MIN_CHUNK_CHARGE = 1 KiB`), which created *new* edge-case interactions for the next round to reject. By Round 11 on Rust and Round 25 on Node/Electron, the spec was **100+ KB of normative prose** and still had zero lines of implementation.
2. **WebSocket monoculture:** Because Layer 1 was hard-coded as a stateful duplex frame socket (`send(frame)` / `onMessage(frame)`), the spec literally declared HTTP JSON and SSE out of scope ("every supported browser and webview has WebSocket"). That broke the #1 real-world need: porting existing web apps that use plain HTTP JSON XHR, HTTP+SSE, or mixed REST+WS.
3. **Cross-language perfectionism poisoned TS DX:** Trying to make a Rust proc-macro IR exporter 100% structurally isomorphic to Zod 4 caused the spec to build a bespoke Zod AST walker that **banned** `z.string().min(1)`, `z.number().int()`, `z.array().max()`, `.email()`, `.uuid()`, and `.refine()`, forcing every TypeScript developer onto custom `t.int53()`, `t.string({ minChars })`, and `t.trimmedString()` wrappers — even though Rust backends are the unlikely edge case!

---

## What We Kept (The Best of Both Worlds)

### Kept from `@mrowr/desktop-common-ipc` (`bun-cpp-webview` / `rust`)
- **Composable per-service contracts** (`defineService` + `ipc.use(service)` + `router.register(...)`) — no monolithic `AppContract`, no React Context boilerplate.
- **Qt-inspired ergonomics** (`notes.on.changed(topic, cb)` returning a `Subscription`, plus `host.handle.beforeClose(...)`).
- **Named object inputs** (clean 1:1 mapping to JSON bodies, Rust structs, C++ structs).
- **Synchronous `ipc.can(service, member)`** (preserves browser user activation for `<input type="file">`).
- **Opaque `FileRef` handles + `Range`-seekable media URLs** for giant files.
- **One shared Bun Worker + UI-thread split** for `@n1h/sweetview` (fixing Sweetview's current 1-Worker-per-window limitation).

### Kept from `astra-6-3`
- **Operation-level Layer 1 SPI** (`call`, `signal`, `streamOut`, `streamIn`, `reverseCall`, `channel`) so HTTP JSON only, SSE only, HTTP+SSE, WS only, and mixed deployments are all first-class without faking a socket.
- **Wrapping existing legacy REST/SSE/WS endpoints** (`customRoutes`) so porting an existing app doesn't require rewriting its server first.
- **Honest per-operation capability checks** — no silent fallback polling loops and no silent automatic write retries.
- **Zero-dependency core + optional schema validation** (Standard Schema / `{ parse }` / pure TS) instead of a custom compiler.
- **Pragmatic Rust interop** — ordinary Serde structs + shared JSON fixtures instead of a proc-macro AST compiler.

### Added That Neither Previous Proposal Solved Cleanly
- **First-class N windows × 3 iframes on ONE shared backend** (real `(windowId, frameId)` identity, `Target.window` / `Target.client` / `Target.mainFrames`, clean single-iframe teardown, opt-in `allow` filter for restricted iframes — in ~60 lines instead of a 300-line VS Code zero-trust sandbox).
- **Both Qt-style `on.*` callbacks AND `watch.*` `AsyncIterable`s** over the exact same signal primitive.
- **Pure-Bun single-instance + `{ argv, cwd }` forwarding** over native Windows named pipes / Unix domain sockets (~40 lines of TS, zero Win32 `WM_COPYDATA` C++).
- **Day-1 zero-C++ path for Sweetview** that upgrades smoothly to 3 small C++ hooks (app dispatch, raw string IPC, async media scheme) with zero app-code changes.

---

## Ruthless Cuts (Measured Against the Electron / Tauri 2 Litmus Test)

> Rule of thumb: *If neither Electron nor Tauri 2 builds it into their IPC layer, it does not belong in ours.*

| Cut from the 25-round spec | Why it's gone | What replaces it (if an app ever needs it) |
|---|---|---|
| **Bespoke Zod 4 AST walker & `t.*` helpers** (banning `z.string().min()`, `z.number().int()`, etc.) | Massive maintenance burden, terrible TS DX, only existed for Rust proc-macro IR isomorphism. | Standard Schema (`~standard`) OR `{ parse }` OR pure TS types. Use normal Zod/Valibot/ArkType freely. |
| **Multi-tenant SaaS auth baked into IPC** (`tenantId`, `userId`, `roles`, `sessionId`, `expiresAt`, `revokedUserIds` handshake fences, `sessionRevoked`, `reauthenticate` superseding, `BroadcastChannel` cookie sync) | IPC is transport + dispatch, not an identity provider. Electron and Tauri have none of this. | Opaque `ctx.caller.auth` supplied by your own HTTP/WS middleware; call `ws.reconnect()` when switching accounts. |
| **340 MiB adversarial DoS accounting** (`DATA_HIGH_WATER = 2 MiB`, `OUTBOUND_HARD_LIMIT = 16 MiB` unsolicited vs solicited, `MIN_CHUNK_CHARGE = 1 KiB`, `subSlots` held until `sub_ack` leaves writer, `SUBSCRIBE_TIMEOUT = 10 s`, `CLOSE_GRACE = 1 s`, orphan-task fuses) | Caused 15+ rounds of spec paralysis; irrelevant to desktop & normal web apps. | `1 MiB` max JSON frame, `64 KiB` chunks with a 16-chunk (`1 MiB`) credit window, standard reverse-proxy rate limits on public SaaS. |
| **Zero-trust opaque-origin iframe sandbox** (`sandbox="allow-scripts"` only, mandatory CSP `frame-src` redirect proofs, 14-retry nonce handshake, parent-side re-validation server, 32/4/64 shared plugin pool) | Overkill for your own app's N windows × 3 iframes. | Parent `MessagePort` relay stamping `frameId` (checks `event.origin === location.origin` by default) + optional 15-line `allow` set for semi-trusted iframes. |
| **8-part C++ C1–C8 rewrite before v0.1** (`WM_QUERYENDSESSION`, `ShutdownBlockReasonCreate`, `kAEQuitReason` Apple Events, `IAgileObject` free-threaded marshaler, app-wide `uiBusy` modal cancellation FIFO) | Blocked shipping desktop for months. | Pure-Bun named-pipe single-instance + 3 minimal C++ hooks (app dispatch, raw IPC channel, async file-slice media responder). |
| **Built-in React `useSyncedResource` 50-line contiguous-`rev` state machine** | App state management belongs to app code (or TanStack Query / Zustand / 15-line helper), not the IPC wire spec. | `emitInitial` inside `onSubscribe` + a 15-line `followNote` recipe in `authoring-guide.md`. |
| **`MediaRouter` HMAC canonical-JSON-array signing, RFC 5987 `filename*`, conditional PDF CSP omission, Windows `CON`/`PRN`/`NUL` filename filters** | Storage-driver concerns masquerading as IPC spec. | Simple opaque random `FileRef.id` token map + standard HTTP `206` Range file responder. |
| **100+ normative golden wire/AST/transcript vectors & snippet extraction harness before v0.1** | Great for a multi-team RFC; paralyzing for a personal library you want to ship and use across your apps. | Real `bun test` integration suite covering all 6 topologies (starting from `prototype.ts`). |
