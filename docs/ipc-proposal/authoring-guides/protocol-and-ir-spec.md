# Normative Protocol, Wire & Contract IR Specification

This document specifies the normative wire protocol, Contract IR, identity model, trust boundaries, and state machines underlying `@mrowr/desktop-common-ipc` (TypeScript/Bun) and `desktop-common-ipc` (Rust), as well as any third-party language implementation (Python, C++, Go).

---

## 1. Transport Pipe Contract

Every transport implements **one** full-duplex, ordered, 8-bit-clean framed byte pipe:

```ts
export interface Transport {
  send(frame: Uint8Array): void;
  onFrame(handler: (frame: Uint8Array) => void): () => void;
  onState(handler: (state: 'connecting' | 'open' | 'closed') => void): () => void;
  close(reason?: string): void;
}
```

### Transport Invariance & WebView Reality
- **Zero TCP in desktop/mobile:** Embedded shells bind in-process (or via native OS IPC channels such as Chromium Mojo/WebView2/WKWebView/Android Binder) — never a local TCP/WebSocket port.
- **8-bit-clean guarantee:** The protocol wire is binary (`Uint8Array`). Where a host engine restricts raw JS↔native binary messaging (e.g., iOS `WKWebView` property lists or Android `addJavascriptInterface` strings), the host-provided `@mrowr/desktop-common-ipc-webview` adapter handles internal framing/side-channel transport transparently. Application DTOs and streams never base64-encode binary payloads.
- **Native host injection ABI:** The shell registers the host transport under a versioned global bootstrap contract (`abiVersion: 1`, `Symbol.for('@mrowr/desktop-common-ipc/host-v1')`) **strictly in the top-level main frame for allowlisted application origins** — never in subframes and never after navigation to external URLs.
- **Other backend languages (Python, C++, Go):** Connect over WebSockets (`desktop-common-ipc-ws` wire-compatible server) for localhost/SaaS, or attach to the desktop shell via a C ABI / non-TCP local pipe sidecar (Unix domain socket / Windows named pipe / stdio framing) carrying identical byte frames.

---

## 2. Wire Codec & Data Model

### Deterministic CBOR (RFC 8949 Restricted Profile)
All wire frames are encoded as **Deterministic CBOR (RFC 8949 §4.2)** with the following strict profile:
- **Native byte strings (major type 2):** Directly represent `bytes` (`Uint8Array` in TS, `bytes::Bytes` in Rust) inside DTOs and stream chunks — zero base64.
- **Strings (major type 3):** Valid UTF-8 required; invalid UTF-8 rejects with `INVALID_INPUT`.
- **Map keys:** Text strings only; duplicate keys MUST be rejected with `INVALID_INPUT`; unknown keys in request DTOs are rejected by default unless the schema marks `open: true`.
- **Integers — explicit widths (no silent JS precision loss):**
  - `int53` (`i64` constrained to $[-(2^{53}-1),\, 2^{53}-1]$) maps to JS `number` and Rust `i64`/`u32`/`i32` (with range bounds checked at decode). Used for counts, revisions, sizes up to 8 PB (`bytesWritten`), and timestamps.
  - `int64` / `uint64` (full 64-bit) maps to JS `bigint` and Rust `i64`/`u64`.
  - `float64` forbids `NaN`/`Infinity` unless explicitly enabled on the field.
- **Optional (absent) vs. Nullable (`null`) — strictly distinct:**
  - **Optional field:** Omitted map key on the wire (`T | undefined` in TS, `Option<T>` with `skip_serializing_if = "Option::is_none"` in Rust). Sending `null` for a non-nullable optional field rejects with `INVALID_INPUT`.
  - **Nullable field:** Explicit CBOR `null` (`T | null` in TS, `Nullable<T>` in Rust).
- **Limits negotiated in `Welcome`:** `maxFrameBytes` (default 1 MiB, hard-capped to engine limits such as Android Binder where applicable), `maxNestingDepth` (default 32), `maxConcurrentStreams`, `maxSubscriptions`, and `maxQueuedClientCalls`. Oversized frames reject cleanly with `PAYLOAD_TOO_LARGE` without corrupting framing.

---

## 3. Frame Catalogue (16 Frame Types)

Every frame is a compact CBOR array `[tag, ...fields]` multiplexed over a single pipe. Client-originated request/stream IDs are **odd** (`1, 3, 5, ...`); server-originated (reverse-call / server-initiated) IDs are **even** (`2, 4, 6, ...`).

| Tag | Frame | Direction | Fields | Semantics |
| :-: | :--- | :--- | :--- | :--- |
| `0` | `Hello` | C → S | `{ protocolVersion, contractVersion, viewId?, docId, auth?, resumeToken?, grantToken?, viewKind }` | Opens session or sub-session; carries auth/delegation credentials |
| `1` | `Welcome` | S → C | `{ protocolVersion, contractVersion, endpoint, principal, capabilities, limits, resumeToken }` | Confirms session, authoritative `EndpointId`, `Principal`, capabilities, limits |
| `2` | `Call` | Both | `{ id, subSession?, service, method, input, idempotencyKey?, timeoutMs? }` | Client→Server RPC (odd `id`) or Server→Client reverse RPC (even `id`) |
| `3` | `CallOk` | Both | `{ id, output }` | Successful RPC response |
| `4` | `CallErr` | Both | `{ id, error: RpcErrorEnvelope }` | Failed RPC response |
| `5` | `StreamOpen` | C → S | `{ id, subSession?, service, method, input, initialCreditBytes }` | Opens server→client, client→server, or duplex stream |
| `6` | `StreamData` | Both | `{ id, payload }` | Ordered stream chunk (typed CBOR value or raw CBOR byte string) |
| `7` | `StreamEnd` | Both | `{ id, ok: true } \| { id, ok: false, error }` | Explicit half-close (`ok: true`) or error/abort (`ok: false`). **Upload streams NEVER commit unless `StreamEnd { ok: true }` is received.** |
| `8` | `Credit` | Both | `{ id, addBytes }` | Byte-denominated pull backpressure window grant (symmetric for download, upload, and duplex streams) |
| `9` | `Cancel` | Both | `{ id, reason: 'user' \| 'timeout' \| 'disconnect' \| 'teardown' }` | Cancels an in-flight call or open stream immediately |
| `10` | `Subscribe` | C → S | `{ reqId, subSession?, service, signal, topic }` | Requests server-authorized signal subscription |
| `11` | `SubscribeAck` | S → C | `{ reqId, subId?, ok, error? }` | Confirms subscription is live (or rejects with `FORBIDDEN`/`INVALID_INPUT`) |
| `12` | `Unsubscribe` | C → S | `{ subId }` | Releases subscription |
| `13` | `Signal` | S → C | `{ subId, seq, payload }` | Ordered signal event with per-topic sequence number `seq` |
| `14` | `Control` | Both | `Ping { ts } \| Pong { ts } \| ViewState { focused, visible } \| SessionUpdate { principal, capabilities } \| SessionRevoked { reason } \| GoAway { code, message, retryAfterMs? }` | Liveness heartbeats, focus/visibility reporting, live auth/capability updates, graceful drain |
| `15` | `SubSession` | Both | `Open { subSession, grantToken, frameLabel?, docId } \| Ready { subSession, endpoint, capabilities } \| Close { subSession, reason }` | Multiplexed iframe sub-session lifecycle over parent transport |

### Scheduling, Priority & Ordering Guarantees
- **Control priority:** `Cancel`, `Control` (`Ping`/`Pong`, `GoAway`, `SessionRevoked`), `Call`, and `Credit` frames MUST be scheduled ahead of queued `StreamData` frames so bulk file/media transfers cannot starve cancellation or reverse RPCs.
- **Per-stream ordering:** `StreamData` frames for a given stream ID are strictly FIFO; `StreamEnd` is always terminal.
- **Per-topic signal ordering:** Signals for a given `(service, signal, topic)` carry monotonically increasing `seq` integers; gaps trigger client resync (`on.gap` / `on.reconnected`).
- **Call vs. Signal ordering:** A signal emitted during a call is **not** guaranteed to arrive before `CallOk` in distributed/multi-replica deployments; clients synchronize via `SubscribeAck` + snapshot revision numbers (never assuming emit-before-return ordering).
- **Pre-`Welcome` queue bounds:** Client calls queued before `Welcome` are bounded by `maxPreConnectQueue` (default 64) and a per-call queue TTL (default 10 s). Aborting an `AbortSignal` while queued cancels locally immediately (never sending a `Cancel` frame for an unsent ID).

---

## 4. Standard Error Envelope & Taxonomy

```ts
interface RpcErrorEnvelope {
  code: StandardErrorCode | string; // domain codes are SCREAMING_SNAKE_CASE declared in contract
  message: string;                  // safe user/developer message — never raw internal stacks in prod
  retryable: boolean;
  details?: Record<string, unknown>;
}
```

| Standard Code | Meaning | Retryable Default |
| :--- | :--- | :---: |
| `INVALID_INPUT` | Wire decode, schema validation, or constraint failure | `false` |
| `UNAUTHENTICATED` | Missing, expired, or revoked authentication (distinct from `FORBIDDEN`) | `false` |
| `FORBIDDEN` | Authenticated caller lacks permission or iframe grant | `false` |
| `NOT_FOUND` | Entity missing, or target endpoint has no registered reverse handler | `false` |
| `UNIMPLEMENTED` | Method exists in contract version but not implemented on server | `false` |
| `CONFLICT` | Uniqueness or optimistic-concurrency conflict | `false` |
| `FAILED_PRECONDITION` | Operation invalid in current state | `false` |
| `CAPABILITY_UNAVAILABLE` | Optional service/method disabled for this host/session | `false` |
| `VERSION_MISMATCH` | Client contract major version incompatible with server (`details.minClientVersion`) | `false` |
| `PAYLOAD_TOO_LARGE` | Frame or DTO exceeds `maxFrameBytes` | `false` |
| `RATE_LIMITED` | Throttle exceeded (`details.retryAfterMs`) | `true` |
| `CANCELLED` | Aborted via `AbortSignal` / `Cancel` frame | `false` |
| `TIMEOUT` | Deadline exceeded before reply | `false`* |
| `DISCONNECTED` | Transport closed while call/stream was in flight | `false`* |
| `INTERNAL` | Unhandled server failure (sanitized by router `onInternalError` hook in prod) | `false` |

*\*Mutations (`createList`, `writeStream`, etc.) MUST NOT be blindly retried on `TIMEOUT` or `DISCONNECTED` unless the contract declares an `idempotencyKey` handled atomically by the server.*

---

## 5. Identity, Lifecycle & Versioning State Machines

### Authoritative Endpoint Identity
View, document generation, and transport session are strictly separate identities assigned/verified by the host/server (never blindly trusted from client JS):

```ts
export interface EndpointId {
  readonly viewId: string;           // durable across reloads/reconnects for one window/tab/dialog
  readonly docId: string;            // fresh UUID per document load/navigation (prevents stale replies)
  readonly sessionId: string;        // fresh per transport connection
  readonly windowId: string;         // OS window ID (mutable on tab tear-off; server-deduplicated in browsers)
  readonly tabId?: string;           // native multi-webview tab ID, if any
  readonly frameId: 'main' | string; // framework-assigned unique ID (never collides across sibling iframes)
  readonly frameLabel?: string;      // optional human label (e.g. 'plugin-preview')
  readonly parentViewId?: string;    // opener or parent viewId (dialogs & iframes)
  readonly viewKind: 'window' | 'tab' | 'dialog' | 'iframe';
  readonly origin: string;           // engine-asserted origin (native) or HTTP Origin (WS)
}
```

### Teardown Invariants
On document navigation, reload (`Cmd+R`), iframe detach, tab close, renderer crash (including iOS `WKWebView` process termination), or heartbeat timeout (`Ping`/`Pong` missed):
1. Server marks the `docId` dead, aborts every active `ctx.cancelToken` with `reason = 'disconnect' | 'teardown'`, fails pending reverse calls (`DISCONNECTED`), aborts uncommitted upload streams, and purges subscriptions.
2. Any attached iframe sub-sessions (`parentViewId`) undergo immediate cascading teardown.
3. Replies arriving for an expired `docId` are discarded.

### Contract Version Compatibility (Rolling Deploys)
- `contractVersion` uses `major.minor` (e.g. `"1.2"`).
- **Additive changes** (new optional fields, new methods/signals) bump `minor` — server accepts any client with matching `major`.
- **Breaking changes** bump `major` — server replies to `Hello` with `CallErr`/`GoAway` carrying `VERSION_MISMATCH` (`{ minClientVersion, reloadRecommended: true }`). The frontend surfaces a clean reload prompt instead of looping silently.

---

## 6. Trust Model & Security Boundaries

1. **Native WebView Injection:** The desktop/mobile shell injects the host transport **only into the top-level main frame** and **only for allowlisted app origins** (e.g. `app://main`). Navigating to external URLs or loading subframes never exposes the host transport.
2. **WebSocket Origin Enforcement (Default-Deny Everywhere):** `@mrowr/desktop-common-ipc-ws` and `desktop-common-ipc-ws` enforce **same-origin default-deny** on `Origin` headers in **both** localhost dev and production SaaS. Cross-origin dev setups (e.g., Vite on `:5173` without proxy) must explicitly allowlist `http://localhost:5173`.
3. **Authentication in `Hello`/`Welcome` (Not HTTP 401 Upgrade Rejection):**
   - WebSocket upgrades succeed (after origin check), and authentication executes during `Hello`/`Welcome`.
   - Unauthenticated browsers receive an explicit **anonymous `Principal`** (`{ userId: null, tenantId: null, roles: [] }`) — eliminating opaque browser close code `1006` reconnect loops and allowing `/login` pages and auth RPCs to run cleanly.
   - Mid-session logout, role change, or org removal calls `router.revokeSessions({ userId } | { tenantId } | { sessionId }, reason)`, pushing `Control::SessionUpdate` or `Control::SessionRevoked` immediately over live sockets (and via `ClusterBroker` across SaaS replicas).
4. **Principal-Scoped Targeting:** View-level targets (`Target.active(userId)`, `Target.activePrimary(userId)`, `Target.view(userId, viewId)`, `Target.window(userId, windowId)`, `Target.tab(userId, winId, tabId)`, `Target.frame(userId, frameId)`) are strictly scoped to a single `userId` (`'local'` on desktop), never an entire multi-user organization. Signal emissions (`ctx.emit`) default to `ctx.auth.tenantId` AND deliver only to subscribers authorized by `onSubscribe` (preventing intra-tenant leaks). Inside handlers (`ctx.*`), targets automatically intersect with `ctx.auth`.
5. **Iframe Attenuated Delegation Grants:**
   - Parent pages **never** enforce iframe permissions solely in client JS. Calling `ipc.attachIframe(...)` requests a **server-minted `grantToken`** scoped to `(parentSessionId, allowedOperations, optional targetOrigin)`.
   - Nested iframes can only request a **monotonic subset** (intersection) of their parent's grant.
   - Reserved bridges (`lifecycle.*`, `session.*`, `host.handle.*`) are **denied by default** for attached iframes unless explicitly granted.
   - Never combine `sandbox="allow-scripts allow-same-origin"` for same-origin plugin documents. Plugins MUST run either on a **distinct origin** (`https://plugins.example.com` or `app-plugin-<id>://`) OR in an **opaque sandbox** (`sandbox="allow-scripts"`, `origin: 'null'`, explicit `allowOpaqueOrigin: true`).
6. **Custom Resource Origins (Desktop / Mobile):** Desktop and mobile shells MUST register their bundled UI scheme (e.g. `app://main/`) as a **standard, secure origin** (`window.isSecureContext === true`) with SPA fallback so **HTML5 path routing (`history.pushState`)**, ES modules, `crypto.subtle`, and `IndexedDB` behave identically to `https://` in SaaS — avoiding hash-routing `#fragment` collisions.

---

## 7. Portable Contract IR (Cross-Language Interchange)

Both TypeScript (`defineContract` using the portable Standard Schema / Standard JSON Schema subset) and Rust (`#[ipc::service]` + `define_contract!`) compile to **one identical JSON Contract Descriptor IR (`contract.ir.json`)**:

```json
{
  "irVersion": 1,
  "contractVersion": "1.0",
  "services": {
    "todos": {
      "errors": {
        "LIST_LIMIT_REACHED": { "details": { "type": "object", "fields": { "max": { "type": "int53" } } } }
      },
      "calls": {
        "createList": {
          "optional": false,
          "idempotent": true,
          "input": { "type": "object", "fields": {
            "name": { "type": "string", "trim": true, "minChars": 1, "maxChars": 120 },
            "idempotencyKey": { "type": "string", "optional": true }
          }},
          "output": { "$ref": "#/types/TodoList" }
        }
      },
      "streams": {},
      "signals": {
        "itemAdded": {
          "topic": { "type": "object", "fields": { "listId": { "type": "string" } } },
          "payload": { "$ref": "#/types/ItemEvent" },
          "slowConsumer": "disconnect_slow"
        }
      },
      "clientCalls": {}
    }
  },
  "types": { "..." : "..." }
}
```

### Portable Schema Rules
- Supported IR types: `string` (with `trim`, `minChars` [Unicode scalar values], `maxChars`, `pattern`), `int53` (`min`, `max`, `default`), `int64`, `float64`, `boolean` (`default`), `bytes`, `enum`, `array`, `object` (closed by default), `union` (discriminated), `optional` (absent), `nullable` (`null`).
- Arbitrary JS `.transform()` functions are disallowed in portable contracts so Bun, Rust, Python, and C++ enforce **identical** validation rules.
- `createIpc(appContract, ...)` on the frontend consumes the compiled Contract Descriptor identically whether authored in TypeScript (Bun) or exported from Rust, Python, or C++.
