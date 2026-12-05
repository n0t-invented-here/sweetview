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
  app-server/            # Binary for localhost & SaaS (Axum + desktop-common-ipc-ws)
  app-desktop/           # Desktop/mobile shell binary (in-process mount; zero TCP)
web/
  packages/              # Generated per-service TS contracts (@my-app/*-contract)
  apps/web/              # Frontend app (identical to the Bun-backed frontend)
```

```toml
# Contract crates & crates/app-core/Cargo.toml
[dependencies]
desktop-common-ipc = "0.1"
serde = { version = "1", features = ["derive"] }
bytes = { version = "1", features = ["serde"] }
futures = "0.3"
tokio = { version = "1", features = ["io-util", "sync", "time", "macros"] }
sha2 = "0.10"
hex = "0.4"
tracing = "0.1"

# crates/app-server/Cargo.toml ONLY
[dependencies]
desktop-common-ipc = "0.1"
desktop-common-ipc-ws = { version = "0.1", features = ["axum"] }
desktop-common-ipc-redis = "0.1" # optional, multi-replica SaaS only
axum = "0.8"
tokio = { version = "1", features = ["full"] }
anyhow = "1"
```

---

## 2. Explicit Independent Trait-First Contracts

Contracts stay 100% visible to `rust-analyzer` and AI agents:
- `#[ipc::dto]` derives `Debug, Clone, Serialize, Deserialize, IpcType`, sets `camelCase`, enforces non-null `Option<T>` (absent vs. `Nullable<T>`), rejects unknown request fields, and runs `#[ipc(...)]` validation before handlers enter.
- `#[ipc::service(name = "...", version = 1, ...)]` desugars `async fn` to `+ Send` futures, generates `<Service>Client` (typed client handle, `::serve(impl_) -> BoxedService` adapter, and TS export descriptor, e.g. `TodosClient`) and `<Service>SubscribeTopic` (when `signals = [...]` is set), and **never** strips trait methods or invents hidden `supports_*` methods.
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
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ListChangeEvent {
    Added   { #[ipc(min = 1)] rev: Int53, item: TodoItem },
    Toggled { #[ipc(min = 1)] rev: Int53, item: TodoItem },
    Removed { #[ipc(min = 1)] rev: Int53, item: TodoItem },
}

#[ipc::error_enum]
pub enum TodosError {
    ListLimitReached { #[ipc(min = 1)] max: Int53 },
}

#[ipc::signal(service = "todos", name = "listAdded")]
pub struct ListAddedSignal { pub topic: EmptyTopic, pub payload: ListAddedEvent }

#[ipc::signal(service = "todos", name = "listChanged")]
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
use desktop_common_ipc::prelude::*;

#[ipc::newtype] pub struct ResourceHandle(pub String);
#[ipc::dto] pub struct PickFileReq { pub accept: Option<Vec<String>>, #[ipc(default = false)] pub multiple: bool }
#[ipc::dto] pub struct PickFileRes { pub cancelled: bool, pub handles: Vec<ResourceHandle> }
#[ipc::dto] pub struct CreateUploadHandleReq { #[ipc(min_chars = 1)] pub filename: String, pub content_type: Option<String> }
#[ipc::dto] pub struct CreateUploadHandleRes { pub handle: ResourceHandle }
#[ipc::dto] pub struct ReadTextReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct ReadTextRes { pub text: String }
#[ipc::dto] pub struct GetResourceUrlReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct GetResourceUrlRes { pub url: String, #[ipc(min = 0)] pub expires_at: Option<Int53> }
#[ipc::dto] pub struct ReadStreamReq { pub handle: ResourceHandle }
#[ipc::dto] pub struct WriteStreamReq { pub handle: ResourceHandle, pub content_type: Option<String> }
#[ipc::dto] pub struct WriteStreamRes { #[ipc(min = 0)] pub bytes_written: Int53, pub sha256: String }

#[ipc::service(name = "files", version = 1)]
pub trait FilesService: Send + Sync + 'static {
    /// Advertised in capabilities AND enforced at dispatch (`CAPABILITY_UNAVAILABLE`).
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool;

    #[ipc::optional]
    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        let _ = (req, ctx);
        Err(RpcError::capability_unavailable("files.pickFile"))
    }
    async fn create_upload_handle(&self, req: CreateUploadHandleReq, ctx: &Ctx) -> RpcResult<CreateUploadHandleRes>;
    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes>;
    async fn get_resource_url(&self, req: GetResourceUrlReq, ctx: &Ctx) -> RpcResult<GetResourceUrlRes>;

    #[ipc::stream(direction = "server_to_client")]
    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>>;

    #[ipc::stream(direction = "client_to_server")]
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

Export each service contract (`export const todosService = ...`) per crate or from one workspace exporter binary and verify zero drift in CI — no monolithic `AppContract` required:

```rust
// crates/todos-contract/src/bin/export-ts.rs (or a workspace CLI exporting multiple services)
fn main() -> Result<(), Box<dyn std::error::Error>> {
    desktop_common_ipc::cli::Exporter::new()
        .service::<todos_contract::TodosClient>()
        .run()
}
```

```bash
cargo run -p todos-contract --bin export-ts -- --ts web/packages/todos-contract/src/generated.ts
cargo run -p todos-contract --bin export-ts -- --check web/packages/todos-contract/src/generated.ts
```

*(Framework-owned `desktop_common_ipc::host::HostService` ships with the crate and maps directly to `hostService` from `@mrowr/desktop-common-ipc`.)*

---

## 3. Implementing Pure Rust Services (`crates/app-core`)

```rust
// crates/app-core/src/todos.rs
use std::sync::Arc;
use desktop_common_ipc::prelude::*;
use todos_contract::*;

pub struct TodosImpl { repo: Arc<dyn TodoRepo> }

impl TodosService for TodosImpl {
    async fn authorize_subscribe(&self, topic: TodosSubscribeTopic, ctx: &Ctx) -> RpcResult<bool> {
        let (Some(tenant), Some(user)) = (ctx.auth().tenant_id.as_deref(), ctx.auth().user_id.as_deref()) else {
            return Ok(false);
        };
        match topic {
            TodosSubscribeTopic::ListAdded(_) => Ok(true),
            TodosSubscribeTopic::ListChanged(ListTopic { list_id }) => self.repo.can_access_list(tenant, user, &list_id).await,
        }
    }

    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>> {
        self.repo.list_lists(ctx.auth().require_tenant()?, ctx.auth().require_user()?, ctx.cancel_token()).await
    }

    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        let (tenant, user) = (ctx.auth().require_tenant()?, ctx.auth().require_user()?);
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
        self.repo.rename_list_atomic(ctx.auth().require_tenant()?, ctx.auth().require_user()?, &req.list_id, &req.name).await
    }

    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes> {
        self.repo.list_items_with_rev(ctx.auth().require_tenant()?, ctx.auth().require_user()?, &req.list_id, ctx.cancel_token()).await
    }

    async fn add_item(&self, req: AddItemReq, ctx: &Ctx) -> RpcResult<TodoItem> {
        let (tenant, user) = (ctx.auth().require_tenant()?, ctx.auth().require_user()?);
        let (item, rev) = self.repo.add_item_atomic(tenant, user, &req.list_id, &req.text).await?;
        let topic = ListTopic { list_id: req.list_id };
        // Scoped to ctx.auth().tenant_id and delivered ONLY to subscribers authorized by `authorize_subscribe`
        if let Err(err) = ctx.emit::<ListChangedSignal>(&topic, &ListChangeEvent::Added { rev, item: item.clone() }).await {
            tracing::warn!(?err, "Signal publish failed");
        }
        Ok(item)
    }

    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>> {
        self.repo.search(ctx.auth().require_tenant()?, ctx.auth().require_user()?, &req.query, req.limit, ctx.cancel_token()).await
    }
}
```

### Zero-Copy `BytesMut` Download & Cooperative Async Upload Abort
```rust
// crates/app-core/src/files.rs
use bytes::{Bytes, BytesMut};
use desktop_common_ipc::prelude::*;
use files_contract::*;
use futures::StreamExt;
use sha2::{Digest, Sha256};
use tokio::io::AsyncReadExt;

impl FilesService for FilesImpl {
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool {
        match op {
            "pickFile" => self.picker.is_some() && session.endpoint.frame_id == "main",
            _ => session.auth.user_id.is_some(),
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
        let mut reader = self.storage.open_read(ctx.auth(), &req.handle).await?;
        let cancel = ctx.cancel_token().clone();

        Ok(rpc_stream! {
            let mut buf = BytesMut::with_capacity(64 * 1024);
            loop {
                if buf.capacity() < 64 * 1024 { buf.reserve(64 * 1024); }
                let next = tokio::select! {
                    _ = cancel.cancelled() => Err(RpcError::cancelled()),
                    res = reader.read_buf(&mut buf) => match res {
                        Ok(0) => break,
                        Ok(_) => Ok(buf.split().freeze()),
                        Err(e) => Err(RpcError::from_internal(e)),
                    },
                };
                let is_err = next.is_err();
                yield next;
                if is_err { break; }
            }
        })
    }

    async fn write_stream(&self, req: WriteStreamReq, mut chunks: IncomingStream<Bytes>, ctx: &Ctx) -> RpcResult<WriteStreamRes> {
        let mut writer = self.storage.open_staged_write(ctx.auth(), &req.handle, req.content_type).await?;
        let mut hasher = Sha256::new();
        let mut bytes_written = 0u64;

        let res: RpcResult<WriteStreamRes> = async {
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk?;
                // Staged writer returns `RpcResult` so cancellation propagates as `CANCELLED` (never masked as `INTERNAL`)
                writer.write_chunk(&chunk, ctx.cancel_token()).await?;
                hasher.update(&chunk);
                bytes_written += chunk.len() as u64;
            }
            let bytes_written = Int53::try_from(bytes_written).map_err(|_| RpcError::payload_too_large("Too large"))?;
            // Publication becomes final only inside `writer.commit(cancel_token)` after clean EOF
            writer.commit(ctx.cancel_token()).await?;
            Ok(WriteStreamRes { bytes_written, sha256: hex::encode(hasher.finalize()) })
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

Because `Router` is non-generic, reverse-call helpers like `can_close_window` and `on_menu_save` work with **any** app or reusable crate without knowing about other mounted services. `Target::window` targets all live top-level views (excluding untrusted iframes) and surfaces crashed/unresponsive tabs as fail-closed errors — `ErrorCode::NoHandler` applies only to a reachable view with no close guard:

```rust
use std::time::Duration;
use desktop_common_ipc::host::{BeforeCloseCall, SaveRequestedCall};
use desktop_common_ipc::prelude::*;

pub async fn can_close_window(router: &Router, user_id: &str, window_id: &str) -> (bool, Vec<String>) {
    let outcomes = router
        .call_clients::<BeforeCloseCall>(Target::window(user_id, window_id), &(), CallOpts::timeout(Duration::from_secs(3)))
        .await;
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
```

Compose any set of services, host adapters, or plugin `BoxedService`s via `Router::builder().register(...)` — `<Service>Client::serve(impl_)` returns a `BoxedService` cleanly without orphan-rule conflicts (duplicate service names fail immediately at `build()`):

```rust
// crates/app-core/src/lib.rs
use auth_contract::AuthClient;
use desktop_common_ipc::prelude::*;
use files_contract::FilesClient;
use todos_contract::TodosClient;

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

pub fn build_app_router(deps: AppDeps) -> Router {
    let mut b = Router::builder()
        .authenticator(deps.authenticator)
        .register(AuthClient::serve(AuthImpl::new(deps.auth_driver)))
        .register(TodosClient::serve(TodosImpl::new(deps.todo_repo)))
        .register(FilesClient::serve(FilesImpl::new(deps.storage, deps.file_picker)))
        .lifecycle(deps.lifecycle_hooks)
        .on_internal_error(sanitize_and_log_internal_error)
        .service_middleware(RequireAuthMiddleware);

    if let Some(host_svc) = deps.host_service { b = b.register(host_svc); } // Option<BoxedService>
    for plugin in deps.plugins { b = b.register(plugin); }
    if let Some(broker) = deps.broker { b = b.broker(broker); }
    b.build()
}
```

---

## 5. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Dev (`crates/app-server/src/dev.rs` — Axum on `127.0.0.1`)
```rust
use app_core::AppDeps;
use axum::Router as AxumRouter;
use desktop_common_ipc::{Authenticator, Principal};
use desktop_common_ipc_ws::axum::ws_route;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(AppDeps {
        // Principal::local("dev") sets both user_id = "dev" and tenant_id = "local"
        authenticator: Authenticator::from_fn(|_| async { Ok(Some(Principal::local("dev"))) }),
        auth_driver: DevAuthDriver::new(),
        todo_repo: SqliteTodoRepo::open("./dev.db")?,
        storage: LocalFsStorage::new("./dev-workspace", "http://127.0.0.1:3001"), // isolated local media origin
        file_picker: None,
        host_service: None,
        plugins: vec![],
        broker: None,
        lifecycle_hooks: DevLifecycleHooks::new(),
    });
    let app = AxumRouter::new().route("/_ipc", ws_route(ipc_router).allowed_origins(["http://localhost:5173"]));
    axum::serve(tokio::net::TcpListener::bind("127.0.0.1:3000").await?, app).await?;
    Ok(())
}
```

### Stage 2: Hosted SaaS (`crates/app-server/src/prod.rs`)
```rust
use app_core::AppDeps;
use axum::Router as AxumRouter;
use desktop_common_ipc::{AuthContext, Authenticator, Principal, RpcResult, SessionFilter, SubscriptionFilter};
use desktop_common_ipc_redis::RedisBroker;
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
    let ipc_router = app_core::build_app_router(AppDeps {
        authenticator: Authenticator::from_fn(verify_session),
        auth_driver: ProdAuthDriver::from_env()?,
        todo_repo: PostgresTodoRepo::connect(&env_var("DATABASE_URL")?).await?,
        storage: S3Storage::from_env("https://media.example.com").await?,
        file_picker: None,
        host_service: None,
        plugins: vec![],
        broker: Some(RedisBroker::connect(&env_var("REDIS_URL")?).await?),
        lifecycle_hooks: SaasLifecycleHooks::new(),
    });

    let router_rev = ipc_router.clone();
    spawn_revocation_listener(move |user_id, reason| {
        let r = router_rev.clone();
        async move { let _ = r.revoke_sessions(SessionFilter::user(&user_id), &reason).await; }
    });
    let router_acl = ipc_router.clone();
    spawn_list_acl_revocation_listener(move |tenant_id, user_id, list_id| {
        let r = router_acl.clone();
        async move {
            let _ = r.revoke_subscriptions(SubscriptionFilter::topic::<ListChangedSignal>(&tenant_id, &user_id, &ListTopic { list_id })).await;
        }
    });

    // For hybrid desktop+cloud apps, also include the packaged desktop origin alongside token auth
    let mut origins = vec!["https://app.example.com".to_owned()];
    if let Ok(desktop_origin) = std::env::var("DESKTOP_ORIGIN") { origins.push(desktop_origin); }

    let app = AxumRouter::new()
        .route("/_ipc", ws_route(ipc_router).allowed_origins(origins))
        .fallback_service(serve_static_frontend());
    axum::serve(tokio::net::TcpListener::bind("0.0.0.0:8080").await?, app).await?;
    Ok(())
}
```

### Stage 3: Embedded Desktop & Mobile Shell (`crates/app-desktop/src/main.rs` — Zero TCP)
```rust
use app_core::{can_close_window, on_menu_save, AppDeps};
use desktop_common_ipc::{Authenticator, Principal, Target};
use some_shell_runtime::DesktopShell;

fn main() -> anyhow::Result<()> {
    let shell = DesktopShell::builder().app_id("com.example.myapp").url_scheme("my-app").build()?;
    let expected_origin = shell.app_origin().to_owned();

    let ipc_router = app_core::build_app_router(AppDeps {
        // Runs on top-level views (attached iframes inherit attenuated grants from their parent session)
        authenticator: Authenticator::from_fn(move |auth_ctx| {
            let expected = expected_origin.clone();
            async move { Ok((auth_ctx.origin() == expected).then(|| Principal::local("local"))) }
        }),
        auth_driver: LocalAuthDriver::new(),
        todo_repo: SqliteTodoRepo::open(shell.paths().app_data("app.db"))?,
        storage: LocalFsStorage::new(shell.paths().documents(), shell.media_origin()),
        file_picker: Some(shell.native_file_picker()),
        host_service: Some(shell.create_boxed_host_service()),
        plugins: vec![],
        broker: None,
        lifecycle_hooks: DesktopLifecycleHooks::new(shell.handle()),
    });

    shell.mount_ipc(ipc_router.clone()); // native in-process binding into main frame of shell.app_origin() (zero TCP)

    // Wire native window close & menu Save directly to fail-closed reverse calls
    let r_close = ipc_router.clone();
    shell.on_close_requested(move |win_id| {
        let r = r_close.clone();
        async move { can_close_window(&r, "local", &win_id).await }
    });
    let r_save = ipc_router.clone();
    shell.on_menu_save(move || {
        let r = r_save.clone();
        async move { let _ = on_menu_save(&r, "local").await; }
    });

    let (sh, r) = (shell.handle(), ipc_router.clone());
    shell.on_deep_link(move |raw| {
        r.enqueue_deep_link(Target::view("local", &sh.resolve_or_create_primary_view()), sh.normalize_deep_link(&raw));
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
        async move { files.write_stream(WriteStreamReq { handle, content_type: None }, rx, &cancel).await }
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

- **DO** define independent service contracts (`#[ipc::service(name = "...", version = 1)]`) and compose them on a non-generic `Router` — never couple unrelated crates into a monolithic `AppContract`.
- **DO** use `#[ipc::dto]` (handles `camelCase`, non-null `Option<T>`, strict decode, and validation) and run `export-ts --check` in CI.
- **DO** keep contract crates and `app-core` free of Axum, WS, and desktop-shell crates.
- **DO** use `BytesMut` + `read_buf` + `split().freeze()` for downloads and explicit `writer.abort().await` on upload failure.
- **DO** bind localhost dev servers to `127.0.0.1` with default-deny `allowed_origins`, enforce atomic `(tenant_id, user_id)` ACLs, and verify `auth_ctx.origin() == shell.app_origin()` on desktop.
- **DO NOT** open a local TCP/WebSocket server inside `app-desktop`, block Tokio on GUI-thread modal waits, or return raw `anyhow::Error` strings across the wire.
