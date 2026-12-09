# Contracts, Portable Schema Rules & Rust → TS Export

Independent, composable per-service contracts work **zero-codegen** in Bun/TS monorepos (frontend and backend import the exact same `.ts` file) and via **single-command deterministic export** in Rust workspaces.

---

## 1. Named Export Graph & Internal Structural Conformance Normalizer

Rust's `IpcType` / `ServiceSpec` maintains a **named export graph** (retaining named DTO identifiers, `#[ipc::newtype]` brand names like `ResourceHandle`, and topological declaration order) for generating clean TypeScript via `export-ts` AND validating contract invariants (including rejecting `json` inside signal topics directly on the resolved acyclic graph!). For internal cross-language conformance checks in **M5** (Rust track), **`deriveServiceDesc(service)`** (an internal conformance helper built with M5 — NOT an author-facing compatibility API, and **not part of any M0–M4 deliverable or vector**) derives a canonical structural `ServiceDesc` IR from ANY TS service contract (both hand-authored TS contracts AND M5's generated `export-ts` `.ts` output!) by inlining named refs, stripping brands/names, sorting `fields` by `name`, and normalizing ALL integer type bounds into one canonical form. **Recursive DTOs are unsupported** (`SchemaNode` is a finite acyclic DAG; cycles are detected via an **on-stack ancestor set** in both TS and Rust, allowing shared DTOs like `TodoItem` reused across union variants while rejecting true recursion with `ContractError` / diagnostic error).

```ts
export type SchemaNode =
  | { kind: 'unit' }
  | { kind: 'bool' }
  | { kind: 'string'; trim?: boolean; minChars?: number; maxChars?: number }
  | { kind: 'enum'; values: string[] }              // string unit enums (e.g. 'dialog' | 'window' | 'tab')
  | { kind: 'int53'; min: number; max: number }     // normalized defaults: [-9007199254740991, 9007199254740991]
  | { kind: 'int64'; min: string; max: string }     // canonical decimal string bounds (default: [i64::MIN, i64::MAX])
  | { kind: 'f64' }
  | { kind: 'json' }                                // opaque finite JSON value (forbidden in signal.topic!)
  | { kind: 'bytes' }                               // v0.1: allowed strictly on stream `chunk` schemas
  | { kind: 'nullable'; inner: SchemaNode }         // explicit JSON null allowed
  | { kind: 'array'; item: SchemaNode }
  | { kind: 'record'; value: SchemaNode }           // z.record(z.string(), T): string keys (no `__proto__`), values T
  | { kind: 'object'; fields: FieldDesc[] }         // fields sorted by name in structural IR
  | { kind: 'taggedUnion'; tag: string; variants: VariantDesc[] };

export interface FieldDesc {
  name: string;         // camelCase wire key
  schema: SchemaNode;
  optional: boolean;    // key may be absent (explicit null rejected unless schema.kind === 'nullable' | 'json')
  defaultValue?: string | number | boolean | null; // int64 defaults normalized to canonical decimal string
}

export interface VariantDesc {
  tagValue: string;     // camelCase wire discriminator value (from z.literal inside discriminatedUnion / Rust enum variant)
  fields: FieldDesc[];  // payload fields (excluding `tag`)
}

export interface ServiceDesc {
  name: string;
  version: number;      // 1..=u32::MAX (positive 32-bit unsigned integer in both TS & Rust)
  errors: Record<string, SchemaNode>; // SCREAMING_SNAKE_CASE domain codes (cannot collide with standard RpcError codes) -> object details; a zero-field object (`z.object({})`) is a unit error, which never carries `details` on the wire (wire §2)
  calls: Record<string, { input: SchemaNode; output: SchemaNode; optionalCapability?: boolean }>;
  streams: Record<string, {
    direction: 'server-to-client' | 'client-to-server';
    input: SchemaNode;
    chunk: { kind: 'bytes' };
    output?: SchemaNode;              // required for c2s, omitted for s2c
    maxBytes?: number;
    optionalCapability?: boolean;
  }>;
  signals: Record<string, { topic: SchemaNode; payload: SchemaNode; optionalCapability?: boolean }>; // topic MUST NOT contain `json`!
  clientCalls: Record<string, {
    mode: 'single' | 'stack' | 'all'; // mode='stack' REQUIRES output schema `{ handled: boolean }` (validated at define/macro time!)
    input: SchemaNode;
    output: SchemaNode;               // per-handler output (wire reply for mode='all' is non-empty Output[], validated length >= 1!)
    optionalCapability?: boolean;
  }>;
}
```

### Shared Core `ResourceHandle` & Canonical `hostService` Contract (`name: 'host', version: 1`)
Both `@mrowr/desktop-common-ipc` and `desktop-common-ipc` (`#[ipc::newtype] pub struct ResourceHandle(pub String)`) export the shared **`ResourceHandle`** newtype, reused by both `hostService` and `filesService`. In TS it is a merged type and value, declared without circularity and without naming Zod's brand type directly (Zod 4 keeps it under `z.core.$brand`):
```ts
const _ResourceHandle = z.string().brand<'ResourceHandle'>();
export type ResourceHandle = z.output<typeof _ResourceHandle>;
export const ResourceHandle: z.ZodType<ResourceHandle, ResourceHandle> =
  _ResourceHandle as unknown as z.ZodType<ResourceHandle, ResourceHandle>;
```
At runtime the schema is the plain branded string, and the declared type makes `z.input` carry the brand too, so `files.readText({ handle: 'raw-string' })` fails to type-check.

`hostService` / `desktop_common_ipc::host::HostService` implements the descriptor below. All members are `optionalCapability: true` and appear in `welcome.services.host.members` only when the mounted host service enables them. In TS, optional `clientCalls` are enabled via `HostServiceDeps.supportedClientCalls`. The server only ever talks to top-level views, and the parent-side iframe proxy never exposes `clientCalls` to iframe children:

| Member | Kind | Optional? | Input / Topic | Output / Payload |
| :--- | :--- | :---: | :--- | :--- |
| `openView` | `call` | Yes | `{ route: string, target: 'dialog' \| 'window' \| 'tab', width?: int53 (200..=16384), height?: int53 (200..=16384), title?: string (≤ 256 chars) }` *(`route` must be a same-origin path such as `/quick-add`; absolute and `//host` URLs → `INVALID_INPUT`. `width`/`height` are CSS pixels; a shell without a native tab bar opens `'tab'` as a window)* | `{ viewId: string }` |
| `closeView` | `call` | Yes | `{ result?: JsonValue }` | `unit` |
| `awaitViewClosed` | `call` | Yes | `{ viewId: string }` | `{ closedBy: 'app' \| 'dismissed' \| 'crashed', result?: JsonValue }` *(dialogs only; `NOT_FOUND` for unknown, non-dialog, or foreign `viewId`)* |
| `filesDropped` | `signal` | Yes | `{}` (`EmptyTopic`) | `{ handles: ResourceHandle[], position: { x: f64, y: f64 } }` *(the drop point in the target view's CSS pixels, relative to its viewport, e.g. for `document.elementFromPoint`)* |
| `saveRequested` | `clientCall` (`stack`) | Yes | `unit` *(omitted `i` on wire)* | `{ handled: boolean }` |
| `beforeClose` | `clientCall` (`all`) | Yes | `unit` *(omitted `i` on wire)* | `{ allow: boolean, reason?: string }` *(wire aggregate: non-empty `BeforeCloseRes[]`, `length >= 1` — zero handlers reply `NO_HANDLER`)* |
| `backRequested` | `clientCall` (`stack`) | Yes | `unit` *(omitted `i` on wire)* | `{ handled: boolean }` |

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 covers `z.object` (and `z.strictObject`), `z.array`, `z.record(z.string(), T)`, `z.string`, `z.boolean`, `z.number`, `z.enum`, `z.discriminatedUnion` (with `z.literal(string)` tag fields), `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()` *(note: Zod 4 erases `.brand<T>()` at runtime with no wrapper node)*. `@mrowr/desktop-common-ipc` ships **ESM-only** with `zod` as a `peerDependency` pinned to **`^4.6`** (which provides `z.codec` and the top-level `z.decode` / `z.encode` / `z.safeDecode` / `z.safeEncode`) and `react` (`^19`) as an **optional `peerDependency`**. The schema-metadata `WeakMap` below lives in one shared internal module, so it never duplicates under bundlers (runtime §1). The walker reads schema definitions through `zod/v4/core` (`schema._zod.def`); an M0 vector pins that shape for the supported range, and CI runs the `codec/ts-contracts` vectors in a second lane against the **latest** published `zod` 4.x, so a `_zod.def` change surfaces before users upgrade into it.

v0.1 streams carry **raw bytes only** (`chunk: t.bytes()`), so the wire keeps one binary frame kind. A request-scoped typed feed (one call's LLM tokens or progress) is an `s2c` stream of UTF-8 NDJSON lines parsed by a Zod schema on the client (the guides' `assistant.summarize` recipe); broadcast feeds (presence, list changes) are signals (`ctx.emit`).

| Helper | TS Input (`z.input`) | TS Output (`z.output`) | Wire Encoding | Runtime Validation |
| :--- | :--- | :--- | :--- | :--- |
| `t.bytes()` | `Uint8Array` | `Uint8Array` | Raw `0x01` `STREAM_CHUNK` (v0.1: `stream.chunk` only) | Cross-realm safe: `ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === '[object Uint8Array]'` (also true for a `Buffer` from `node:buffer`), never `instanceof`. Attached as a `.check(...)` on its base schema, so `def.checks[0]` keys its `PortableMeta` (footnote) |
| `t.int53(opts?)` | `number` *(or `number \| undefined` if `default` set)* | `number` | JSON integer number (`-0` encodes as `0`) | `Number.isSafeInteger(v)` + optional `min`/`max`/`default`, attached as `.check(...)`s on its base schema; registers its `PortableMeta` under the first of them, `def.checks[0]` (footnote), and returns `base.default(...)` when `default` is provided, so wrapper order is unified. Its wire schema is a bidirectional `z.codec` that normalizes `-0 → 0` in both `decode` and `encode`, like plain `z.number()` |
| `t.int64(opts?)` | `bigint` *(or `bigint \| undefined` if `default` set)* | `bigint` | Canonical JSON decimal string (`[-2^63, 2^63-1]`) | Validates `bigint` bounds in TS domain with `.check(...)`s on its base schema; registers its `PortableMeta` under `def.checks[0]` (footnote) and returns `base.default(...)` when `default` is provided; its wire schema is a Zod 4 `z.codec(canonicalDecimalString, z.bigint())`, so `decode`/`encode` transcode `decimal string <-> bigint` at the wire boundary |
| `t.string({ minChars?, maxChars? })` | `string` | `string` | JSON UTF-8 string | Counts Unicode scalar values (code points, so `'🦀'` counts as 1). Rejects ill-formed strings (`!s.isWellFormed()`, with a charCode-loop fallback) on both encode and decode |
| `t.trimmedString({ minChars?, maxChars? })` | `string` | `string` | JSON UTF-8 string | Linear-time O(n) start/end scan stripping **Unicode `White_Space`** (single-char `/^\p{White_Space}$/u` test; NOT stripping `\uFEFF`, zero backtracking), validates scalar bounds and well-formedness. Its wire schema is a bidirectional `z.codec(wellFormedString, wellFormedString, { decode, encode })` whose `inSchema` and `outSchema` are both a plain well-formed `z.string()` with **no** length checks; `decode` and `encode` each run trim-then-bounds and push a Zod issue on a violation. Bounds therefore always apply to the trimmed value, in both directions (checks on `inSchema` would run before the trim, and a one-way `.transform()` would make Zod 4 `encode` throw) |
| `t.json()` | `JsonValue` | `JsonValue` | Any finite JSON value | Checked by its own schema after `JSON.parse`: nesting depth ≤ `MAX_JSON_DEPTH = 64`, finite numbers only (so `1e400`, which parses to a non-finite number, is rejected), well-formed strings and keys, plain objects only, no `__proto__` keys. That validation is one `.check(...)` on its base schema, so `def.checks[0]` keys its `PortableMeta` (footnote). Forbidden inside `signal.topic` |

*(Every `t.*` helper puts at least one check of its own on its base schema (its validation check), and registers `PortableMeta` in a **shared internal `WeakMap<ZodCheck, PortableMeta>` keyed on the first of those check objects**; `PortableMeta` records the exact check objects the helper put in `def.checks`. The walker looks up `schema._zod.def.checks[0]` and then requires `def.checks` to contain exactly the recorded checks (same objects, same count, same order). Keying on a check object rather than on `def` makes the lookup independent of how Zod copies definitions: `.describe()` and `.meta()` return a clone whose `def` may be shared or shallow-copied, and either way it carries the same check objects, so documented helpers are still recognized. Chaining `.min()`/`.max()`/`.refine()` appends a check (count mismatch, rejected), and `.transform()` wraps the schema in a pipe node outside the allowlist (rejected as well).)*

### Allowlist Zod 4 Walker (`defineService(name, def)`)
Runs once at module import (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (strict end-of-input `^[a-z][a-zA-Z0-9_-]*$` with no trailing newline), `version` (integer `1..=4_294_967_295`, the `u32` range), unique member names across `calls`/`streams`/`signals`/`clientCalls`, rejects reserved proxy names (`on`, `handle`, `then`, `constructor`, `__proto__`, `toJSON`), rejects `'__proto__'` as a declared `z.object`/`z.strictObject` field key anywhere (it can never round-trip safely through `JSON.parse` and object spreads), requires every domain error code to match `^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$` (`SCREAMING_SNAKE_CASE`) and rejects codes colliding with standard `RpcError` codes (`INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `NO_HANDLER`, `CONFLICT`, `CAPABILITY_UNAVAILABLE`, `VERSION_MISMATCH`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `CANCELLED`, `TIMEOUT`, `DISCONNECTED`, `INTERNAL`), requires each domain error's `details` schema to be an object (`z.object(...)`; a **unit error** is written `z.object({})`, the zero-field object), enforces **`mode: 'stack'` client calls declare output `{ handled: z.boolean() }`**, and **rejects `t.json()` anywhere inside `signal.topic`**.
2. Walks every schema node using an **on-stack `ancestors` Set** (add on enter, delete on exit — accepts shared DAG DTOs like `TodoItem` while rejecting cyclic recursion) and an **explicit node + configuration allowlist** (throwing `ContractError` with exact field path on anything unknown):
   - **Allowed leaf/container nodes (rejecting extra checks, coercion `z.coerce.*`, `.passthrough()`, `.catchall(...)`, `z.looseObject`!):** `t.*` base helpers registered in `WeakMap`, plain `z.string()`, `z.boolean()`, plain `z.number()` *(finite `f64`)*, `z.enum([...])`, `z.array(T)` *(zero `.min()`/`.max()`/`.refine()` checks)*, `z.record(z.string(), T)` *(plain `z.string()` key schema only; presence maps and lookup tables)*, `z.object(...)` and `z.strictObject(...)` *(treated identically, since the wire schemas set their own strictness; zero `.refine()`/`.passthrough()`/`.catchall()`)*, `z.discriminatedUnion(tag, [...])` *(with `z.literal(string)` strictly on the `tag` discriminator field)*.
   - **Strict wrapper order & frozen definition-time defaults (matching Zod 4's accessor!):** `inner.nullable()` allowed anywhere *(zero attached checks)*; **strictly on object field schemas (`FieldDesc`)**, `.optional()` or `.default(...)` may wrap `inner` or `inner.nullable()` (rejecting `.optional().nullable()`, double `.optional()`, `.default()` on `.optional()`, `t.int53({ default: 1 }).optional()`, or `.optional()`/`.default()` inside `z.array(...)`, as `z.record(...)` values, or on top-level inputs). **Defaults are evaluated once and frozen at `defineService` time**: the walker reads Zod 4's `def.defaultValue` once (a getter that also invokes a function default such as `.default(() => 50)`, so value and function defaults behave the same), validates that the result is a primitive/`bigint`/`null` matching the inner schema, **normalizes it with the field's own codec** (`-0 → 0` for `z.number()`, trimmed and bound-checked for `t.trimmedString()`), and stores that frozen value on the compiled contract, in its derived wire schemas. Default functions are never re-invoked per request.
   - **Rejected immediately:** standalone `z.literal(...)` outside discriminated-union tags, `.refine()`, `.superRefine()`, `.transform()`, `z.coerce.*`, `z.date()`, `z.map()`, `z.set()`, `z.union()`, `z.record()` with a non-`z.string()` key schema (enum keys, `z.partialRecord`), `z.any()`, `z.unknown()`, non-object call/topic inputs, `t.json()` inside `signal.topic`, and `t.bytes()` anywhere outside `stream.chunk`.
3. **Contract codec = Zod 4 itself.** The walker is used only for the allowlist check. It does not compile a bespoke codec. Instead, at `defineService` time it derives three plain Zod 4 **wire schemas** per payload (every call, stream, signal, client call and domain error) and the runtime calls Zod's own top-level `z.safeDecode(schema, value)` / `z.safeEncode(schema, value)` on them. This is layer 3 of `wire §3`; there is no separate JSON lexer.
   - **Derivation:** objects (`z.object` or `z.strictObject` in the contract) become `z.strictObject` (strict variant) or `z.object` (strip and encode variants); records keep `z.record` with the well-formed key check and `__proto__` rejection; `t.int64()` becomes its `z.codec(canonicalDecimalString, z.bigint())`; plain `z.string()` gains the well-formedness check; `t.*` helpers keep their own checks (scalar counting, `t.json()` depth). **Every normalization is a bidirectional `z.codec`, never a one-way `.transform()`**, because Zod 4 `encode` throws on a unidirectional transform: `t.trimmedString()` trims and then checks scalar bounds and well-formedness inside both its `decode` and `encode` functions (its `inSchema`/`outSchema` carry no bounds, table above), plain `z.number()` normalizes `-0 → 0` and checks `Number.isFinite` in both, and `t.int53()` normalizes `-0 → 0` in both after its safe-integer and bounds checks. A `.default(...)` field is rebuilt with the value frozen by step 2 in the two **decode** variants, and as `inner.optional()` in the **encode** variant.
   - **Strict variant** (server `decode` of inbound requests and topics): rejects unknown keys (`INVALID_INPUT`), applies frozen defaults, trims strings, and decodes `t.int64()` decimal strings to `bigint`.
   - **Strip variant** (`decode` of the other side's output: call replies, reverse-call replies, reverse-call inputs, signal payloads and domain-error `e.details`): strips undeclared properties, applies frozen defaults, and decodes `t.int64()`. A `mode: 'all'` reverse-call reply must still be a non-empty array. So during a rolling deploy a newer server that adds a reply field never breaks an older client, and a newer client that adds a reverse-call reply field never breaks an older server. A unit error's `details` are never decoded: they are dropped, and `err.details` is `undefined`.
   - **Encode variant** (every `encode`): strips undeclared properties (for example extra columns on returned repo rows), checks finite numbers, well-formed strings and `t.json()` depth, and encodes `bigint` → decimal string. Only declared, valid fields reach `JSON.stringify`. Defaulted fields are `inner.optional()` here because Zod 4 `encode` runs output → input and rejects `undefined` on a `.default()` field: `files.pickFile({ accept })` (omitted `multiple`), `todos.search({ query })` (omitted `limit`) and an omitted `t.int64({ default: 42n })` field would otherwise fail locally. An omitted defaulted field stays omitted on the wire, and the receiver's decode applies the frozen default.
   - `spec/vectors/codec/wire/` asserts unknown-key **rejection** only on requests and topics, and unknown-key **stripping** on call replies, reverse-call replies, reverse-call inputs, signal payloads and error `details`.
   - **`TopicKey`** (`wire §3`) is computed with a topic's strict and encode variants: `encode(strictDecode(wireTopic))` from `sub_open`, and `encode(strictDecode(encode(tsTopic)))` from TS domain values (`emit`, `emitTo`, `revokeSubscriptions`), so `t.int64()` fields, defaulted fields and trimmed strings key identically from both sides.
   - **Server error encoding:** a handler's `RpcError` whose `code` is declared in `service.errors` has its `details` validated against the declared schema and encoded by that error's wire schema. A unit error (`z.object({})`) accepts `details` of `undefined` or `{}` and always omits `details` on the wire; any other `details` on it fails its schema. Handlers build domain errors with the typed `ctx.error(code, message, details?)` (below). An undeclared non-standard code, or `details` that fail their schema, is routed through `onInternalError` (see `runtime-ts-bun.md` §5).
   - **Oversize frames** follow one rule everywhere (`wire §3`): a caller-side frame above `MAX_FRAME_BYTES` rejects locally with `PAYLOAD_TOO_LARGE`; a handler result too large to send goes through `onInternalError` (normally `INTERNAL`).

### Exact TS Inference (`z.input` vs `z.output`, Reverse Calls, Errors & Revocation)
- **Literal inference:** `defineService<const N extends string, const D extends ServiceDef>(name: N, def: D)` uses `const` type parameters, so the service name, member names, `direction` and `mode` infer as literals without `as const`.
- **Client (`ipc.use(service)`):** Call inputs are typed with `z.input<InputSchema>` (defaulted fields optional; `t.int64()` accepts native `bigint`; zero-input calls take `input?: Record<string, never>`, so the argument may be omitted or `{}` passed before options); unit outputs resolve `Promise<void>`; outputs, signal payloads, and narrowed error `details` (`isRpcError(err, service)`) are typed with `z.output<Schema>`. A contract's own `.brand<T>()` brands only `z.output` (Zod 4's default), so the core `ResourceHandle` is declared with a branded input as well (§1): a handle can only come from an earlier reply, never from a raw string.
- **`RpcError` & 3-overload `isRpcError` surface (aligned 1:1 with `frontend-authoring.md` §9 `createListWithFeedback` & `backend-authoring-bun.md` §4 `onMenuSave`):**
  ```ts
  export type StandardErrorCode =
    | 'INVALID_INPUT' | 'UNAUTHENTICATED' | 'FORBIDDEN' | 'NOT_FOUND' | 'NO_HANDLER' | 'CONFLICT'
    | 'CAPABILITY_UNAVAILABLE' | 'VERSION_MISMATCH' | 'PAYLOAD_TOO_LARGE' | 'RATE_LIMITED'
    | 'CANCELLED' | 'TIMEOUT' | 'DISCONNECTED' | 'INTERNAL';

  // Constructor: new RpcError(code: string, message: string, opts?: { retryable?: boolean; details?: unknown }).
  // `code` is a StandardErrorCode or any service's domain code (validated when the server sends it, runtime §5).
  // `retryable` defaults to false; the runtime sets true on the DISCONNECTED, TIMEOUT and RATE_LIMITED errors it produces (wire §2).
  export function isRpcError(err: unknown): err is RpcError;
  export function isRpcError<C extends StandardErrorCode>(err: unknown, code: C): err is StandardRpcError<C>;
  export function isRpcError<S extends AnyServiceContract>(err: unknown, service: S): err is StandardRpcError | ServiceDomainRpcError<S>;
  // Every RpcError carries a non-enumerable brand field, `__mrowrRpcError: true`. isRpcError checks that brand, never
  // `instanceof RpcError`, so an error created by a duplicate copy of the package (two versions in one bundle) still narrows.
  // Runtime for service overload: `isBranded(err) && (isStandardErrorCode(err.code) || Object.hasOwn(service.errors ?? {}, err.code))`
  // (never throws for services that declare no `errors`)
  // — narrows `err.code` to `StandardErrorCode | keyof S['errors']` with per-domain-code typed `err.details`:
  //   ServiceDomainRpcError<S> is, for each domain code C of S, an RpcError with `code: C` and
  //     `details: z.output<S['errors'][C]>`  when the error declares at least one field;
  //     `details?: undefined`                for a unit error (`z.object({})`), whose details never travel (wire §2).

  // Handler side (runtime §5, Ctx<S>): the one typed constructor for this service's domain errors, to `throw`.
  // DomainErrorDetailsArgs<S, C> is [] for a unit error and [details: z.input<S['errors'][C]>] otherwise, so a wrong
  // code, missing details or extra details fail to compile. It returns `new RpcError(code, message, { details })`.
  // "Unit" is read from the schema's shape, never from its output type: Zod 4 types z.output<z.object({})> as
  // Record<string, never>, whose keyof is `string`, so a `[keyof z.output<E>] extends [never]` test would miss it.
  // ServiceDomainRpcError<S> (above) uses the same test.
  //   type DomainErrorDetailsArgs<S extends AnyServiceContract, C extends keyof NonNullable<S['errors']> & string> =
  //     NonNullable<S['errors']>[C] extends z.ZodObject<infer Shape, infer _Config>
  //       ? [keyof Shape] extends [never] ? [] : [details: z.input<NonNullable<S['errors']>[C]>]
  //       : never;
  //   ctx.error<C extends keyof S['errors'] & string>(code: C, message: string, ...details: DomainErrorDetailsArgs<S, C>): RpcError;
  //   throw ctx.error('LIST_LIMIT_REACHED', 'Maximum of 100 lists.', { max: 100 });
  //   throw ctx.error('INVALID_CREDENTIALS', 'Wrong email or password.');
  ```
- **Which runtime component emits which standard code:**
  - **Dispatcher, client proxy, parent iframe proxy:**
    - `CAPABILITY_UNAVAILABLE`: unregistered or unadvertised service, unknown member, omitted optional handler, or `canAccess` false.
    - `VERSION_MISMATCH`: service version skew.
    - `INVALID_INPUT`: payload codec failure (the client's local encode, the server's decode, or the iframe proxy's strict decode of a child's input, runtime §4).
    - `PAYLOAD_TOO_LARGE`: a caller-side frame above `MAX_FRAME_BYTES` (rejected locally, never sent), or `maxBytes` exceeded. A handler result too large to send is `INTERNAL` via `onInternalError` instead (`wire §3`).
    - `RATE_LIMITED`: cap exceeded (for an iframe child, its own caps of 32 / 4 / 64, enforced by the parent proxy). A conforming client never triggers it; the only path is a subscribe attempt (middleware or `onSubscribe`) that ignores its aborted `signal` after `SUBSCRIBE_TIMEOUT` or after a revocation or unsubscribe of the pending subscription (`wire §5–§6`).
    - `FORBIDDEN` (parent iframe proxy only): a child op on a member outside the iframe's `allowService` grant (runtime §4).
    - `CANCELLED`, `TIMEOUT`, `DISCONNECTED`: abort, timeout (including the server's 10 s `onSubscribe` deadline, `wire §6`), or connection loss.
    - `NO_HANDLER`: reverse call with zero handlers (including a service the client never bound), or a `callClient` target whose live connections all reply `NO_HANDLER` or that matches none.
    - `INTERNAL`: produced via `onInternalError`.
  - **Middleware:** `UNAUTHENTICATED`, also thrown by `ctx.auth.require()` and `ctx.auth.requireUser()` for a signed-out caller.
  - **`onSubscribe` returning `false`, `revokeSubscriptions`, or `ctx.auth.require()` for a signed-in caller without a tenant:** `FORBIDDEN` (plus the iframe proxy's grant check above).
  - **Never emitted by the runtime:** `NOT_FOUND` and `CONFLICT` are reserved for handlers, e.g. `hostService.awaitViewClosed` on an unknown `viewId`.
- **Backend (`createService(service, impl)` & `Router`):**
  - Handlers receive `z.output<InputSchema>` (defaults applied, strings trimmed, `bigint` decoded; `Record<string, never> | undefined` for zero-input calls) and return `z.input<OutputSchema>` (or a promise of it; defaulted output fields may be omitted, and the encode variant puts only declared fields on the wire; unit-output handlers return `void | Promise<void>`), and they receive `ctx` (`ctx.auth: AuthInfo` with `require(): { userId: string; tenantId: string; roles: readonly string[] }` for tenant-scoped handlers, `requireUser(): { userId: string; tenantId: string | null; roles: readonly string[] }` for handlers that also serve tenantless users, and the server-only `sessionId?`, `ctx.endpoint`, `ctx.signal`, `ctx.router`, the dispatching `Router`, and `ctx.error`, the typed domain-error constructor above). All required `calls` and `streams` are compile-time required; only `optionalCapability: true` members may be `undefined`. The exact `createService`, `ServiceImpl<S>`, `PartialServiceImpl<S>` and `RegisteredService` declarations are in `runtime-ts-bun.md` §5.
  - If `service` declares any `signals`, `onSubscribe` is **compile-time required** for every signal (default-deny safety).
  - `ctx.emit(signal, topic, payload)`, `ctx.emitTo(target, signal, topic, payload)`, and `ctx.revokeSubscriptions(signal, topic, { userId })` infer exact signal names, topic shapes, and payload shapes directly from `service`. Out of handler, `router.emit(service, signal, topic, payload, { tenantId? })`, `router.emitTo(target, service, signal, topic, payload)` and `router.revokeSubscriptions({ tenantId?, userId?, service?, signal?, topic? })` are generic over `S extends AnyServiceContract` and `N extends SignalName<S>`. `signal` must be one of `service`'s signals, and `topic` is typed as that signal's `z.input` topic.
  - Client reverse-call handlers (`ipc.use(service).handle.<name>(fn)`) are typed `(input: z.output<In>, ctx: { signal: AbortSignal }) => z.input<Out> | Promise<z.input<Out>>`.
  - `router.callClient(target, service, member, ...args)` and `router.callClients(target, service, member, ...args)` take the same argument tuple as a client call (`ClientCallArgs<S, M>`, runtime §5): `[input?: Record<string, never>, opts?]` for a unit-input client call and `[input, opts?]` otherwise, so a required input cannot be omitted. `callClient` resolves to `Promise<ClientCallReply<S, M>>` (`Output` for `single`/`stack`, `Output[]` for `all`); `callClients` resolves to `Promise<Array<{ ok: true; endpoint: EndpointId; value: ClientCallReply<S, M> } | { ok: false; endpoint: EndpointId; error: RpcError }>>` (matching the discriminated `if (entry.ok)` check in `backend-authoring-bun.md` §4 `canCloseWindow`).

---

## 3. Rust Proc Macros (`desktop-common-ipc-macros`, MSRV 1.82)

*(Delivered in M5 — zero dependency from the Bun/TS packages.)*

All macros stay strictly local and visible to `rust-analyzer`, expanding against `desktop_common_ipc::__private` re-exports (`serde`, `serde_json`, `bytes`, `futures_core`, `futures_util`, `ErasedService`, `IpcDeserialize`, `IpcSerialize`, `IpcValidate`, `IpcType`, `StackHandled`, `ClientDispatcher`, `ClientHandle`) so standalone contract crates compile and link cleanly with `desktop-common-ipc = "0.1"` (minimal default features — zero `cap-std`/`hmac`/`sha2`/`tokio/fs`), `serde`, and `bytes`. Crate-internal `HostService` uses `extern crate self as desktop_common_ipc;`.

### Rust Type → Portable Export Mapping

| Rust Type | Portable TS Export | Wire Notes |
| :--- | :--- | :--- |
| `()` *(op input/output & `#[ipc::client_call]` descriptor `input` ONLY — rejected as `#[ipc::dto]` field!)* | omitted `input` / `output` | Omitted `i` / omitted `o` (`IpcClientCallDef::UNIT_INPUT = true`) |
| `bool` | `z.boolean()` | JSON boolean |
| `String` | `z.string()` / `t.string(...)` / `t.trimmedString(...)` | Valid UTF-8; `#[ipc(trim, min_chars, max_chars)]` |
| `u8`/`u16`/`u32`/`i8`/`i16`/`i32` | `t.int53({ min, max })` | Implicit type bounds + optional `#[ipc(min, max, range)]`; `IpcDeserialize` accepts integral finite JSON numbers (`1` or `1.0`, `-0.0` → `0`) across primitives, `Option`, `Vec`, `Nullable`, and tagged enums |
| `Int53` (`pub struct Int53(pub i64)`) | `t.int53({ min?, max? })` | Default bounds `±9007199254740991` (matching `t.int53()`); implements `TryFrom<u64>` / `TryFrom<usize>`; `IpcDeserialize` accepts integral safe JSON numbers (`1` or `1.0`) and always serializes as integer token |
| `Int64` (`pub struct Int64(pub i64)`) | `t.int64({ min?, max? })` | Custom serde: strict end-of-input canonical base-10 decimal string (`\A-?(?:0|[1-9][0-9]*)\z`) |
| `f64` | `z.number()` | Finite JSON number (`IpcValidate::validate(&self)` rejects `NaN`/`Infinity` BEFORE `serde_json::to_value`; `IpcSerialize` & `TopicKey` normalize `-0.0 -> +0.0` directly on immutable `&self`!) |
| `serde_json::Value` | `t.json()` | Finite JSON value (within wire envelope `depth <= 64`, forbidden in `signal.topic`); IEEE-754 finite double semantics; `IpcValidate::validate(&self)` rejects `__proto__` keys & non-finite numbers |
| `Nullable<T>` | `T.nullable()` | Explicit JSON `null` or `T` |
| `Option<T>` *(struct/variant field only)* | `T.optional()` | Absent = `None`; explicit `null` rejected unless `T` is `Nullable<U>` or `serde_json::Value` |
| `Vec<T>` | `z.array(T)` | JSON array (`Option<T>` or `()` as `Vec` item rejected at macro time) |
| `#[ipc::newtype] struct Foo(pub String)` | `z.string().brand<'Foo'>()` | `#[serde(transparent)]`, preserves brand name in named export graph |
| `#[ipc::dto]` unit enum / `#[serde(tag = "...")]` enum | `z.enum([...])` / `z.discriminatedUnion(...)` | `camelCase` variant & field names (tuple / untagged struct variants rejected at macro time) |

### `#[ipc::dto]` & `#[ipc::newtype]`
- Derives `Debug, Clone, serde::Serialize, serde::Deserialize` (generic DTO structs/enums, tuple enum variants, `()` fields on `#[ipc::dto]`, `Option<Option<T>>`, and `#[ipc(default = ...)]` on `Option<T>` are rejected at macro time).
- Injects `#[serde(rename_all = "camelCase", deny_unknown_fields)]` on structs, and **both** `#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]` on enums (merging cleanly with allowed user `#[serde(tag = "...")]`; rejects conflicting user `#[serde(...)]` rename/untagged attrs).
- Strips `#[ipc(...)]` helper attributes after parsing so `rustc` sees valid standard Rust.
- **Concrete-type default helpers:** Synthesizes inherent associated functions on the **concrete type name** — e.g. `#[serde(default = "SearchReq::__ipc_default_limit")]` for structs and `#[serde(default = "MyEnum::__ipc_default_variant_field")]` for enum variants (NEVER `Self::`, which resolves to Serde's generated visitor impl).
- **Hidden `IpcDeserialize<'de>`, zero-clone `IpcSerialize` & zero-specialization `strict_option`:**
  - `desktop_common_ipc::__private::IpcDeserialize<'de>` AND `IpcSerialize` are implemented for ALL portable types (`u8..i32`, `Int53`, `Int64`, `bool`, `String`, `f64`, `serde_json::Value`, `EmptyTopic` [strict `{}`], `Vec<T>`, `Nullable<T>`, and every `#[ipc::dto]`/`#[ipc::newtype]` type).
  - **Every** non-`Option` field in `#[ipc::dto]` unconditionally emits `#[serde(serialize_with = "desktop_common_ipc::__private::ipc_serialize", deserialize_with = "desktop_common_ipc::__private::ipc_deserialize")]` (zero syntactic type-alias guessing! Normalizes `-0.0 -> +0.0` directly on immutable `&self` with zero cloning!).
  - `Option<T>` fields emit `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::__private::strict_option")]`, where `strict_option::deserialize` delegates to **`T::ipc_deserialize(d).map(Some)`** and `strict_option::serialize` delegates to **`T::ipc_serialize(v, s)`** — giving `Option<u32>` `1.0` parity, non-null `Option<String>` rejection (while allowing `Option<Nullable<T>>` / `Option<Value>`), AND zero-clone `-0.0 -> +0.0` serialization in stable Rust with zero marker traits and full `#[serde(tag = "...")]` enum support!
- **Automatic `StackHandled` marker:** For any `#[ipc::dto]` struct whose **sole** field is `pub handled: bool`, `#[ipc::dto]` automatically generates `impl desktop_common_ipc::__private::StackHandled for T {}` in the user's crate (100% orphan-rule sound across any downstream crate!).
- Generates **`impl IpcValidate`** (`fn validate(&self) -> RpcResult<()>` checking `chars().count()`, `min`/`max`/`range`, `f64::is_finite()`, `__proto__` on `Value` on immutable `&self` — zero payload clone on `emit`! — plus `fn normalize(&mut self)` applying `char::is_whitespace()` trim & `-0.0 -> +0.0` on decoded inputs/topics!) and **cycle-safe `impl IpcType`** (registering lazy named references into `ExportGraph` with on-stack `HashSet<TypeId>` cycle detection — `RouterBuilder::register` and `Exporter` walk that single cycle-checked graph to detect cycles AND reject any `json` node reachable from a `signal.topic`!).

### `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`
- `#[ipc::error_enum]` implements **`IpcErrorEnum`** (`fn code(&self) -> &'static str` mapping PascalCase variants to `SCREAMING_SNAKE_CASE` wire codes, rejecting collisions with standard `ErrorCode` names at macro time, and `fn details(self) -> Option<serde_json::Value>` returning `None` for unit variants and strict object `Some(val)` for struct variants, plus `IpcErrorSpec` for `export-ts`!). Users construct domain errors via **`RpcError::domain(TodosError::ListLimitReached { max }, "Maximum of 100 lists.")`** (matching `backend-authoring-rust.md:221` 1:1!).
- `#[ipc::signal(name = "listChanged", optional = false)]` *(set `optional = true` on optional signals like `host::FilesDroppedSignal`)* implements `IpcSignalDef` (`const NAME`, `const OPTIONAL: bool`, `type Topic: IpcDeserializeOwned + IpcSerialize + IpcValidate + IpcType + Clone + Send + Sync`, `type Payload: IpcSerialize + IpcValidate + IpcType + Send + Sync`). Binding in `#[ipc::service(..., signals = [ListAddedSignal, ListChangedSignal])]` in the **same crate** generates `impl IpcSignal for ListChangedSignal { const SERVICE = "todos"; }` (single-service binding enforced by Rust coherence; derives `TodosSubscribeTopic::ListAdded` / `subscribe_list_added` by stripping any trailing `Signal` suffix; `RouterBuilder::register` & `Exporter` validate the resolved `ExportGraph` contains no `json` in `Topic`!).
- `#[ipc::client_call(name = "beforeClose", mode = "all", optional = false)]` *(explicitly allows `pub input: ()` on the descriptor struct; supports `optional = true` for host client calls)* implements `IpcClientCallDef` (**`const UNIT_INPUT: bool`, `type Input`, `type Output: IpcDeserializeOwned + IpcValidate + Send`, `type Reply` — `Self::Output` for `single`/`stack` and `Vec<Self::Output>` for `all` — AND `fn decode_reply(raw: Option<serde_json::Value>) -> RpcResult<Self::Reply>` verifying `raw.is_none()` for unit outputs, decoding non-unit replies via `IpcDeserialize`, enforcing `len >= 1` for `all`, and calling `IpcValidate::validate`!**) and `IpcClientCall: IpcClientCallDef` when bound in `#[ipc::service(..., client_calls = [...])]`. `mode = "stack"` emits a compile-time bound `where Output: desktop_common_ipc::__private::StackHandled`. Optional client calls advertise in `welcome.services` strictly on top-level views when `is_capability_enabled(Op::*, &session)` returns `true`.

### `#[ipc::service(name = "...", version = 1, error = ..., signals = [...], client_calls = [...])]`
Supports optional **`error = <ErrorEnum>`** (binding the service's `#[ipc::error_enum]` into `ServiceSpec` for `export-ts`), `signals = [...]`, `client_calls = [...]`, plus `#[ipc::optional]` and `#[ipc::stream(direction = "server_to_client" | "client_to_server", max_bytes = ...)]` on trait methods; validates `version >= 1` (`u32`); and expands in the same module to 5 visible items:
1. **Trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars `async fn` via native **RPITIT only** (`-> impl Future<Output = RpcResult<...>> + Send`) so bare `async fn` impl blocks compile cleanly with zero attribute macros on `impl` blocks.
   - `#[ipc::optional]` methods get an automatic default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Reserved server hooks (`authorize_subscribe`, `is_capability_enabled`) are never exported as RPCs. Omitting `authorize_subscribe` when `signals` is non-empty is a compile-time error. When `is_capability_enabled` is omitted, `#[ipc::service]` rejects any `#[ipc::optional]` method AND emits **`const _: () = assert!(!<Sig as IpcSignalDef>::OPTIONAL, ...);`** / **`assert!(!<Call as IpcClientCallDef>::OPTIONAL, ...)`** for every listed signal and client call (catching external optional structs cleanly at compile time!).
2. **`pub enum TodosOp`** — exhaustive enum covering **all** service members (`calls`, `streams`, `signals`, and `client_calls` — e.g., `HostOp::BeforeClose`, `HostOp::FilesDropped`) for `is_capability_enabled`.
3. **`pub enum TodosSubscribeTopic`** *(when `signals` non-empty)* — enum of signal topics.
4. **`pub struct TodosContract;`** — inherent `pub fn serve<T: TodosService>(svc: T) -> BoxedService` calling `desktop_common_ipc::BoxedService::__new(...)` (boxes futures inside the local generated `__private::ErasedService` adapter accepting `Option<serde_json::Value>` inputs, returning `RpcResult<Option<serde_json::Value>>` outputs, and implementing `prepare_subscribe` + `authorize_subscribe`, 100% orphan-rule & cross-crate sound!) + `impl ServiceSpec` for `export-ts`.
5. **`pub struct TodosClient`** (`impl ServiceClient` for `TestClient::service::<TodosClient>()`, backed by M5's `__private::ClientHandle` wrapping `Arc<dyn ClientDispatcher>` with `call(service, version, method, input: Option<Value>)`, `open_s2c_stream(...)`, `open_c2s_stream(...)`, and `subscribe(...)` so standalone M5 contract crates compile and link cleanly with zero placeholder stubs!):
   - Cloneable `Arc`-backed typed client sharing driver lifetime with `TestClient`.
   - Generated signatures derive directly from each declared trait method's output type, matching `backend-authoring-rust.md` 1:1: unary calls (`pub async fn list_lists(&self) -> RpcResult<Vec<TodoList>>`, `pub async fn create_list(&self, req: CreateListReq) -> RpcResult<TodoList>`), `s2c` streams (`pub async fn read_stream(&self, req: ReadStreamReq) -> RpcResult<RpcStream<Bytes>>`), `c2s` streams (`pub fn write_stream(&self, req: WriteStreamReq, chunks: impl IntoByteStream) -> CallFuture<WriteStreamRes>` — cloning `Arc<ClientHandle>` internally and cloning `CancellationToken` inside `.with_cancel(&token)` so `CallFuture<T>: 'static + Send` inside `tokio::spawn`!), and signals (`pub async fn subscribe_list_changed(&self, topic: &ListTopic) -> RpcResult<Subscription<ListChangeEvent>>`).

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter::new().service::<TodosContract>().run()` supports two CLI modes: `--ts <path>` (write generated file) and `--check <path>` (exit non-zero on drift in CI):
- Walks the named export graph (`ServiceSpec` / `IpcType`), detects any cycles cleanly via on-stack `HashSet<TypeId>` AND verifies no `json` node is reachable from any `signal.topic`, topologically sorts named DTOs (alphabetical tie-break, `\n` line endings), imports and **re-exports** core `ResourceHandle` from `@mrowr/desktop-common-ipc` whenever referenced (matching hand-authored `files-contract`'s export surface 1:1!), and emits `export const <camelName>Service = defineService('<name>', { version: <declaredVersion>, ... })` + `export type ... = z.infer<typeof ...>` matching hand-authored Bun contracts 1:1.
- Verified directly in **M5** by compiling generated `.ts` against the frontend examples AND running the internal **`deriveServiceDesc()`** (built in M5, §1) in Bun on BOTH generated `export-ts` `.ts` and hand-authored TS contracts to assert deep structural IR equality!
