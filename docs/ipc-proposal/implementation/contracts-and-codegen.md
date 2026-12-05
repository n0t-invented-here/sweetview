# Contracts, Portable Schema Rules & Rust → TS Export

Independent, composable per-service contracts work **zero-codegen** in Bun/TS monorepos (frontend and backend import the exact same `.ts` file) and via **single-command deterministic export** in Rust workspaces.

---

## 1. Normalized Portable Schema & Service IR

Rather than demanding impossible nominal metadata from erased TypeScript types (like `.brand<'ResourceHandle'>()` or variable names on `const TodoList = z.object(...)`), cross-language conformance compares a **normalized structural IR** representing exact wire semantics (single representation for `optional` and `defaultValue`, refs inlined, nominal brand/newtype names stripped). **Recursive DTOs are unsupported** (`SchemaNode` is a finite acyclic DAG; cycles throw `ContractError`).

```ts
export type SchemaNode =
  | { kind: 'unit' }
  | { kind: 'bool' }
  | { kind: 'string'; trim?: boolean; minChars?: number; maxChars?: number }
  | { kind: 'literal'; value: string }
  | { kind: 'enum'; values: string[] }              // string unit enums (e.g. 'dialog' | 'window' | 'tab')
  | { kind: 'int53'; min?: number; max?: number }
  | { kind: 'int64'; min?: string; max?: string }   // decimal string bounds
  | { kind: 'f64' }
  | { kind: 'json' }                                // opaque finite JSON value (e.g. hostService dialog result)
  | { kind: 'bytes' }                               // v0.1: allowed strictly on stream `chunk` schemas
  | { kind: 'nullable'; inner: SchemaNode }         // explicit JSON null allowed
  | { kind: 'array'; item: SchemaNode }
  | { kind: 'object'; fields: FieldDesc[] }         // ALWAYS strict (rejects unknown keys everywhere)
  | { kind: 'taggedUnion'; tag: string; variants: VariantDesc[] };

export interface FieldDesc {
  name: string;         // camelCase wire key
  schema: SchemaNode;
  optional: boolean;    // key may be absent (explicit null rejected unless schema.kind === 'nullable')
  defaultValue?: unknown;
}

export interface VariantDesc {
  tagValue: string;     // camelCase wire discriminator value
  fields: FieldDesc[];  // strict payload fields (excluding `tag`)
}

export interface ServiceDesc {
  name: string;
  version: number;
  errors: Record<string, SchemaNode>; // SCREAMING_SNAKE_CASE code -> strict object details (or unit)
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
    output: SchemaNode;
    optionalCapability?: boolean;
  }>;
}
```

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 covers `z.object`, `z.array`, `z.string`, `z.boolean`, `z.number`, `z.enum`, `z.literal`, `z.discriminatedUnion`, `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()`. The `t.*` helpers ensure exact wire semantics and Unicode-scalar parity with Rust:

| Helper | TS Type (`z.input` / `z.output`) | Wire Encoding | Runtime Validation |
| :--- | :--- | :--- | :--- |
| `t.bytes()` | `Uint8Array` / `Uint8Array` | Raw `0x01` `STREAM_CHUNK` (v0.1: `stream.chunk` only) | `v instanceof Uint8Array` |
| `t.int53(opts?)` | `number` / `number` | JSON number | `Number.isSafeInteger(v)` + optional `min`/`max`/`default` |
| `t.int64(opts?)` | **`bigint` / `bigint`** | JSON decimal string (`[-2^63, 2^63-1]`) | Validates `bigint` bounds in TS domain; compiled wire codec transcodes `bigint <-> decimal string` at wire boundary |
| `t.string({ minChars?, maxChars? })` | `string` / `string` | JSON UTF-8 string | Rejects lone UTF-16 surrogates (`s.isWellFormed()`); counts Unicode scalar values (matches Rust `str::chars().count()`) |
| `t.trimmedString({ minChars?, maxChars? })` | `string` / `string` | JSON UTF-8 string | Strips **Unicode `White_Space`** (`/^\p{White_Space}+|\p{White_Space}+$/gu` — matching Rust `char::is_whitespace()`, NOT stripping `\uFEFF`), validates well-formedness & scalar bounds |
| `t.json()` | `JsonValue` / `JsonValue` | Any finite JSON value | Rejects `NaN`/`Infinity`, non-plain objects, and `__proto__`/`constructor`/`prototype` keys |

*(Each helper attaches a non-enumerable `Symbol.for('mrowr.ipc.portable')` tag onto the Zod schema.)*

### Allowlist Zod 4 Walker (`defineService(name, def)`)
Runs once at module import (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (`^[a-z][a-zA-Z0-9_-]*$`) and `version` (positive safe integer).
2. Walks every schema node using a visited `Set` (rejecting cyclic schemas) and an **explicit allowlist** (rejecting anything unknown with a clear `ContractError` including the exact field path):
   - **Allowed:** `t.*` tagged helpers, plain `z.string()` *(rejecting any attached Zod checks like `.min()`/`.max()`/`.regex()`/`.email()` — use `t.string(...)`; compiled decoder still enforces `s.isWellFormed()`)*, `z.boolean()`, plain `z.number()` *(finite `f64`, rejecting `.int()`/`.min()`/`.max()` — use `t.int53()`)*, `z.literal(string)`, `z.enum([...])`, `z.array(T)`, `z.object(...)`, `z.discriminatedUnion(tag, [...])`, `.optional()`, `.nullable()`, `.default(jsonLiteral)`, `.brand<T>()`.
   - **Rejected immediately:** `.refine()`, `.superRefine()`, `.transform()`, `z.date()`, `z.map()`, `z.set()`, `z.union()`, `z.record()`, `z.any()`, `z.unknown()`, non-object call/topic inputs, and `t.bytes()` anywhere outside `stream.chunk`.
3. **Recursive strict decode everywhere:** Recursively rebuilds **every** `z.object(...)` (requests, responses, topics, events, errors, nested objects, and discriminated-union variants) with `.strict()` so unknown wire keys always fail with `INVALID_INPUT` (matching Rust `#[serde(deny_unknown_fields)]` 1:1).
4. **Compiled wire transcoders (`hasInt64`):** Records `hasInt64: boolean` per schema so schemas without `t.int64()` skip wire-to-domain / domain-to-wire `bigint` walking completely (fast path: plain `JSON.stringify` / `JSON.parse`). When `hasInt64` is true, separates **wire-to-domain** (strict decimal string → `bigint` → Zod validate) from **domain-to-wire** (validate `bigint` → decimal string).

### Exact TS Inference (`z.input` vs `z.output`)
- **Client (`ipc.use(service)`):** Call input args are typed with `z.input<InputSchema>` (so defaulted fields like `limit` or `multiple` are optional, and `t.int64()` accepts native `bigint`!); outputs and signal payloads are typed with `z.output<OutputSchema>` (with `t.int64()` decoded to `bigint`).
- **Backend (`createService(service, impl)`):**
  - Handlers receive `z.output<InputSchema>` (defaults applied, strings trimmed, `bigint` decoded).
  - All required `calls` and `streams` are compile-time required; only `optionalCapability: true` members may be `undefined`.
  - If `service` declares any `signals`, `onSubscribe` is **compile-time required** for every signal (default-deny safety).
  - `ctx.emit`, `ctx.emitTo`, and `ctx.revokeSubscriptions` infer exact signal names, topic shapes, and payload shapes directly from `service`.

---

## 3. Rust Proc Macros (`desktop-common-ipc-macros`)

*(Delivered in M5 — zero dependency from the Bun/TS packages.)*

All macros stay strictly local and visible to `rust-analyzer`, expanding exclusively against `desktop_common_ipc::__private` re-exports (`serde`, `serde_json`, `bytes`, `futures`) so contract crates compile cleanly with only `desktop-common-ipc`, `serde`, and `bytes`.

### `#[ipc::dto]` & `#[ipc::newtype]`
- Derives `Debug, Clone, serde::Serialize, serde::Deserialize`.
- Injects `#[serde(rename_all = "camelCase", deny_unknown_fields)]` on structs, and **both** `#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]` on enums (supporting both unit string enums like `ClosedBy` and internally-tagged `#[serde(tag = "kind")]` enums without duplicating attributes).
- Strips `#[ipc(...)]` helper attributes after parsing so `rustc` sees valid standard Rust.
- Synthesizes inherent associated default functions **`Self::__ipc_default_<field>()`** (`#[serde(default = "Self::__ipc_default_<field>")]`) for `#[ipc(default = ...)]` literals — zero module-level symbol collisions when two DTOs in one module share a defaulted field name.
- Rewrites `Option<T>` fields with `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::__private::strict_option")]`:
  - For ordinary `Option<T>`: missing key → `None`, explicit JSON `null` → `INVALID_INPUT`.
  - For `Option<Nullable<T>>`: missing key → `None`, explicit JSON `null` → `Some(Nullable::Null)`, value → `Some(Nullable::Value(v))` (implemented via a `NullableMarker` trait on `strict_option`).
- **`Int64` as a serde newtype:** `pub struct Int64(pub i64)` implements custom `Serialize`/`Deserialize` (strict base-10 decimal string, no leading `+` or whitespace) directly on the type — so `Option<Int64>`, `Nullable<Int64>`, and `Vec<Int64>` work automatically with zero macro field-rewriting! `serde_json::Value` maps to IR `{ kind: 'json' }` (with `IpcValidate` rejecting `__proto__`/`constructor`/`prototype` keys recursively).
- Generates `impl IpcValidate` recursing through `Option<T>`, `Nullable<T>`, `Vec<T>`, nested structs, and enum variants (`trim` via `char::is_whitespace()`, `chars().count()`, `min`/`max`/`range`) plus `impl IpcType` for `export-ts`.
- `#[ipc::newtype]` derives `#[serde(transparent)]` and emits TS `z.string().brand<'ResourceHandle'>()`.

### `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`
- `#[ipc::error_enum]` maps PascalCase variants to `SCREAMING_SNAKE_CASE` wire codes + strict object `details`.
- `#[ipc::signal(name = "listChanged")]` implements `IpcSignalDef` (`const NAME`, `type Topic`, `type Payload`). Binding the signal in `#[ipc::service(name = "todos", signals = [ListAddedSignal, ListChangedSignal])]` in the **same crate** generates `impl IpcSignal for ListChangedSignal { const SERVICE = "todos"; }` (orphan-rule sound, single-service binding enforced by Rust coherence; derives `TodosSubscribeTopic::ListAdded` / `subscribe_list_added` by stripping any trailing `Signal` suffix from the struct ident).
- `#[ipc::client_call(name = "beforeClose", mode = "all")]` mirrors `#[ipc::signal]` with `IpcClientCallDef` / `IpcClientCall` (single-service binding in same crate). `mode = "all"` aggregates per-view results as `Vec<Output>`.

### `#[ipc::service(name = "...", version = 1, ...)]`
Expands in the same module to 5 visible items:
1. **Trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars `async fn` via native **RPITIT only** (`-> impl Future<Output = RpcResult<...>> + Send`) so bare `async fn` impl blocks compile cleanly with zero attribute macros on `impl` blocks.
   - `#[ipc::optional]` methods get an automatic default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Reserved server hooks (`authorize_subscribe`, `is_capability_enabled`) are never exported as RPCs. Omitting `authorize_subscribe` when `signals` is non-empty, or omitting `is_capability_enabled` when `#[ipc::optional]` methods exist, is a **compile-time error** (fail-closed!).
2. **`pub enum TodosOp`** — exhaustive enum of operations for `is_capability_enabled`.
3. **`pub enum TodosSubscribeTopic`** *(when `signals` non-empty)* — enum of signal topics.
4. **`pub struct TodosContract;`** — inherent `pub fn serve<T: TodosService>(svc: T) -> BoxedService` calling `desktop_common_ipc::BoxedService::__new(...)` (boxes futures *inside* the local generated `__private::ErasedService` adapter, 100% orphan-rule & cross-crate sound!) + `impl ServiceSpec` for `export-ts`.
5. **`pub struct TodosClient`** — cloneable `Arc`-backed typed client; generated `write_stream` accepts `impl IntoByteStream` (implemented for `tokio::sync::mpsc::Receiver<Bytes>` and `RpcStream<Bytes>`) and returns a `CallFuture` supporting `.with_cancel(&token)` / `.with_timeout(dur)`.

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter::new().service::<TodosContract>().run()` supports both `--ts <path>` (write) and `--check <path>` (exit non-zero on drift in CI):
- Topologically sorts named DTOs (alphabetical tie-break, `\n` line endings).
- Emits `export const <camelName>Service = defineService('<name>', { version: 1, ... })` (e.g., `export const todosService`) + `export type ... = z.infer<typeof ...>` matching hand-authored Bun contracts 1:1.
- Verified in CI by compiling generated `.ts` directly against the frozen frontend examples and comparing normalized structural `ServiceDesc` IR against hand-authored TS contracts.
