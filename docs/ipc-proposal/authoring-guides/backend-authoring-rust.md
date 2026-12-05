# Backend Authoring Guide — Rust (`desktop-common-ipc`)

This guide covers authoring a Rust backend against `desktop-common-ipc` so the **exact same trait contracts and pure Rust services** deploy across:

1. **Localhost development** (Axum + `desktop-common-ipc-ws` with default-deny origin checks)
2. **Hosted SaaS** (multi-tenant, multi-replica Axum over `wss://` + `ClusterBroker`)
3. **Embedded desktop AND mobile shells** (mounted directly in-process via the shell — **zero TCP**)
4. **In-memory tests** (`cargo test` — real router + real client over CBOR frames, zero sockets)

While emitting the **exact same `@my-app/contract` TypeScript package** consumed by the [Frontend Authoring Guide](./frontend-authoring.md).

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
  packages/contract/     # Generated @my-app/contract (TS types + portable Contract IR)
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
desktop-common-ipc-ws = { version = "0.1", features = ["axum"] }
desktop-common-ipc-redis = "0.1"
axum = "0.8"
tokio = { version = "1", features = ["full"] }
anyhow = "1"
```

> **Never depend on `desktop-common-ipc-webview`** inside `app-contract` or `app-core`. Only `app-desktop` links the shell runtime.

---

## 2. Explicit Trait-First Contracts (`crates/app-contract`)

Contracts are designed to be **100% transparent to `rust-analyzer` and AI agents**:
- `#[ipc::dto]` derives `Debug, Clone, Serialize, Deserialize, IpcType`, sets `camelCase`, sets `skip_serializing_if = "Option::is_none"` (matching protocol optional-as-absent), rejects unknown fields on decode, and compiles declarative `#[ipc(...)]` validation constraints into **both** Rust server validation and the portable Contract IR.
- Every trait method in `#[ipc::service]` is genuinely implemented (no invisibly stripped signal methods and no magic generated `supports_*` methods!).
- Signals and reverse client calls are normal visible Rust structs annotated with `#[ipc::signal]` / `#[ipc::client_call]`.

```rust
// crates/app-contract/src/todos.rs
use desktop_common_ipc::prelude::*;

#[ipc::dto]
pub struct TodoList {
    pub id: String,
    pub name: String,
    pub item_count: u32, // mapped to int53 (0..=u32::MAX) in Contract IR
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
    pub idempotency_key: Option<String>,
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
    pub rev: Int53,
    pub items: Vec<TodoItem>,
}

#[ipc::dto]
pub struct SearchReq {
    pub query: String,
    #[ipc(range = 1..=200, default = 50)]
    pub limit: u32, // rejects 0 or >200 with INVALID_INPUT before handler runs!
}

#[ipc::dto]
pub struct ListTopic {
    pub list_id: String,
}

#[ipc::dto]
pub struct ListAddedEvent {
    pub rev: Int53,
    pub list: TodoList,
}

#[ipc::dto]
pub struct ItemEvent {
    pub rev: Int53,
    pub item: TodoItem,
}

#[ipc::error_enum]
pub enum TodosError {
    ListLimitReached { max: u32 },
}

// Explicit, rust-analyzer-visible signal descriptors (never stripped from traits)
#[ipc::signal(service = "todos", name = "listAdded", slow_consumer = "disconnect_slow")]
pub struct ListAddedSignal {
    pub topic: EmptyTopic,
    pub payload: ListAddedEvent,
}

#[ipc::signal(service = "todos", name = "itemAdded", slow_consumer = "disconnect_slow")]
pub struct ItemAddedSignal {
    pub topic: ListTopic,
    pub payload: ItemEvent,
}

#[ipc::signal(service = "todos", name = "itemToggled", slow_consumer = "coalesce")]
pub struct ItemToggledSignal {
    pub topic: ListTopic,
    pub payload: ItemEvent,
}

#[ipc::service(
    name = "todos",
    error = TodosError,
    signals = [ListAddedSignal, ItemAddedSignal, ItemToggledSignal],
)]
pub trait TodosService: Send + Sync + 'static {
    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>>;

    #[ipc::call(idempotent = true)]
    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList>;

    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList>;
    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes>;
    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>>;

    // Parameterized signal authorization hook
    async fn authorize_subscribe(&self, signal: &str, topic: &TopicValue, ctx: &Ctx) -> RpcResult<bool>;
}
```

### Handle-Based Files, Streams & Host Reverse Calls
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
pub struct ReadTextReq { pub handle: ResourceHandle }
#[ipc::dto]
pub struct ReadTextRes { pub text: String }

#[ipc::dto]
pub struct GetResourceUrlReq { pub handle: ResourceHandle }
#[ipc::dto]
pub struct GetResourceUrlRes { pub url: String, pub expires_at: Option<Int53> }

#[ipc::dto]
pub struct ReadStreamReq { pub handle: ResourceHandle }

#[ipc::dto]
pub struct WriteStreamReq {
    pub handle: ResourceHandle,
    pub content_type: Option<String>,
}

#[ipc::dto]
pub struct WriteStreamRes {
    pub bytes_written: Int53, // exact JS safe-int range up to 8 PB (use Int64/bigint if >2^53)
    pub sha256: String,
}

#[ipc::service(name = "files")]
pub trait FilesService: Send + Sync + 'static {
    /// Uniform per-session capability filter (evaluated on Welcome & SessionUpdate).
    fn is_capability_enabled(&self, op: &str, session: &SessionInfo) -> bool {
        let _ = (op, session);
        true
    }

    #[ipc::optional]
    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        let _ = (req, ctx);
        Err(RpcError::capability_unavailable("files.pickFile"))
    }

    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes>;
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

// crates/app-contract/src/host.rs
#[ipc::dto]
pub struct OpenViewReq {
    pub route: String,
    pub target: ViewTargetKind, // Tab | Window | Dialog
    pub params: Option<JsonMap>,
}
#[ipc::dto]
pub struct OpenViewRes { pub view_id: String }
#[ipc::dto]
pub struct CloseViewReq { pub view_id: Option<String>, pub result: Option<JsonValue> }
#[ipc::dto]
pub struct SaveRequestedRes { pub handled: bool }
#[ipc::dto]
pub struct BeforeCloseRes { pub allow: bool, pub reason: Option<String> }
#[ipc::dto]
pub struct BackRequestedRes { pub handled: bool }

#[ipc::dto]
pub struct ViewTopic { pub view_id: String }
#[ipc::dto]
pub struct ViewClosedEvent { pub view_id: String, pub result: Option<JsonValue> }
#[ipc::dto]
pub struct FilesDroppedEvent { pub handles: Vec<ResourceHandle>, pub x: f64, pub y: f64 }

#[ipc::signal(service = "host", name = "viewClosed", slow_consumer = "disconnect_slow")]
pub struct ViewClosedSignal { pub topic: ViewTopic, pub payload: ViewClosedEvent }

#[ipc::signal(service = "host", name = "filesDropped", slow_consumer = "drop_oldest")]
pub struct FilesDroppedSignal { pub topic: EmptyTopic, pub payload: FilesDroppedEvent }

#[ipc::client_call(service = "host", name = "saveRequested", mode = "stack")]
pub struct SaveRequestedCall { pub input: (), pub output: SaveRequestedRes }

#[ipc::client_call(service = "host", name = "beforeClose", mode = "all")]
pub struct BeforeCloseCall { pub input: (), pub output: BeforeCloseRes }

#[ipc::client_call(service = "host", name = "backRequested", mode = "stack")]
pub struct BackRequestedCall { pub input: (), pub output: BackRequestedRes }

#[ipc::service(
    name = "host",
    signals = [ViewClosedSignal, FilesDroppedSignal],
    client_calls = [SaveRequestedCall, BeforeCloseCall, BackRequestedCall],
)]
pub trait HostService: Send + Sync + 'static {
    #[ipc::optional]
    async fn open_view(&self, req: OpenViewReq, ctx: &Ctx) -> RpcResult<OpenViewRes> {
        let _ = (req, ctx);
        Err(RpcError::capability_unavailable("host.openView"))
    }

    #[ipc::optional]
    async fn close_view(&self, req: CloseViewReq, ctx: &Ctx) -> RpcResult<()> {
        let _ = (req, ctx);
        Err(RpcError::capability_unavailable("host.closeView"))
    }

    async fn authorize_subscribe(&self, _signal: &str, _topic: &TopicValue, ctx: &Ctx) -> RpcResult<bool> {
        Ok(ctx.auth().user_id.is_some())
    }
}
```

*(Full-duplex streams declare `#[ipc::stream(direction = "duplex")]` taking `IncomingStream<ClientChunk>` and returning `RpcStream<ServerChunk>`.)*

### Combining Services & Exporting `@my-app/contract` + Portable IR
```rust
// crates/app-contract/src/lib.rs
desktop_common_ipc::define_contract! {
    pub struct AppContract {
        version: "1.0",
        services: {
            todos: TodosService,
            files: FilesService,
            host: HostService,
        }
    }
}
```

Generate the TypeScript package + `contract.ir.json` in one command (verified in CI):

```bash
cargo run -p app-contract --bin export-ts -- \
  --ts web/packages/contract/src/generated.ts \
  --ir web/packages/contract/contract.ir.json

# CI drift check (exits non-zero if out of sync)
cargo run -p app-contract --bin export-ts -- --check web/packages/contract/src/generated.ts
```

---

## 3. Implementing Pure Rust Services (`crates/app-core`)

Validation declared on `#[ipc::dto]` runs **before** handlers are invoked (100% parity with Bun):

```rust
// crates/app-core/src/todos.rs
use std::sync::Arc;
use app_contract::todos::*;
use desktop_common_ipc::prelude::*;

pub struct TodosImpl {
    repo: Arc<dyn TodoRepo>,
}

impl TodosService for TodosImpl {
    async fn authorize_subscribe(&self, signal: &str, topic: &TopicValue, ctx: &Ctx) -> RpcResult<bool> {
        let Some(tenant_id) = ctx.auth().tenant_id.as_deref() else { return Ok(false); };
        let Some(user_id) = ctx.auth().user_id.as_deref() else { return Ok(false); };
        match signal {
            "listAdded" => Ok(true),
            "itemAdded" | "itemToggled" => {
                let topic: ListTopic = topic.decode()?;
                self.repo.can_access_list(tenant_id, user_id, &topic.list_id).await
            }
            _ => Ok(false),
        }
    }

    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>> {
        self.repo.list_lists(ctx.auth().require_tenant()?, ctx.cancel_token()).await
    }

    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        // Atomic transaction: limit check + idempotency_key deduplication with zero TOCTOU race
        let outcome = self.repo.create_list_atomic(
            ctx.auth().require_tenant()?,
            &req.name,
            100,
            req.idempotency_key.as_deref(),
        ).await?;

        let CreateOutcome::Ok { list, rev, created } = outcome else {
            return Err(RpcError::domain(
                TodosError::ListLimitReached { max: 100 },
                "Maximum of 100 lists per workspace.",
            ));
        };

        // Emit ONLY after DB commit; returns Result so broker failures aren't silently ignored
        if created {
            ctx.emit::<ListAddedSignal>(&EmptyTopic, &ListAddedEvent { rev, list: list.clone() }).await?;
        }
        Ok(list)
    }

    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        self.repo.rename_list_atomic(ctx.auth().require_tenant()?, &req.list_id, &req.name).await
    }

    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<ListItemsRes> {
        self.repo.list_items_with_rev(ctx.auth().require_tenant()?, &req.list_id, ctx.cancel_token()).await
    }

    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>> {
        // `req.limit` is already validated to 1..=200 (default 50) before entering handler
        self.repo.search(ctx.auth().require_tenant()?, &req.query, req.limit, ctx.cancel_token()).await
    }
}
```

### Zero-Copy `BytesMut` Download & Safe Staged Upload
```rust
// crates/app-core/src/files.rs
use bytes::{Bytes, BytesMut};
use desktop_common_ipc::prelude::*;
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
        let Some(picker) = &self.picker else {
            return Err(RpcError::capability_unavailable("files.pickFile"));
        };
        picker.pick_file(req, ctx).await
    }

    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes> {
        let text = self.storage.read_text(ctx.auth(), &req.handle, ctx.cancel_token()).await?;
        Ok(ReadTextRes { text })
    }

    async fn get_resource_url(&self, req: GetResourceUrlReq, ctx: &Ctx) -> RpcResult<GetResourceUrlRes> {
        self.storage.issue_resource_url(ctx.auth(), &req.handle).await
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
                        // Explicit cancelled terminal frame — never masquerades as clean EOF!
                        yield Err(RpcError::cancelled());
                        break;
                    }
                    res = reader.read_buf(&mut buf) => match res {
                        Ok(0) => break, // clean StreamEnd { ok: true }
                        Ok(_) => yield Ok(buf.split().freeze()),
                        Err(e) => {
                            // Mapped through router on_internal_error sanitizer (never leaks raw paths)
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
        // RAII StagingGuard automatically aborts the staged upload on Drop unless `commit()` succeeds!
        let mut writer = self.storage.open_staged_write(ctx.auth(), &req.handle, req.content_type).await?;
        let mut hasher = Sha256::new();
        let mut bytes_written = 0u64;

        // `chunks.next()` returns `None` ONLY on explicit `StreamEnd { ok: true }`.
        // Disconnect, cancel, or frame error returns `Some(Err(...))`, triggering RAII abort on `?`.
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
        writer.commit().await.map_err(RpcError::from_internal)?;

        Ok(WriteStreamRes {
            bytes_written,
            sha256: hex::encode(hasher.finalize()),
        })
    }
}
```

---

## 4. `Ctx`, Principal-Scoped Targeting & Fail-Closed Reverse Calls

Every handler receives `&Ctx` with full parity to Bun:
- `ctx.endpoint()` (`EndpointId` + `is_active()`)
- `ctx.auth()` (`Principal { user_id: Option<String>, tenant_id: Option<String>, roles: Vec<String> }`)
- `ctx.cancel_token()` (triggered on `Cancel` frame or disconnect, carrying `CancelReason`)
- `ctx.emit::<S>(&topic, &payload).await` (scoped to `ctx.auth().tenant_id` and authorized via `authorize_subscribe`) & `ctx.emit_to::<S>(target, &topic, &payload).await`
- `ctx.call_client::<C>(single_target, &input, opts).await` & `ctx.call_clients::<C>(multi_target, &input, opts).await`

### Fail-Closed Window Close & Active-View Save
All view-level `Target` constructors require a `user_id` (`"local"` on desktop, `session.user_id` on SaaS):

```rust
use std::time::Duration;
use app_contract::host::{BeforeCloseCall, SaveRequestedCall};
use desktop_common_ipc::prelude::*;

pub async fn can_close_window(router: &Router<AppContract>, user_id: &str, window_id: &str) -> (bool, Vec<String>) {
    let outcomes = router
        .call_clients::<BeforeCloseCall>(
            Target::window(user_id, window_id),
            (),
            CallOpts::timeout(Duration::from_secs(3)),
        )
        .await;

    let mut reasons = Vec::new();
    for entry in outcomes {
        match entry.result {
            Ok(res) if !res.allow => reasons.push(res.reason.unwrap_or_else(|| "Unsaved changes".into())),
            Ok(_) => {}
            Err(e) if e.code() == ErrorCode::NotFound => {} // no guard mounted on this tab
            Err(e) => reasons.push(format!("View {} did not respond ({})", entry.endpoint.view_id, e.code())),
        }
    }
    (reasons.is_empty(), reasons)
}

pub async fn on_menu_save(router: &Router<AppContract>, user_id: &str) -> RpcResult<bool> {
    match router
        .call_client::<SaveRequestedCall>(Target::active_primary(user_id), (), CallOpts::timeout(Duration::from_secs(2)))
        .await
    {
        Ok(res) => Ok(res.handled),
        Err(e) if e.code() == ErrorCode::NotFound => Ok(false),
        Err(e) => Err(e), // never silently double-save on timeout/disconnect
    }
}
```

---

## 5. Composing the Router & Middleware (`crates/app-core/src/lib.rs`)

```rust
use app_contract::AppContract;
use desktop_common_ipc::prelude::*;

pub struct RequireAuthMiddleware;

#[ipc::middleware]
impl ServiceMiddleware for RequireAuthMiddleware {
    // Runs on application calls, streams, and subscriptions — NOT reserved lifecycle/session bridges
    async fn handle(&self, meta: &OperationMeta, ctx: &Ctx, next: Next<'_>) -> RpcResult<WireValue> {
        if ctx.auth().user_id.is_none() && meta.service != "auth" {
            return Err(RpcError::unauthenticated("Sign in required."));
        }
        next.run(ctx).await
    }
}

pub fn build_app_router(deps: AppDeps) -> Router<AppContract> {
    let mut builder = Router::<AppContract>::builder()
        .register(TodosImpl::new(deps.todo_repo))
        .register(FilesImpl::new(deps.storage, deps.file_picker))
        .lifecycle(deps.lifecycle_hooks)
        .on_internal_error(sanitize_and_log_internal_error)
        .service_middleware(RequireAuthMiddleware);

    if let Some(host_svc) = deps.host_service {
        builder = builder.register(host_svc);
    }
    if let Some(broker) = deps.cluster_broker {
        builder = builder.cluster_broker(broker); // signals + cross-replica reverse calls
    }

    builder.build()
}
```

---

## 6. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Development (`crates/app-server/src/dev.rs` — Axum WS, Default-Deny Origin)
```rust
use axum::Router as AxumRouter;
use desktop_common_ipc::Principal;
use desktop_common_ipc_ws::axum::ws_route;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(dev_deps().await?);

    let app = AxumRouter::new().route(
        "/_ipc",
        ws_route(ipc_router, |_auth_ctx| async { Ok(Principal::local("dev")) })
            .allowed_origins(["http://localhost:5173"]), // default-deny CSWSH protection
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

### Stage 2: Hosted SaaS (`crates/app-server/src/prod.rs` — Multi-Tenant, Multi-Replica)
```rust
use axum::Router as AxumRouter;
use desktop_common_ipc_redis::RedisClusterBroker;
use desktop_common_ipc_ws::axum::ws_route;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(AppDeps {
        todo_repo: PostgresTodoRepo::connect(&env_var("DATABASE_URL")?).await?,
        storage: S3Storage::from_env().await?,
        file_picker: None,
        host_service: None,
        cluster_broker: Some(RedisClusterBroker::connect(&env_var("REDIS_URL")?).await?),
        lifecycle_hooks: SaasLifecycleHooks::new(),
    });

    let app = AxumRouter::new()
        .route(
            "/_ipc",
            // Upgrade succeeds; authenticate returns Principal::anonymous(...) when logged out
            ws_route(ipc_router, verify_session_in_hello)
                .allowed_origins(["https://app.example.com"]),
        )
        .fallback_service(serve_static_frontend());

    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

### Stage 3: Embedded Desktop & Mobile Shell (`crates/app-desktop/src/main.rs` — Zero TCP)
Rust embeds natively in-process on **Windows, macOS, Linux, iOS, and Android** with zero TCP ports:

```rust
use desktop_common_ipc::{Principal, Target};
use some_shell_runtime::DesktopShell;

fn main() -> anyhow::Result<()> {
    let shell = DesktopShell::builder()
        .app_id("com.example.myapp")
        .app_origin("app://main") // standard secure origin with SPA path routing
        .url_scheme("my-app")     // my-app:// deep links + Universal/App Links
        .build()?;

    let ipc_router = app_core::build_app_router(AppDeps {
        todo_repo: SqliteTodoRepo::open(shell.paths().app_data("app.db"))?,
        storage: LocalFsStorage::new(shell.paths().documents()),
        file_picker: Some(shell.native_file_picker()),
        host_service: Some(DesktopHostService::new(shell.handle())),
        cluster_broker: None,
        lifecycle_hooks: DesktopLifecycleHooks::new(shell.handle()),
    });

    // Shell injects native binding ONLY into main frame of `app://main` (zero TCP)
    shell.mount_ipc(ipc_router.clone(), |endpoint| async move {
        if endpoint.origin != "app://main" {
            return Ok(None);
        }
        Ok(Some(Principal::local("local")))
    });

    // Cold & warm deep links -> ordered, acknowledged per-view queue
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

> **Non-blocking GUI thread guarantee:** Async handlers run on a Tokio runtime off the native GUI thread (`Send` futures). Any call opening a native modal dialog or child webview dispatches asynchronously onto the GUI thread and releases all router locks before awaiting a oneshot completion channel, preventing deadlocks while the child view runs `Hello`/`Welcome`/`ready()`.

---

## 7. Testing Rust Services (`cargo test` + Cross-Language E2E)

### Non-Vacuous In-Memory Isolation & Stream Cancellation Tests (`cargo test`)
Because `#[ipc::dto]` derives both `Serialize` and `Deserialize`, `TestClient` exercises real CBOR wire encoding end-to-end:

```rust
#[tokio::test]
async fn tenant_isolation_with_positive_control() {
    let router = app_core::build_app_router(test_deps());

    let alice1 = MemoryPair::new(Principal::tenant("alice", "org_1"));
    let alice2 = MemoryPair::new(Principal::tenant("alice", "org_1"));
    let bob = MemoryPair::new(Principal::tenant("bob", "org_2"));
    alice1.mount(&router);
    alice2.mount(&router);
    bob.mount(&router);

    let c_a1 = TestClient::<AppContract>::new(alice1.client_transport());
    let c_a2 = TestClient::<AppContract>::new(alice2.client_transport());
    let c_bob = TestClient::<AppContract>::new(bob.client_transport());

    let mut sub_a2 = c_a2.todos().subscribe_list_added(&EmptyTopic).await.unwrap();
    let mut sub_bob = c_bob.todos().subscribe_list_added(&EmptyTopic).await.unwrap();

    c_a1.todos().create_list(CreateListReq { name: "Private".into(), idempotency_key: None }).await.unwrap();
    router.flush_signals().await;

    // Positive control proves delivery happened; negative check proves tenant isolation
    assert_eq!(sub_a2.try_recv().unwrap().list.name, "Private");
    assert!(sub_bob.try_recv().is_none());
}

#[tokio::test]
async fn aborted_upload_never_commits() {
    let (router, storage) = test_router_with_storage();
    let pair = MemoryPair::new(Principal::local("dev"));
    pair.mount(&router);
    let client = TestClient::<AppContract>::new(pair.client_transport());

    let handle = storage.seed_writable_handle("local");
    let cancel = CancellationToken::new();
    cancel.cancel();

    let err = client
        .files()
        .write_stream(WriteStreamReq { handle: handle.clone(), content_type: None }, empty_stream(), &cancel)
        .await
        .unwrap_err();

    assert_eq!(err.code(), ErrorCode::Cancelled);
    assert!(!storage.was_committed(&handle));
}
```

### Cross-Language WebSocket & Desktop E2E
Start `app-server` on `127.0.0.1:0`, await `router.wait_for_ready(...)`, and run your Bun protocol tests and Playwright browser E2E suite over `@mrowr/desktop-common-ipc-ws`, then run the same specs inside `app-desktop`.

---

## 8. Other Backend Languages (Python, C++, Go)

Any language implementing the 16-frame deterministic CBOR wire protocol and consuming/emitting `contract.ir.json` ([Protocol & Contract IR Spec](./protocol-and-ir-spec.md)) is wire-compatible with `@mrowr/desktop-common-ipc`:
- **Localhost & SaaS:** Serve over WebSockets using the exact same CBOR frames and `Hello`/`Welcome` handshake.
- **Desktop embedding:** Attach via the shell's C ABI or non-TCP local pipe sidecar (Unix domain socket / Windows named pipe / stdio framing).

---

## 9. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** use `#[ipc::dto]` (never hand-write `#[serde(rename_all = "camelCase")]` per struct) and declare validation constraints via `#[ipc(...)]` so Rust and TS stay 100% aligned.
- **DO** run `export-ts --check` in CI and never hand-edit generated files in `web/packages/contract/`.
- **DO** keep `app-contract` and `app-core` free of Axum, WebSocket, and desktop-shell crates.
- **DO** use `BytesMut` + `read_buf` + `split().freeze()` for zero-copy download streams, emit `Err(RpcError::cancelled())` on cancel, and guard staged uploads with RAII abort-on-drop.
- **DO** enforce `allowed_origins` in both dev and SaaS, verify `endpoint.origin` in desktop `mount_ipc`, and route raw errors through `on_internal_error`.
- **DO NOT** open a local TCP/WebSocket server inside `app-desktop`.
- **DO NOT** run blocking I/O or synchronous GUI-thread waits inside async handlers.
- **DO NOT** return raw `anyhow::Error` or `std::io::Error` strings directly to clients.
- **DO NOT** accept raw client filesystem paths in `files.*` — always operate on server-issued `ResourceHandle`s.
