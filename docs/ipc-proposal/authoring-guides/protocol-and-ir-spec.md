# Normative Protocol, Wire & Contract IR Specification

This document specifies the normative wire protocol, CDDL frame grammar, Contract IR, identity model, trust boundaries, and state machines for `@mrowr/desktop-common-ipc` (TypeScript/Bun), `desktop-common-ipc` (Rust), and polyglot implementations (Python, C++, Go).

---

## 1. Transport Pipe Contract & Native Engine Rules

Every transport implements **one** full-duplex, ordered, 8-bit-clean framed byte pipe:

```ts
export interface Transport {
  send(frame: Uint8Array): void;
  onFrame(handler: (frame: Uint8Array) => void): () => void;
  onState(handler: (state: 'connecting' | 'open' | 'closed') => void): () => void;
  close(reason?: string): void;
}
```

### Transport Invariance & Platform Realities
- **Zero TCP in desktop/mobile:** Embedded shells bind in-process or over native OS IPC (Chromium Mojo, WebView2, WKWebView, Android `WebViewCompat.WebMessageListener`) — never a local TCP/WebSocket port.
- **8-bit-clean framing:** The protocol wire is binary (`Uint8Array`). Where a host engine restricts raw JS↔native binary messaging (e.g., `WKWebView` property-list messages), the shell's `@mrowr/desktop-common-ipc-webview` adapter handles internal encoding/side-channel framing transparently; application DTOs and streams never base64-encode binary payloads.
- **Native host injection ABI (main-frame, engine-verified origin only):**
  - The shell injects the host transport under a versioned bootstrap contract (`abiVersion: 1`, `Symbol.for('@mrowr/desktop-common-ipc/host-v1')`) **strictly into the top-level main frame** for `shell.appOrigin`, verified at native ingress against the current document generation — never into subframes and never on external URLs.
  - On **Android**, shells MUST use frame- and origin-aware APIs (`WebViewCompat.WebMessageListener`), **never** legacy `addJavascriptInterface` (which exposes bindings to all frames without caller origin).
- **Platform-valid bundled app origin (`shell.appOrigin`):**
  - Shells MUST serve bundled UI from a standard origin with SPA path-routing fallback (no hash routing) and expose it via `shell.appOrigin` (never hardcode `'app://main'` in app code):
    - **Desktop Chromium / WebView2:** Registered standard secure custom scheme (e.g., `app://localhost`).
    - **Android `WebView`:** Intercepted virtual `https://` origin via `WebViewAssetLoader` (e.g., `https://app.localhost` — zero TCP, full `isSecureContext === true`).
    - **iOS / macOS `WKWebView`:** `WKURLSchemeHandler` custom schemes do not guarantee `window.isSecureContext === true` on stock public APIs; shells on WKWebView either use a platform-approved secure context configuration or document that Web Crypto helpers (`crypto.subtle`) fall back to native/IPC crypto when `isSecureContext` is false.
- **Other backend languages (Python, C++, Go):** Connect over WebSockets for localhost/SaaS, or attach to desktop shells via a C ABI or non-TCP local pipe sidecar (Unix domain socket / Windows named pipe / stdio) using **4-byte big-endian unsigned length-prefixed frames** (`u32_be || cbor_frame_bytes`).

---

## 2. Wire Codec & Schema-Directed CBOR Data Model

All frames use **definite-length CBOR (RFC 8949)** with **schema-directed encoding/decoding** (no indefinite-length items; no deterministic map-key sorting overhead required):

- **Strict validation on decode:** Duplicate map keys MUST be rejected prior to constructing a language map (`INVALID_INPUT`). Invalid UTF-8 rejects with `INVALID_INPUT`. For rolling upgrades within a matching major version (`effectiveMinor = min(clientMinor, serverMinor)`), a decoder MUST ignore unknown fields whenever the peer's minor version is higher than its own (requests when `clientMinor > serverMinor`; responses, signals, and reverse calls when `serverMinor > clientMinor`), and reject unknown fields when the peer's minor is equal or lower.
- **Schema-directed numerics (zero JS↔Rust mismatch):**
  - `int53` (`[-(2^53 - 1), 2^53 - 1]`): encoded as CBOR integer (major types 0/1); maps to JS `number` and Rust `Int53` / bounded `u32` / `i32`.
  - `int64` / `uint64`: encoded as CBOR integer (major types 0/1); maps to JS `bigint` and Rust `i64` / `u64`.
  - `float64`: ALWAYS encoded as CBOR IEEE 754 float64 (major type 7, even when JS holds integer `1`), rejecting `NaN`/`Infinity` unless `allowNonFinite: true`.
- **Native binary:** `bytes` encodes as CBOR byte string (major type 2) → `Uint8Array` (TS) / `bytes::Bytes` (Rust).
- **Dynamic values:** `map` (string-keyed CBOR map → `Record<string, T>` / `BTreeMap<String, T>`) and `dynamic` (`CborValue` / `CborMap` — any valid CBOR scalar, bytes, array, or string-keyed map).
- **Optional (absent) vs. Nullable (`null`) — strictly distinct:**
  - `optional` field: omitted key on the wire (`T | undefined` in TS, `Option<T>` in Rust with custom non-null deserializer + `skip_serializing_if = "Option::is_none"`). Explicit CBOR `null` for a non-nullable optional field MUST reject with `INVALID_INPUT`.
  - `nullable` field: explicit CBOR `null` (`T | null` in TS, `Nullable<T>` in Rust; `Option<Nullable<T>>` for PATCH-style absent-or-null fields).
- **Pre-`Hello` & Negotiated Limits:** Before `Hello` completes, servers enforce a 16 KiB frame cap and 5 s handshake timeout. `Welcome` negotiates `maxFrameBytes` (default 1 MiB, capped to engine limits), `maxNestingDepth` (default 32), `maxConcurrentStreams`, `maxSubscriptions`, and per-`SubSession` quota caps so a plugin iframe cannot starve its parent.

---

## 3. Normative Frame Grammar (18 Frame Types — CDDL)

Every frame is a 3-element CBOR array `[tag, subSession, body]`.
- `subSession`: `null` for the top-level connection; positive `uint` (`1..`) for any frame belonging to a delegated iframe sub-session. **The server enforces strict per-`(sessionId, subSession)` ownership on every `id` and `subId`** — a child sub-session can never cancel, answer, or inject chunks into its parent or a sibling.
- **ID allocation:** Client-originated call/stream IDs are **odd** (`1, 3, 5, ...`); server-originated reverse-call IDs are **even** (`2, 4, 6, ...`), unique within each `(sessionId, subSession)`.

```cddl
frame = hello / welcome / hello_err / call / call_ok / call_err /
        stream_open / stream_open_ok / stream_data / stream_end / credit / cancel /
        subscribe / subscribe_ack / unsubscribe / signal / control / sub_session

; 0: Hello (C -> S, subSession = null)
hello = [0, null, {
  protocolVersion: uint,       ; 1
  contractVersion: tstr,       ; "major.minor", e.g. "1.0"
  ? viewId: tstr,              ; optional hint; server-authenticated / assigned
  docId: tstr,                 ; fresh UUID per document load
  viewKind: "window" / "tab" / "dialog" / "iframe",
  ? auth: { * tstr => any },   ; optional token/credentials
}]

; 1: Welcome (S -> C, subSession = null)
welcome = [1, null, welcome_body]
welcome_body = {
  protocolVersion: uint,
  contractVersion: tstr,
  effectiveMinor: uint,        ; min(clientMinor, serverMinor)
  authEpoch: uint,             ; monotonic auth generation for this session
  endpoint: endpoint_id,
  principal: principal,
  capabilities: capability_map,
  limits: session_limits,
}

; 2: HelloErr (S -> C, subSession = null) — rejects Hello (VERSION_MISMATCH, UNAUTHENTICATED, etc.)
hello_err = [2, null, { error: rpc_error }]

; 3: Call (Both) — odd id = C->S, even id = S->C reverse call
call = [3, uint / null, {
  id: uint, service: tstr, method: tstr,
  ? input: any, ? idempotencyKey: tstr, ? timeoutMs: uint,
}]
; 4: CallOk (Both)
call_ok = [4, uint / null, { id: uint, ? output: any }]
; 5: CallErr (Both)
call_err = [5, uint / null, { id: uint, error: rpc_error }]

; 6: StreamOpen (C -> S) — initialCreditBytes funds S->C chunks (0 for upload-only)
stream_open = [6, uint / null, {
  id: uint, service: tstr, method: tstr,
  ? input: any, initialCreditBytes: uint,
}]
; 7: StreamOpenOk (S -> C) — accepts stream; initialUploadCreditBytes funds C->S chunks
stream_open_ok = [7, uint / null, { id: uint, initialUploadCreditBytes: uint }]
; 8: StreamData (Both)
stream_data = [8, uint / null, { id: uint, payload: any }]
; 9: StreamEnd (Both) — directional half-close (ok=true) or immediate bidirectional abort (ok=false)
stream_end = [9, uint / null,
  { id: uint, ok: true, ? output: any } /
  { id: uint, ok: false, error: rpc_error }
]
; 10: Credit (Both) — symmetric byte-denominated window grant (CBOR-encoded payload bytes)
credit = [10, uint / null, { id: uint, addBytes: uint }]
; 11: Cancel (Both)
cancel = [11, uint / null, { id: uint, reason: "user" / "timeout" / "disconnect" / "teardown" }]

; 12: Subscribe (C -> S)
subscribe = [12, uint / null, { reqId: uint, service: tstr, signal: tstr, topic: { * tstr => any } }]
; 13: SubscribeAck (S -> C)
subscribe_ack = [13, uint / null,
  { reqId: uint, ok: true, subId: uint } /
  { reqId: uint, ok: false, error: rpc_error }
]
; 14: Unsubscribe (C -> S)
unsubscribe = [14, uint / null, { subId: uint }]
; 15: Signal (S -> C) — seq is strictly monotonic per subId (1, 2, 3, ...)
signal = [15, uint / null, { subId: uint, seq: uint, payload: any }]

; 16: Control — per-variant legal sender:
;   Both: ping, pong
;   C -> S only: viewState
;   S -> C only: endpointUpdate, sessionUpdate, sessionRevoked, subRevoked, goAway
control = [16, uint / null,
  { kind: "ping", ts: uint } /
  { kind: "pong", ts: uint } /
  { kind: "viewState", focused: bool, visible: bool } /
  { kind: "endpointUpdate", endpoint: endpoint_id } /
  { kind: "sessionUpdate", authEpoch: uint, principal: principal, capabilities: capability_map } /
  { kind: "sessionRevoked", authEpoch: uint, reason: tstr } /
  { kind: "subRevoked", subId: uint, error: rpc_error } /
  { kind: "goAway", code: tstr, message: tstr, ? details: { * tstr => any }, ? retryAfterMs: uint }
]

; 17: SubSession (subSession field = parent-allocated child subSession uint)
;   C -> S: open, close   |   S -> C: ready, err, close
sub_session = [17, uint,
  { kind: "open", ? parentSubSession: uint, contractVersion: tstr, docId: tstr,
    allow: allow_spec, targetOrigin: tstr, ? frameLabel: tstr } /
  { kind: "ready", welcome: welcome_body } /
  { kind: "err", error: rpc_error } /
  { kind: "close", reason: tstr, ? error: rpc_error }
]

; Shared helper rules referenced above
endpoint_id = {
  viewId: tstr, docId: tstr, sessionId: tstr, windowId: tstr,
  ? tabId: tstr, frameId: tstr, ? frameLabel: tstr, ? parentViewId: tstr,
  viewKind: "window" / "tab" / "dialog" / "iframe", origin: tstr,
}
principal = { userId: tstr / null, tenantId: tstr / null, roles: [* tstr] }
rpc_error = { code: tstr, message: tstr, retryable: bool, ? details: { * tstr => any } }
service_ops = { ? calls: [* tstr], ? streams: [* tstr], ? signals: [* tstr], ? clientCalls: [* tstr] }
capability_map = { * tstr => service_ops } ; service name -> permitted members
allow_spec = { * tstr => service_ops }     ; requested iframe grant allowlist
session_limits = {
  maxFrameBytes: uint, maxNestingDepth: uint,
  maxConcurrentStreams: uint, maxSubscriptions: uint,
  maxSubSessions: uint, maxPreConnectQueue: uint,
}
```

### Stream, Backpressure, Cancellation, Signal & Reconnect Rules
- **Stream lifecycle:**
  - `StreamOpen` is answered by `StreamOpenOk` (accepted) or `CallErr` (rejected before any upload bytes are sent).
  - **Download (`server-to-client`):** Client half is implicitly closed at `StreamOpen`; server streams `StreamData` while client credit `> 0`, then terminates with `StreamEnd { id, ok: true }` (or `ok: false, error`).
  - **Upload (`client-to-server`):** Client sends `StreamData` while upload credit `> 0`, then sends `StreamEnd { id, ok: true }` to half-close (allowed even for 0-byte uploads once `StreamOpenOk` arrives). Server verifies cancellation / `authEpoch` before committing, commits ONLY after receiving `StreamEnd { ok: true }`, and replies `StreamEnd { id, ok: true, output }` (or `ok: false, error`).
  - **Duplex:** Each side independently half-closes with `StreamEnd { ok: true }`; the stream closes cleanly once both halves close. `StreamEnd { ok: false }` or `Cancel` aborts both directions immediately.
  - **Byte-credit overrun rule:** `addBytes` counts CBOR-encoded `payload` bytes. A sender may emit one valid frame (`<= maxFrameBytes`) whenever `credit > 0`, debiting `credit` into negative until replenished by `Credit` — preventing deadlocks on atomic typed chunks.
- **Cancellation & cooperative server cleanup:** `Cancel` is terminal for the sender (no separate `CancelAck`); any late racing `CallOk`/`CallErr`/`StreamEnd` for that `id` MUST be discarded. On the server, cancellation is **cooperative**: the router trips `ctx.signal`/`cancel_token`, ends `IncomingStream` with `Err(CANCELLED)`, and allows async cleanup (e.g., `writer.abort().await` for S3 multipart abort) to complete up to a bounded shutdown grace period (default 5 s) before force-dropping the task.
- **Control priority:** `Cancel`, `Control`, `Call`, `CallOk`, `CallErr`, `StreamOpenOk`, and `Credit` MUST be scheduled ahead of queued `StreamData` frames (preventing bulk streams from starving reverse-call replies or cancellation).
- **Pre-`Welcome` queue bounds:** Client calls queued pre-`Welcome` are capped at `maxPreConnectQueue` (default 64) with a per-call queue TTL (default 10 s). Aborting a queued call cancels locally without sending `Cancel`.
- **Signal `slowConsumer` policies & gap integrity:** Allowed `slowConsumer` values are `"disconnect_slow"` (disconnects lagging subscriber; never skips `seq`), `"drop_oldest"` (drops queued events, skipping `seq` → triggers `sub.onGap`), and `"coalesce"` (keeps latest per key/topic, skipping `seq` → triggers `sub.onGap`). Per-subscription `seq` detects **edge-to-client delivery drops only**; end-to-end state convergence uses dense entity revision numbers (`rev`) where any gap (`ev.rev > appliedRev + 1`) triggers a snapshot resync.
- **Reconnect ordering guarantee:** On reconnect, the client completes `Hello`/`Welcome` (replaying fresh credentials via `createIpc({ authProvider })`), automatically re-subscribes all active subscriptions and awaits their `SubscribeAck`s (reporting failures via `sub.onError`), and **only after all re-acks settle** fires `lifecycle.on.reconnected`.
- **Call vs. Signal ordering:** Signals emitted during a call are NOT guaranteed to arrive before `CallOk` across multi-replica brokers; clients synchronize via `SubscribeAck` + revisioned snapshots.

---

## 4. Standard Error Taxonomy

```ts
interface RpcErrorEnvelope {
  code: StandardErrorCode | string; // domain codes are SCREAMING_SNAKE_CASE
  message: string;                  // safe message — raw internal errors sanitized by router
  retryable: boolean;
  details?: Record<string, unknown>;
}
```

| Standard Code | Meaning |
| :--- | :--- |
| `INVALID_INPUT` | Wire decode, schema validation, or constraint violation |
| `UNAUTHENTICATED` | Missing, expired, or revoked authentication |
| `FORBIDDEN` | Authenticated caller lacks permission or iframe grant |
| `NOT_FOUND` | Requested domain entity does not exist |
| `NO_HANDLER` | Target endpoint has no registered client handler for a reverse call (distinct from `NOT_FOUND`!) |
| `AMBIGUOUS_TARGET` | Single-target reverse call matched multiple active devices/views without tie-breaker |
| `UNIMPLEMENTED` | Method declared in contract but unimplemented on server |
| `CONFLICT` | Uniqueness or optimistic-concurrency violation |
| `FAILED_PRECONDITION` | Operation invalid in current state |
| `CAPABILITY_UNAVAILABLE` | Optional service/method disabled for this host/session (enforced at dispatch!) |
| `VERSION_MISMATCH` | Client major contract version incompatible (`details: { minClientVersion, reloadRecommended }`) |
| `PAYLOAD_TOO_LARGE` | Frame or upload exceeds limit |
| `RATE_LIMITED` | Throttle exceeded (`details: { retryAfterMs }`) |
| `CANCELLED` | Aborted via `AbortSignal` / `Cancel` frame |
| `TIMEOUT` | Deadline exceeded |
| `DISCONNECTED` | Transport closed while in flight |
| `INTERNAL` | Unhandled server failure (sanitized via `onInternalError`) |

**Retry & Idempotency Rules:** Contracts distinguish `idempotent: true` (inherently retry-safe, e.g., `listLists`, `renameList`) from `idempotencyKey: true` (retry-safe ONLY when the caller supplies a stable `idempotencyKey` via call options `{ idempotencyKey }` → wire `Call.idempotencyKey` → `ctx.idempotencyKey` / `ctx.idempotency_key()`). Never duplicate `idempotencyKey` inside request DTOs.

---

## 5. Identity, Targeting Cardinality & Reserved Bridges

### Authoritative Endpoint Identity
```ts
export interface EndpointId {
  readonly viewId: string;           // durable across reloads/reconnects for one window/tab/dialog
  readonly docId: string;            // fresh UUID per document load/navigation (prevents stale replies)
  readonly sessionId: string;        // fresh per transport connection
  readonly windowId: string;         // OS window ID (updated via Control::endpointUpdate on tab tear-off)
  readonly tabId?: string;           // native multi-webview tab ID, if any
  readonly frameId: 'main' | string; // framework-assigned unique subframe ID
  readonly frameLabel?: string;      // optional human label (e.g. 'plugin-preview')
  readonly parentViewId?: string;    // opener or parent viewId (dialogs & iframes)
  readonly viewKind: 'window' | 'tab' | 'dialog' | 'iframe';
  readonly origin: string;           // engine-asserted (native), HTTP Origin (WS), or parent-asserted (SubSession; 'null' if opaque)
}
```

### Target Cardinality & Scope Table
All view-level targets require a `userId` (`'local'` on desktop; implicit intersection with `ctx.auth` inside handlers):

| Target Constructor | Cardinality | Includes Iframes? | Valid Operations | Notes |
| :--- | :---: | :---: | :--- | :--- |
| `Target.caller()` | Single | Matches caller | `callClient`, `emitTo` | Exact calling `docId` |
| `Target.view(userId, viewId)` | Single | Main frame of `viewId` | `callClient`, `emitTo` | Stable across reload |
| `Target.frame(userId, frameId)` | Single | Specific iframe | `callClient`, `emitTo` | Must hold grant for reverse call |
| `Target.active(userId)` | Single | Focused endpoint | `callClient`, `emitTo` | Most recently focused view (`Control::viewState` / OS focus) |
| `Target.activePrimary(userId)` | Single | No (`window`/`tab` only) | `callClient`, `emitTo` | Excludes dialogs & iframes; most recent active primary view across devices (or `AMBIGUOUS_TARGET` if strict) |
| `Target.window(userId, windowId, opts?)` | Multi | **No by default** (`includeFrames?: false`) | `callClients`, `emitTo` | Prevents hung untrusted iframes from vetoing window close |
| `Target.tab(userId, windowId, tabId)` | Single | No (`frameId === 'main'` only) | `callClient`, `emitTo` | Top-level document of one native tab |
| `Target.user(userId)` | Multi | No by default | `callClients`, `emitTo` | All views of one user |
| `Target.tenant(tenantId)` | Multi | Authorized subscribers | `emitTo` (signals only) | Filtered strictly by `onSubscribe` |

### Reserved Client Bridges (Normative TypeScript Interfaces)
App services MUST NOT use reserved names (`lifecycle`, `capabilities`, `session`, `endpoint`, `attachIframe`, `useTransport`, `reset`, `reconnect`) — `defineContract` / `define_contract!` rejects collisions at load/compile time.

```ts
export type ConnectionState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'version_mismatch';
export type AppState = 'active' | 'background' | 'suspended';
export interface AppRoute { path: string; query: string; hash: string; raw: string; source: 'scheme' | 'universal' | 'web'; }
export interface Principal { readonly userId: string | null; readonly tenantId: string | null; readonly roles: readonly string[]; }
export interface SessionInfo { readonly endpoint: EndpointId; readonly auth: Principal; }
export interface Subscription {
  readonly ready: Promise<void>;
  onGap(cb: () => void): () => void;
  onError(cb: (err: RpcError) => void): () => void; // fires on Control::subRevoked & failed reconnect re-subscribe
  unsubscribe(): void;
}

export interface LifecycleBridge {
  readonly state: ConnectionState;
  ready(): Promise<void>;                                               // wire: _lifecycle.ready (idempotent per docId)
  reportBootFatal(err: { message: string; stack?: string }): Promise<void>; // wire: _lifecycle.reportBootFatal (pre-ready only)
  reportError(err: { message: string; stack?: string; context?: Record<string, unknown> }): Promise<void>;
  ackDeepLink(req: { deliveryId: string }): Promise<void>;              // wire: _lifecycle.ackDeepLink
  readonly on: {
    deepLink(cb: (d: { deliveryId: string; route: AppRoute }) => void): () => void;
    appStateChange(cb: (s: AppState) => void): () => void;
    stateChange(cb: (s: ConnectionState) => void): () => void;
    reconnected(cb: () => void): () => void;
  };
}

export interface CapabilitiesBridge {
  readonly ready: boolean;
  whenReady(): Promise<void>;
  has(service: string, member?: string): boolean;
  readonly on: { change(cb: () => void): () => void };
}

export interface SessionBridge {
  readonly ready: boolean;
  readonly current: Principal | null;
  reauthenticate(opts: { token?: string; credentials?: Record<string, unknown>; reconnect?: boolean }): Promise<Principal>;
  readonly on: {
    change(cb: () => void): () => void;
    revoked(cb: (reason: string) => void): () => void;
  };
}

export interface EndpointBridge {
  readonly current: EndpointId | null;
  readonly on: { change(cb: () => void): () => void };
}
```

- **Mobile suspend vs. crash:** Shells emit `Control::viewState { visible: false }` on OS backgrounding and pause heartbeat expiry while suspended; renderer crashes/terminations trigger immediate `docId` teardown.

---

## 6. Trust Model, Auth Fencing & Resource Isolation

1. **Uniform Authentication Contract:** `authenticate(authCtx)` ALWAYS returns `Principal | null`:
   - Returning `null` **rejects** `Hello` with `HelloErr(UNAUTHENTICATED)` (used when desktop origin does not match `shell.appOrigin` or a hard auth gate fails).
   - Returning `Principal.anonymous()` (`{ userId: null, tenantId: null, roles: [] }`) **accepts** the connection as anonymous so login/public views work without HTTP 401 close-code `1006` loops.
2. **Mid-Session `authEpoch` Fencing & Post-Revocation State:** Whenever `session.reauthenticate`, `Control::sessionUpdate`, or `router.revokeSessions({ userId | tenantId | sessionId }, reason)` runs:
   - The server increments `authEpoch` atomically before admitting new calls, cancels in-flight calls/streams bound to the previous epoch whenever the user, tenant, or **roles narrow/change** (cooperatively via `cancel_token` + epoch check prior to commit), re-runs `onSubscribe` on every active subscription (revoking any newly unauthorized subscription via `Control::subRevoked`, or purging all on user/tenant switch), tears down all attached iframe `SubSession`s, invalidates principal-bound `ResourceHandle`s, and pushes `{ authEpoch, principal, capabilities }` atomically (via `ClusterBroker` across SaaS replicas).
   - After `Control::sessionRevoked`, the server immediately transitions the connection to `Principal.anonymous()` with empty app capabilities (or closes with `Control::goAway` if anonymous sessions are disabled). Live entity ACL revocations call `router.revokeSubscriptions({ service, signal, topic, userId })` to emit `Control::subRevoked` immediately even when the principal itself did not change.
3. **WebSocket Origin & Loopback Defaults:** WS adapters enforce **default-deny same-origin** checks in both dev and prod; localhost dev servers MUST bind `127.0.0.1` (never `0.0.0.0`). Hybrid desktop+cloud servers explicitly add the packaged desktop origin to `allowedOrigins` alongside authentication (auth never bypasses origin checks).
4. **Iframe Delegation, Parent Relay Stamping & Sandboxing:**
   - **Parent relay ownership (normative):** The child iframe ALWAYS transmits `frame[1] = null` and never sees its `subSession` number. The parent's `attachIframe` `MessagePort` relay MUST allocate a fresh positive `subSession` uint per document, **unconditionally overwrite `frame[1] = assignedSubSession`** on every forwarded child frame, and **drop** child-authored `Hello` (0), privileged `Control` variants (`sessionUpdate`, `sessionRevoked`, `endpointUpdate`, `goAway`), and raw `SubSession` (17) frames (for nested iframes, the parent relay allocates a fresh child ID and stamps `parentSubSession = assignedSubSession`). On any iframe `load`/navigation event, the parent immediately sends `SubSession::close` for the prior document before running a fresh handshake.
   - **Server enforcement:** The server computes `effectiveGrant = intersect(parentGrant, allow)` monotonically, enforces `effectiveGrant` on every frame, and **MUST reject (`FORBIDDEN`) `_session.*` and top-level `_lifecycle.*` (`reportBootFatal`, `ackDeepLink`, `deepLink`) whenever `subSession !== null`**.
   - **DOM sandboxing:** Parent MUST validate `pluginOrigin !== window.location.origin` **during render** (before mounting `<iframe>`), verify `event.source === iframeEl.contentWindow`, use host-based plugin origins (`app-plugin://<id>/` or `https://plugins.example.com`) rather than dynamic schemes, and **never** combine `sandbox="allow-scripts allow-same-origin"` with same-origin documents.
5. **Resource URL Origin Isolation:** `files.getResourceUrl` MUST serve user-controlled files from a **separate, unprivileged, non-allowlisted origin** (never `shell.appOrigin`) with `X-Content-Type-Options: nosniff` and sandboxed/attachment response headers so user HTML cannot inherit native host IPC.

---

## 7. Portable Contract IR (`contract.ir.json`)

Both TypeScript (`defineContract` portable subset — load-time error on non-portable Zod nodes such as `.refine()`, `.transform()`, `z.date()`; string `.min()`/`.max()` enforced as Unicode scalar counts; all request objects compiled strict/closed) and Rust (`#[ipc::dto]` + `#[ipc::service]` + `define_contract!`) compile to the same JSON Contract IR (**cross-language equivalence is defined as structural equivalence after `$ref` inlining**, independent of local wrapper struct names):

```json
{
  "irVersion": 1,
  "contractVersion": "1.0",
  "services": {
    "todos": {
      "optionalCapability": false,
      "errors": {
        "LIST_LIMIT_REACHED": { "details": { "type": "object", "fields": { "max": { "type": "int53", "min": 1 } } } }
      },
      "calls": {
        "createList": {
          "optionalCapability": false,
          "idempotent": false,
          "idempotencyKey": true,
          "input": { "type": "object", "fields": {
            "name": { "type": "string", "trim": true, "minChars": 1, "maxChars": 120 }
          }},
          "output": { "$ref": "#/types/TodoList" }
        }
      },
      "streams": {},
      "signals": {
        "listChanged": {
          "topic": { "type": "object", "fields": { "listId": { "type": "string" } } },
          "payload": { "$ref": "#/types/ListChangeEvent" },
          "slowConsumer": "disconnect_slow"
        }
      },
      "clientCalls": {}
    },
    "files": {
      "optionalCapability": false,
      "streams": {
        "readStream": { "direction": "server-to-client", "input": { "$ref": "#/types/HandleReq" }, "chunk": { "type": "bytes" } },
        "writeStream": { "direction": "client-to-server", "input": { "$ref": "#/types/WriteStreamReq" }, "chunk": { "type": "bytes" }, "output": { "$ref": "#/types/WriteStreamRes" } }
      }
    },
    "host": {
      "optionalCapability": true,
      "clientCalls": {
        "saveRequested": { "mode": "stack", "output": { "type": "object", "fields": { "handled": { "type": "boolean" } } } },
        "beforeClose": { "mode": "all", "output": { "type": "object", "fields": { "allow": { "type": "boolean" }, "reason": { "type": "string", "optional": true } } } }
      }
    }
  },
  "types": {
    "TodoList": { "type": "object", "fields": {
      "id": { "type": "string" },
      "name": { "type": "string" },
      "itemCount": { "type": "int53", "min": 0, "max": 4294967295 }
    }},
    "TodoItem": { "type": "object", "fields": {
      "id": { "type": "string" }, "listId": { "type": "string" },
      "text": { "type": "string" }, "done": { "type": "boolean" }
    }},
    "ListChangeEvent": { "type": "union", "discriminator": "kind", "variants": {
      "added": { "rev": { "type": "int53", "min": 1 }, "item": { "$ref": "#/types/TodoItem" } },
      "toggled": { "rev": { "type": "int53", "min": 1 }, "item": { "$ref": "#/types/TodoItem" } },
      "removed": { "rev": { "type": "int53", "min": 1 }, "item": { "$ref": "#/types/TodoItem" } }
    }},
    "HandleReq": { "type": "object", "fields": { "handle": { "type": "string" } } },
    "WriteStreamReq": { "type": "object", "fields": {
      "handle": { "type": "string" }, "contentType": { "type": "string", "optional": true }
    }},
    "WriteStreamRes": { "type": "object", "fields": {
      "bytesWritten": { "type": "int53", "min": 0 }, "sha256": { "type": "string" }
    }}
  }
}
```

Supported IR primitives: `string` (`trim`, `minChars` [Unicode scalar count], `maxChars`, `pattern`), `int53` (`min`, `max`, `default`), `int64`, `uint64`, `float64` (`allowNonFinite`), `boolean` (`default`), `bytes`, `enum`, `array`, `map` (string-keyed), `dynamic` (`CborValue`), `object`, `union` (discriminated), field-level `optional` (absent) and `nullable` (`null`).
