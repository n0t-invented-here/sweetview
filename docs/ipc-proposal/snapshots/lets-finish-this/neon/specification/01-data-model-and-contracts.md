# 01 — Data Model, Errors, Schemas, and Service Contracts (`@mrowr/ipc`)

Normative TypeScript declarations for all symbols in this document live in [`api.d.ts`](./api.d.ts) (§1–§3 and `current` in §5). This document defines their observable runtime semantics and portability rules.

---

## 1. Identifiers and Naming Grammar

1. **Service names:**
   - MUST be non-empty strings matching `^[A-Za-z][A-Za-z0-9_-]*$` (case-sensitive, MUST NOT contain `.`).
2. **Member names:**
   - MUST be non-empty strings matching `^[A-Za-z][A-Za-z0-9_-]*$` (case-sensitive, MUST NOT contain `.`).
   - MUST NOT be any reserved property name: `"on"`, `"$service"`, `"$members"`, `"then"`, `"toJSON"`, `"constructor"`, `"prototype"`, `"__proto__"`.
3. **Operation identifiers (`operation`):**
   - MUST be formed as `${serviceName}.${memberName}` (always containing **exactly one** `.`).
4. `defineService(name, shape)` MUST synchronously throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })` if `name` or any member key in `shape` violates rules 1–2.

---

## 2. Portable Value Model (`JSON` and `void`)

1. All application values crossing IPC (`call` inputs/outputs, `stream` inputs/items, `signal` topics/payloads, `IpcError.data`) MUST be JSON values as defined by RFC 8259 (strings, booleans, finite numbers, `null`, arrays, plain objects with string keys) or `undefined` where the contract type is `void`.
2. **Boundary isolation:** No object identity, prototype chain, shared mutable reference, function, Symbol, BigInt, or native handle crosses the boundary — even over `memoryTransport` (implementations MUST serialize/clone across `memoryTransport` so mutating a caller's input or handler's returned object after dispatch cannot mutate the peer's copy).
3. **Non-portable inputs:** Implementations MUST reject non-serializable inputs (e.g., `BigInt`, circular object graphs) before dispatch with `IpcError("BAD_INPUT", ..., { outcome: "not-sent" })`. If a backend handler returns a non-serializable result after execution, the failure MUST surface as `IpcError("INTERNAL", ..., { outcome: "unknown" })`.
4. **Distinguishing `void` (`undefined`) from `null`:**
   - **Pipe JSON frames & control JSON bodies:**
     - `undefined` call/stream input MUST be represented by **omitting** `input`; `null` input MUST be represented by `"input": null`.
     - `undefined` signal topic (on `subscribe` frames and `POST <base>/subscribe` bodies) MUST be represented by **omitting** `topic`; `null` topic MUST be represented by `"topic": null`.
     - `undefined` call output or stream/signal item value (on `ok`, `item`, and NDJSON `item` records) MUST be represented by **omitting** `value`; `null` value MUST be represented by `"value": null`.
     - Receivers MUST decode an omitted `input`, `topic`, or `value` property as `undefined`.
   - **HTTP `POST <base>/call/<operation>` and `POST <base>/stream/<operation>` (`05-web.md`):** `undefined` input MUST be sent as a 0-byte empty body; `null` input MUST be sent as the UTF-8 JSON body `null`. Servers MUST decode a 0-byte body as `undefined` without error.
   - **HTTP `POST <base>/call/<operation>` response:** `undefined` output MUST be returned as HTTP `204 No Content` with an empty body; `null` output MUST be returned as HTTP `200 OK` with JSON body `null`. Clients MUST decode `204` as `undefined`.
   - **Pure-GET SSE `GET <base>/events/<operation>`:** `undefined` topic MUST omit the `topic` query parameter; any defined topic (including `null`) MUST be sent as `topic=${encodeURIComponent(JSON.stringify(topic))}`.
5. **64-bit integers and binary data:**
   - Integers outside `[-(2^53 - 1), 2^53 - 1]` MUST be encoded as decimal strings for cross-language safety.
   - Large binary payloads MUST be transferred out-of-band via resource URLs (`@mrowr/ipc.resources`, [`07-resources.md`](./07-resources.md)), never inline in JSON frames.

---

## 3. Canonical Topic Equality

Signal subscriptions match emissions by `(operation, canonicalKey(topic))`. Every backend implementation (TypeScript, Rust, C++, Go, etc.) MUST compute identical topic keys using the following deterministic algorithm:

```text
canonicalKey(value):
  if value is undefined:
    return ""
  if value is null:
    return "null"
  if value is boolean, finite number, or string:
    return JSON.stringify(value)
  if value is Array:
    return "[" + join(map(value, el => el is undefined ? "null" : canonicalKey(el)), ",") + "]"
  if value is Object:
    keys = [k for k in ownEnumerableKeys(value) where value[k] is not undefined]
    sort keys in ascending lexicographical order of UTF-16 code units
    return "{" + join(map(keys, k => JSON.stringify(k) + ":" + canonicalKey(value[k])), ",") + "}"
```

**Required invariants:**
- `{ b: 2, a: 1 }` and `{ a: 1, b: 2 }` MUST produce the identical key `{"a":1,"b":2}`.
- `{ a: 1, b: undefined }` and `{ a: 1 }` MUST produce the identical key `{"a":1}`.
- Array element order and `null` elements MUST be preserved (`[1, null, 2]` ≠ `[2, null, 1]`).
- `undefined` (`""`) MUST NOT collide with `null` (`"null"`), empty string (`"\"\""`), or empty object (`"{}"`).

---

## 4. Error Model (`IpcError`, `WireError`, `ErrorOutcome`)

Exact TypeScript declarations: [`api.d.ts`](./api.d.ts) §1.

### 4.1 Outcome Semantics

| `outcome` | Required Evidence | Examples | Safe to Auto-Retry? |
|---|---|---|---|
| `"not-sent"` | Operation never left the client | `CONFIG_ERROR`, local `UNSUPPORTED`, client `BAD_INPUT`, pre-aborted `CANCELLED`, `OFFLINE` while reconnecting, closed client | Yes (once conditions clear) |
| `"rejected"` | Backend established the requested effect did not occur | Server input/topic `BAD_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, server `UNSUPPORTED`, `VERSION`, explicit pre-write refusal | No side effect occurred |
| `"unknown"` | Operation was dispatched and completion/effect is indeterminate | `DISCONNECTED` mid-flight, `TIMEOUT` after dispatch, mid-flight `CANCELLED`, unhandled `INTERNAL`, client output/item/payload `BAD_INPUT` | **No — reconcile state first** |

### 4.2 Construction, Revival, and Preservation Rules

1. **Constructor defaults:** `new IpcError(code, message?, options?)` defaults `message` to `code` and `outcome` to `"rejected"` (explicit intentional business refusals in handlers; unhandled non-`IpcError` throws always map to `INTERNAL` with `outcome: "unknown"`). Authors choosing `"rejected"` assert that the requested side effect did not occur.
2. **`toJSON()` and normative wire format:** Every conformant backend MUST include a valid `outcome` (`"rejected"` or `"unknown"`) on every `WireError` transmitted over any transport (`toJSON()` returns `{ code, message, outcome }` and includes `data` ONLY when `data !== undefined`).
3. **Cross-realm `isIpcError(error, code?)`:** MUST identify `IpcError` across JS realms (iframes, workers, dual module instances) using an internal brand property or global symbol (e.g., `Symbol.for("sweetipc.error")` or a non-enumerable brand), NOT solely `instanceof`. When `code` is provided, returns `true` iff the brand matches AND `error.code === code`.
4. **Custom application error codes:** Backend handlers MAY throw `new IpcError("<CUSTOM_CODE>", message, { outcome, data })`. Implementations MUST preserve `code`, `message`, `outcome`, and JSON-serializable `data` verbatim across every transport.
5. **Defensive wire error revival (and HTTP precedence):**
   - A **recognizable structured IPC error** is a plain object carrying a non-empty string `code` and a string `message` (with optional `outcome` and `data`).
   - When a client revives any recognizable structured IPC error from an already-dispatched remote request (over Pipe, WebSocket, SSE, or HTTP):
     - Preserve `code`, `message`, and optional `data` verbatim.
     - If `outcome` is `"rejected"` or `"unknown"`, preserve it verbatim.
     - If `outcome` is **missing, invalid (any value other than `"rejected"` or `"unknown"`), or `"not-sent"`** (since an already-dispatched remote request can never be `"not-sent"`), the client MUST normalize `outcome` to **`"unknown"`**.
   - Over HTTP, structured IPC error revival ALWAYS takes precedence over HTTP status-based proxy error mapping ([`05-web.md`](./05-web.md) §5.2): for example, HTTP `409` with `{"error":{"code":"CONFLICT","message":"Stale revision"}}` MUST revive as `IpcError("CONFLICT", "Stale revision", { outcome: "unknown" })`, NEVER falling through to a generic HTTP `4xx` mapping.
6. **Unhandled backend exceptions:** Any non-`IpcError` exception thrown by a backend handler MUST be converted to `IpcError("INTERNAL", message, { outcome: "unknown" })`. Never infer retry safety solely from a code or HTTP status — always inspect `outcome`.

### 4.3 Standard Error Codes

| Code | HTTP Status | Default `outcome` | Normative Meaning |
|---|:---:|---|---|
| `CONFIG_ERROR` | — | `"not-sent"` | Invalid service definition, duplicate service, invalid transport/ownership plan (explicit or discovered), conflicting explicit `clientId`, duplicate sibling frame name, invalid `createResources` options, or second iterator on a single-use stream. |
| `VERSION` | `400` | `"rejected"` | Incompatible peer protocol version (`version !== 1`). |
| `UNSUPPORTED` | `404` | `"not-sent"` (client) / `"rejected"` (server) | Operation, member kind, or facility is unavailable. |
| `BAD_INPUT` | `400` | `"not-sent"` (client input/topic/deadline) / `"rejected"` (server) / `"unknown"` (client output/item/payload) | Schema validation failure, invalid `timeoutMs`, non-portable input, or malformed JSON body / `?topic=`. |
| `UNAUTHENTICATED` | `401` | `"rejected"` | Missing or invalid credentials rejected by `context()`. |
| `FORBIDDEN` | `403` | `"rejected"` | Origin blocked, iframe `only` allowlist blocked, or application authorization denied. |
| `NOT_FOUND` | `404` | `"rejected"` | Requested application resource does not exist. |
| `CONFLICT` | `409` | `"rejected"` | Optimistic-concurrency revision mismatch or conflicting state precondition. |
| `CANCELLED` | — | `"not-sent"` (pre-send) / `"unknown"` (in-flight) | Explicit cancellation via `AbortSignal`, early unsubscribe before `sub.ready`, `ipc.close()`, or declined close guard (`CANCELLED`/`rejected`). |
| `TIMEOUT` | `408` / `504` | `"unknown"` | Operation deadline (`timeoutMs`) expired or upstream gateway timed out. |
| `OFFLINE` | — | `"not-sent"` | `call` or `stream` attempted while its owning transport is `"reconnecting"` (never dispatched). |
| `DISCONNECTED` | `410` / `502` / `503` | `"not-sent"` (closed) / `"unknown"` (dropped) | Transport/resources closed, connection dropped mid-operation, stale SSE `x-ipc-connection-id`, empty discovery result, or stream ended at EOF without explicit `end`. |
| `INTERNAL` | `500` | `"unknown"` | Unhandled backend exception, response serialization failure, malformed `200 OK` JSON, or synchronous exception thrown by a signal listener. |

---

## 5. Optional Runtime Schema Validation

Exact schema interfaces (`StandardSchemaV1`, `ParseSchema`, `Schema`): [`api.d.ts`](./api.d.ts) §2.

1. **Optional by default:** Type-only declarations (`call<Input, Output>()`, `signal<Topic, Payload>()`, `stream<Input, Item>()`) require zero runtime schemas and zero validation overhead.
2. **Detection and execution:**
   - If `"~standard" in schema && schema["~standard"]?.version === 1`: invoke `await schema["~standard"].validate(value)`. If `"issues" in result && result.issues`, fail with `IpcError("BAD_INPUT", ..., { outcome, data: result.issues })`. Otherwise use `result.value`.
   - Else if `typeof schema.parse === "function"`: invoke `schema.parse(value)`. If it throws an `IpcError`, preserve it; otherwise wrap as `IpcError("BAD_INPUT", ..., { outcome })`.
3. **Coerced/transformed values:** The validated value returned by the schema MUST replace the raw value passed onward. Applications SHOULD use schemas whose validated output remains JSON-portable across the wire.
4. **Order preservation across asynchronous validation:** When `StandardSchemaV1.validate` returns a Promise for `stream` items or `signal` payloads, implementations MUST serialize validation and delivery per stream/subscription so item `N + 1` NEVER overtakes item `N`, and a terminal `end` NEVER resolves before prior items finish validating and delivering.
5. **Cancellation during async validation:** If an `AbortSignal`, `timeoutMs`, or `sub()` fires while async input or topic validation is pending, the operation MUST settle promptly with `CANCELLED`/`TIMEOUT` (`outcome: "not-sent"`) and MUST NOT dispatch once validation resolves.
6. **Validation boundaries and required failure outcomes:**

| Boundary | Where It Runs | Failure `code` | Failure `outcome` | Required Behavior |
|---|---|---|---:|---|
| `call` input | Typed client (before dispatch) | `BAD_INPUT` | `"not-sent"` | Rejects call Promise; zero wire I/O. |
| `call` input | Backend (before handler, incl. by-name) | `BAD_INPUT` | `"rejected"` | Returns `error` frame / `400`; handler MUST NOT run. |
| `call` output | Typed client (before resolving) | `BAD_INPUT` | `"unknown"` | Rejects call Promise; invalid value never reaches caller. |
| `stream` input | Typed client (on first iteration, before dispatch) | `BAD_INPUT` | `"not-sent"` | Rejects `next()`; zero wire I/O. |
| `stream` input | Backend (before generator, incl. by-name) | `BAD_INPUT` | `"rejected"` | Returns `error` frame / `400`; generator MUST NOT start. |
| `stream` item | Typed client (per item, FIFO-ordered) | `BAD_INPUT` | `"unknown"` | Cancels upstream stream and rejects `next()`; invalid item never reaches caller. |
| `signal` topic | Typed client (before dispatch) | `BAD_INPUT` | `"not-sent"` | Rejects `sub.ready` and resolves `sub.closed` with `BAD_INPUT`; zero wire I/O. |
| `signal` topic | Backend (before `onSubscribe`, incl. by-name) | `BAD_INPUT` | `"rejected"` | Sends `error` frame (NEVER `ok`); `onSubscribe` MUST NOT run. |
| `signal` payload | Typed client (per event, FIFO-ordered) | `BAD_INPUT` | `"unknown"` | Terminates that subscription (cancels upstream, resolves `sub.closed` with `BAD_INPUT`/`unknown`, calls `onError` once); invalid payload never reaches listener. |

---

## 6. Service Contract Descriptors

Exact TypeScript declarations (`defineService`, `call`, `signal`, `stream`, `ServiceDefinition`, `ServiceReference`, `BoundMember`, `TargetReference`): [`api.d.ts`](./api.d.ts) §3.

1. **Decentralized & side-effect free:** Importing or calling `defineService`, `call`, `signal`, and `stream` from `@mrowr/ipc` MUST NOT open connections, mutate global registries, or import host/web/browser/server runtimes.
2. **Member identity:** For every key `k` in `shape`, `Service[k]` and `Service.$members[k]` MUST reference the same `BoundMember` with `$member: true`, `service: name`, `member: k`, `operation: `${name}.${k}``, and `kind: spec.kind`.
3. **Shapes:**
   - `call` / `stream`: one input object with named properties (or `void` for no input), one output / item type.
   - `signal()` or `signal<void>()`: zero-topic occurrence signal carrying no payload.
   - `signal<Payload>()` or `signal(payloadSchema)`: zero-topic signal carrying `Payload`.
   - `signal<Topic, Payload>()` or `signal(topicSchema, payloadSchema)`: topic-keyed signal.

---

## 7. Snapshot-First Signal Helper (`current`)

Exact TypeScript declaration: [`api.d.ts`](./api.d.ts) §5.

When provided, `current({ listen, read, sink, signal })` MUST uphold all of the following guarantees:

1. MUST call `listen(dirty)` **synchronously before** starting the first `read()` so concurrent changes during the initial read cannot be missed.
2. MUST trigger an immediate initial `read()`.
3. MUST serialize `read()` executions (at most one `read()` in flight at a time) and coalesce overlapping `dirty()` notifications while a `read()` is running into a single subsequent `read()`.
4. MUST publish ONLY values whose finite `revision` is **strictly greater** than the highest `revision` published during this registration attempt (a fresh registration after reconnect starts a fresh `current()` call and MAY repeat the last revision the client previously saw).
5. If `read()` rejects while not disposed and `!signal.aborted`, MUST invoke `sink.fail(error)`.
6. Calling the returned disposer (or aborting `signal`) MUST invoke the `listen` cleanup function **exactly once**, suppress any pending `read()` result, and prevent future reads or `sink.next`/`sink.fail` calls.
