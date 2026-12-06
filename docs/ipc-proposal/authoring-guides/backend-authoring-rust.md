# Backend Authoring Guide — Rust (`desktop-common-ipc`)

Author your Rust backend once against `desktop-common-ipc`. Independent, trait-first service contracts and pure Rust services compose onto a non-generic `Router` that runs unchanged on `localhost` (Axum WebSockets), hosted multi-tenant SaaS (`wss://`), embedded **desktop and mobile** shells (in-process — **zero TCP**), and in-memory `cargo test` suites — while automatically exporting independent TS service contracts for the [Frontend Authoring Guide](./frontend-authoring.md).

---

## 1. Composable Workspace Layout & Crates

Each domain feature or plugin can own its own contract crate — or keep multiple services in one workspace crate without any central `AppContract` monolith:

```text
Cargo.toml
crates/
  todos-contract/        # Independent todos DTOs, trait, signals + TS export
  files-contract/        # Independent files DTOs, trait + TS export
  auth-contract/         # Independent auth DTOs, trait + TS export
  app-core/              # Pure Rust services & router composition (no Axum, no shell)
  app-server/            # Binary crate (`src/bin/dev.rs`, `src/bin/prod.rs`, Axum + desktop-common-ipc-ws)
  app-desktop/           # Desktop/mobile shell binary (in-process mount; zero TCP)
web/
  packages/              # Generated per-service TS contracts (@my-app/*-contract)
  apps/web/              # Frontend app (identical to the Bun-backed frontend)
```

```toml
# Contract crates (minimal core deps — zero tokio/full, Axum, WS, or GUI shell)
[dependencies]
desktop-common-ipc = "0.1"
serde = { version = "1", features = ["derive"] }
bytes = { version = "1", features = ["serde"] }
```

```toml
# crates/app-core/Cargo.toml (pure domain logic — no Axum, WS, or shell)
[dependencies]
desktop-common-ipc = "0.1"
auth-contract = { path = "../auth-contract" }
todos-contract = { path = "../todos-contract" }
files-contract = { path = "../files-contract" }
async-trait = "0.1" # for dyn-compatible repo/storage traits (`Arc<dyn TodoRepo>`)
bytes = "1"
futures = "0.3"
tokio = { version = "1", features = ["io-util", "sync", "time"] }
tracing = "0.1"

[dev-dependencies]
tokio = { version = "1", features = ["rt", "macros"] }
```

```toml
# crates/app-server/Cargo.toml ONLY
[dependencies]
app-core = { path = "../app-core" }
todos-contract = { path = "../todos-contract" }
desktop-common-ipc = "0.1"
desktop-common-ipc-ws = { version = "0.1", features = ["axum"] }
axum = "0.8"
tokio = { version = "1", features = ["full"] }
tracing = "0.1"
anyhow = "1"
```

---

## 2. Explicit Independent Trait-First Contracts

Contracts stay 100% visible to `rust-analyzer` and AI agents:
- `#[ipc::dto]` derives `Debug, Clone, Serialize, Deserialize, IpcType`, sets `camelCase`, enforces non-null `Option<T>` (absent vs. `Nullable<T>`), rejects unknown request fields, and runs `#[ipc(...)]` validation before handlers enter.
- `#[ipc::service(name = "...", version = 1, ...)]` desugars `async fn` to `+ Send` futures and generates visible, predictable items:
  - `<Service>Contract` (server adapter `::serve(impl_) -> BoxedService` + TS export descriptor, e.g. `TodosContract`)
  - `<Service>Client` (typed client handle for tests/calls, e.g. `TodosClient`)
  - `<Service>Op` (typed operation enum for capability checks, e.g. `FilesOp`)
  - `<Service>SubscribeTopic` (when `signals = [...]` is set)
  - Reserved server hooks `authorize_subscribe` (required when `signals` is non-empty) and `is_capability_enabled` (required when `#[ipc::optional]` methods exist; optional otherwise) are server-side policy hooks, never exported as wire RPC methods.
- Signals (`#[ipc::signal]`) and reverse calls (`#[ipc::client_call]`) are ordinary visible structs.

```rust
// crates/todos-contract/src/lib.rs
use desktop_common_ipc::prelude::*;

#[ipc::dto] pub struct TodoList { pub id: String, pub name: String, pub item_count: u32 }
#[ipc::dto] pub struct TodoItem { pub id: String, pub list_id: String, pub text: String, pub done: bool }
#[ipc::dto] pub struct CreateListReq { #[ipc(trim, min_chars = 1, max_chars = 120)] pub name: String }
#[ipc::dto] pub struct RenameListReq { pub list_id: String, #[ipc(trim, min_chars = 1, max_chars = 120)] pub name: String }
#[ipc::dto] pub struct ListItemsReq  { pub list_id: String }
#[ipc::dto] pub struct ListItemsRes  { #[ipc(min = 0)] pub rev: Int53, pub items: Vec<TodoItem> }
#[ipc::dto] pub struct AddItemReq    { pub list_id: String, #[ipc(trim, min_chars = 1, max_chars = 500)] pub text: String }
#[ipc::dto] pub struct SearchReq     { pub query: String, #[ipc(range = 1..=200, default = 50)] pub limit: u32 }
#[ipc::dto] pub struct ListTopic     { pub list_id: String }
#[ipc::dto] pub struct ListAddedEvent { #[ipc(min = 1)] pub rev: Int53, pub list: TodoList }

#[ipc::dto]
#[serde(tag = "kind")] // `#[ipc::dto]` already applies `camelCase`
pub enum ListChangeEvent {
    Added   { #[ipc(min = 1)] rev: Int53, item: TodoItem },
    Toggled { #[ipc(min = 1)] rev: Int53, item: TodoItem },
    Removed { #[ipc(min = 1)] rev: Int53, item: TodoItem },
}

#[ipc::error_enum]
pub enum TodosError {
    ListLimitReached { #[ipc(min = 1)] max: Int53 },
}

#[ipc::signal(name = "listAdded")]
pub struct ListAddedSignal { pub topic: EmptyTopic, pub payload: ListAddedEvent }

#[ipc::signal(name = "listChanged")]
pub struct ListChangedSignal { pub topic: ListTopic, pub payload: ListChangeEvent }

#[ipc::service(name = "todos", version = 1, error = TodosError, signals = [ListAddedSignal, ListChangedSignal])]
pub trait TodosService: Send + Sync + 'static {
    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>>;
    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList>;
    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList>;
    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes>;
    async fn add_item(&self, req: AddItemReq, ctx: &Ctx) -> RpcResult<TodoItem>;
    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>>;
    async fn authorize_subscribe(&self, topic: TodosSubscribeTopic, ctx: &Ctx) -> RpcResult<bool>;
}
```

### Handle-Based Files, Auth & Per-Service TS Export
```rust
// crates/files-contract/src/lib.rs
use bytes::Bytes;
use desktop_common_ipc::prelude::*; // exports `ResourceHandle` (shared with `host::HostService`)

#[ipc::dto] pub struct PickFileReq { pub accept: Option<Vec<String>>, #[ipc(default = false)] pub multiple: bool }
#[ipc::dto] pub struct PickFileRes { pub cancelled: bool, pub handles: Vec<ResourceHandle> }
#[ipc::dto] pub struct CreateUploadHandleReq { #[ipc(min_chars = 1)] pub filename: String, pub content_type: Option<String> }
#[ipc::dto] pub struct CreateUploadHandleRes { pub handle: ResourceHandle }
#[ipc::dto] pub struct ReadTextReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct ReadTextRes { pub text: String }
#[ipc::dto] pub struct GetResourceUrlReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct GetResourceUrlRes { pub url: String, #[ipc(min = 0)] pub expires_at: Option<Int53> }
#[ipc::dto] pub struct ReadStreamReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct WriteStreamReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct WriteStreamRes { #[ipc(min = 0)] pub bytes_written: Int53, pub sha256: String }

#[ipc::service(name = "files", version = 1)]
pub trait FilesService: Send + Sync + 'static {
    /// Capability policy only (advertised & enforced with `CAPABILITY_UNAVAILABLE`); auth stays in middleware.
    fn is_capability_enabled(&self, op: FilesOp, session: &SessionInfo) -> bool;

    #[ipc::optional] // generates default `Err(RpcError::capability_unavailable("files.pickFile"))`
    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes>;
    async fn create_upload_handle(&self, req: CreateUploadHandleReq, ctx: &Ctx) -> RpcResult<CreateUploadHandleRes>;
    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes>;
    async fn get_resource_url(&self, req: GetResourceUrlReq, ctx: &Ctx) -> RpcResult<GetResourceUrlRes>;

    #[ipc::stream(direction = "server_to_client")]
    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>>;

    #[ipc::stream(direction = "client_to_server", max_bytes = 104_857_600)]
    async fn write_stream(&self, req: WriteStreamReq, chunks: IncomingStream<Bytes>, ctx: &Ctx) -> RpcResult<WriteStreamRes>;
}

// crates/auth-contract/src/lib.rs
use desktop_common_ipc::prelude::*;

#[ipc::dto] pub struct SignInReq { #[ipc(min_chars = 3)] pub email: String, #[ipc(min_chars = 8)] pub password: String }
#[ipc::dto] pub struct SignInRes { pub token: String }

#[ipc::service(name = "auth", version = 1)]
pub trait AuthService: Send + Sync + 'static {
    async fn sign_in(&self, req: SignInReq, ctx: &Ctx) -> RpcResult<SignInRes>;
    async fn sign_out(&self, ctx: &Ctx) -> RpcResult<()>;
}
```

Export each service contract (`export const todosService = ...` + types) directly to the TS package entry point and verify zero drift in CI — no monolithic `AppContract` required:

```rust
// crates/todos-contract/src/bin/export-ts.rs (or a workspace CLI exporting multiple services)
fn main() -> Result<(), Box<dyn std::error::Error>> {
    desktop_common_ipc::cli::Exporter::new()
        .service::<todos_contract::TodosContract>()
        .run()
}
```

```bash
cargo run -p todos-contract --bin export-ts -- --ts web/packages/todos-contract/src/index.ts
cargo run -p todos-contract --bin export-ts -- --check web/packages/todos-contract/src/index.ts
```

*(Framework-owned `desktop_common_ipc::host::HostService` ships with the crate and maps directly to `hostService` from `@mrowr/desktop-common-ipc`.)*

---

## 3. Implementing Pure Rust Services (`crates/app-core`)

Enforce both `tenant_id` and `user_id` atomically inside repository methods (`ctx.auth().require()?` returns `(&str, &str)` or `UNAUTHENTICATED`). When mutating an entity ACL, invoke `ctx.revoke_subscriptions::<ListChangedSignal>(&ListTopic { list_id }, target_user_id).await?` (tenant implied from `ctx.auth()`) immediately after committing the access change so live and pending grants stop delivering on this replica before the call resolves:

```rust
// crates/app-core/src/todos.rs
use std::sync::Arc;
use desktop_common_ipc::prelude::*;
use todos_contract::*;

pub struct TodosImpl { repo: Arc<dyn TodoRepo> }

impl TodosService for TodosImpl {
    async fn authorize_subscribe(&self, topic: TodosSubscribeTopic, ctx: &Ctx) -> RpcResult<bool> {
        let Ok((tenant, user)) = ctx.auth().require() else { return Ok(false); };
        match topic {
            TodosSubscribeTopic::ListAdded(_) => Ok(true),
            TodosSubscribeTopic::ListChanged(ListTopic { list_id }) => self.repo.can_access_list(tenant, user, &list_id).await,
        }
    }

    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>> {
        let (tenant, user) = ctx.auth().require()?;
        self.repo.list_lists(tenant, user, ctx.cancel_token()).await
    }

    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        let (tenant, user) = ctx.auth().require()?;
        match self.repo.create_list_atomic(tenant, user, &req.name, 100).await? {
            CreateOutcome::LimitReached { max } => Err(RpcError::domain(TodosError::ListLimitReached { max }, "Maximum of 100 lists.")),
            CreateOutcome::Ok { list, rev } => {
                // Scoped to authorized user so private lists never leak to other tenant members
                if let Err(err) = ctx.emit_to::<ListAddedSignal>(Target::user(user), &EmptyTopic, &ListAddedEvent { rev, list: list.clone() }).await {
                    tracing::warn!(?err, "Signal publish failed");
                }
                Ok(list)
            }
        }
    }

    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        let (tenant, user) = ctx.auth().require()?;
        self.repo.rename_list_atomic(tenant, user, &req.list_id, &req.name).await
    }

    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes> {
        let (tenant, user) = ctx.auth().require()?;
        self.repo.list_items_with_rev(tenant, user, &req.list_id, ctx.cancel_token()).await
    }

    async fn add_item(&self, req: AddItemReq, ctx: &Ctx) -> RpcResult<TodoItem> {
        let (tenant, user) = ctx.auth().require()?;
        let (item, rev) = self.repo.add_item_atomic(tenant, user, &req.list_id, &req.text).await?;
        let topic = ListTopic { list_id: req.list_id };
        // Scoped to ctx.auth().tenant_id and delivered ONLY to subscribers authorized by `authorize_subscribe`
        if let Err(err) = ctx.emit::<ListChangedSignal>(&topic, &ListChangeEvent::Added { rev, item: item.clone() }).await {
            tracing::warn!(?err, "Signal publish failed");
        }
        Ok(item)
    }

    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>> {
        let (tenant, user) = ctx.auth().require()?;
        self.repo.search(tenant, user, &req.query, req.limit, ctx.cancel_token()).await
    }
}
```

### Bounded-Memory Downloads & Staged EOF-Only Uploads
`RpcStream::from_reader` handles 64 KiB `BytesMut` chunking and cancellation automatically; the staged storage writer computes SHA-256 and atomically re-verifies the handle's `(tenant_id, user_id)` write grant inside `commit(&mut self)`:

```rust
// crates/app-core/src/files.rs
use bytes::Bytes;
use desktop_common_ipc::prelude::*;
use files_contract::*;
use futures::StreamExt;

impl FilesService for FilesImpl {
    fn is_capability_enabled(&self, op: FilesOp, session: &SessionInfo) -> bool {
        match op {
            FilesOp::PickFile => self.picker.is_some() && session.endpoint.frame_id == "main",
            _ => true, // auth stays in ServiceMiddleware
        }
    }

    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        let Some(p) = &self.picker else { return Err(RpcError::capability_unavailable("files.pickFile")); };
        p.pick_file(req, ctx).await
    }

    async fn create_upload_handle(&self, req: CreateUploadHandleReq, ctx: &Ctx) -> RpcResult<CreateUploadHandleRes> {
        Ok(CreateUploadHandleRes { handle: self.storage.create_upload_handle(ctx.auth(), &req.filename, req.content_type).await? })
    }

    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes> {
        Ok(ReadTextRes { text: self.storage.read_text(ctx.auth(), &req.handle, ctx.cancel_token()).await? })
    }

    async fn get_resource_url(&self, req: GetResourceUrlReq, ctx: &Ctx) -> RpcResult<GetResourceUrlRes> {
        self.storage.issue_isolated_resource_url(ctx.auth(), &req.handle).await
    }

    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>> {
        let reader = self.storage.open_read(ctx.auth(), &req.handle).await?;
        Ok(RpcStream::from_reader(reader, ctx))
    }

    async fn write_stream(&self, req: WriteStreamReq, mut chunks: IncomingStream<Bytes>, ctx: &Ctx) -> RpcResult<WriteStreamRes> {
        // Library guarantees: `chunks` ends with `None` ONLY on explicit EOF; disconnect/cancel yields `Err`!
        let mut writer = self.storage.open_staged_write(ctx.auth(), &req.handle).await?;
        let mut bytes_written = 0u64;
        let res: RpcResult<WriteStreamRes> = async {
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk?;
                // Validate Int53 BEFORE writing/publishing so commit never runs on oversized uploads
                bytes_written = bytes_written
                    .checked_add(chunk.len() as u64)
                    .filter(|&n| Int53::try_from(n).is_ok())
                    .ok_or_else(|| RpcError::payload_too_large("Upload exceeds int53 limit"))?;
                // Staged writer returns `RpcResult` so cancellation propagates as `CANCELLED`
                writer.write_chunk(&chunk, ctx.cancel_token()).await?;
            }
            // Publication becomes final only inside `commit(&mut self)` after clean EOF & atomic `(tenant_id, user_id)` check
            let sha256 = writer.commit(ctx.cancel_token()).await?;
            Ok(WriteStreamRes { bytes_written: Int53::try_from(bytes_written).unwrap(), sha256 })
        }.await;

        // Cooperative cancellation gives async cleanup (e.g., S3 AbortMultipartUpload) time to finish
        if let Err(err) = res {
            let _ = writer.abort().await;
            return Err(err);
        }
        res
    }
}
```

---

## 4. Reverse Calls & Non-Generic Composable `Router`

Because `Router` is non-generic, reverse-call helpers like `can_close_window`, `on_menu_save`, and `on_back_requested` work with **any** app or reusable crate. `Target::window` returns an outcome for **every** top-level view the shell expects to close (including loading, disconnected, and crashed views as fail-closed errors; excluding iframes), and `ErrorCode::NoHandler` applies only to a reachable view with no close guard:

```rust
use std::time::Duration;
use desktop_common_ipc::host::{BackRequestedCall, BeforeCloseCall, SaveRequestedCall};
use desktop_common_ipc::prelude::*;

pub async fn can_close_window(router: &Router, user_id: &str, window_id: &str) -> (bool, Vec<String>) {
    let outcomes = router
        .call_clients::<BeforeCloseCall>(Target::window(user_id, window_id), &(), CallOpts::timeout(Duration::from_secs(3)))
        .await;
    if outcomes.is_empty() { return (false, vec!["Window views unavailable".into()]); } // fail CLOSED
    let mut reasons = Vec::new();
    for entry in outcomes {
        match entry.result {
            Ok(guards) => reasons.extend(guards.into_iter().filter(|g| !g.allow).map(|g| g.reason.unwrap_or_else(|| "Unsaved changes".into()))),
            Err(e) if e.code() == ErrorCode::NoHandler => {}
            Err(e) => reasons.push(format!("View {} unresponsive ({})", entry.endpoint.view_id, e.code())),
        }
    }
    (reasons.is_empty(), reasons)
}

pub async fn on_menu_save(router: &Router, user_id: &str) -> RpcResult<bool> {
    match router.call_client::<SaveRequestedCall>(Target::active_primary(user_id), &(), CallOpts::timeout(Duration::from_secs(2))).await {
        Ok(res) => Ok(res.handled),
        Err(e) if e.code() == ErrorCode::NoHandler => Ok(false),
        Err(e) => Err(e),
    }
}

pub async fn on_back_requested(router: &Router, user_id: &str) -> RpcResult<bool> {
    match router.call_client::<BackRequestedCall>(Target::active_primary(user_id), &(), CallOpts::timeout(Duration::from_secs(1))).await {
        Ok(res) => Ok(res.handled),
        Err(e) if e.code() == ErrorCode::NoHandler => Ok(false),
        Err(e) => Err(e),
    }
}
```

Return `RouterBuilder` so deployments add optional host services or plugins only where needed (duplicate service names fail immediately at `build()`):

```rust
// crates/app-core/src/lib.rs
use std::sync::Arc;
use auth_contract::AuthContract;
use desktop_common_ipc::prelude::*;
use files_contract::FilesContract;
use todos_contract::TodosContract;

pub struct RequireAuthMiddleware;

#[ipc::middleware]
impl ServiceMiddleware for RequireAuthMiddleware {
    async fn handle(&self, meta: &OperationMeta, ctx: &Ctx, next: Next<'_>) -> RpcResult<Response> {
        if ctx.auth().user_id.is_none() && meta.service != "auth" {
            return Err(RpcError::unauthenticated("Sign in required."));
        }
        next.run(ctx).await
    }
}

pub fn router_builder(
    authenticator: Authenticator,
    auth_driver: Arc<dyn AuthDriver>,
    todo_repo: Arc<dyn TodoRepo>,
    storage: Arc<dyn StorageDriver>,
    file_picker: Option<Arc<dyn FilePicker>>,
) -> RouterBuilder {
    Router::builder()
        .authenticator(authenticator)
        .register(AuthContract::serve(AuthImpl::new(auth_driver)))
        .register(TodosContract::serve(TodosImpl::new(todo_repo)))
        .register(FilesContract::serve(FilesImpl::new(storage, file_picker)))
        .on_internal_error(sanitize_and_log_internal_error)
        .service_middleware(RequireAuthMiddleware) // runs across calls, streams, and subscriptions
}
```

---

## 5. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Dev (`crates/app-server/src/bin/dev.rs` — Axum on `127.0.0.1`)
```rust
use std::sync::Arc;
use axum::Router as AxumRouter;
use desktop_common_ipc::{Authenticator, Principal};
use desktop_common_ipc_ws::axum::ws_route;
use desktop_common_ipc_ws::dev::spawn_dev_media_server;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Library dev helper: starts isolated local media listener (signed Range URLs + nosniff) on 127.0.0.1:3001
    let media_origin = spawn_dev_media_server("./dev-workspace", "127.0.0.1:3001").await?;

    let ipc_router = app_core::router_builder(
        // Principal::local("dev") sets both user_id = "dev" and tenant_id = "local"
        Authenticator::from_fn(|_| async { Ok(Some(Principal::local("dev"))) }),
        Arc::new(DevAuthDriver::new()),
        Arc::new(SqliteTodoRepo::open("./dev.db")?),
        Arc::new(LocalFsStorage::new("./dev-workspace", media_origin)),
        None,
    )
    .build();

    let app = AxumRouter::new().route("/_ipc", ws_route(ipc_router).allowed_origins(["http://localhost:5173"]));
    axum::serve(tokio::net::TcpListener::bind("127.0.0.1:3000").await?, app).await?;
    Ok(())
}
```

### Stage 2: Hosted SaaS (`crates/app-server/src/bin/prod.rs`)
```rust
use std::sync::Arc;
use axum::Router as AxumRouter;
use desktop_common_ipc::{AuthContext, Authenticator, Principal, RpcResult, SessionFilter, SubscriptionFilter};
use desktop_common_ipc_ws::axum::ws_route;
use todos_contract::{ListChangedSignal, ListTopic};

async fn verify_session(auth_ctx: AuthContext) -> RpcResult<Option<Principal>> {
    match lookup_session(auth_ctx.cookies(), auth_ctx.hello_auth()).await? {
        None => Ok(Some(Principal::anonymous())),
        Some(s) => Ok(Some(Principal::tenant(s.user_id, s.org_id, s.roles))),
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::router_builder(
        Authenticator::from_fn(verify_session),
        Arc::new(ProdAuthDriver::from_env()?),
        Arc::new(PostgresTodoRepo::connect(&env_var("DATABASE_URL")?).await?),
        Arc::new(S3Storage::from_env("https://media.example.com").await?),
        None,
    )
    .build();

    // Out-of-band / cross-replica revocations (in-request ACL mutations also call `ctx.revoke_subscriptions::<ListChangedSignal>(&ListTopic { list_id }, user_id).await?` inline)
    let router_rev = ipc_router.clone();
    spawn_revocation_listener(move |user_id, reason| {
        let r = router_rev.clone();
        async move {
            if let Err(err) = r.revoke_sessions(SessionFilter::user(&user_id), &reason).await {
                tracing::error!(?err, %user_id, "Session revocation failed");
            }
        }
    });
    let router_acl = ipc_router.clone();
    spawn_list_acl_revocation_listener(move |tenant_id, user_id, list_id| {
        let r = router_acl.clone();
        async move {
            let filter = SubscriptionFilter::topic::<ListChangedSignal>(&tenant_id, &user_id, &ListTopic { list_id });
            if let Err(err) = r.revoke_subscriptions(filter).await {
                tracing::error!(?err, %tenant_id, %user_id, "Subscription revocation failed");
            }
        }
    });

    // For hybrid desktop+cloud apps, also include packaged desktop origins alongside token auth
    let mut origins = vec!["https://app.example.com".to_owned()];
    if let Ok(desktop_origins) = std::env::var("DESKTOP_ORIGINS") {
        origins.extend(desktop_origins.split(',').filter(|s| !s.is_empty()).map(str::to_owned));
    }

    let app = AxumRouter::new()
        .route("/_ipc", ws_route(ipc_router).allowed_origins(origins))
        .fallback_service(serve_static_frontend());
    axum::serve(tokio::net::TcpListener::bind("0.0.0.0:8080").await?, app).await?;
    Ok(())
}
```

### Stage 3: Embedded Desktop & Mobile Shell (`crates/app-desktop/src/main.rs` — Zero TCP)
`shell.mount_ipc(router)` binds native in-process IPC into `shell.app_origin()` and automatically wires view-ready, boot-fatal screens, and deep-link delivery:

```rust
use std::sync::Arc;
use app_core::{can_close_window, on_back_requested, on_menu_save};
use desktop_common_ipc::{Authenticator, Principal};
use some_shell_runtime::AppShell;

fn main() -> anyhow::Result<()> {
    let shell = AppShell::builder().app_id("com.example.myapp").url_scheme("my-app").build()?;
    let expected_origin = shell.app_origin().to_owned();

    let ipc_router = app_core::router_builder(
        // Runs on top-level views (attached iframes inherit attenuated grants from their parent session)
        Authenticator::from_fn(move |auth_ctx| {
            let expected = expected_origin.clone();
            async move { Ok((auth_ctx.origin() == expected).then(|| Principal::local("local"))) }
        }),
        Arc::new(LocalAuthDriver::new()),
        Arc::new(SqliteTodoRepo::open(shell.paths().app_data("app.db"))?),
        Arc::new(LocalFsStorage::new(shell.paths().documents(), shell.media_origin())), // shell serves media_origin via native custom protocol (zero TCP)
        Some(Arc::new(NativeFilePicker::new(shell.dialogs()))),
    )
    .register(shell.create_boxed_host_service())
    .build();

    shell.mount_ipc(ipc_router.clone()); // native in-process binding into main frame of shell.app_origin() (zero TCP)

    // Wire native window close, desktop menu Save, and mobile Back button directly to reverse calls
    // On `(false, reasons)`, the shell presents a native "Close anyway?" confirm listing `reasons`
    let r_close = ipc_router.clone();
    shell.on_close_requested(move |win_id| {
        let r = r_close.clone();
        async move { can_close_window(&r, "local", &win_id).await }
    });
    let r_save = ipc_router.clone();
    shell.on_menu_save(move || {
        let r = r_save.clone();
        async move {
            if let Err(err) = on_menu_save(&r, "local").await {
                tracing::warn!(?err, "Menu save failed");
            }
        }
    });
    let r_back = ipc_router.clone();
    shell.on_back_requested(move || {
        let r = r_back.clone();
        async move { on_back_requested(&r, "local").await.unwrap_or(false) }
    });

    shell.run()?;
    Ok(())
}
```

---

## 6. Testing (`cargo test` — Zero Sockets)

```rust
use bytes::Bytes;
use desktop_common_ipc::prelude::*;
use desktop_common_ipc::testing::{MemoryPair, TestClient};
use files_contract::{CreateUploadHandleReq, FilesClient, WriteStreamReq};
use todos_contract::{AddItemReq, CreateListReq, ListChangeEvent, ListTopic, TodosClient};

#[tokio::test]
async fn tenant_and_intra_tenant_acl_isolation() {
    let router = test_router();
    let alice1  = MemoryPair::new(Principal::tenant("alice",   "org_1", ["owner"]));
    let alice2  = MemoryPair::new(Principal::tenant("alice",   "org_1", ["owner"]));
    let charlie = MemoryPair::new(Principal::tenant("charlie", "org_1", ["guest"]));
    let bob     = MemoryPair::new(Principal::tenant("bob",     "org_2", ["owner"]));
    for p in [&alice1, &alice2, &charlie, &bob] { p.mount(&router); }

    let (t_a1, t_a2, t_ch, t_bob) = (
        TestClient::new(alice1.client_transport()).service::<TodosClient>(),
        TestClient::new(alice2.client_transport()).service::<TodosClient>(),
        TestClient::new(charlie.client_transport()).service::<TodosClient>(),
        TestClient::new(bob.client_transport()).service::<TodosClient>(),
    );

    let mut sub_a2_lists = t_a2.subscribe_list_added(&EmptyTopic).await.unwrap();
    let mut sub_ch_lists = t_ch.subscribe_list_added(&EmptyTopic).await.unwrap();

    let list = t_a1.create_list(CreateListReq { name: "Private".into() }).await.unwrap();
    router.flush_signals().await;
    assert_eq!(sub_a2_lists.try_recv().unwrap().list.name, "Private");
    assert!(sub_ch_lists.try_recv().is_none());

    let topic = ListTopic { list_id: list.id.clone() };
    let mut sub_a2 = t_a2.subscribe_list_changed(&topic).await.unwrap();
    assert_eq!(t_ch.subscribe_list_changed(&topic).await.unwrap_err().code(), ErrorCode::Forbidden);
    assert_eq!(t_bob.subscribe_list_changed(&topic).await.unwrap_err().code(), ErrorCode::Forbidden);

    t_a1.add_item(AddItemReq { list_id: list.id.clone(), text: "Secret".into() }).await.unwrap();
    router.flush_signals().await;
    assert!(matches!(sub_a2.try_recv(), Some(ListChangeEvent::Added { item, .. }) if item.text == "Secret"));
}

#[tokio::test]
async fn mid_stream_aborted_upload_aborts_staged_write() {
    let (router, storage) = test_router_with_storage();
    let pair = MemoryPair::new(Principal::local("dev"));
    pair.mount(&router);
    let files = TestClient::new(pair.client_transport()).service::<FilesClient>();

    let handle = files.create_upload_handle(CreateUploadHandleReq { filename: "big.bin".into(), content_type: None }).await.unwrap().handle;
    let cancel = CancellationToken::new();
    let (tx, rx) = tokio::sync::mpsc::channel::<Bytes>(2);

    let upload = tokio::spawn({
        let (handle, cancel) = (handle.clone(), cancel.clone());
        async move { files.write_stream(WriteStreamReq { handle }, rx).with_cancel(&cancel).await }
    });

    tx.send(Bytes::from_static(b"partial")).await.unwrap();
    storage.wait_for_staged_bytes(&handle, 1).await;
    cancel.cancel();

    assert_eq!(upload.await.unwrap().unwrap_err().code(), ErrorCode::Cancelled);
    storage.wait_for_abort(&handle).await;
    assert!(storage.was_aborted(&handle) && !storage.was_committed(&handle));
}
```

---

## 7. Rules & Anti-Patterns

- **DO** define independent service contracts (`#[ipc::service(name = "...", version = 1)]`) and compose them on a non-generic `Router` via `<Service>Contract::serve(...)` — never couple unrelated crates into a monolithic `AppContract`.
- **DO** use `#[ipc::dto]` (handles `camelCase`, non-null `Option<T>`, strict decode, and validation) and run `export-ts --check` in CI.
- **DO** keep contract crates and `app-core` free of Axum, WS, and desktop-shell crates.
- **DO** use `RpcStream::from_reader(reader, ctx)` for downloads (RPC frames cap at `1 MiB`; avoid tight unbounded `emit` bursts exceeding the `4 MiB` slow-consumer disconnect budget) and explicit `writer.abort().await` on upload failure.
- **DO** bind localhost dev servers to `127.0.0.1` with default-deny `allowed_origins`, enforce atomic `(tenant_id, user_id)` ACLs, keep `is_capability_enabled` capability-only, and verify `auth_ctx.origin() == shell.app_origin()` on desktop.
- **DO NOT** open a local TCP/WebSocket server inside `app-desktop`, block Tokio on GUI-thread modal waits, or return raw `anyhow::Error` strings across the wire.
