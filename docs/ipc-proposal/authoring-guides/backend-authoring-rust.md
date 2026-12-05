# Backend Authoring Guide — Rust (`desktop-common-ipc`)

This guide covers authoring a Rust backend against `desktop-common-ipc` so the **exact same trait contracts and pure Rust services** deploy across:

1. **Localhost development** (Axum on `127.0.0.1` + `desktop-common-ipc-ws` with default-deny origin checks)
2. **Hosted SaaS** (multi-tenant, multi-replica Axum over `wss://` + `ClusterBroker`)
3. **Embedded desktop AND mobile shells** (mounted directly in-process via the shell — **zero TCP**)
4. **In-memory tests** (`cargo test` — real router + real client over CBOR frames, zero sockets)

While exporting the **exact same `@my-app/contract` TypeScript package and `contract.ir.json`** consumed by the [Frontend Authoring Guide](./frontend-authoring.md).

---

## 1. Workspace Layout & Crates

```text
Cargo.toml               # Cargo workspace
crates/
  app-contract/          # Rust DTOs, service traits, signal/client-call structs + TS/IR exporter
  app-core/              # Pure Rust service implementations (no Axum, no desktop shell)
  app-server/            # Binary for localhost & SaaS (Axum + desktop-common-ipc-ws)
  app-desktop/           # Desktop/mobile shell binary (in-process webview mount; zero TCP)
web/
  packages/contract/     # Generated @my-app/contract (TS types + contract.ir.json)
  apps/web/              # Frontend app (identical to the Bun-backed frontend)
```

`Cargo.toml` dependencies:

```toml
# crates/app-contract/Cargo.toml & crates/app-core/Cargo.toml
[dependencies]
desktop-common-ipc = "0.1"
serde = { version = "1", features = ["derive"] }
bytes = { version = "1", features = ["serde"] }
futures = "0.3"
tokio = { version = "1", features = ["io-util", "sync", "time", "macros"] }
sha2 = "0.10"
hex = "0.4"

# crates/app-server/Cargo.toml ONLY (localhost & SaaS WebSocket host)
[dependencies]
desktop-common-ipc = "0.1"
desktop-common-ipc-ws = { version = "0.1", features = ["axum"] }
desktop-common-ipc-redis = "0.1"
axum = "0.8"
tokio = { version = "1", features = ["full"] }
anyhow = "1"
```

> **Never depend on `desktop-common-ipc-webview`** inside `app-contract` or `app-core`. Only `app-desktop` links the shell runtime.

---

## 2. Explicit Trait-First Contracts (`crates/app-contract`)

Contracts stay **100% transparent to `rust-analyzer` and AI agents**:
- `#[ipc::dto]` derives `Debug, Clone, Serialize, Deserialize, IpcType`, sets `camelCase`, generates a **custom non-null deserializer + `skip_serializing_if = "Option::is_none"` for `Option<T>`** (strictly rejecting CBOR `null` on non-nullable optional fields per [Protocol Spec §2](./protocol-and-ir-spec.md#2-wire-codec--schema-directed-cbor-data-model); use `Nullable<T>` when `null` is allowed), rejects unknown fields when `clientMinor <= serverMinor`, and compiles `#[ipc(...)]` constraints into **both** Rust pre-handler validation and `contract.ir.json`.
- `#[ipc::service]` desugars `async fn` methods to explicit `+ Send` futures (compatible with multi-threaded Tokio executors) and **never** strips trait methods or invents hidden `supports_*` methods.
- Signals and reverse client calls are normal visible Rust structs (`#[ipc::signal]`, `#[ipc::client_call]`).

```rust
// crates/app-contract/src/todos.rs
use desktop_common_ipc::prelude::*;

#[ipc::dto]
pub struct TodoList {
    pub id: String,
    pub name: String,
    pub item_count: u32, // IR: int53 { min: 0, max: 4294967295 }
}

#[ipc::dto]
pub struct TodoItem {
    pub id: String,
    pub list_id: String,
    pub text: String,
    pub done: bool,
}

#[ipc::dto]
pub struct CreateListReq {
    #[ipc(trim, min_chars = 1, max_chars = 120)]
    pub name: String,
}

#[ipc::dto]
pub struct RenameListReq {
    pub list_id: String,
    #[ipc(trim, min_chars = 1, max_chars = 120)]
    pub name: String,
}

#[ipc::dto]
pub struct ListItemsReq {
    pub list_id: String,
}

#[ipc::dto]
pub struct ListItemsRes {
    #[ipc(min = 0)]
    pub rev: Int53,
    pub items: Vec<TodoItem>,
}

#[ipc::dto]
pub struct SearchReq {
    pub query: String,
    #[ipc(range = 1..=200, default = 50)]
    pub limit: u32, // rejects 0 or >200 with INVALID_INPUT before handler runs
}

#[ipc::dto]
pub struct ListTopic {
    pub list_id: String,
}

#[ipc::dto]
pub struct ListAddedEvent {
    #[ipc(min = 1)]
    pub rev: Int53,
    pub list: TodoList,
}

// Single ordered change feed per list (matches Bun discriminated union 100%)
#[ipc::dto]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ListChangeEvent {
    Added { #[ipc(min = 1)] rev: Int53, item: TodoItem },
    Toggled { #[ipc(min = 1)] rev: Int53, item: TodoItem },
    Removed { #[ipc(min = 1)] rev: Int53, item: TodoItem },
}

#[ipc::error_enum]
pub enum TodosError {
    ListLimitReached { #[ipc(min = 1)] max: Int53 },
}

#[ipc::signal(service = "todos", name = "listAdded", slow_consumer = "disconnect_slow")]
pub struct ListAddedSignal {
    pub topic: EmptyTopic,
    pub payload: ListAddedEvent,
}

#[ipc::signal(service = "todos", name = "listChanged", slow_consumer = "disconnect_slow")]
pub struct ListChangedSignal {
    pub topic: ListTopic,
    pub payload: ListChangeEvent,
}

#[ipc::service(
    name = "todos",
    error = TodosError,
    signals = [ListAddedSignal, ListChangedSignal],
)]
pub trait TodosService: Send + Sync + 'static {
    #[ipc::call(idempotent = true)]
    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>>;

    #[ipc::call(idempotency_key = true)]
    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList>;

    #[ipc::call(idempotent = true)]
    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList>;

    #[ipc::call(idempotent = true)]
    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes>;

    #[ipc::call(idempotent = true)]
    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>>;

    // Generated typed `TodosSubscribeTopic` enum — zero stringly-typed signal matching!
    async fn authorize_subscribe(&self, topic: TodosSubscribeTopic, ctx: &Ctx) -> RpcResult<bool>;
}
```

### Handle-Based Files, Auth & Framework-Owned `HostService`
```rust
// crates/app-contract/src/files.rs
use bytes::Bytes;
use desktop_common_ipc::prelude::*;

#[ipc::newtype]
pub struct ResourceHandle(pub String);

#[ipc::dto]
pub struct PickFileReq {
    pub accept: Option<Vec<String>>,
    #[ipc(default = false)]
    pub multiple: bool,
}

#[ipc::dto]
pub struct PickFileRes {
    pub cancelled: bool,
    pub handles: Vec<ResourceHandle>,
}

#[ipc::dto]
pub struct CreateUploadHandleReq {
    #[ipc(min_chars = 1)]
    pub filename: String,
    pub content_type: Option<String>,
}
#[ipc::dto]
pub struct CreateUploadHandleRes { pub handle: ResourceHandle }

#[ipc::dto]
pub struct ReadTextReq { pub handle: ResourceHandle }
#[ipc::dto]
pub struct ReadTextRes { pub text: String }

#[ipc::dto]
pub struct GetResourceUrlReq { pub handle: ResourceHandle }
#[ipc::dto]
pub struct GetResourceUrlRes {
    pub url: String,
    #[ipc(min = 0)]
    pub expires_at: Option<Int53>,
}

#[ipc::dto]
pub struct ReadStreamReq { pub handle: ResourceHandle }

#[ipc::dto]
pub struct WriteStreamReq {
    pub handle: ResourceHandle,
    pub content_type: Option<String>,
}

#[ipc::dto]
pub struct WriteStreamRes {
    #[ipc(min = 0)]
    pub bytes_written: Int53,
    pub sha256: String,
}

#[ipc::service(name = "files")]
pub trait FilesService: Send + Sync + 'static {
    /// Uniform capability policy — BOTH advertised in Welcome/SessionUpdate AND enforced at dispatch!
    /// Optional methods default to `false` unless explicitly enabled here.
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool;

    #[ipc::optional]
    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        let _ = (req, ctx);
        Err(RpcError::capability_unavailable("files.pickFile"))
    }

    async fn create_upload_handle(&self, req: CreateUploadHandleReq, ctx: &Ctx) -> RpcResult<CreateUploadHandleRes>;

    #[ipc::call(idempotent = true)]
    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes>;

    #[ipc::call(idempotent = true)]
    async fn get_resource_url(&self, req: GetResourceUrlReq, ctx: &Ctx) -> RpcResult<GetResourceUrlRes>;

    #[ipc::stream(direction = "server_to_client")]
    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>>;

    #[ipc::stream(direction = "client_to_server")]
    async fn write_stream(
        &self,
        req: WriteStreamReq,
        chunks: IncomingStream<Bytes>,
        ctx: &Ctx,
    ) -> RpcResult<WriteStreamRes>;
}

// crates/app-contract/src/auth.rs
#[ipc::dto]
pub struct SignInReq {
    #[ipc(min_chars = 3)]
    pub email: String,
    #[ipc(min_chars = 8)]
    pub password: String,
}
#[ipc::dto]
pub struct SignInRes { pub token: String }

#[ipc::service(name = "auth")]
pub trait AuthService: Send + Sync + 'static {
    async fn sign_in(&self, req: SignInReq, ctx: &Ctx) -> RpcResult<SignInRes>;
    #[ipc::call(idempotent = true)]
    async fn sign_out(&self, ctx: &Ctx) -> RpcResult<()>;
}
```

*(Full-duplex streams declare `#[ipc::stream(direction = "duplex")]` taking `IncomingStream<ClientChunk>` and returning `RpcStream<ServerChunk>`. Dynamic CBOR values use `CborValue` / `CborMap`, not `JsonValue`.)*

### Combining Services (with Framework-Owned Optional `HostService`) & Exporting TS + IR
`desktop_common_ipc::host::HostService` is provided by the core crate (`optional = true` at service level, including `open_view`, `close_view`, `await_view_closed`, `FilesDroppedSignal`, `SaveRequestedCall` [`mode = "stack"`], `BeforeCloseCall` [`mode = "all"` → `Vec<BeforeCloseRes>`], `BackRequestedCall` [`mode = "stack"`], and `BoxedHostService` type-erased wrapper for `Option<BoxedHostService>`):

```rust
// crates/app-contract/src/lib.rs
use desktop_common_ipc::host::HostService;

desktop_common_ipc::define_contract! {
    pub struct AppContract {
        version: "1.0",
        services: {
            auth: AuthService,
            todos: TodosService,
            files: FilesService,
            host: HostService, // optional at service level -> cleanly omitted in SaaS
        }
    }
}
```

Export BOTH TypeScript and `contract.ir.json` (verified in CI so polyglot consumers stay locked in sync):

```bash
cargo run -p app-contract --bin export-ts -- \
  --ts web/packages/contract/src/generated.ts \
  --ir web/packages/contract/contract.ir.json

# CI drift check verifies BOTH TypeScript and Contract IR
cargo run -p app-contract --bin export-ts -- \
  --check-ts web/packages/contract/src/generated.ts \
  --check-ir web/packages/contract/contract.ir.json
```

---

## 3. Implementing Pure Rust Services (`crates/app-core`)

`#[ipc::dto]` constraints run **before** handlers enter (100% parity with Bun). Entity ACLs check both `tenant_id` and `user_id` consistently across calls and `authorize_subscribe`:

```rust
// crates/app-core/src/todos.rs
use std::sync::Arc;
use app_contract::todos::*;
use desktop_common_ipc::prelude::*;

pub struct TodosImpl {
    repo: Arc<dyn TodoRepo>,
}

impl TodosService for TodosImpl {
    async fn authorize_subscribe(&self, topic: TodosSubscribeTopic, ctx: &Ctx) -> RpcResult<bool> {
        let (Some(tenant_id), Some(user_id)) = (ctx.auth().tenant_id.as_deref(), ctx.auth().user_id.as_deref()) else {
            return Ok(false);
        };
        match topic {
            TodosSubscribeTopic::ListAdded(_) => Ok(true),
            TodosSubscribeTopic::ListChanged(ListTopic { list_id }) => {
                self.repo.can_access_list(tenant_id, user_id, &list_id).await
            }
        }
    }

    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>> {
        self.repo.list_lists(ctx.auth().require_tenant()?, ctx.auth().require_user()?, ctx.cancel_token()).await
    }

    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        let (tenant, user) = (ctx.auth().require_tenant()?, ctx.auth().require_user()?);
        let outcome = self.repo.create_list_atomic(
            tenant,
            user,
            &req.name,
            100,
            ctx.idempotency_key(), // protocol Call.idempotencyKey
        ).await?;

        match outcome {
            CreateOutcome::LimitReached { max } => {
                Err(RpcError::domain(TodosError::ListLimitReached { max }, "Maximum of 100 lists per workspace."))
            }
            CreateOutcome::Ok { list, rev, created } => {
                // Emit ONLY after commit, scoped to authorized user so private lists never leak
                // to unauthorized same-tenant members; log transient broker errors best-effort
                if created {
                    if let Err(err) = ctx
                        .emit_to::<ListAddedSignal>(Target::user(user), &EmptyTopic, &ListAddedEvent { rev, list: list.clone() })
                        .await
                    {
                        tracing::warn!(?err, list_id = %list.id, "Signal publish failed after commit");
                    }
                }
                Ok(list)
            }
        }
    }

    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        // Atomic ACL + mutation inside one transaction (no check-then-act race)
        let (tenant, user) = (ctx.auth().require_tenant()?, ctx.auth().require_user()?);
        self.repo.rename_list_atomic(tenant, user, &req.list_id, &req.name).await
    }

    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes> {
        // Atomic ACL + snapshot read inside one transaction (call `router.revoke_subscriptions`
        // when entity ACLs are revoked mid-session)
        let (tenant, user) = (ctx.auth().require_tenant()?, ctx.auth().require_user()?);
        self.repo.list_items_with_rev(tenant, user, &req.list_id, ctx.cancel_token()).await
    }

    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>> {
        self.repo.search(ctx.auth().require_tenant()?, ctx.auth().require_user()?, &req.query, req.limit, ctx.cancel_token()).await
    }
}
```

### Zero-Copy `BytesMut` Download & Explicit Async Abort on Upload
```rust
// crates/app-core/src/files.rs
use app_contract::files::*;
use bytes::{Bytes, BytesMut};
use desktop_common_ipc::prelude::*;
use futures::StreamExt;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

impl FilesService for FilesImpl {
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool {
        match op {
            "pickFile" => self.picker.is_some() && session.endpoint.frame_id == "main",
            _ => session.auth.user_id.is_some(),
        }
    }

    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        let Some(picker) = &self.picker else {
            return Err(RpcError::capability_unavailable("files.pickFile"));
        };
        picker.pick_file(req, ctx).await
    }

    async fn create_upload_handle(&self, req: CreateUploadHandleReq, ctx: &Ctx) -> RpcResult<CreateUploadHandleRes> {
        let handle = self.storage.create_upload_handle(ctx.auth(), &req.filename, req.content_type).await?;
        Ok(CreateUploadHandleRes { handle })
    }

    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes> {
        let text = self.storage.read_text(ctx.auth(), &req.handle, ctx.cancel_token()).await?;
        Ok(ReadTextRes { text })
    }

    async fn get_resource_url(&self, req: GetResourceUrlReq, ctx: &Ctx) -> RpcResult<GetResourceUrlRes> {
        // Serves user files on an isolated unprivileged origin with X-Content-Type-Options: nosniff
        self.storage.issue_isolated_resource_url(ctx.auth(), &req.handle).await
    }

    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>> {
        let mut reader = self.storage.open_read(ctx.auth(), &req.handle).await?;
        let cancel = ctx.cancel_token().clone();

        // Zero-copy read into reusable BytesMut; polled lazily on client byte Credit frames
        Ok(rpc_stream! {
            let mut buf = BytesMut::with_capacity(64 * 1024);
            loop {
                if buf.capacity() < 64 * 1024 {
                    buf.reserve(64 * 1024);
                }
                tokio::select! {
                    _ = cancel.cancelled() => {
                        yield Err(RpcError::cancelled());
                        break;
                    }
                    res = reader.read_buf(&mut buf) => match res {
                        Ok(0) => break, // clean StreamEnd { ok: true }
                        Ok(_) => yield Ok(buf.split().freeze()),
                        Err(e) => {
                            yield Err(RpcError::from_internal(e));
                            break;
                        }
                    }
                }
            }
        })
    }

    async fn write_stream(
        &self,
        req: WriteStreamReq,
        mut chunks: IncomingStream<Bytes>,
        ctx: &Ctx,
    ) -> RpcResult<WriteStreamRes> {
        let mut writer = self.storage.open_staged_write(ctx.auth(), &req.handle, req.content_type).await?;
        let mut hasher = Sha256::new();
        let mut bytes_written = 0u64;

        let upload_res: RpcResult<WriteStreamRes> = async {
            // `chunks.next()` returns `None` ONLY on explicit `StreamEnd { ok: true }`.
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk?;
                writer.write_all(&chunk).await.map_err(RpcError::from_internal)?;
                hasher.update(&chunk);
                bytes_written = bytes_written
                    .checked_add(chunk.len() as u64)
                    .ok_or_else(|| RpcError::payload_too_large("Upload exceeds max size"))?;
            }
            let bytes_written = Int53::try_from(bytes_written)
                .map_err(|_| RpcError::payload_too_large("Upload exceeds int53 limit"))?;
            // Re-check cancellation / authEpoch immediately before durable commit
            if ctx.cancel_token().is_cancelled() {
                return Err(RpcError::cancelled());
            }
            writer.commit().await.map_err(RpcError::from_internal)?;
            Ok(WriteStreamRes { bytes_written, sha256: hex::encode(hasher.finalize()) })
        }.await;

        // Normative cooperative cancellation: router trips cancel_token and grants a bounded
        // cleanup grace period (instead of dropping the handler future immediately) so async
        // `writer.abort().await` (e.g., S3 AbortMultipartUpload) completes cleanly.
        if let Err(err) = upload_res {
            let _ = writer.abort().await;
            return Err(err);
        }
        upload_res
    }
}
```

---

## 4. `Ctx`, User-Scoped Targeting & Fail-Closed Reverse Calls

Every handler receives `&Ctx` with full parity to Bun (`endpoint()`, `auth()`, `idempotency_key()`, `cancel_token()`, `emit`, `emit_to`, `call_client`, `call_clients`). `SessionInfo` passed to `is_capability_enabled` is `{ endpoint: EndpointId, auth: Principal }`.

```rust
use std::collections::HashSet;
use std::time::Duration;
use desktop_common_ipc::host::{BeforeCloseCall, SaveRequestedCall};
use desktop_common_ipc::prelude::*;

pub async fn can_close_window(
    router: &Router<AppContract>,
    user_id: &str,
    window_id: &str,
    expected_docs: &[(String, String)], // authoritative (view_id, doc_id) cohort
) -> (bool, Vec<String>) {
    // Target::window excludes untrusted iframes by default; mode = "all" returns Vec<BeforeCloseRes>
    let outcomes = router
        .call_clients::<BeforeCloseCall>(
            Target::window(user_id, window_id),
            &(),
            CallOpts::timeout(Duration::from_secs(3)),
        )
        .await;

    let mut reasons = Vec::new();
    let mut responded_docs = HashSet::new();

    for entry in outcomes {
        responded_docs.insert((entry.endpoint.view_id.clone(), entry.endpoint.doc_id.clone()));
        match entry.result {
            Ok(guards) => {
                for g in guards {
                    if !g.allow {
                        reasons.push(g.reason.unwrap_or_else(|| "Unsaved changes".into()));
                    }
                }
            }
            Err(e) if e.code() == ErrorCode::NoHandler => {} // genuinely unguarded
            Err(e) => reasons.push(format!("View {} failed close guard ({})", entry.endpoint.view_id, e.code())),
        }
    }

    for pair in expected_docs {
        if !responded_docs.contains(pair) {
            reasons.push(format!("Tab {} ({}) is unresponsive, crashed, or navigated mid-close", pair.0, pair.1));
        }
    }
    (reasons.is_empty(), reasons)
}

pub async fn on_menu_save(router: &Router<AppContract>, user_id: &str) -> RpcResult<bool> {
    match router
        .call_client::<SaveRequestedCall>(Target::active_primary(user_id), &(), CallOpts::timeout(Duration::from_secs(2)))
        .await
    {
        Ok(res) => Ok(res.handled),
        Err(e) if e.code() == ErrorCode::NoHandler => Ok(false),
        Err(e) => Err(e),
    }
}
```

---

## 5. Composing the Router & Middleware (`crates/app-core/src/lib.rs`)

`authenticate` lives on the router (matching Bun), and `deps.host_service` uses the crate-provided type-erased `Option<BoxedHostService>` so `None` infers cleanly in SaaS without needing desktop types in `app-core`:

```rust
use app_contract::AppContract;
use desktop_common_ipc::host::BoxedHostService;
use desktop_common_ipc::prelude::*;

pub struct RequireAuthMiddleware;

#[ipc::middleware]
impl ServiceMiddleware for RequireAuthMiddleware {
    async fn handle(&self, meta: &OperationMeta, ctx: &Ctx, next: Next<'_>) -> RpcResult<WireValue> {
        if ctx.auth().user_id.is_none() && meta.service != "auth" {
            return Err(RpcError::unauthenticated("Sign in required."));
        }
        next.run(ctx).await
    }
}

pub fn build_app_router(deps: AppDeps) -> Router<AppContract> {
    let mut builder = Router::<AppContract>::builder()
        .authenticator(deps.authenticator)
        .register(AuthImpl::new(deps.auth_driver))
        .register(TodosImpl::new(deps.todo_repo))
        .register(FilesImpl::new(deps.storage, deps.file_picker))
        .lifecycle(deps.lifecycle_hooks)
        .on_internal_error(sanitize_and_log_internal_error)
        .service_middleware(RequireAuthMiddleware);

    if let Some(host_svc) = deps.host_service {
        builder = builder.register_boxed_host(host_svc); // Option<BoxedHostService>
    }
    if let Some(broker) = deps.cluster_broker {
        builder = builder.cluster_broker(broker); // signals + cross-replica reverse calls
    }

    builder.build()
}
```

---

## 6. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Development (`crates/app-server/src/dev.rs` — Axum WS on `127.0.0.1`)
```rust
use axum::Router as AxumRouter;
use desktop_common_ipc::Principal;
use desktop_common_ipc_ws::axum::ws_route;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(dev_deps(|_auth_ctx| async {
        Ok(Some(Principal::local("dev")))
    }).await?);

    let app = AxumRouter::new().route(
        "/_ipc",
        ws_route(ipc_router).allowed_origins(["http://localhost:5173"]),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

### Stage 2: Hosted SaaS (`crates/app-server/src/prod.rs` — Multi-Tenant, Multi-Replica)
```rust
use axum::Router as AxumRouter;
use desktop_common_ipc::{AuthContext, Principal, SessionFilter};
use desktop_common_ipc_redis::RedisClusterBroker;
use desktop_common_ipc_ws::axum::ws_route;

async fn verify_session(auth_ctx: AuthContext) -> RpcResult<Option<Principal>> {
    match lookup_session(auth_ctx.cookies(), auth_ctx.hello_auth()).await? {
        // Anonymous principal accepted so /login works without HTTP 401 reconnect loops
        None => Ok(Some(Principal::anonymous())),
        Some(s) => Ok(Some(Principal::tenant(s.user_id, s.org_id, s.roles))),
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(AppDeps {
        authenticator: Authenticator::from_fn(verify_session),
        auth_driver: ProdAuthDriver::from_env()?,
        todo_repo: PostgresTodoRepo::connect(&env_var("DATABASE_URL")?).await?,
        storage: S3Storage::from_env("https://media.example.com").await?,
        file_picker: None,
        host_service: None, // BoxedHostService -> infers cleanly!
        cluster_broker: Some(RedisClusterBroker::connect(&env_var("REDIS_URL")?).await?),
        lifecycle_hooks: SaasLifecycleHooks::new(),
    });

    // Mid-session revocation fences authEpoch & tears down iframes/subscriptions across replicas
    let router_rev = ipc_router.clone();
    spawn_revocation_listener(move |user_id, reason| {
        let r = router_rev.clone();
        async move { let _ = r.revoke_sessions(SessionFilter::user(&user_id), &reason).await; }
    });

    let app = AxumRouter::new()
        .route("/_ipc", ws_route(ipc_router).allowed_origins(["https://app.example.com"]))
        .fallback_service(serve_static_frontend());

    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

### Stage 3: Embedded Desktop & Mobile Shell (`crates/app-desktop/src/main.rs` — Zero TCP)
Rust embeds natively in-process on **Windows, macOS, Linux, iOS, and Android** with zero TCP ports:

```rust
use desktop_common_ipc::{Authenticator, Principal, Target};
use some_shell_runtime::DesktopShell;

fn main() -> anyhow::Result<()> {
    let shell = DesktopShell::builder()
        .app_id("com.example.myapp")
        .url_scheme("my-app") // custom scheme; Universal/App Links configured via OS associated-domain manifests
        .build()?;

    let expected_origin = shell.app_origin().to_owned(); // platform-valid origin (never hardcode 'app://main')
    let ipc_router = app_core::build_app_router(AppDeps {
        authenticator: Authenticator::from_fn(move |auth_ctx| {
            let expected = expected_origin.clone();
            async move {
                if auth_ctx.origin() != expected {
                    return Ok(None); // rejects with HelloErr(UNAUTHENTICATED)
                }
                Ok(Some(Principal::local("local")))
            }
        }),
        auth_driver: LocalAuthDriver::new(),
        todo_repo: SqliteTodoRepo::open(shell.paths().app_data("app.db"))?,
        storage: LocalFsStorage::new(shell.paths().documents(), shell.media_origin()),
        file_picker: Some(shell.native_file_picker()),
        host_service: Some(shell.create_boxed_host_service()),
        cluster_broker: None,
        lifecycle_hooks: DesktopLifecycleHooks::new(shell.handle()),
    });

    // Native binding injected ONLY into main frame of shell.app_origin() (zero TCP)
    shell.mount_ipc(ipc_router.clone());

    let shell_handle = shell.handle();
    let router_dl = ipc_router.clone();
    shell.on_deep_link(move |raw_link| {
        let route = shell_handle.normalize_deep_link(&raw_link);
        let view_id = shell_handle.resolve_or_create_primary_view();
        router_dl.enqueue_deep_link(Target::view("local", &view_id), route);
    });

    shell.run()?;
    Ok(())
}
```

> **Non-blocking GUI thread guarantee:** Async handlers run as `Send` futures on Tokio off the native GUI thread. Calls opening modal dialogs dispatch asynchronously to the GUI thread and release all router locks before awaiting completion.

---

## 7. Testing Rust Services (`cargo test` + Cross-Language E2E)

```rust
#[tokio::test]
async fn tenant_and_intra_tenant_acl_isolation() {
    let (router, repo) = test_router_with_repo();

    let alice1 = MemoryPair::new(Principal::tenant("alice", "org_1", ["owner"]));
    let alice2 = MemoryPair::new(Principal::tenant("alice", "org_1", ["owner"]));
    let charlie = MemoryPair::new(Principal::tenant("charlie", "org_1", ["guest"])); // same tenant, no ACL
    let bob = MemoryPair::new(Principal::tenant("bob", "org_2", ["owner"]));
    for p in [&alice1, &alice2, &charlie, &bob] { p.mount(&router); }

    let c_a1 = TestClient::<AppContract>::new(alice1.client_transport());
    let c_a2 = TestClient::<AppContract>::new(alice2.client_transport());
    let c_ch = TestClient::<AppContract>::new(charlie.client_transport());
    let c_bob = TestClient::<AppContract>::new(bob.client_transport());

    let mut sub_a2_lists = c_a2.todos().subscribe_list_added(&EmptyTopic).await.unwrap();
    let mut sub_ch_lists = c_ch.todos().subscribe_list_added(&EmptyTopic).await.unwrap();

    let list = c_a1.todos().create_list(CreateListReq { name: "Private".into() }).await.unwrap();
    router.flush_signals().await;
    assert_eq!(sub_a2_lists.try_recv().unwrap().list.name, "Private");
    assert!(sub_ch_lists.try_recv().is_none()); // same-tenant Charlie never sees Alice's private list

    let topic = ListTopic { list_id: list.id.clone() };

    let mut sub_a2 = c_a2.todos().subscribe_list_changed(&topic).await.unwrap();
    assert_eq!(c_ch.todos().subscribe_list_changed(&topic).await.unwrap_err().code(), ErrorCode::Forbidden);
    assert_eq!(c_bob.todos().subscribe_list_changed(&topic).await.unwrap_err().code(), ErrorCode::Forbidden);

    repo.add_item_and_emit(&router, "org_1", &list.id, "Secret").await;
    router.flush_signals().await;

    assert!(matches!(sub_a2.try_recv(), Some(ListChangeEvent::Added { item, .. }) if item.text == "Secret"));
}

#[tokio::test]
async fn mid_stream_aborted_upload_aborts_staged_write() {
    let (router, storage) = test_router_with_storage();
    let pair = MemoryPair::new(Principal::local("dev"));
    pair.mount(&router);
    let client = TestClient::<AppContract>::new(pair.client_transport());

    let handle = client
        .files()
        .create_upload_handle(CreateUploadHandleReq { filename: "big.bin".into(), content_type: None })
        .await
        .unwrap()
        .handle;

    let cancel = CancellationToken::new();
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);

    // Send chunk 1, confirm server actually wrote to staging, THEN cancel mid-stream
    let upload = tokio::spawn({
        let handle = handle.clone();
        let cancel = cancel.clone();
        async move {
            client.files().write_stream(WriteStreamReq { handle, content_type: None }, rx, &cancel).await
        }
    });

    tx.send(Bytes::from_static(b"partial-payload")).await.unwrap();
    storage.wait_for_staged_bytes(&handle, 1).await;
    cancel.cancel();

    let err = upload.await.unwrap().unwrap_err();
    assert_eq!(err.code(), ErrorCode::Cancelled);
    storage.wait_for_abort(&handle).await; // deterministic barrier before asserting async server cleanup
    assert!(storage.was_aborted(&handle));
    assert!(!storage.was_committed(&handle));
}
```

---

## 8. Other Backend Languages (Python, C++, Go)

Any language implementing the 18-frame CBOR CDDL grammar and consuming/emitting `contract.ir.json` ([Protocol & Contract IR Spec](./protocol-and-ir-spec.md)) is wire-compatible with `@mrowr/desktop-common-ipc`:
- **Localhost & SaaS:** Serve over WebSockets using the exact same CBOR frames and `Hello`/`Welcome` handshake.
- **Desktop embedding:** Attach via the shell's C ABI or non-TCP local pipe sidecar (`u32_be || cbor_frame_bytes` over UDS / Windows named pipe / stdio).

---

## 9. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** use `#[ipc::dto]` (generates `camelCase`, non-null `Option<T>` deserializer, strict decode, and IR validation constraints) and run `export-ts --check-ts ... --check-ir ...` in CI.
- **DO** keep `app-contract` and `app-core` free of Axum, WebSocket, and desktop-shell crates.
- **DO** use `BytesMut` + `read_buf` + `split().freeze()` for zero-copy download streams, emit `Err(RpcError::cancelled())` on cancel, and call `writer.abort().await` explicitly on upload failure.
- **DO** enforce identical `tenant_id` + `user_id` ACLs in both RPC handlers and `authorize_subscribe`, and verify `auth_ctx.origin() == shell.app_origin()` on desktop.
- **DO** fail closed on `beforeClose` (`ErrorCode::NoHandler` only = unguarded; check expected window tab cohort).
- **DO NOT** open a local TCP/WebSocket server inside `app-desktop`.
- **DO NOT** return raw `anyhow::Error` / `std::io::Error` strings across the wire — sanitize via `on_internal_error`.
- **DO NOT** serve user-controlled files via `get_resource_url` from `shell.app_origin()`.
