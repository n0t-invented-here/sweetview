# Contracts, Portable Schema IR & Rust → TS Codegen

Independent, composable per-service contracts work **zero-codegen** in TS↔TS monorepos and via **single-command deterministic export** in Rust→TS workspaces — with zero intermediate `.proto`/`.idl` files.

---

## 1. Canonical Portable Schema IR

Both TypeScript (`defineService`) and Rust (`#[ipc::service]` + `#[ipc::dto]`) produce the exact same structural IR (`ServiceDescriptor`), enabling 1:1 validation parity, Rust → TS export, and cross-language conformance checks.

```ts
export type SchemaNode =
  | { kind: 'unit' }
  | { kind: 'bool' }
  | { kind: 'string'; trim?: boolean; minChars?: number; maxChars?: number }
  | { kind: 'int53'; min?: number; max?: number; default?: number }
  | { kind: 'int64'; min?: string; max?: string; default?: string } // decimal string in JSON IR
  | { kind: 'f64' }
  | { kind: 'bytes' }
  | { kind: 'option'; inner: SchemaNode }     // absent key vs present (never explicit null)
  | { kind: 'nullable'; inner: SchemaNode }   // explicit null vs value
  | { kind: 'array'; item: SchemaNode }
  | { kind: 'newtype'; name: string; inner: SchemaNode }
  | { kind: 'object'; name?: string; fields: FieldDesc[] } // always strict (unknown fields rejected)
  | { kind: 'taggedUnion'; name?: string; tag: string; variants: VariantDesc[] }
  | { kind: 'ref'; name: string };

export interface FieldDesc {
  name: string;        // camelCase wire key
  schema: SchemaNode;
  optional: boolean;
  defaultValue?: unknown;
}

export interface ServiceDescriptor {
  name: string;
  version: number;     // positive integer major version
  optionalService?: boolean;
  types: Record<string, SchemaNode>;
  errors: Record<string, SchemaNode>;
  calls: Record<string, { input: SchemaNode; output: SchemaNode; optional?: boolean }>;
  streams: Record<string, {
    direction: 'server-to-client' | 'client-to-server';
    input: SchemaNode;
    chunk: SchemaNode;
    output?: SchemaNode;
    maxBytes?: number;
  }>;
  signals: Record<string, { topic: SchemaNode; payload: SchemaNode }>;
  clientCalls?: Record<string, {
    mode: 'single' | 'stack' | 'all';
    input: SchemaNode;
    output: SchemaNode;
  }>;
}
```

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 schemas cover `z.object`, `z.array`, `z.string`, `z.boolean`, `z.discriminatedUnion`, `z.literal`, `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()`. The `t.*` helpers fill the exact gaps where JS/Zod differs from Rust:

| Helper | Runtime Behavior | IR Node |
| :--- | :--- | :--- |
| `t.bytes()` | `z.instanceof(Uint8Array)` | `{ kind: 'bytes' }` |
| `t.int53(opts?)` | `Number.isSafeInteger(v)` + `min`/`max` + optional `default` | `{ kind: 'int53', ... }` |
| `t.int64(opts?)` | Accepts `bigint` (or safe-int `number` coerced to `BigInt` on CBOR decode); enforces signed 64-bit bounds `[-2^63, 2^63-1]` | `{ kind: 'int64', ... }` |
| `t.string({ minChars?, maxChars? })` | Counts **Unicode scalar values** (`countScalars(s)` iterating code points, matching Rust `str::chars().count()`, NOT UTF-16 `.length`) | `{ kind: 'string', minChars, maxChars }` |
| `t.trimmedString({ minChars?, maxChars? })` | Trims Unicode whitespace first, then checks scalar `minChars`/`maxChars` (matching Rust `#[ipc(trim, min_chars, max_chars)]`) | `{ kind: 'string', trim: true, ... }` |

Each `t.*` helper attaches a non-enumerable `Symbol.for('mrowr.ipc.portable')` metadata tag onto the Zod schema.

### Startup Validation in `defineService(name, def)`
Runs once when the contract module is imported (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (`^[a-z][a-zA-Z0-9_-]*$`) and `version` (positive safe integer).
2. Walks every Zod node in `calls`, `streams`, `signals`, `errors`, `clientCalls`:
   - Recognizes symbol-tagged `t.*` helpers first.
   - Maps standard Zod 4 primitives/objects/arrays/unions/optionals/nullables/defaults/brands into `SchemaNode`.
   - **Immediately throws `ContractError` with field path** if it encounters non-portable nodes: custom `.refine()`/`.superRefine()`/`.transform()`, `z.date()`, `z.map()`, `z.set()`, `z.symbol()`, `z.any()`, `z.unknown()`, or non-object top-level call inputs.
3. Wraps every request `z.object(...)` with `.strict()` so unknown wire fields fail with `RpcError('INVALID_INPUT')`.
4. Rejects `null` passed to `.optional()` (absent-only) fields unless `.nullable()` is also declared — matching Rust's `Option<T>` vs `Nullable<T>`.
5. Returns an immutable `ServiceContract` carrying `{ name, version, descriptor, schemas, __types }` (phantom type carriers for `ipc.use(service)`, `createService(service, impl)`, `capabilities.has(service, member)`, `allowService(service, grant)`, and `isRpcError(err, service)`).

### Type-Level Guarantees in TS
- `createService(todosService, impl)` uses mapped types over `todosService`:
  - All required `calls` and `streams` are **compile-time required**; only `optionalCapability: true` members may be `undefined`.
  - If `todosService` declares any `signals`, `onSubscribe` is **compile-time required** with an entry for every signal (default-deny safety!).
  - `ctx.emit` / `ctx.emitTo` / `ctx.revokeSubscriptions` infer exact signal names, topic shapes, and payload shapes from `todosService`.
- `ipc.use(todosService)` returns a `Proxy` typed identically from the same phantom types — zero codegen, instant Go-to-Definition.

---

## 3. Rust Proc Macros (`desktop-common-ipc-macros`)

All macros stay strictly local and predictable so `rust-analyzer` and AI agents see every type and method clearly:

### `#[ipc::dto]` & `#[ipc::newtype]`
- Derives `Debug, Clone, serde::Serialize, serde::Deserialize`.
- Injects `#[serde(rename_all = "camelCase", deny_unknown_fields)]` — inspects existing `#[serde(...)]` attributes first so user `#[serde(tag = "kind")]` merges cleanly without duplicate `rename_all` compile errors.
- Rewrites `Option<T>` fields with `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::serde_ext::strict_option")]` so explicit CBOR `null` returns `INVALID_INPUT` (while `Nullable<T>` allows `null`).
- Parses `#[ipc(trim, min_chars = N, max_chars = M, min = A, max = B, range = A..=B, default = V)]`:
  - Generates `impl IpcValidate for Foo` running trimming & scalar/bounds checks (`s.trim()`, `s.chars().count()`, range bounds) **before** handlers execute.
  - Generates `impl IpcType for Foo` returning its `SchemaNode` + registering named dependencies into a `TypeRegistry` for `export-ts`.
- `#[ipc::newtype]` wraps a single-field tuple struct (`pub struct ResourceHandle(pub String)`) with `#[serde(transparent)]` + `IpcType` emitting `{ kind: 'newtype', name: "ResourceHandle", inner }`.

### `#[ipc::error_enum]` & `#[ipc::signal]`
- `#[ipc::error_enum]` converts each PascalCase variant (`ListLimitReached { max: Int53 }`) to `SCREAMING_SNAKE_CASE` wire code (`"LIST_LIMIT_REACHED"`) and implements `IpcErrorEnum` + `IpcType` for its structured `details` map.
- `#[ipc::signal(name = "listChanged")]` implements `IpcSignalDef` (`const NAME`, `type Topic`, `type Payload`). Then `#[ipc::service(name = "todos", signals = [ListAddedSignal, ListChangedSignal])]` generates `impl IpcSignal for ListChangedSignal { const SERVICE: &'static str = "todos"; }` in the same crate (100% orphan-rule legal!). That binds the service name once with zero repetition while letting both `ctx.emit::<ListChangedSignal>(...)` and `SubscriptionFilter::topic::<ListChangedSignal>(...)` know `(SERVICE, NAME)` at compile time:
  ```rust
  pub trait IpcSignalDef: 'static {
      const NAME: &'static str;
      type Topic: IpcType + Serialize + DeserializeOwned + Send + Sync;
      type Payload: IpcType + Serialize + DeserializeOwned + Send + Sync;
  }
  pub trait IpcSignal: IpcSignalDef {
      const SERVICE: &'static str;
  }
  ```

### `#[ipc::service(name = "...", version = 1, error = ..., signals = [...])]`
Expands in the same module to 5 explicit, visible items (never deletes user trait methods, never invents hidden `supports_*` methods):

1. **The trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars each `async fn` to `fn ...(&self, ...) -> impl Future<Output = RpcResult<...>> + Send` (or `Pin<Box<dyn Future + Send + '_>>` for clean dyn-dispatch inside `serve`).
   - Any method tagged `#[ipc::optional]` gets a default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Recognizes two optional reserved server-side hooks by name (never exported as RPC methods):
     - `authorize_subscribe(&self, topic: TodosSubscribeTopic, ctx: &Ctx) -> RpcResult<bool>` — **compile error** if `signals = [...]` is non-empty and this method is omitted!
     - `is_capability_enabled(&self, op: FilesOp, session: &SessionInfo) -> bool` — defaults to returning `true` for all implemented ops if omitted.
2. **`pub enum TodosOp`** — one PascalCase variant per RPC/stream/signal member (used by `is_capability_enabled` for exhaustive compile-time matching).
3. **`pub enum TodosSubscribeTopic`** *(only when `signals` is non-empty)* — one variant per declared signal wrapping its `Topic` struct.
4. **`pub struct TodosContract;`** — zero-sized marker implementing `ServiceSpec`:
   - `pub fn serve<T: TodosService>(service: T) -> BoxedService` — wraps `Arc<T>` into a type-erased `BoxedService` dispatch table. Because `TodosContract` is local to the contract crate, `serve` is a plain inherent method with **zero Rust orphan-rule conflicts**, even if one backend struct implements multiple service traits!
   - `fn descriptor() -> ServiceDescriptor` — drives `cli::Exporter` and router capability introspection.
5. **`pub struct TodosClient`** — cloneable thin `Arc<ClientInner>` handle implementing `ServiceClient` with typed async methods (`create_list`, `write_stream`, `subscribe_list_changed`, etc.) returning call futures supporting `.with_cancel(&token)` / `.with_timeout(dur)`.

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter` takes any set of `ServiceSpec` types (one crate or an entire workspace):

```rust
// crates/todos-contract/src/bin/export-ts.rs
fn main() -> Result<(), Box<dyn std::error::Error>> {
    desktop_common_ipc::cli::Exporter::new()
        .service::<todos_contract::TodosContract>()
        .run()
}
```

### Generation Pipeline
1. Collects `ServiceDescriptor` for each registered `ServiceSpec` and topologically sorts all named `types` (alphabetical tie-breaking so output is 100% deterministic across OSes and Rust versions).
2. Emits a self-contained, formatted TypeScript module:
   ```ts
   // AUTO-GENERATED by desktop-common-ipc export-ts. DO NOT EDIT.
   import { defineService, t } from '@mrowr/desktop-common-ipc';
   import { z } from 'zod';

   export const TodoList = z.object({
     id: z.string(),
     name: z.string(),
     itemCount: t.int53({ min: 0, max: 4294967295 }),
   });
   export type TodoList = z.infer<typeof TodoList>;
   // ...
   export const todosService = defineService('todos', {
     version: 1,
     // ...
   });
   ```
3. CLI modes:
   - `--ts <path>`: writes output atomically (temp file + rename), normalizing to `\n`.
   - `--check <path>`: compares normalized in-memory output against `<path>`; prints a concise diff and exits with code `1` on drift (for CI).
   - `--ir <path>` *(optional, for conformance tests)*: writes canonical JSON `ServiceDescriptor` so TS↔Rust conformance tests can diff the IR directly!
