# Contracts, Portable Schema Rules & Optional Rust → TS Export

Independent, composable per-service contracts work **zero-codegen** in Bun/TS monorepos (frontend and backend import the exact same `.ts` file) and via **single-command deterministic export** in the optional Rust track.

---

## 1. Normalized Portable Schema IR

Rather than demanding impossible nominal metadata from erased TypeScript types (like `.brand<'ResourceHandle'>()` or variable names on `const TodoList = z.object(...)`), cross-language conformance compares a **normalized structural IR** representing exact wire semantics (single representation for `optional` and `defaultValue`, refs inlined, nominal brand/newtype names stripped):

```ts
export type SchemaNode =
  | { kind: 'unit' }
  | { kind: 'bool' }
  | { kind: 'string'; trim?: boolean; minChars?: number; maxChars?: number }
  | { kind: 'int53'; min?: number; max?: number }
  | { kind: 'int64'; min?: string; max?: string } // decimal string bounds
  | { kind: 'f64' }
  | { kind: 'bytes' }
  | { kind: 'nullable'; inner: SchemaNode }       // explicit JSON null allowed
  | { kind: 'array'; item: SchemaNode }
  | { kind: 'object'; fields: FieldDesc[] }       // always strict (recursively rejects unknown keys)
  | { kind: 'taggedUnion'; tag: string; variants: VariantDesc[] };

export interface FieldDesc {
  name: string;         // camelCase wire key
  schema: SchemaNode;
  optional: boolean;    // key may be absent (explicit null rejected unless schema.kind === 'nullable')
  defaultValue?: unknown;
}
```

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 covers `z.object`, `z.array`, `z.string`, `z.boolean`, `z.number`, `z.discriminatedUnion`, `z.literal`, `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()`. The `t.*` helpers ensure exact wire semantics and Unicode-scalar parity with optional Rust:

| Helper | Wire Encoding | Runtime Validation |
| :--- | :--- | :--- |
| `t.bytes()` | Binary attachment (`0x02`) or raw `STREAM_CHUNK` (`0x01`) | `v instanceof Uint8Array` |
| `t.int53(opts?)` | JSON number | `Number.isSafeInteger(v)` + optional `min`/`max`/`default` |
| `t.int64(opts?)` | JSON decimal string | Strict signed 64-bit integer string `[-2^63, 2^63-1]` → parsed to `bigint` (serialized back to decimal string on send) |
| `t.string({ minChars?, maxChars? })` | JSON UTF-8 string | Counts Unicode scalar values (rejects lone UTF-16 surrogates, matches Rust `str::chars().count()`) |
| `t.trimmedString({ minChars?, maxChars? })` | JSON UTF-8 string | Trims Unicode whitespace, then checks scalar `minChars`/`maxChars` |

*(Each helper attaches a non-enumerable `Symbol.for('mrowr.ipc.portable')` tag onto the Zod schema.)*

### Allowlist Zod 4 Walker (`defineService(name, def)`)
Runs once at module import (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (`^[a-z][a-zA-Z0-9_-]*$`) and `version` (positive safe integer).
2. Walks every schema node using an **explicit allowlist** (rejecting anything unknown with a clear `ContractError` including the exact field path):
   - **Allowed:** `t.*` tagged helpers, `z.string()` *(without `.min()`/`.max()` UTF-16 checks — use `t.string({ minChars })` instead)*, `z.boolean()`, `z.number()` *(finite `f64`)*, `z.literal(string)`, `z.array(T)`, `z.object(...)`, `z.discriminatedUnion(tag, [...])`, `.optional()`, `.nullable()`, `.default(jsonLiteral)`, `.brand<T>()`.
   - **Rejected immediately:** `.refine()`, `.superRefine()`, `.transform()`, `z.date()`, `z.map()`, `z.set()`, `z.union()`, `z.record()`, `z.any()`, `z.unknown()`, non-object call/topic inputs.
3. **Recursive strict decode:** Recursively wraps every `z.object(...)` inside request/topic schemas (including nested objects and discriminated-union variants) with `.strict()` so unknown wire fields fail with `INVALID_INPUT`.
4. **Binary field detection:** Records a boolean `hasBytes` per call/reply/event schema so non-binary messages skip binary-attachment scanning completely (fast path: plain `JSON.stringify` / `JSON.parse`).

### Exact TS Inference (`z.input` vs `z.output`)
- **Client (`ipc.use(service)`):** Call input args are typed with `z.input<InputSchema>` (so defaulted fields like `limit` or `multiple` are optional for callers!); outputs and signal payloads are typed with `z.output<OutputSchema>` (with `t.int64()` decoded to `bigint`).
- **Backend (`createService(service, impl)`):**
  - Handlers receive `z.output<InputSchema>` (defaults applied, strings trimmed!).
  - All required `calls` and `streams` are compile-time required; only `optionalCapability: true` members may be `undefined`.
  - If `service` declares any `signals`, `onSubscribe` is **compile-time required** for every signal (default-deny safety).
  - `ctx.emit`, `ctx.emitTo`, and `ctx.revokeSubscriptions` infer exact signal names, topic shapes, and payload shapes directly from `service`.

---

## 3. Optional Rust Proc Macros (`desktop-common-ipc-macros`)

*(Part of Optional Track R1 — zero dependency from the Bun/TS packages.)*

All macros stay strictly local and visible to `rust-analyzer`:

### `#[ipc::dto]` & `#[ipc::newtype]`
- Derives `Debug, Clone, serde::Serialize, serde::Deserialize`.
- Injects `#[serde(rename_all = "camelCase", deny_unknown_fields)]` on structs, and **both** `#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]` on enums (merging cleanly with user `#[serde(tag = "kind")]` without duplicating attributes).
- Strips `#[ipc(...)]` helper attributes after parsing so `rustc` sees valid standard Rust.
- Synthesizes `#[serde(default = "__ipc_default_<field>")]` functions for `#[ipc(default = ...)]` literals.
- Rewrites `Option<T>` fields with `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::__private::strict_option")]` (rejects explicit JSON `null`; `Nullable<T>` permits `null`).
- Rewrites `Int64` fields to serialize/deserialize as validated base-10 decimal strings (matching TS `t.int64()`).
- Generates `impl IpcValidate` recursing through `Option<T>`, `Nullable<T>`, `Vec<T>`, nested structs, and enum variants (`trim`, `chars().count()`, `min`/`max`/`range`) plus `impl IpcType` for `export-ts`.
- `#[ipc::newtype]` derives `#[serde(transparent)]` and emits TS `z.string().brand<'ResourceHandle'>()`.

### `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`
- `#[ipc::error_enum]` maps PascalCase variants to `SCREAMING_SNAKE_CASE` wire codes + structured `details`.
- `#[ipc::signal(name = "listChanged")]` implements `IpcSignalDef` (`const NAME`, `type Topic`, `type Payload`). Binding the signal in `#[ipc::service(name = "todos", signals = [ListAddedSignal, ListChangedSignal])]` in the **same crate** generates `impl IpcSignal for ListChangedSignal { const SERVICE = "todos"; }` (orphan-rule sound; derives `TodosSubscribeTopic::ListAdded` / `subscribe_list_added` by stripping any trailing `Signal` suffix from the struct ident).
- `#[ipc::client_call(name = "beforeClose", mode = "all")]` mirrors `#[ipc::signal]` with `IpcClientCallDef` / `IpcClientCall`, keeping full parity with the frozen Rust guide and built-in `HostService`.

### `#[ipc::service(name = "...", version = 1, ...)]`
Expands in the same module to 5 visible items:
1. **Trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars `async fn` via native **RPITIT only** (`-> impl Future<Output = RpcResult<...>> + Send`) so bare `async fn` impl blocks compile cleanly with zero attribute macros on `impl` blocks.
   - `#[ipc::optional]` methods get an automatic default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Reserved server hooks (`authorize_subscribe`, `is_capability_enabled`) are never exported as RPCs. Omitting `authorize_subscribe` when `signals` is non-empty, or omitting `is_capability_enabled` when `#[ipc::optional]` methods exist, is a **compile-time error** (fail-closed!).
2. **`pub enum TodosOp`** — exhaustive enum of operations for `is_capability_enabled`.
3. **`pub enum TodosSubscribeTopic`** *(when `signals` non-empty)* — enum of signal topics.
4. **`pub struct TodosContract;`** — inherent `pub fn serve<T: TodosService>(svc: T) -> BoxedService` calling `desktop_common_ipc::__private::BoxedService::new(...)` (boxes futures *inside* the generated `ErasedService` adapter, 100% orphan-rule & cross-crate sound!) + `impl ServiceSpec` for `export-ts`.
5. **`pub struct TodosClient`** — cloneable `Arc`-backed typed client; generated `write_stream` accepts `impl IntoByteStream` (implemented for `tokio::sync::mpsc::Receiver<Bytes>` and `RpcStream<Bytes>`) and returns a `CallFuture` supporting `.with_cancel(&token)` / `.with_timeout(dur)`.

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter::new().service::<TodosContract>().run()` emits a clean, deterministic TS module directly to the package entry point (`--ts web/packages/todos-contract/src/index.ts`, with `--check` exiting non-zero on drift in CI):
- Topologically sorts named DTOs (alphabetical tie-break, `\n` line endings).
- Emits `defineService('todos', { version: 1, ... })` + `export type ... = z.infer<typeof ...>` matching hand-authored Bun contracts 1:1.
- Verified in CI by compiling generated `.ts` directly against the frozen frontend examples and comparing normalized structural wire IR against hand-authored TS contracts.
