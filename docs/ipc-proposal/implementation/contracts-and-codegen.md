# Contracts, Portable Schema Rules & Rust → TS Export

Independent, composable per-service contracts work **zero-codegen** in Bun/TS monorepos (frontend and backend import the exact same `.ts` file) and via **single-command deterministic export** in Rust workspaces.

---

## 1. Normalized Portable Schema & Service IR

Cross-language conformance compares a **normalized structural IR** representing exact wire semantics (single representation for `optional` and `defaultValue`, refs inlined, nominal brand/newtype names stripped). **Recursive DTOs are unsupported** (`SchemaNode` is a finite acyclic DAG; cycles are detected via an **on-stack ancestor set**, allowing shared DTOs like `TodoItem` reused across union variants while rejecting true recursion with `ContractError`).

```ts
export type SchemaNode =
  | { kind: 'unit' }
  | { kind: 'bool' }
  | { kind: 'string'; trim?: boolean; minChars?: number; maxChars?: number }
  | { kind: 'literal'; value: string }
  | { kind: 'enum'; values: string[] }              // string unit enums (e.g. 'dialog' | 'window' | 'tab')
  | { kind: 'int53'; min?: number; max?: number }
  | { kind: 'int64'; min?: string; max?: string }   // canonical decimal string bounds
  | { kind: 'f64' }
  | { kind: 'json' }                                // opaque finite JSON value (e.g. hostService dialog result)
  | { kind: 'bytes' }                               // v0.1: allowed strictly on stream `chunk` schemas
  | { kind: 'nullable'; inner: SchemaNode }         // explicit JSON null allowed
  | { kind: 'array'; item: SchemaNode }
  | { kind: 'object'; fields: FieldDesc[] }         // strict on request/topic/error decode
  | { kind: 'taggedUnion'; tag: string; variants: VariantDesc[] };

export interface FieldDesc {
  name: string;         // camelCase wire key
  schema: SchemaNode;
  optional: boolean;    // key may be absent (explicit null rejected unless schema.kind === 'nullable')
  defaultValue?: string | number | boolean | null; // int64 defaults normalized to canonical decimal string!
}

export interface VariantDesc {
  tagValue: string;     // camelCase wire discriminator value
  fields: FieldDesc[];  // payload fields (excluding `tag`)
}

export interface ServiceDesc {
  name: string;
  version: number;
  errors: Record<string, SchemaNode>; // SCREAMING_SNAKE_CASE code -> object details (or unit)
  calls: Record<string, { input: SchemaNode; output: SchemaNode; optionalCapability?: boolean }>;
  streams: Record<string, {
    direction: 'server-to-client' | 'client-to-server';
    input: SchemaNode;
    chunk: { kind: 'bytes' };
    output?: SchemaNode;              // required for c2s, omitted for s2c
    maxBytes?: number;
    optionalCapability?: boolean;
  }>;
  signals: Record<string, { topic: SchemaNode; payload: SchemaNode; optionalCapability?: boolean }>;
  clientCalls: Record<string, {
    mode: 'single' | 'stack' | 'all';
    input: SchemaNode;
    output: SchemaNode;               // per-handler output (wire reply for mode='all' is Output[])
    optionalCapability?: boolean;
  }>;
}
```

### Canonical Shared `hostService` Contract (`name: 'host', version: 1`)
Both TS `@mrowr/desktop-common-ipc` (`hostService`) and Rust `desktop_common_ipc::host::HostService` implement this exact descriptor:

| Member | Kind | Optional? | Input / Topic | Output / Payload |
| :--- | :--- | :---: | :--- | :--- |
| `openView` | `call` | Yes | `{ route: string, target: 'dialog' \| 'window' \| 'tab' }` | `{ viewId: string }` |
| `closeView` | `call` | Yes | `{ result?: JsonValue }` | `unit` |
| `awaitViewClosed` | `call` | Yes | `{ viewId: string }` | `{ closedBy: 'app' \| 'dismissed' \| 'crashed', result?: JsonValue }` |
| `filesDropped` | `signal` | Yes | `{}` (`EmptyTopic`) | `{ handles: ResourceHandle[] }` |
| `saveRequested` | `clientCall` (`stack`) | Yes | `{}` (`unit`) | `{ handled: boolean }` |
| `beforeClose` | `clientCall` (`all`) | Yes | `{}` (`unit`) | `{ allow: boolean, reason?: string }` *(wire aggregate: `BeforeCloseRes[]`)* |
| `backRequested` | `clientCall` (`stack`) | Yes | `{}` (`unit`) | `{ handled: boolean }` |

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 covers `z.object`, `z.array`, `z.string`, `z.boolean`, `z.number`, `z.enum`, `z.literal`, `z.discriminatedUnion`, `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()`. The `t.*` helpers ensure exact wire semantics and Unicode-scalar parity with Rust:

| Helper | TS Type (`z.input` / `z.output`) | Wire Encoding | Runtime Validation |
| :--- | :--- | :--- | :--- |
| `t.bytes()` | `Uint8Array` / `Uint8Array` | Raw `0x01` `STREAM_CHUNK` (v0.1: `stream.chunk` only) | `v instanceof Uint8Array` |
| `t.int53(opts?)` | `number` / `number` *(or `number \| undefined` when `default` set)* | JSON integer number | `Number.isSafeInteger(v)` + optional `min`/`max`/`default` (overloaded return type returning `ZodDefault` when `default` is provided) |
| `t.int64(opts?)` | **`bigint` / `bigint`** *(or `bigint \| undefined` when `default` set)* | Canonical JSON decimal string (`[-2^63, 2^63-1]`) | Validates `bigint` bounds in TS domain; compiled codec transcodes `bigint <-> decimal string` at the wire boundary (IR stores default as decimal string) |
| `t.string({ minChars?, maxChars? })` | `string` / `string` | JSON UTF-8 string | Rejects lone UTF-16 surrogates via portable `isWellFormedString(s)` (`s.isWellFormed()` with charCode fallback); counts Unicode scalar values (`str::chars().count()`) |
| `t.trimmedString({ minChars?, maxChars? })` | `string` / `string` | JSON UTF-8 string | Linear-time O(n) start/end scan stripping **Unicode `White_Space`** (single-char `/^\p{White_Space}$/u` test — matches Rust `char::is_whitespace()`, NOT stripping `\uFEFF`, zero regex backtracking), validates well-formedness & scalar bounds |
| `t.json()` | `JsonValue` / `JsonValue` | Any finite JSON value | Rejects `NaN`/`Infinity`, non-plain objects, and `__proto__` keys |

*(Each helper attaches a non-enumerable `Symbol.for('mrowr.ipc.portable')` tag onto the Zod schema.)*

### Allowlist Zod 4 Walker (`defineService(name, def)`)
Runs once at module import (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (`^[a-z][a-zA-Z0-9_-]*$`), `version` (positive safe integer), unique member names across `calls`/`streams`/`signals`/`clientCalls`, and rejects reserved proxy names (`on`, `handle`, `then`, `constructor`, `__proto__`, `toJSON`).
2. Walks every schema node using an **on-stack `ancestors` Set** (add on enter, delete on exit — accepts shared DAG DTOs like `TodoItem` while rejecting cyclic recursion) and an **explicit allowlist** (throwing `ContractError` with exact field path on anything unknown):
   - **Allowed:** `t.*` tagged helpers, plain `z.string()` *(rejecting attached Zod checks `.min()`/`.max()`/`.regex()`/`.email()`; compiled decoder enforces `isWellFormedString`)*, `z.boolean()`, plain `z.number()` *(finite `f64`, rejecting `.int()`/`.min()`/`.max()`)*, `z.literal(string)`, `z.enum([...])`, `z.array(T)`, `z.object(...)`, `z.discriminatedUnion(tag, [...])`, `.nullable()`, `.brand<T>()`, and **strictly on object field schemas (`FieldDesc`)**: `.optional()` and `.default(primitiveLiteral)` (rejected inside `z.array(...)` or top-level inputs so `undefined` never turns into JSON `null`; default values are validated against the inner schema at contract definition!).
   - **Rejected immediately:** `.refine()`, `.superRefine()`, `.transform()`, `z.date()`, `z.map()`, `z.set()`, `z.union()`, `z.record()`, `z.any()`, `z.unknown()`, non-object call/topic inputs, and `t.bytes()` anywhere outside `stream.chunk`.
3. **Strict requests vs stripping outputs (aligned with frozen guides):**
   - **Requests, topics, and error inputs:** Recursively wraps every `z.object(...)` (including nested objects and discriminated-union variants) with `.strict()` so unknown wire fields fail with `INVALID_INPUT` (matching `authoring-guides/README.md:56` and `backend-authoring-bun.md:34`).
   - **Outputs & signal payloads (TS):** Uses standard stripping `z.object(...)` on server encode so TS handlers returning rich repository rows (`backend-authoring-bun.md:154-157`) emit only declared schema fields without breaking; incoming client decode accepts additive server fields gracefully (keeping minor evolution non-breaking).
4. **Compiled wire codec:** Pre-compiles a tiny schema-directed wire-to-domain and domain-to-wire codec per operation at `defineService` time (handling `bigint <-> decimal string` for `t.int64()`, well-formed UTF-8 string checks, and strict request decode cleanly).

### Exact TS Inference (`z.input` vs `z.output`)
- **Client (`ipc.use(service)`):** Call inputs are typed with `z.input<InputSchema>` (defaulted fields optional; `t.int64()` accepts native `bigint`); outputs and signal payloads are typed with `z.output<OutputSchema>` (`t.int64()` decoded to `bigint`).
- **Backend (`createService(service, impl)`):**
  - Handlers receive `z.output<InputSchema>` (defaults applied, strings trimmed, `bigint` decoded).
  - All required `calls` and `streams` are compile-time required; only `optionalCapability: true` members may be `undefined`.
  - If `service` declares any `signals`, `onSubscribe` is **compile-time required** for every signal (default-deny safety).
  - `ctx.emit`, `ctx.emitTo`, and `ctx.revokeSubscriptions` infer exact signal names, topic shapes, and payload shapes directly from `service`.

---

## 3. Rust Proc Macros (`desktop-common-ipc-macros`, MSRV 1.82)

*(Delivered in M5 — zero dependency from the Bun/TS packages.)*

All macros stay strictly local and visible to `rust-analyzer`, expanding against `desktop_common_ipc::__private` re-exports (`serde`, `serde_json`, `bytes`, `futures`) so contract crates compile cleanly with `desktop-common-ipc = "0.1"`, `serde`, and `bytes`. Crate-internal `HostService` uses `extern crate self as desktop_common_ipc;`.

### Rust Type → Portable IR Mapping

| Rust Type | Portable IR `SchemaNode` | Wire Notes |
| :--- | :--- | :--- |
| `()` | `{ kind: 'unit' }` | Omitted `i` / omitted `o` |
| `bool` | `{ kind: 'bool' }` | JSON boolean |
| `String` | `{ kind: 'string' }` | Valid UTF-8; `#[ipc(trim, min_chars, max_chars)]` |
| `u8`/`u16`/`u32`/`i8`/`i16`/`i32` | `{ kind: 'int53', min, max }` | Implicit type bounds + optional `#[ipc(min, max, range)]` |
| `Int53` (`pub struct Int53(pub i64)`) | `{ kind: 'int53', min, max }` | Rejects float tokens and values outside `±(2^53 - 1)` |
| `Int64` (`pub struct Int64(pub i64)`) | `{ kind: 'int64', min, max }` | Custom serde: canonical base-10 decimal string (`/^-?(0\|[1-9][0-9]*)$/`) |
| `f64` | `{ kind: 'f64' }` | Finite JSON number (`NaN`/`Infinity` rejected) |
| `serde_json::Value` | `{ kind: 'json' }` | Finite JSON value; `IpcValidate` rejects `__proto__` keys recursively |
| `Nullable<T>` | `{ kind: 'nullable', inner }` | Explicit JSON `null` or `T` |
| `Option<T>` *(struct/variant field only)* | `FieldDesc.optional = true` | Absent = `None`; explicit `null` rejected unless `T` is `Nullable<U>` or `serde_json::Value` |
| `Vec<T>` | `{ kind: 'array', item }` | JSON array (`Option<T>` as `Vec` item rejected at macro time) |
| `#[ipc::newtype] struct Foo(pub String)` | Inner `SchemaNode` | `#[serde(transparent)]`, exports TS `.brand<'Foo'>()` |
| `#[ipc::dto]` unit enum / `#[serde(tag = "...")]` enum | `{ kind: 'enum' }` / `{ kind: 'taggedUnion' }` | `camelCase` variant & field names |

### `#[ipc::dto]` & `#[ipc::newtype]`
- Derives `Debug, Clone, serde::Serialize, serde::Deserialize` (generic DTO structs/enums are rejected at macro time).
- Injects `#[serde(rename_all = "camelCase", deny_unknown_fields)]` on structs, and **both** `#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]` on enums (merging cleanly with user `#[serde(tag = "kind")]`).
- Strips `#[ipc(...)]` helper attributes after parsing so `rustc` sees valid standard Rust.
- **Concrete-type default helpers:** Synthesizes inherent associated functions on the **concrete type name** — e.g. `#[serde(default = "SearchReq::__ipc_default_limit")]` for structs and `#[serde(default = "MyEnum::__ipc_default_variant_field")]` for enum variants (NEVER `Self::`, which resolves to Serde's generated visitor impl!).
- **Zero-specialization `strict_option`:** Rewrites `Option<T>` fields with `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::__private::strict_option")]` (rejecting `Option<Option<T>>` at macro time). `strict_option::deserialize` simply delegates to **`T::deserialize(d).map(Some)`** — missing keys hit `#[serde(default)]` (`None`), explicit `null` on `Option<String>` fails in `String::deserialize` (`INVALID_INPUT`), and explicit `null` on `Option<Nullable<T>>` or `Option<serde_json::Value>` succeeds cleanly (`Some(Nullable::Null)` / `Some(Value::Null)`) in stable Rust with zero marker traits!
- Generates `impl IpcValidate` recursing through `Option<T>`, `Nullable<T>`, `Vec<T>`, nested structs, and enum variants (`trim` via `char::is_whitespace()`, `chars().count()`, `min`/`max`/`range`, `__proto__` check on `Value`) plus `impl IpcType` for `export-ts`.

### `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`
- `#[ipc::error_enum]` maps PascalCase variants to `SCREAMING_SNAKE_CASE` wire codes + strict object `details`.
- `#[ipc::signal(name = "listChanged")]` implements `IpcSignalDef` (`const NAME`, `type Topic`, `type Payload`). Binding in `#[ipc::service(..., signals = [ListAddedSignal, ListChangedSignal])]` in the **same crate** generates `impl IpcSignal for ListChangedSignal { const SERVICE = "todos"; }` (single-service binding enforced by Rust coherence; derives `TodosSubscribeTopic::ListAdded` / `subscribe_list_added` by stripping any trailing `Signal` suffix).
- `#[ipc::client_call(name = "beforeClose", mode = "all")]` mirrors `#[ipc::signal]` with `IpcClientCallDef` / `IpcClientCall`, bound via `#[ipc::service(..., client_calls = [...])]` in the same crate. `mode = "all"` returns `Vec<Output>` per matched view.

### `#[ipc::service(name = "...", version = 1, ...)]`
Expands in the same module to 5 visible items:
1. **Trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars `async fn` via native **RPITIT only** (`-> impl Future<Output = RpcResult<...>> + Send`) so bare `async fn` impl blocks compile cleanly with zero attribute macros on `impl` blocks.
   - `#[ipc::optional]` methods get an automatic default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Reserved server hooks (`authorize_subscribe`, `is_capability_enabled`) are never exported as RPCs. Omitting `authorize_subscribe` when `signals` is non-empty, or omitting `is_capability_enabled` when `#[ipc::optional]` methods exist, is a **compile-time error** (fail-closed!). Services with no `#[ipc::optional]` methods need not define `is_capability_enabled` (all ops default to enabled).
2. **`pub enum TodosOp`** — exhaustive enum of operations for `is_capability_enabled`.
3. **`pub enum TodosSubscribeTopic`** *(when `signals` non-empty)* — enum of signal topics.
4. **`pub struct TodosContract;`** — inherent `pub fn serve<T: TodosService>(svc: T) -> BoxedService` calling `desktop_common_ipc::BoxedService::__new(...)` (boxes futures inside the local generated `__private::ErasedService` adapter, 100% orphan-rule & cross-crate sound!) + `impl ServiceSpec` for `export-ts`.
5. **`pub struct TodosClient`** — cloneable `Arc`-backed typed client; generated `write_stream` accepts `impl IntoByteStream` (implemented for `tokio::sync::mpsc::Receiver<Bytes>` and `RpcStream<Bytes>`) and returns a `CallFuture` supporting `.with_cancel(&token)` / `.with_timeout(dur)`.

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter::new().service::<TodosContract>().run()` supports two CLI modes: `--ts <path>` (write generated file) and `--check <path>` (exit non-zero on drift in CI):
- Topologically sorts named DTOs (alphabetical tie-break, `\n` line endings).
- Emits `export const <camelName>Service = defineService('<name>', { version: 1, ... })` (e.g., `export const todosService`) + `export type ... = z.infer<typeof ...>` matching hand-authored Bun contracts 1:1.
- Verified in CI by compiling generated `.ts` directly against the frozen frontend examples and comparing normalized structural `ServiceDesc` IR against hand-authored TS contracts.
