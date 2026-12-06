# Contracts, Portable Schema Rules & Rust → TS Export

Independent, composable per-service contracts work **zero-codegen** in Bun/TS monorepos (frontend and backend import the exact same `.ts` file) and via **single-command deterministic export** in Rust workspaces.

---

## 1. Named Export Graph & Single Structural Conformance Normalizer

Rust's `IpcType` / `ServiceSpec` maintains a **named export graph** (retaining named DTO identifiers, `#[ipc::newtype]` brand names like `ResourceHandle`, and topological declaration order) for generating clean TypeScript via `export-ts` AND validating contract invariants (including rejecting `json` inside signal topics directly on the resolved acyclic graph — zero duplicate `contains_json` codegen!). For cross-language conformance checks (M0 & M5), **`deriveServiceDesc(service)`** (delivered ONCE in M0 in `@mrowr/desktop-common-ipc` — zero duplicate Rust normalizer!) derives a canonical structural `ServiceDesc` IR from ANY TS service contract (both hand-authored TS contracts AND M5's generated `export-ts` `.ts` output!) by inlining named refs, stripping brands/names, sorting `fields` by `name`, and normalizing ALL integer type bounds into one canonical form. **Recursive DTOs are unsupported** (`SchemaNode` is a finite acyclic DAG; cycles are detected via an **on-stack ancestor set** in both TS and Rust, allowing shared DTOs like `TodoItem` reused across union variants while rejecting true recursion with `ContractError` / diagnostic error).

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
  errors: Record<string, SchemaNode>; // SCREAMING_SNAKE_CASE domain codes (cannot collide with standard RpcError codes) -> object details (or unit: `z.object({})` / `undefined`; wire omits `details` or accepts `{}`)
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
Both `@mrowr/desktop-common-ipc` (merged `export const ResourceHandle = z.string().brand<'ResourceHandle'>(); export type ResourceHandle = z.infer<typeof ResourceHandle>;`) and `desktop-common-ipc` (`#[ipc::newtype] pub struct ResourceHandle(pub String)`) export the shared **`ResourceHandle`** newtype, reused cleanly by both `hostService` and `filesService`. `hostService` / `desktop_common_ipc::host::HostService` implements this exact descriptor (all members are `optionalCapability: true`, advertised in `welcome.services.host.members` whenever enabled by the mounted host service; optional `clientCalls` are advertised via `HostServiceDeps::supportedClientCalls` / `is_capability_enabled` strictly on top-level views, never child iframes!):

| Member | Kind | Optional? | Input / Topic | Output / Payload |
| :--- | :--- | :---: | :--- | :--- |
| `openView` | `call` | Yes | `{ route: string, target: 'dialog' \| 'window' \| 'tab' }` | `{ viewId: string }` |
| `closeView` | `call` | Yes | `{ result?: JsonValue }` | `unit` |
| `awaitViewClosed` | `call` | Yes | `{ viewId: string }` | `{ closedBy: 'app' \| 'dismissed' \| 'crashed', result?: JsonValue }` |
| `filesDropped` | `signal` | Yes | `{}` (`EmptyTopic`) | `{ handles: ResourceHandle[] }` |
| `saveRequested` | `clientCall` (`stack`) | Yes | `unit` *(omitted `i` on wire)* | `{ handled: boolean }` |
| `beforeClose` | `clientCall` (`all`) | Yes | `unit` *(omitted `i` on wire)* | `{ allow: boolean, reason?: string }` *(wire aggregate: non-empty `BeforeCloseRes[]`, `length >= 1` — zero handlers reply `NO_HANDLER`)* |
| `backRequested` | `clientCall` (`stack`) | Yes | `unit` *(omitted `i` on wire)* | `{ handled: boolean }` |

---

## 2. TypeScript Contract Engine (`defineService` + Zod 4)

### Portable Helpers (`t.*`)
Standard Zod 4 covers `z.object`, `z.array`, `z.string`, `z.boolean`, `z.number`, `z.enum`, `z.discriminatedUnion` (with `z.literal(string)` tag fields), `.optional()`, `.nullable()`, `.default()`, and `.brand<T>()` *(note: Zod 4 erases `.brand<T>()` at runtime with no wrapper node)*. `@mrowr/desktop-common-ipc` ships **ESM-only** with `zod` as a `peerDependency` and `react` as an **optional `peerDependency`**, sharing internal registries from a single shared internal module across root and `/react` subpaths so `WeakMap` instances never duplicate under bundlers.

| Helper | TS Input (`z.input`) | TS Output (`z.output`) | Wire Encoding | Runtime Validation |
| :--- | :--- | :--- | :--- | :--- |
| `t.bytes()` | `Uint8Array` | `Uint8Array` | Raw `0x01` `STREAM_CHUNK` (v0.1: `stream.chunk` only) | `v instanceof Uint8Array` |
| `t.int53(opts?)` | `number` *(or `number \| undefined` if `default` set)* | `number` | JSON integer number | `Number.isSafeInteger(v)` + optional `min`/`max`/`default` (registers base schema in `WeakMap` and returns `base.default(...)` when `default` provided so wrapper order is unified!) |
| `t.int64(opts?)` | `bigint` *(or `bigint \| undefined` if `default` set)* | `bigint` | Canonical JSON decimal string (`[-2^63, 2^63-1]`) | Validates `bigint` bounds in TS domain; registers base schema in `WeakMap` and returns `base.default(...)` when `default` provided; compiled codec transcodes `bigint <-> decimal string` at wire boundary |
| `t.string({ minChars?, maxChars? })` | `string` | `string` | JSON UTF-8 string | Counts Unicode scalar values (`str::chars().count()`); rejects lone surrogates on outbound send via portable `isWellFormedString(s)` (`s.isWellFormed()` with charCode fallback) |
| `t.trimmedString({ minChars?, maxChars? })` | `string` | `string` | JSON UTF-8 string | Linear-time O(n) start/end scan stripping **Unicode `White_Space`** (single-char `/^\p{White_Space}$/u` test — matches Rust `char::is_whitespace()`, NOT stripping `\uFEFF`, zero backtracking), validates scalar bounds |
| `t.json()` | `JsonValue` | `JsonValue` | Any finite JSON value (within envelope `depth <= 64`) | Accepts all finite JSON numbers; rejects `NaN`/`Infinity`, lone surrogates (strings & keys), non-plain objects, and `__proto__` keys (forbidden inside `signal.topic`) |

*(Each `t.*` helper registers its exact base schema instance in a **shared internal `WeakMap<ZodType, PortableMeta>`** — chaining `.min()`/`.max()`/`.refine()`/`.transform()` creates a new Zod instance absent from the `WeakMap`, immediately caught and rejected by the walker!)*

### Allowlist Zod 4 Walker (`defineService(name, def)`)
Runs once at module import (fail-fast at startup, zero per-call AST walking):

1. Validates `name` (strict end-of-input `^[a-z][a-zA-Z0-9_-]*$` with no trailing newline), `version` (integer `1..=4_294_967_295`, matching Rust `u32`), unique member names across `calls`/`streams`/`signals`/`clientCalls`, rejects reserved proxy names (`on`, `handle`, `then`, `constructor`, `__proto__`, `toJSON`), rejects domain error codes colliding with standard `RpcError` codes (`INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `NO_HANDLER`, `CONFLICT`, `CAPABILITY_UNAVAILABLE`, `VERSION_MISMATCH`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `CANCELLED`, `TIMEOUT`, `DISCONNECTED`, `INTERNAL`), accepts unit domain errors written as `z.object({})` or `undefined` in the `errors` map, enforces **`mode: 'stack'` client calls declare output `{ handled: z.boolean() }`**, and **rejects `t.json()` anywhere inside `signal.topic`**.
2. Walks every schema node using an **on-stack `ancestors` Set** (add on enter, delete on exit — accepts shared DAG DTOs like `TodoItem` while rejecting cyclic recursion) and an **explicit node + configuration allowlist** (throwing `ContractError` with exact field path on anything unknown):
   - **Allowed leaf/container nodes (rejecting extra checks, coercion `z.coerce.*`, `.passthrough()`, `.catchall(...)`!):** `t.*` base helpers registered in `WeakMap`, plain `z.string()`, `z.boolean()`, plain `z.number()` *(finite `f64`)*, `z.enum([...])`, `z.array(T)` *(zero `.min()`/`.max()`/`.refine()` checks)*, `z.object(...)` *(default strip mode, zero `.refine()`/`.passthrough()`/`.catchall()`)*, `z.discriminatedUnion(tag, [...])` *(with `z.literal(string)` strictly on the `tag` discriminator field)*.
   - **Strict wrapper order & frozen definition-time defaults (matching Zod 4's accessor!):** `inner.nullable()` allowed anywhere *(zero attached checks)*; **strictly on object field schemas (`FieldDesc`)**, `.optional()` or `.default(...)` may wrap `inner` or `inner.nullable()` (rejecting `.optional().nullable()`, double `.optional()`, `.default()` on `.optional()`, `t.int53({ default: 1 }).optional()`, or `.optional()`/`.default()` inside `z.array(...)` or top-level inputs). **Defaults are evaluated once and frozen at `defineService` time** (reading Zod 4's default value once, validating it is a primitive/`bigint`/`null` matching the inner schema, and storing that frozen value in both the compiled codec and IR — never re-invoking default functions per request!).
   - **Rejected immediately:** standalone `z.literal(...)` outside discriminated-union tags, `.refine()`, `.superRefine()`, `.transform()`, `z.coerce.*`, `z.date()`, `z.map()`, `z.set()`, `z.union()`, `z.record()`, `z.any()`, `z.unknown()`, non-object call/topic inputs, `t.json()` inside `signal.topic`, and `t.bytes()` anywhere outside `stream.chunk`.
3. **Single compiled codec owner & explicit wire-receive boundary rules:** Pre-compiles one schema-directed wire-to-domain and domain-to-wire codec per operation/error/signal/clientCall at `defineService` time:
   - **Requests, topics, reverse-call replies, and error details (BOTH TS and Rust):** Strictly rejects unknown wire keys (`INVALID_INPUT`), applies frozen defaults, trims strings, validates `mode: 'all'` reverse-call wire arrays are non-empty (`length >= 1`), and transcodes `t.int64()` decimal strings to `bigint` (including domain error `e.details` on client decode).
   - **Outbound encode (TS & Rust):** TS server encode strips extra properties from returned repo rows and validates finite numbers + well-formed UTF-16 strings before emitting so only declared, valid fields cross the wire; Rust DTOs serialize declared fields after `IpcValidate::validate(&self)`.
   - **Client response/signal decode:** Rust `TestClient` uses `deny_unknown_fields` on DTOs; TS client validates declared fields and strips any unexpected keys gracefully (documented explicitly so shared `spec/vectors/codec/wire/` tests unknown-field rejection strictly on requests/topics/error-details/reverse-call-replies!).

### Exact TS Inference (`z.input` vs `z.output`, Reverse Calls, Errors & Revocation)
- **Client (`ipc.use(service)`):** Call inputs are typed with `z.input<InputSchema>` (defaulted fields optional; `t.int64()` accepts native `bigint`; zero-input calls allow omitting arg or passing `{}` before options); outputs, signal payloads, and narrowed domain error `details` (`isRpcError(err, service)`) are typed with `z.output<Schema>`.
- **`RpcError` & `isRpcError` overloads:**
  - `new RpcError(code, message, { retryable?, details? }?)` (standard or service domain codes).
  - `isRpcError(err): err is RpcError` (general check) AND `isRpcError(err, service): err is ServiceDomainRpcError<S>` (narrows `err.code` to the service's declared `errors` union and narrows `err.details` per `err.code`!).
- **Backend (`createService(service, impl)` & `Router`):**
  - Handlers receive `z.output<InputSchema>` (defaults applied, strings trimmed, `bigint` decoded). All required `calls` and `streams` are compile-time required; only `optionalCapability: true` members may be `undefined`.
  - If `service` declares any `signals`, `onSubscribe` is **compile-time required** for every signal (default-deny safety).
  - `ctx.emit(signal, topic, payload)`, `ctx.emitTo(target, signal, topic, payload)`, and `ctx.revokeSubscriptions(signal, topic, { userId })` infer exact signal names, topic shapes, and payload shapes directly from `service`.
  - `router.callClient(target, service, member, input?, opts?)` resolves to `Promise<ClientCallReply<S, M>>` (`Output` for `single`/`stack`, `Output[]` for `all`); `router.callClients(target, service, member, input?, opts?)` resolves to `Promise<Array<{ ok: true; endpoint: EndpointId; value: ClientCallReply<S, M> } | { ok: false; endpoint: EndpointId; error: RpcError }>>` (matching `backend-authoring-bun.md:284`'s discriminated `if (entry.ok)` check!).

---

## 3. Rust Proc Macros (`desktop-common-ipc-macros`, MSRV 1.82)

*(Delivered in M5 — zero dependency from the Bun/TS packages.)*

All macros stay strictly local and visible to `rust-analyzer`, expanding against `desktop_common_ipc::__private` re-exports (`serde`, `serde_json`, `bytes`, `futures_core`, `futures_util`, `ErasedService`, `IpcDeserialize`, `IpcValidate`, `IpcType`, `IpcErrorEnum`, `StackHandled`, and `ClientHandle` wrapping `Arc<dyn ClientDispatcher>`!) so standalone contract crates compile and link cleanly with `desktop-common-ipc = "0.1"` (minimal default features — zero `cap-std`/`hmac`/`sha2`/`tokio/fs`), `serde`, and `bytes`. Crate-internal `HostService` uses `extern crate self as desktop_common_ipc;`.

### Rust Type → Portable Export Mapping

| Rust Type | Portable TS Export | Wire Notes |
| :--- | :--- | :--- |
| `()` *(op input/output & `#[ipc::client_call]` descriptor `input` ONLY — rejected as `#[ipc::dto]` field!)* | omitted `input` / `output` | Omitted `i` / omitted `o` (`IpcClientCallDef::UNIT_INPUT = true`) |
| `bool` | `z.boolean()` | JSON boolean |
| `String` | `z.string()` / `t.string(...)` / `t.trimmedString(...)` | Valid UTF-8; `#[ipc(trim, min_chars, max_chars)]` |
| `u8`/`u16`/`u32`/`i8`/`i16`/`i32` | `t.int53({ min, max })` | Implicit type bounds + optional `#[ipc(min, max, range)]`; `IpcDeserialize` accepts integral finite JSON numbers (`1` or `1.0`, `-0.0` → `0`) across primitives, `Option`, `Vec`, `Nullable`, and tagged enums |
| `Int53` (`pub struct Int53(pub i64)`) | `t.int53({ min?, max? })` | Default bounds `±9007199254740991` (matching `t.int53()`); implements `TryFrom<u64>` / `TryFrom<usize>`; `IpcDeserialize` accepts integral safe JSON numbers (`1` or `1.0`) and always serializes as integer token |
| `Int64` (`pub struct Int64(pub i64)`) | `t.int64({ min?, max? })` | Custom serde: strict end-of-input canonical base-10 decimal string (`\A-?(?:0|[1-9][0-9]*)\z`) |
| `f64` | `z.number()` | Finite JSON number (`IpcValidate::validate(&self)` rejects `NaN`/`Infinity` BEFORE `serde_json::to_value`; wire serialization & `TopicKey` normalize `-0.0 -> +0.0` without cloning immutable payloads!) |
| `serde_json::Value` | `t.json()` | Finite JSON value (within wire envelope `depth <= 64`, forbidden in `signal.topic`); IEEE-754 finite numbers; `IpcValidate::validate(&self)` rejects `__proto__` keys & non-finite numbers |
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
  - `desktop_common_ipc::__private::IpcDeserialize<'de>` is implemented for `u8..i32` (accepting integral finite `f64` in bounds with `-0.0 -> 0`), `Int53`, `Int64`, `bool`, `String`, `f64`, `serde_json::Value`, `EmptyTopic` (strict `{}`), `Vec<T: IpcDeserialize>`, `Nullable<T: IpcDeserialize>`, and every `#[ipc::dto]`/`#[ipc::newtype]` type.
  - Non-`Option` fields in `#[ipc::dto]` emit `#[serde(deserialize_with = "desktop_common_ipc::__private::ipc_deserialize")]`; `f64` and `Value` fields (and containers of them) emit `#[serde(serialize_with = "desktop_common_ipc::__private::ipc_serialize")]` normalizing `-0.0 -> +0.0` directly on immutable `&self` with zero cloning!
  - `Option<T>` fields emit `#[serde(default, skip_serializing_if = "Option::is_none", with = "desktop_common_ipc::__private::strict_option")]`, where `strict_option::deserialize` delegates directly to **`T::ipc_deserialize(d).map(Some)`** and `strict_option::serialize` delegates to **`T::ipc_serialize(v, s)`** — giving `Option<u32>` `1.0` parity, non-null `Option<String>` rejection (while allowing `Option<Nullable<T>>` / `Option<Value>`), AND zero-clone `-0.0 -> +0.0` serialization in stable Rust with zero marker traits and full `#[serde(tag = "...")]` enum support!
- **Automatic `StackHandled` marker:** For any `#[ipc::dto]` struct whose **sole** field is `pub handled: bool`, `#[ipc::dto]` automatically generates `impl desktop_common_ipc::__private::StackHandled for T {}` in the user's crate (100% orphan-rule sound across any downstream crate!).
- Generates **`impl IpcValidate`** (`fn validate(&self) -> RpcResult<()>` checking `chars().count()`, `min`/`max`/`range`, `f64::is_finite()`, `__proto__` on `Value` on immutable `&self` — zero payload clone on `emit`! — plus `fn normalize(&mut self)` applying `char::is_whitespace()` trim & `-0.0 -> +0.0` on decoded inputs/topics!) and **cycle-safe `impl IpcType`** (registering lazy named references into `ExportGraph` with on-stack `HashSet<TypeId>` cycle detection — `RouterBuilder::register` and `Exporter` walk that single cycle-checked graph to detect cycles AND reject any `json` node reachable from a `signal.topic`!).

### `#[ipc::error_enum]`, `#[ipc::signal]`, `#[ipc::client_call]`
- `#[ipc::error_enum]` implements `IpcErrorEnum` (`into_rpc_error(self) -> RpcError`, calling `RpcError::domain(code, message, details)` with omitted `details` for unit variants and strict object `details` for struct variants, rejecting collisions with standard `ErrorCode` names at macro time, plus `From<MyErr> for RpcError`).
- `#[ipc::signal(name = "listChanged", optional = false)]` *(set `optional = true` on optional signals like `host::FilesDroppedSignal`)* implements `IpcSignalDef` (`const NAME`, `const OPTIONAL: bool`, `type Topic: IpcDeserializeOwned + IpcValidate + IpcType + Serialize + Send + Sync`, `type Payload: IpcValidate + IpcType + Serialize + Send + Sync`). Binding in `#[ipc::service(..., signals = [ListAddedSignal, ListChangedSignal])]` in the **same crate** generates `impl IpcSignal for ListChangedSignal { const SERVICE = "todos"; }` (single-service binding enforced by Rust coherence; derives `TodosSubscribeTopic::ListAdded` / `subscribe_list_added` by stripping any trailing `Signal` suffix; `RouterBuilder::register` & `Exporter` validate the resolved `ExportGraph` contains no `json` in `Topic`!).
- `#[ipc::client_call(name = "beforeClose", mode = "all", optional = false)]` *(explicitly allows `pub input: ()` on the descriptor struct; supports `optional = true` for host client calls)* implements `IpcClientCallDef` (**`const UNIT_INPUT: bool`, `type Input`, `type Output: IpcDeserializeOwned + IpcValidate + Send`, `type Reply` — `Self::Output` for `single`/`stack` and `Vec<Self::Output>` for `all` — AND `fn decode_reply(raw: serde_json::Value) -> RpcResult<Self::Reply>` decoding via `IpcDeserialize`, enforcing `len >= 1` for `all`, and calling `IpcValidate::validate`!**) and `IpcClientCall: IpcClientCallDef` when bound in `#[ipc::service(..., client_calls = [...])]`. `mode = "stack"` emits a compile-time bound `where Output: desktop_common_ipc::__private::StackHandled`. Optional client calls advertise in `welcome.services` strictly on top-level views when `is_capability_enabled(Op::*, &session)` returns `true`.

### `#[ipc::service(name = "...", version = 1, ...)]`
Supports `#[ipc::optional]` and `#[ipc::stream(direction = "server_to_client" | "client_to_server", max_bytes = ...)]` on trait methods, validates `version >= 1` (`u32`), and expands in the same module to 5 visible items:
1. **Trait (`pub trait TodosService: Send + Sync + 'static`):**
   - Desugars `async fn` via native **RPITIT only** (`-> impl Future<Output = RpcResult<...>> + Send`) so bare `async fn` impl blocks compile cleanly with zero attribute macros on `impl` blocks.
   - `#[ipc::optional]` methods get an automatic default body returning `Err(RpcError::capability_unavailable("<service>.<camelMethod>"))`.
   - Reserved server hooks (`authorize_subscribe`, `is_capability_enabled`) are never exported as RPCs. Omitting `authorize_subscribe` when `signals` is non-empty is a compile-time error. When `is_capability_enabled` is omitted, `#[ipc::service]` rejects any `#[ipc::optional]` method AND emits **`const _: () = assert!(!<Sig as IpcSignalDef>::OPTIONAL, ...);`** / **`assert!(!<Call as IpcClientCallDef>::OPTIONAL, ...)`** for every listed signal and client call (catching external optional structs cleanly at compile time!).
2. **`pub enum TodosOp`** — exhaustive enum covering **all** service members (`calls`, `streams`, `signals`, and `client_calls` — e.g., `HostOp::BeforeClose`, `HostOp::FilesDropped`) for `is_capability_enabled`.
3. **`pub enum TodosSubscribeTopic`** *(when `signals` non-empty)* — enum of signal topics.
4. **`pub struct TodosContract;`** — inherent `pub fn serve<T: TodosService>(svc: T) -> BoxedService` calling `desktop_common_ipc::BoxedService::__new(...)` (boxes futures inside the local generated `__private::ErasedService` adapter accepting `Option<serde_json::Value>` inputs, returning `RpcResult<Option<serde_json::Value>>` outputs, and implementing `prepare_subscribe` + `authorize_subscribe`, 100% orphan-rule & cross-crate sound!) + `impl ServiceSpec` for `export-ts`.
5. **`pub struct TodosClient`** (`impl ServiceClient` for `TestClient::service::<TodosClient>()`, backed by M5's `__private::ClientHandle` wrapping `Arc<dyn ClientDispatcher>` exposing `call`, `open_s2c_stream`, `open_c2s_stream`, and `subscribe` so standalone M5 contract crates compile and link cleanly with zero placeholder stubs!):
   - Cloneable `Arc`-backed typed client sharing driver lifetime with `TestClient`.
   - Generated signatures match `backend-authoring-rust.md` 1:1: unary calls (`pub async fn list_lists(&self) -> RpcResult<ListListsRes>` / `pub async fn create_list(&self, req: CreateListReq) -> RpcResult<TodoList>`), `s2c` streams (`pub async fn read_stream(&self, req: ReadStreamReq) -> RpcResult<RpcStream<Bytes>>`), `c2s` streams (`pub fn write_stream(&self, req: WriteStreamReq, chunks: impl IntoByteStream) -> CallFuture<WriteStreamRes>` supporting `.with_cancel(&token)` / `.with_timeout(dur)`), and signals (`pub async fn subscribe_list_changed(&self, topic: &ListTopic) -> RpcResult<Subscription<ListChangeEvent>>`).

---

## 4. Deterministic Rust → TS Export (`export-ts`)

`desktop_common_ipc::cli::Exporter::new().service::<TodosContract>().run()` supports two CLI modes: `--ts <path>` (write generated file) and `--check <path>` (exit non-zero on drift in CI):
- Walks the named export graph (`ServiceSpec` / `IpcType`), detects any cycles cleanly via on-stack `HashSet<TypeId>` AND verifies no `json` node is reachable from any `signal.topic`, topologically sorts named DTOs (alphabetical tie-break, `\n` line endings), imports and **re-exports** core `ResourceHandle` from `@mrowr/desktop-common-ipc` whenever referenced (matching hand-authored `files-contract`'s export surface 1:1!), and emits `export const <camelName>Service = defineService('<name>', { version: 1, ... })` + `export type ... = z.infer<typeof ...>` matching hand-authored Bun contracts 1:1.
- Verified directly in **M5** by compiling generated `.ts` against the frontend examples AND running M0's single **`deriveServiceDesc()`** in Bun on BOTH generated `export-ts` `.ts` and hand-authored TS contracts to assert deep structural IR equality (zero duplicate Rust IR normalizer!).
