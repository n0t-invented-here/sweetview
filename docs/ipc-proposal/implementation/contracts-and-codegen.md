# Contracts, Portable Schema Rules & Rust → TS Export

Independent, composable per-service contracts work **zero-codegen** in Bun/TS monorepos (frontend and backend import the exact same `.ts` file) and via **single-command deterministic export** in Rust workspaces.

---

## 1. Named Export Graph & Structural Conformance IR

Rust's `IpcType` / `ServiceSpec` maintains a **named export graph** (retaining named DTO identifiers, `#[ipc::newtype]` brand names like `ResourceHandle`, and topological declaration order) for generating clean TypeScript via `export-ts`. For cross-language conformance checks (M0/M5), **`deriveServiceDesc(service)`** (delivered in M0 in `@mrowr/desktop-common-ipc`) and Rust's `ServiceSpec::to_service_desc()` derive a canonical structural `ServiceDesc` IR on demand by inlining named refs, stripping brands/names, sorting `fields` by `name`, and normalizing ALL integer type bounds (`u8`..`i32` implicit bounds AND `Int53` / `t.int53()` default bounds `±9007199254740991`) into one canonical form. **Recursive DTOs are unsupported** (`SchemaNode` is a finite acyclic DAG; cycles are detected via an **on-stack ancestor set** in both TS and Rust, allowing shared DTOs like `TodoItem` reused across union variants while rejecting true recursion with `ContractError` / diagnostic error).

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
  errors: Record<string, SchemaNode>; // SCREAMING_SNAKE_CASE domain codes (cannot collide with standard RpcError codes) -> object details (or unit: `z.object({})` / `undefined`)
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
    output: SchemaNode;               // per-handler output (wire reply for mode='all' is Output[])
    optionalCapability?: boolean;
  }>;
}
```

### Shared Core `ResourceHandle` & Canonical `hostService` Contract (`name: 'host', version: 1`)
Both `@mrowr/desktop-common-ipc` (merged `export const ResourceHandle = z.string().brand<'ResourceHandle'>(); export type ResourceHandle = z.infer<typeof ResourceHandle>;`) and `desktop-common-ipc` (`#[ipc::newtype] pub struct ResourceHandle(pub String)`) export the shared **`ResourceHandle`** newtype, reused cleanly by both `hostService` and `filesService`. `hostService` / `desktop_common_ipc::host::HostService` implements this exact descriptor (all members are `optionalCapability: true`, advertised in `welcome.services.host.members` whenever enabled by the mounted host service):

| Member | Kind | Optional? | Input / Topic | Output / Payload |
| :--- | :--- | :---: | :--- | :--- |
| `openView` | `call` | Yes | `{ route: string, target: 'dialog' \| 'window' \| 'tab' }` | `{ viewId: string }` |
| `closeView` | `call` | Yes | `{ result?: JsonValue }` | `unit` |
| `awaitViewClosed` | `call` | Yes | `{ viewId: string }` | `{ closedBy: 'app' \| 'dismissed' \| 'crashed', result?: JsonValue }` |
| `filesDropped` | `signal` | Yes | `{}` (`EmptyTopic`) | `{ handles: ResourceHandle[] }` |
| `saveRequested` | `clientCall` (`stack`) | Yes | `unit` *(omitted `i` on wire)* | `{ handled: boolean }` |
| `beforeClose` | `clientCall` (`all`) | Yes | `unit` *(omitted `i` on wire)* | `{ allow: boolean, reason?: string }` *(wire aggregate: `BeforeCloseRes[]`, never empty `[]` — zero handlers reply `NO_HANDLER`)* |
| `backRequested` | `clientCall` (`stack`) | Yes | `unit` *(omitted `i` on wire)* | `{ handled: boolean }` |

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 covers `z.object`, `z.array`, `z.string`, `z.boolean`, `z.number`, `z.enum`, `z.discriminatedUnion` (with `z.literal(string)` tag fields), `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()` *(note: Zod 4 erases `.brand<T>()` at runtime with no wrapper node)*. `@mrowr/desktop-common-ipc` ships **ESM-only** with `zod` as a `peerDependency` and shares internal registries from a single shared internal module across root and `/react` subpaths so `WeakMap` instances never duplicate under bundlers.

| Helper | TS Input (`z.input`) | TS Output (`z.output`) | Wire Encoding | Runtime Validation |
| :--- | :--- | :--- | :--- | :--- |
| `t.bytes()` | `Uint8Array` | `Uint8Array` | Raw `0x01` `STREAM_CHUNK` (v0.1: `stream.chunk` only) | `v instanceof Uint8Array` |
| `t.int53(opts?)` | `number` *(or `number \| undefined` if `default` set)* | `number` | JSON integer number | `Number.isSafeInteger(v)` + optional `min`/`max`/`default` (registers base schema in `WeakMap` and returns `base.default(...)` when `default` provided so wrapper order is unified!) |
| `t.int64(opts?)` | `bigint` *(or `bigint \| undefined` if `default` set)* | `bigint` | Canonical JSON decimal string (`[-2^63, 2^63-1]`) | Validates `bigint` bounds in TS domain; registers base schema in `WeakMap` and returns `base.default(...)` when `default` provided; compiled codec transcodes `bigint <-> decimal string` at wire boundary |
| `t.string({ minChars?, maxChars? })` | `string` | `string` | JSON UTF-8 string | Counts Unicode scalar values (`str::chars().count()`); rejects lone surrogates on outbound send via portable `isWellFormedString(s)` (`s.isWellFormed()` with charCode fallback) |
| `t.trimmedString({ minChars?, maxChars? })` | `string` | `string` | JSON UTF-8 string | Linear-time O(n) start/end scan stripping **Unicode `White_Space`** (single-char `/^\p{White_Space}$/u` test — matches Rust `char::is_whitespace()`, NOT stripping `\uFEFF`, zero backtracking), validates scalar bounds |
| `t.json()` | `JsonValue` | `JsonValue` | Any finite JSON value (`depth <= 64`) | Accepts all finite JSON numbers; rejects `NaN`/`Infinity`, non-plain objects, and `__proto__` keys (forbidden inside `signal.topic`) |

*(Each `t.*` helper registers its exact base schema instance in a **shared internal `WeakMap<ZodType, PortableMeta>`** — chaining `.min()`/`.max()`/`.refine()`/`.transform()` creates a new Zod instance absent from the `WeakMap`, immediately caught and rejected by the walker!)*

### Allowlist Zod 4 Walker (`defineService(name, def)`)
Runs once at module import (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (`^[a-z][a-zA-Z0-9_-]*$`), `version` (integer `1..=4_294_967_295`, matching Rust `u32`), unique member names across `calls`/`streams`/`signals`/`clientCalls`, rejects reserved proxy names (`on`, `handle`, `then`, `constructor`, `__proto__`, `toJSON`), rejects domain error codes colliding with standard `RpcError` codes (`INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `NO_HANDLER`, `CONFLICT`, `CAPABILITY_UNAVAILABLE`, `VERSION_MISMATCH`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `CANCELLED`, `TIMEOUT`, `DISCONNECTED`, `INTERNAL`), accepts unit domain errors written as `z.object({})` or `undefined` in the `errors` map, enforces **`mode: 'stack'` client calls declare output `{ handled: z.boolean() }`**, and **rejects `t.json()` anywhere inside `signal.topic`**.
2. Walks every schema node using an **on-stack `ancestors` Set** (add on enter, delete on exit — accepts shared DAG DTOs like `TodoItem` while rejecting cyclic recursion) and an **explicit node + configuration allowlist** (throwing `ContractError` with exact field path on anything unknown):
   - **Allowed leaf/container nodes (rejecting extra checks, coercion `z.coerce.*`, `.passthrough()`, `.catchall(...)`!):** `t.*` base helpers registered in `WeakMap`, plain `z.string()`, `z.boolean()`, plain `z.number()` *(finite `f64`)*, `z.enum([...])`, `z.array(T)` *(zero `.min()`/`.max()`/`.refine()` checks)*, `z.object(...)` *(default strip mode, zero `.refine()`/`.passthrough()`/`.catchall()`)*, `z.discriminatedUnion(tag, [...])` *(with `z.literal(string)` strictly on the `tag` discriminator field)*.
   - **Strict wrapper order & frozen definition-time defaults (matching Zod 4's accessor!):** `inner.nullable()` allowed anywhere *(zero attached checks)*; **strictly on object field schemas (`FieldDesc`)**, `.optional()` or `.default(...)` may wrap `inner` or `inner.nullable()` (rejecting `.optional().nullable()`, double `.optional()`, `.default()` on `.optional()`, `t.int53({ default: 1 }).optional()`, or `.optional()`/`.default()` inside `z.array(...)` or top-level inputs). **Defaults are evaluated once and frozen at `defineService` time** (reading Zod 4's default value once, validating it is a primitive/`bigint`/`null` matching the inner schema, and storing that frozen value in both the compiled codec and IR — never re-invoking default functions per request!).
   - **Rejected immediately:** standalone `z.literal(...)` outside discriminated-union tags, `.refine()`, `.superRefine()`, `.transform()`, `z.coerce.*`, `z.date()`, `z.map()`, `z.set()`, `z.union()`, `z.record()`, `z.any()`, `z.unknown()`, non-object call/topic inputs, `t.json()` inside `signal.topic`, and `t.bytes()` anywhere outside `stream.chunk`.
3. **Single compiled codec owner & boundary strictness:** Pre-compiles one schema-directed wire-to-domain and domain-to-wire codec per operation/error/signal at `defineService` time:
   - **Requests, topics, and error details (BOTH TS and Rust):** Strictly rejects unknown wire keys (`INVALID_INPUT`), applies frozen defaults, trims strings, and transcodes `t.int64()` decimal strings to `bigint` (including domain error `e.details` on client decode).
   - **Outputs & signal payloads:** Because v0.1 contracts bump integer `version` on schema changes, Rust DTOs use `deny_unknown_fields` cleanly across both input and output roles; TS server encode strips extra properties from returned repo rows so only declared fields cross the wire, and TS client decode strips/ignores extra properties gracefully (tested with shared DTOs in both roles).

### Exact TS Inference (`z.input` vs `z.output`)
- **Client (`ipc.use(service)`):** Call inputs are typed with `z.input<InputSchema>` (defaulted fields optional; `t.int64()` accepts native `bigint`; zero-input calls allow omitting arg or passing `{}` before options); outputs, signal payloads, and narrowed domain error `details` (`isRpcError(err, service)`) are typed with `z.output<Schema>`.
- **Backend (`createService(service, impl)`):**
  - Handlers receive `z.output<InputSchema>` (defaults applied, strings trimmed, `bigint` decoded).
  - All required `calls` and `streams` are compile-time required; only `optionalCapability: true` members may be `undefined`.
  - If `service` declares any `signals`, `onSubscribe` is **compile-time required** for every signal (default-deny safety).
  - `ctx.emit`, `ctx.emitTo`, and `ctx.revokeSubscriptions` infer exact signal names, topic shapes, and payload shapes directly from `service`.

---

## 3. Rust Proc Macros (`desktop-common-ipc-macros`, MSRV 1.82)

*(Delivered in M5 — zero dependency from the Bun/TS packages.)*

All macros stay strictly local and visible to `rust-analyzer`, expanding against `desktop_common_ipc::__private` re-exports (`serde`, `serde_json`, `bytes`, `futures_core`, `futures_util`, `IpcDeserialize`, `StackHandled`, and `ClientHandle` wrapping `Arc<dyn ClientDispatcher>`!) so standalone contract crates compile and link cleanly with `desktop-common-ipc = "0.1"` (minimal default features — zero `cap-std`/`hmac`/`sha2`/`tokio/fs`), `serde`, and `bytes`. Crate-internal `HostService` uses `extern crate self as desktop_common_ipc;`.

### Rust Type → Portable IR Mapping

| Rust Type | Portable IR `SchemaNode` | Wire Notes |
| :--- | :--- | :--- |
| `()` *(op input/output & `#[ipc::client_call]` descriptor `input` ONLY — rejected as `#[ipc::dto]` field!)* | `{ kind: 'unit' }` | Omitted `i` / omitted `o` |
| `bool` | `{ kind: 'bool' }` | JSON boolean |
| `String` | `{ kind: 'string' }` | Valid UTF-8; `#[ipc(trim, min_chars, max_chars)]` |
| `u8`/`u16`/`u32`/`i8`/`i16`/`i32` | `{ kind: 'int53', min, max }` | Implicit type bounds + optional `#[ipc(min, max, range)]`; `IpcDeserialize` accepts integral finite JSON numbers (`1` or `1.0`, `-0.0` → `0`) across primitives, `Option`, `Vec`, `Nullable`, and tagged enums |
| `Int53` (`pub struct Int53(pub i64)`) | `{ kind: 'int53', min, max }` | Default bounds `±9007199254740991` (matching `t.int53()`); implements `TryFrom<u64>` / `TryFrom<usize>`; `IpcDeserialize` accepts integral safe JSON numbers (`1` or `1.0`) and always serializes as integer token |
| `Int64` (`pub struct Int64(pub i64)`) | `{ kind: 'int64', min, max }` | Custom serde: canonical base-10 decimal string (`/^-?(0\|[1-9][0-9]*)$/`) |
| `f64` | `{ kind: 'f64' }` | Finite JSON number (`IpcValidate` enforces `f64::is_finite()` AND canonicalizes `-0.0 -> +0.0` on both decode and encode so `serde_json` never emits `"-0.0"`) |
| `serde_json::Value` | `{ kind: 'json' }` | Finite JSON value (`depth <= 64`, forbidden in `signal.topic`); accepts all finite JSON numbers; `IpcValidate` rejects `__proto__` keys & non-finite numbers and canonicalizes `-0.0 -> +0.0` recursively |
| `Nullable<T>` | `{ kind: 'nullable', inner }` | Explicit JSON `null` or `T` |
| `Option<T>` *(struct/variant field only)* | `FieldDesc.optional = true` | Absent = `None`; explicit `null` rejected unless `T` is `Nullable<U>` or `serde_json::Value` |
| `Vec<T>` | `{ kind: 'array', item }` | JSON array (`Option<T>` or `()` as `Vec` item rejected at macro time) |
| `#[ipc::newtype] struct Foo(pub String)` | Inner `SchemaNode` (keeps name in export graph) | `#[serde(transparent)]`, exports TS `.brand<'Foo'>()` |
| `#[ipc::dto]` unit enum / `#[serde(tag = "...")]` enum | `{ kind: 'enum' }` / `{ kind: 'taggedUnion' }` | `camelCase` variant & field names (tuple / untagged struct variants rejected at macro time) |

### `#[ipc::dto]` & `#[ipc::newtype]`
- Derives `Debug, Clone, serde::Serialize, serde::Deserialize` (generic DTO structs/enums, tuple enum variants, `()` fields on `#[ipc::dto]`, `Option<Option<T>>`, and `#[ipc(default = ...)]` on `Option<T>` are rejected at macro time).
- Injects `#[serde(rename_all = "camelCase", deny_unknown_fields)]` on structs, and **both** `#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]` on enums (merging cleanly with allowed user `#[serde(tag = "...")]`; rejects conflicting user `#[serde(...)]` rename/untagged attrs).
- Strips `#[ipc(...)]` helper attributes after parsing so `rustc` sees valid standard Rust.
- **Concrete-type default helpers:** Synthesizes inherent associated functions on the **concrete type name** — e.g. `#[serde(default = "SearchReq::__ipc_default_limit")]` for structs and `#[serde(default = "MyEnum::__ipc_default_variant_field")]` for enum variants (NEVER `Self::`, which resolves to Serde's generated visitor impl).
- **Hidden `IpcDeserialize<'de>` & zero-specialization `strict_option`:**
  - `desktop_common_ipc::__private::IpcDeserialize<'de>` is implemented for `u8..i32` (accepting integral finite `f64` in bounds with `-0.0 -> 0`), `Int53`, `Int64`, `bool`, `String`, `f64`, `serde_json::Value`, `Vec<T: IpcDeserialize>`, `Nullable<T: IpcDeserialize>`, and every `#[ipc::dto]`/`#[ipc::newtype]` type.
  - Non-`Option` fields in `#[ipc::dto]` emit `#[serde(deserialize_with = "desktop_common_ipc::__private::ipc_deserialize")]`.
  - `Option<T>` fields emit `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::__private::strict_option")]`, where `strict_option::deserialize` delegates directly to **`T::ipc_deserialize(d).map(Some)`** — giving BOTH `Option<u32>` `1.0` parity AND non-null `Option<String>` rejection (while allowing `Option<Nullable<T>>` / `Option<Value>`) in stable Rust with zero marker traits and full `#[serde(tag = "...")]` enum support!
- **Automatic `StackHandled` marker:** For any `#[ipc::dto]` struct whose **sole** field is `pub handled: bool`, `#[ipc::dto]` automatically generates `impl desktop_common_ipc::__private::StackHandled for T {}` in the user's crate (100% orphan-rule sound across any downstream crate!).
- Generates `impl IpcValidate` recursing through `Option<T>`, `Nullable<T>`, `Vec<T>`, nested structs, and enum variants (`trim` via `char::is_whitespace()`, `chars().count()`, `min`/`max`/`range`, `f64::is_finite()`, **`-0.0 -> +0.0` canonicalization**, `__proto__` check on `Value`) plus cycle-safe `impl IpcType` (lazy named reference registration with on-stack `HashSet<TypeId>` cycle detection — reporting cycles cleanly in `ServiceSpec` / `RouterBuilder` / `export-ts` without infinite recursion — and `fn contains_json(visited: &mut HashSet<TypeId>) -> bool` rejecting `serde_json::Value` in signal topics!).

### `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`
- `#[ipc::error_enum]` maps PascalCase variants to `SCREAMING_SNAKE_CASE` wire codes + strict object `details` (rejecting collisions with standard `ErrorCode` names at macro time).
- `#[ipc::signal(name = "listChanged", optional = false)]` *(set `optional = true` on optional signals like `host::FilesDroppedSignal`)* implements `IpcSignalDef` (`const NAME`, `const OPTIONAL: bool`, `type Topic`, `type Payload`). Binding in `#[ipc::service(..., signals = [ListAddedSignal, ListChangedSignal])]` in the **same crate** generates `impl IpcSignal for ListChangedSignal { const SERVICE = "todos"; }` (single-service binding enforced by Rust coherence; derives `TodosSubscribeTopic::ListAdded` / `subscribe_list_added` by stripping any trailing `Signal` suffix; `RouterBuilder::register` & `Exporter` reject any topic where `Topic::contains_json(...)` is `true`!).
- `#[ipc::client_call(name = "beforeClose", mode = "all", optional = false)]` *(explicitly allows `pub input: ()` on the descriptor struct; supports `optional = true` for host client calls)* implements `IpcClientCallDef` (**`type Input`, `type Output`, and `type Reply` — generated directly by `#[ipc::client_call]` as `Self::Output` for `single`/`stack` and `Vec<Self::Output>` for `all`!**) and `IpcClientCall: IpcClientCallDef` when bound in `#[ipc::service(..., client_calls = [...])]`. `mode = "stack"` emits a compile-time bound `where Output: desktop_common_ipc::__private::StackHandled`. Optional client calls advertise in `welcome.services` strictly when `is_capability_enabled(Op::*, &session)` returns `true`.

### `#[ipc::service(name = "...", version = 1, ...)]`
Supports `#[ipc::optional]` and `#[ipc::stream(direction = "server_to_client" | "client_to_server", max_bytes = ...)]` on trait methods, validates `version >= 1` (`u32`), and expands in the same module to 5 visible items:
1. **Trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars `async fn` via native **RPITIT only** (`-> impl Future<Output = RpcResult<...>> + Send`) so bare `async fn` impl blocks compile cleanly with zero attribute macros on `impl` blocks.
   - `#[ipc::optional]` methods get an automatic default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Reserved server hooks (`authorize_subscribe`, `is_capability_enabled`) are never exported as RPCs. Omitting `authorize_subscribe` when `signals` is non-empty is a compile-time error. When `is_capability_enabled` is omitted, `#[ipc::service]` rejects any `#[ipc::optional]` method AND emits **`const _: () = assert!(!<Sig as IpcSignalDef>::OPTIONAL, ...);`** / **`assert!(!<Call as IpcClientCallDef>::OPTIONAL, ...)`** for every listed signal and client call (catching external optional structs cleanly at compile time!).
2. **`pub enum TodosOp`** — exhaustive enum covering **all** service members (`calls`, `streams`, `signals`, and `client_calls` — e.g., `HostOp::BeforeClose`, `HostOp::FilesDropped`) for `is_capability_enabled`.
3. **`pub enum TodosSubscribeTopic`** *(when `signals` non-empty)* — enum of signal topics.
4. **`pub struct TodosContract;`** — inherent `pub fn serve<T: TodosService>(svc: T) -> BoxedService` calling `desktop_common_ipc::BoxedService::__new(...)` (boxes futures inside the local generated `__private::ErasedService` adapter, implementing `prepare_subscribe` + `authorize_subscribe` + `call -> RpcResult<Option<serde_json::Value>>`, 100% orphan-rule & cross-crate sound!) + `impl ServiceSpec` for `export-ts`.
5. **`pub struct TodosClient`** (`impl ServiceClient` for `TestClient::service::<TodosClient>()`, backed by M5's `__private::ClientHandle` wrapping `Arc<dyn ClientDispatcher>` so standalone M5 contract crates compile and link cleanly with zero placeholder stubs!) — cloneable `Arc`-backed typed client sharing driver lifetime with `TestClient`; generated `write_stream` accepts `impl IntoByteStream` (implemented for `tokio::sync::mpsc::Receiver<Bytes>` and `RpcStream<Bytes>`) and returns a `CallFuture<Output>` supporting `.with_cancel(&token)` / `.with_timeout(dur)`.

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter::new().service::<TodosContract>().run()` supports two CLI modes: `--ts <path>` (write generated file) and `--check <path>` (exit non-zero on drift in CI):
- Walks the named export graph (`ServiceSpec` / `IpcType`), detects any cycles cleanly via on-stack `HashSet<TypeId>`, topologically sorts named DTOs (alphabetical tie-break, `\n` line endings), imports and **re-exports** core `ResourceHandle` from `@mrowr/desktop-common-ipc` whenever referenced (matching hand-authored `files-contract`'s export surface 1:1!), and emits `export const <camelName>Service = defineService('<name>', { version: 1, ... })` + `export type ... = z.infer<typeof ...>` matching hand-authored Bun contracts 1:1.
- Verified directly in **M5** by compiling generated `.ts` against the frontend examples and comparing `ServiceSpec::to_service_desc()` against M0's `deriveServiceDesc(...)` on hand-authored TS contracts.
