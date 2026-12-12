# 01 — Data Model, Errors, Schemas, and Service Contracts

This document specifies the naming grammar, JSON serialization conventions, canonical topic equality, error model, optional runtime schema validation, and the TypeScript contract-definition API.

---

## 1. Identifiers and Naming Grammar

1. **Service names:**
   - MUST be non-empty strings matching `^[A-Za-z][A-Za-z0-9_-]*$`.
   - MUST NOT contain `.` (U+002E).
2. **Member names:**
   - MUST be non-empty strings matching `^[A-Za-z][A-Za-z0-9_-]*$`.
   - MUST NOT contain `.` (U+002E).
   - MUST NOT be any of the reserved proxy/JS identifiers: `"on"`, `"$service"`, `"$members"`, `"then"`, `"toJSON"`, `"constructor"`, `"prototype"`, `"__proto__"`.
3. **Operation identifiers (`op`):**
   - MUST be formed as `${serviceName}.${memberName}`.
   - Because neither `serviceName` nor `memberName` contains `.`, every valid `op` contains **exactly one** `.`.
4. `defineService(name, shape)` MUST throw synchronously if `name` or any key of `shape` violates rules 1–2.

---

## 2. Wire Value Model (`JSON` and `void`)

1. All application values crossing IPC (`call` inputs/outputs, `stream` inputs/items, `signal` topics/payloads, `IpcError.data`) MUST be JSON values as defined by RFC 8259 (objects, arrays, strings, finite numbers, booleans, `null`) or `undefined` where the contract type is `void`.
2. **Distinguishing `void` (`undefined`) from `null`:**
   - `undefined` and `null` are distinct values on the wire:
     - **Pipe JSON frames:** `undefined` MUST be represented by **omitting** the `i` or `v` property; `null` MUST be represented by `"i": null` or `"v": null`. Receivers MUST decode an omitted `i` or `v` property as `undefined`.
     - **HTTP `POST /call/<op>` and `POST /stream/<op>`:** `undefined` input MUST be sent as an empty (0-byte) request body; `null` input MUST be sent as the UTF-8 JSON body `null`. Servers MUST decode an empty request body as `undefined` without throwing a JSON parse error.
     - **HTTP `POST /call/<op>` response:** `undefined` output MUST be returned as HTTP `204 No Content` with an empty body; `null` output MUST be returned as HTTP `200 OK` with JSON body `null`. Clients MUST decode `204` as `undefined`.
     - **Pure-GET SSE `GET /events/<op>`:** `undefined` topic MUST omit the `topic` query parameter; any defined topic (including `null`) MUST be sent as `topic=${encodeURIComponent(JSON.stringify(topic))}`.
3. **Non-JSON numeric values and large integers:**
   - `NaN`, `Infinity`, and `-Infinity` are NOT valid JSON numbers (standard `JSON.stringify` converts them to `null`).
   - 64-bit integers outside `[-(2^53 - 1), 2^53 - 1]` MUST be encoded as decimal strings for cross-language safety.
4. **Large binary payloads:**
   - Applications MUST NOT transmit large binary blobs inline in JSON frames; use `fileUrl` (see [`03-wire-protocol-and-transports.md`](./03-wire-protocol-and-transports.md) §5.6 and [`04-backend-api.md`](./04-backend-api.md) §6).

---

## 3. Canonical Topic Equality

Signal subscriptions match emitted events by `(op, canonicalTopicKey(topic))`. Every backend implementation (TypeScript, Rust, C++, Go, etc.) MUST compute identical topic keys for semantically equal JSON topics using the following deterministic algorithm:

```text
canonicalKey(value):
  if value is undefined:
    return ""
  if value is null:
    return "null"
  if value is boolean, finite number, or string:
    return JSON.stringify(value)
  if value is Array:
    return "[" + join(map(value, element => element is undefined ? "null" : canonicalKey(element)), ",") + "]"
  if value is Object:
    keys = [k for k in ownEnumerableKeys(value) where value[k] is not undefined]
    sort keys in ascending lexicographical order of UTF-16 code units (standard JS Array.prototype.sort)
    return "{" + join(map(keys, k => JSON.stringify(k) + ":" + canonicalKey(value[k])), ",") + "}"
```

**Required properties:**
- `{ b: 2, a: 1 }` and `{ a: 1, b: 2 }` MUST produce the same key (`{"a":1,"b":2}`).
- `{ a: 1, b: undefined }` and `{ a: 1 }` MUST produce the same key (`{"a":1}`), matching `JSON.stringify` omission semantics.
- `undefined` (zero-topic signal) produces `""` and MUST NOT collide with `null` (`"null"`), `""` (`"\"\""`), or `{}` (`"{}"`).

---

## 4. Error Model

### 4.1 Types

```ts
export type ErrorOutcome = "not-sent" | "rejected" | "unknown";

export interface WireError {
  code: string;
  message: string;
  outcome?: ErrorOutcome;
  data?: unknown;
}

export class IpcError extends Error {
  readonly __ipcError: true;
  readonly code: string;
  readonly outcome: ErrorOutcome;
  readonly data?: unknown;

  constructor(
    code: string,
    message?: string,
    opts?: { outcome?: ErrorOutcome; data?: unknown },
  );

  toJSON(): WireError;
}

export function isIpcError(err: unknown, code?: string): err is IpcError;
```

### 4.2 Semantics

1. **`outcome` defaults and meanings:**
   - `"not-sent"` — The operation failed before leaving the client (e.g., configuration conflict, unsupported op, client-side schema failure, pre-aborted `AbortSignal`, transport `"reconnecting"` or `"closed"`). Guaranteed zero backend side effects; safe to retry once conditions change.
   - `"rejected"` — The backend explicitly refused the operation without committing a side effect (e.g., server-side `BAD_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `UNSUPPORTED`, `VERSION`, or an application-thrown `IpcError` with `outcome: "rejected"`).
   - `"unknown"` — The operation was dispatched (or its server handler threw an unhandled non-`IpcError` exception), and completion was lost or indeterminate (`DISCONNECTED`, `TIMEOUT`, in-flight `CANCELLED`, `INTERNAL`, client-side output schema failure). Side effects MAY have occurred; callers MUST reconcile state before retrying non-idempotent mutations.
2. When `new IpcError(code, message, opts)` is called without `opts?.outcome`, `outcome` MUST default to `"rejected"`.
3. When `message` is omitted, `message` MUST default to `code`.
4. `toJSON()` MUST emit `{ code, message, outcome }` and include `data` ONLY when `data !== undefined`.
5. **`isIpcError(err, code?)`:**
   - MUST identify `IpcError` instances across realms (e.g., iframes, workers, or duplicate module instances) by checking `err !== null && typeof err === "object" && (err as { __ipcError?: unknown }).__ipcError === true`, NOT solely `instanceof IpcError`.
   - When `code` is provided, MUST return `true` iff the brand matches AND `err.code === code`.
6. **Custom application error codes:**
   - Backend handlers MAY throw `new IpcError("<CUSTOM_CODE>", message, { outcome, data })` with any non-empty string `code`.
   - Implementations MUST preserve `code`, `message`, `outcome`, and JSON-serializable `data` verbatim across every transport (Pipe, WebSocket, HTTP, SSE, Iframe Relay).
7. **Unhandled backend exceptions:**
   - Any non-`IpcError` exception thrown by a backend handler MUST be converted to an `IpcError` with `code: "INTERNAL"` and `outcome: "unknown"`.

### 4.3 Standard Error Codes

| Code | HTTP Status | Default `outcome` | Normative Meaning |
|---|:---:|---|---|
| `CONFIG_ERROR` | — | `"not-sent"` | Invalid client transport configuration (duplicate explicit owner, capability mismatch, ambiguous fallback) thrown synchronously by `createIpc`. |
| `VERSION` | `400` | `"rejected"` | Protocol version mismatch during `hello` or `GET /ipc` discovery. |
| `UNSUPPORTED` | `404` | `"not-sent"` (client) / `"rejected"` (server) | Operation not served by active transports or not mounted on the backend. |
| `BAD_INPUT` | `400` | `"not-sent"` (client input/topic) / `"rejected"` (server) / `"unknown"` (client output/item/payload) | Schema validation failure or malformed JSON topic parameter. |
| `UNAUTHENTICATED` | `401` | `"rejected"` | Backend `context()` rejected missing or invalid credentials. |
| `FORBIDDEN` | `403` | `"rejected"` | Origin blocked, iframe `only` allowlist blocked, or application authorization denied. |
| `NOT_FOUND` | `404` | `"rejected"` | Requested application resource does not exist. |
| `CONFLICT` | `409` | `"rejected"` | Optimistic-concurrency revision mismatch or conflicting state transition. |
| `CANCELLED` | — | `"not-sent"` (pre-send) / `"unknown"` (in-flight) | Caller's `AbortSignal` aborted, or subscription unsubscribed / aborted / closed before `sub.ready` confirmed. |
| `TIMEOUT` | `408` / `504` | `"unknown"` | Operation exceeded client `timeoutMs` or upstream proxy timed out. |
| `OFFLINE` | — | `"not-sent"` | `call` or `stream` attempted while its owning transport is in `"reconnecting"` state. |
| `DISCONNECTED` | `410` / `502` / `503` | `"not-sent"` (transport closed) / `"unknown"` (dropped in-flight) | Transport closed or disconnected before operation completed. |
| `INTERNAL` | `500` | `"unknown"` | Unhandled backend exception or malformed `200 OK` JSON response. |

---

## 5. Optional Runtime Schemas

Runtime schemas are **optional** per member. When omitted, values pass through with zero runtime validation overhead.

### 5.1 Supported Schema Interfaces

```ts
export interface StandardSchemaV1<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: Output }
      | { readonly issues: ReadonlyArray<{ readonly message: string }> }
      | Promise<
          | { readonly value: Output }
          | { readonly issues: ReadonlyArray<{ readonly message: string }> }
        >;
  };
}

export interface ParseSchema<Output = unknown> {
  parse(value: unknown): Output;
}

export type Schema<T = unknown> = StandardSchemaV1<T> | ParseSchema<T>;
```

### 5.2 Validation Rules

1. **Detection order:** If a schema object has `"~standard" in schema && schema["~standard"]?.version === 1`, the implementation MUST invoke `await schema["~standard"].validate(value)`. Otherwise, if `typeof schema.parse === "function"`, it MUST invoke `schema.parse(value)`.
2. **Failure mapping:**
   - For `StandardSchemaV1`: if the returned object has a truthy `issues` array, throw `new IpcError("BAD_INPUT", ..., { outcome, data: res.issues })`.
   - For `ParseSchema`: if `parse()` throws an `IpcError`, rethrow it as-is; otherwise wrap it in `new IpcError("BAD_INPUT", ..., { outcome })`.
3. **Coerced/transformed values:** The validated output value returned by the schema MUST replace the raw input/topic/output/item/payload value passed onward.
4. **Validation boundaries and outcomes:**

| Boundary | Where it runs | Failure `code` | Failure `outcome` | Behavior on failure |
|---|---|---|---:|---|
| `call` input | Client (before dispatch) | `BAD_INPUT` | `"not-sent"` | Rejects call Promise; MUST NOT send over wire. |
| `call` input | Backend (before handler) | `BAD_INPUT` | `"rejected"` | Returns `err` / HTTP `400`; handler MUST NOT execute. |
| `call` output | Client (after reply) | `BAD_INPUT` | `"unknown"` | Rejects call Promise. |
| `stream` input | Client (before dispatch) | `BAD_INPUT` | `"not-sent"` | Fails `AsyncIterable` on first `next()`; MUST NOT send over wire. |
| `stream` input | Backend (before handler) | `BAD_INPUT` | `"rejected"` | Returns `err` / HTTP `400`; generator MUST NOT start. |
| `stream` item | Client (per item) | `BAD_INPUT` | `"unknown"` | Cancels upstream stream and rejects `next()` with `BAD_INPUT`. |
| `signal` topic | Client (before dispatch) | `BAD_INPUT` | `"not-sent"` | Rejects `sub.ready` and resolves `sub.closed` with `BAD_INPUT`; MUST NOT send over wire. |
| `signal` topic | Backend (before `onSubscribe` & registration) | `BAD_INPUT` | `"rejected"` | Sends `err` (MUST NOT send `ok`); `onSubscribe` MUST NOT run. |
| `signal` payload | Client (per delivered event) | `BAD_INPUT` | `"unknown"` | Drops the invalid event and invokes `opts.onError(err)` if provided; subscription remains active. |

---

## 6. Service Contract Definition API

### 6.1 TypeScript Declarations

```ts
export type MemberKind = "call" | "signal" | "stream";

export interface CallSpec<In = void, Out = void> {
  readonly kind: "call";
  readonly input?: Schema<In>;
  readonly output?: Schema<Out>;
  readonly _in?: In;
  readonly _out?: Out;
}

export interface SignalSpec<Topic = void, Payload = unknown> {
  readonly kind: "signal";
  readonly topic?: Schema<Topic>;
  readonly payload?: Schema<Payload>;
  readonly _topic?: Topic;
  readonly _payload?: Payload;
}

export interface StreamSpec<In = void, Item = unknown> {
  readonly kind: "stream";
  readonly input?: Schema<In>;
  readonly item?: Schema<Item>;
  readonly _in?: In;
  readonly _item?: Item;
}

export type AnyMemberSpec =
  | CallSpec<any, any>
  | SignalSpec<any, any>
  | StreamSpec<any, any>;

export type ServiceShape = Record<string, AnyMemberSpec>;

export type BoundMember<S extends AnyMemberSpec = AnyMemberSpec> = S & {
  readonly $member: true;
  readonly service: string;
  readonly member: string;
  readonly op: string;
};

export type ServiceDef<
  Name extends string = string,
  Shape extends ServiceShape = ServiceShape,
> = {
  readonly $service: Name;
  readonly $members: { readonly [K in keyof Shape & string]: BoundMember<Shape[K]> };
  readonly _shape?: Shape;
} & { readonly [K in keyof Shape & string]: BoundMember<Shape[K]> };

export type TargetRef = ServiceDef<any, any> | BoundMember<any>;
```

### 6.2 Factory Signatures

```ts
export function call<In = void, Out = void>(): CallSpec<In, Out>;
export function call<In, Out>(input: Schema<In>, output: Schema<Out>): CallSpec<In, Out>;
export function call<In, Out = unknown>(input: Schema<In>): CallSpec<In, Out>;

// 1 type argument => zero-topic signal (Topic = void, Payload = A)
// 2 type arguments => topic-keyed signal (Topic = A, Payload = B)
export function signal<A, B = never>(): [B] extends [never]
  ? SignalSpec<void, A>
  : SignalSpec<A, B>;
export function signal<Payload>(payload: Schema<Payload>): SignalSpec<void, Payload>;
export function signal<Topic, Payload>(
  topic: Schema<Topic>,
  payload: Schema<Payload>,
): SignalSpec<Topic, Payload>;

export function stream<In = void, Item = unknown>(): StreamSpec<In, Item>;
export function stream<In, Item>(input: Schema<In>, item?: Schema<Item>): StreamSpec<In, Item>;

export function defineService<Name extends string, Shape extends ServiceShape>(
  name: Name,
  shape: Shape,
): ServiceDef<Name, Shape>;
```

### 6.3 Behavioral Guarantees

1. **Decentralized contracts:** Services MUST be independently definable across files and packages. There is NO global registry or monolithic `AppContract`.
2. **Bound member references:** For every key `k` in `shape`, `Service[k]` and `Service.$members[k]` MUST reference the same `BoundMember` object with `{ ...spec, $member: true, service: name, member: k, op: `${name}.${k}` }`.
3. **Pure data descriptors:** `defineService`, `call`, `signal`, and `stream` MUST have zero runtime side effects and zero environment-specific dependencies (safe to import in browsers, WebViews, Bun, Node, Deno, and workers).
4. **Signal argument arity distinction:**
   - `signal<Payload>()` and `signal(payloadSchema)` declare a **zero-topic** signal (`Topic = void`).
   - `signal<Topic, Payload>()` and `signal(topicSchema, payloadSchema)` declare a **topic-keyed** signal.
   - `signal<void>()` declares a zero-topic, void-payload notification signal.

---

## 7. Snapshot-First Signal Helper (`current`)

Implementations SHOULD provide the `current()` helper for race-free snapshot-first signals backed by monotonic revision numbers:

```ts
export interface SignalSink<T> {
  next(value: T): void;
  end(): void;
  fail(error: unknown): void;
}

export function current<T extends { rev: number }>(opts: {
  listen: (dirty: () => void) => () => void;
  read: () => Promise<T>;
  out: SignalSink<T>;
  signal: AbortSignal;
}): () => void;
```

**Required behavior:**
1. MUST invoke `opts.listen(dirty)` **synchronously before** the first `opts.read()` so mutations occurring while the initial read is in flight cannot be missed.
2. MUST trigger an immediate initial read upon setup.
3. MUST coalesce concurrent `dirty()` notifications while a `read()` is already in flight into at most one subsequent `read()` after the in-flight read completes (never runs overlapping `read()` calls and never buffers intermediate states).
4. MUST drop any read result whose `val.rev <= latestSentRev` so clients never receive stale or duplicate revisions.
5. If `opts.read()` rejects while not stopped and `!opts.signal.aborted`, MUST forward the error to `opts.out.fail(err)`.
6. The returned disposer MUST stop further emissions/reads and invoke the unsubscribe function returned by `opts.listen`.
