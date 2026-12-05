# Backend Authoring Guide — Rust (`desktop-common-ipc`)

This guide covers authoring a Rust backend against `desktop-common-ipc` so the **exact same trait contracts and pure Rust services** deploy across:

1. **Localhost development** (Axum + `desktop-common-ipc-ws`)
2. **Hosted SaaS** (multi-tenant Axum over `wss://` + pluggable `SignalBroker`)
3. **Embedded desktop / mobile shell** (mounted directly in-process via the shell — **zero TCP**)
4. **In-memory tests** (`cargo test` — real router + typed client, zero sockets)

While exposing the **exact same TypeScript client ergonomics** documented in the [Frontend Authoring Guide](./frontend-authoring.md).

---

## 1. Workspace Layout & Crates

```text
Cargo.toml               # Cargo workspace
crates/
  app-contract/          # Rust traits, DTO structs, error enums + TS contract exporter
  app-core/              # Pure Rust service implementations (no Axum, no desktop shell)
  app-server/            # Binary for localhost & SaaS (Axum + desktop-common-ipc-ws)
  app-desktop/           # Desktop/mobile shell binary (in-process webview mount; zero TCP)
web/
  packages/contract/     # Generated @my-app/contract (TS types + runtime descriptors)
  apps/web/              # Frontend app (identical to the Bun-backed frontend)
```

`Cargo.toml` dependencies:

```toml
# crates/app-contract/Cargo.toml & crates/app-core/Cargo.toml
[dependencies]
desktop-common-ipc = "0.1"
serde = { version = "1", features = ["derive"] }
bytes = "1"
futures = "0.3"

# crates/app-server/Cargo.toml ONLY (localhost & SaaS WebSocket host)
[dependencies]
desktop-common-ipc-ws = { version = "0.1", features = ["axum"] }
axum = "0.8"
tokio = { version = "1", features = ["full"] }
```

> **Never depend on a webview binding crate** (`desktop-common-ipc-webview`) inside `app-contract` or `app-core`. Only `app-desktop` links the desktop/mobile shell runtime.

---

## 2. Trait-First Contracts (`crates/app-contract`)

In Rust, **traits and structs are the single source of truth** — zero stringly-typed method registration, zero hand-mirrored TypeScript interfaces.

```rust
// crates/app-contract/src/todos.rs
use desktop_common_ipc::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct TodoList {
    pub id: String,
    pub name: String,
    pub item_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub list_id: String,
    pub text: String,
    pub done: bool,
}

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct CreateListReq {
    pub name: String,
}

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct RenameListReq {
    pub list_id: String,
    pub name: String,
}

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct ListItemsReq {
    pub list_id: String,
}

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct SearchReq {
    pub query: String,
    pub limit: Option<u32>,
}

#[derive(Debug, Serialize, Clone, IpcErrorCode)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum TodosError {
    ListLimitReached,
}

#[ipc::service(name = "todos", error = TodosError)]
pub trait TodosService: Send + Sync + 'static {
    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>>;
    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList>;
    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList>;
    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>>;
    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>>;

    #[ipc::signal]
    fn list_added(&self) -> Signal<TodoList>;

    #[ipc::signal]
    fn item_added(&self) -> Signal<TodoItem>;

    #[ipc::signal]
    fn item_toggled(&self) -> Signal<TodoItem>;
}
```

### Binary Streams & Reverse Calls in Rust Contracts
Use `bytes::Bytes` for raw binary fields and stream chunks (never base64):

```rust
// crates/app-contract/src/files.rs
use bytes::Bytes;
use desktop_common_ipc::prelude::*;

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct PickFileReq {
    pub accept: Option<Vec<String>>,
    pub multiple: Option<bool>,
}

#[derive(Debug, Serialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct PickFileRes {
    pub cancelled: bool,
    pub handles: Vec<String>,
}

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct ReadStreamReq {
    pub path: String,
}

#[derive(Debug, Deserialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct WriteStreamReq {
    pub path: String,
    pub content_type: Option<String>,
}

#[derive(Debug, Serialize, IpcType)]
#[serde(rename_all = "camelCase")]
pub struct WriteStreamRes {
    pub bytes_written: u64,
    pub sha256: String,
}

#[ipc::service(name = "files")]
pub trait FilesService: Send + Sync + 'static {
    #[ipc::optional] // may be unimplemented on hosts without native OS file pickers
    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        Err(RpcError::capability_unavailable("files.pickFile"))
    }

    async fn read_text(&self, req: ReadTextReq, ctx: &Ctx) -> RpcResult<ReadTextRes>;

    // Server -> Client pull-backpressured binary stream
    #[ipc::stream(direction = "server_to_client")]
    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>>;

    // Client -> Server binary upload stream
    #[ipc::stream(direction = "client_to_server")]
    async fn write_stream(
        &self,
        req: WriteStreamReq,
        chunks: IncomingStream<Bytes>,
        ctx: &Ctx,
    ) -> RpcResult<WriteStreamRes>;
}

// crates/app-contract/src/shell.rs
#[ipc::service(name = "shell")]
pub trait ShellService: Send + Sync + 'static {
    async fn open_view(&self, req: OpenViewReq, ctx: &Ctx) -> RpcResult<OpenViewRes>;

    // Host/Server -> Client reverse RPCs
    #[ipc::client_call]
    fn save_requested(&self) -> ClientCall<(), SaveRequestedRes>;

    #[ipc::client_call]
    fn before_close(&self) -> ClientCall<(), BeforeCloseRes>;
}
```

### Combining Services & Exporting `@my-app/contract` to TypeScript
Combine services into one contract and emit the complete TypeScript package (DTO types + typed service interfaces + static runtime descriptors — **zero hand-mirrored TS files**):

```rust
// crates/app-contract/src/lib.rs
desktop_common_ipc::define_contract! {
    pub struct AppContract {
        version: 1,
        services: {
            todos: TodosService,
            files: FilesService,
            shell: ShellService,
        }
    }
}
```

Export TypeScript bindings via one command (and verify zero drift in CI):

```bash
cargo run -p app-contract --bin export-ts -- --out web/packages/contract/src/generated.ts
# In CI: fails if generated output differs from committed file
cargo run -p app-contract --bin export-ts -- --check web/packages/contract/src/generated.ts
```

The generated `@my-app/contract` module exports `appContract` in the exact format consumed by `createIpc(appContract, ...)` in the [Frontend Authoring Guide](./frontend-authoring.md) — snake_case Rust method names (`create_list`, `item_added`) are automatically camelCased (`createList`, `on.itemAdded`) in TS.

---

## 3. Implementing Pure Rust Services (`crates/app-core`)

Implement the generated traits directly on plain Rust structs — compiler-checked signatures, zero transport imports:

```rust
// crates/app-core/src/todos.rs
use std::sync::Arc;
use app_contract::todos::*;
use desktop_common_ipc::prelude::*;

pub struct TodosImpl {
    repo: Arc<dyn TodoRepo>,
}

impl TodosService for TodosImpl {
    async fn list_lists(&self, ctx: &Ctx) -> RpcResult<Vec<TodoList>> {
        self.repo.list_lists(&ctx.auth().tenant_id, ctx.cancel_token()).await
    }

    async fn create_list(&self, req: CreateListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        let name = req.name.trim();
        if name.is_empty() || name.len() > 120 {
            return Err(RpcError::invalid_input("List name must be 1..=120 chars"));
        }

        if self.repo.count_lists(&ctx.auth().tenant_id).await? >= 100 {
            return Err(RpcError::domain(TodosError::ListLimitReached, "Maximum of 100 lists."));
        }

        let list = self.repo.create_list(&ctx.auth().tenant_id, name).await?;
        // Typed signal emit — compiler verifies `list` is `TodoList`
        // Automatically scoped to ctx.auth().scope (all local windows on desktop; tenant-only in SaaS)
        ctx.emit(TodosServiceSignals::LIST_ADDED, &list);
        Ok(list)
    }

    async fn rename_list(&self, req: RenameListReq, ctx: &Ctx) -> RpcResult<TodoList> {
        if self.repo.name_exists(&ctx.auth().tenant_id, &req.name).await? {
            return Err(RpcError::conflict("A list with that name already exists."));
        }
        self.repo.rename_list(&ctx.auth().tenant_id, &req.list_id, &req.name).await
    }

    async fn list_items(&self, req: ListItemsReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>> {
        self.repo.list_items(&ctx.auth().tenant_id, &req.list_id, ctx.cancel_token()).await
    }

    async fn search(&self, req: SearchReq, ctx: &Ctx) -> RpcResult<Vec<TodoItem>> {
        let limit = req.limit.unwrap_or(50).min(200);
        self.repo.search(&ctx.auth().tenant_id, &req.query, limit, ctx.cancel_token()).await
    }
}
```

### Implementing Binary Streams (Zero-Copy `Bytes`, Pull Backpressure & Cancellation)
```rust
// crates/app-core/src/files.rs
use bytes::Bytes;
use desktop_common_ipc::prelude::*;
use futures::StreamExt;
use tokio::io::AsyncReadExt;

impl FilesService for FilesImpl {
    // Only advertised in Welcome capabilities when `self.picker.is_some()`
    fn supports_pick_file(&self) -> bool {
        self.picker.is_some()
    }

    async fn pick_file(&self, req: PickFileReq, ctx: &Ctx) -> RpcResult<PickFileRes> {
        let Some(picker) = &self.picker else {
            return Err(RpcError::capability_unavailable("files.pickFile"));
        };
        picker.pick_file(req, ctx).await
    }

    async fn read_stream(&self, req: ReadStreamReq, ctx: &Ctx) -> RpcResult<RpcStream<Bytes>> {
        let mut reader = self.storage.open_read(&ctx.auth().tenant_id, &req.path).await?;
        let cancel = ctx.cancel_token().clone();

        // `rpc_stream!` polls lazily on client Credit frames — zero unbounded buffering.
        // Dropping the stream or triggering `cancel` closes `reader` immediately via RAII.
        Ok(rpc_stream! {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    res = reader.read(&mut buf) => match res {
                        Ok(0) => break,
                        Ok(n) => yield Ok(Bytes::copy_from_slice(&buf[..n])),
                        Err(e) => { yield Err(RpcError::internal(e.to_string())); break; }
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
        let mut writer = self.storage.open_write(&ctx.auth().tenant_id, &req.path, req.content_type).await?;
        let mut hasher = sha2::Sha256::new();
        let mut bytes_written = 0u64;

        while let Some(item) = chunks.next().await {
            if ctx.cancel_token().is_cancelled() {
                writer.abort().await;
                return Err(RpcError::cancelled());
            }
            let chunk = item?;
            writer.write_all(&chunk).await?;
            hasher.update(&chunk);
            bytes_written += chunk.len() as u64;
        }

        writer.commit().await?;
        Ok(WriteStreamRes {
            bytes_written,
            sha256: hex::encode(hasher.finalize()),
        })
    }
}
```

---

## 4. `Ctx`, Targeted Routing & Reverse Calls

Every handler receives `&Ctx` with the exact same semantics as the Bun guide:
- `ctx.endpoint()` → `EndpointId { client_id, window_id, tab_id, frame_id, parent_client_id, origin }` + `is_active()`
- `ctx.auth()` → `Principal { user_id, tenant_id, scope, roles }`
- `ctx.cancel_token()` → `CancellationToken` triggered on `Cancel` frame or transport disconnect
- `ctx.emit(signal, &payload)` → principal-scoped broadcast
- `ctx.emit_to(target, signal, &payload)` → `Target::caller()`, `Target::active()`, `Target::window(id)`, `Target::tab(w, t)`, `Target::frame(client_id)`, `Target::principal(scope)`

### Host / Server → Client Reverse Calls
```rust
// Menu bar "File -> Save": query ONLY the currently focused view
let handled = router
    .call_client(Target::active(), ShellClientCalls::SAVE_REQUESTED, ())
    .await
    .map(|r| r.handled)
    .unwrap_or(false);

// Guard closing a specific native tab
let allow = router
    .call_client(Target::tab(&win_id, &tab_id), ShellClientCalls::BEFORE_CLOSE, ())
    .await
    .map(|r| r.allow)
    .unwrap_or(true);
```

---

## 5. Building the Router (`crates/app-core/src/lib.rs`)

```rust
use app_contract::AppContract;
use desktop_common_ipc::prelude::*;

pub fn build_app_router(deps: AppDeps) -> Router<AppContract> {
    let mut builder = Router::<AppContract>::builder()
        .service_todos(TodosImpl::new(deps.todo_repo))
        .service_files(FilesImpl::new(deps.storage, deps.file_picker))
        .lifecycle(deps.lifecycle_hooks)
        .middleware(RequireAuthMiddleware);

    if let Some(shell_svc) = deps.shell_service {
        builder = builder.service_shell(shell_svc);
    }
    if let Some(broker) = deps.signal_broker {
        builder = builder.signal_broker(broker); // Redis/NATS in multi-replica SaaS
    }

    builder.build()
}
```

---

## 6. Three Deployment Targets — Same Router, Zero Handler Changes

### Stage 1: Localhost Development (`crates/app-server/src/dev.rs` — Axum WS)
```rust
use axum::Router as AxumRouter;
use desktop_common_ipc_ws::axum::ws_route;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(dev_deps().await?);

    let app = AxumRouter::new().route(
        "/_ipc",
        ws_route(ipc_router, |_headers| async {
            Ok(Principal::local("dev"))
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

### Stage 2: Hosted SaaS (`crates/app-server/src/prod.rs` — Multi-Tenant, Multi-Replica)
```rust
use axum::Router as AxumRouter;
use desktop_common_ipc_ws::{axum::ws_route, broker::RedisSignalBroker};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let ipc_router = app_core::build_app_router(AppDeps {
        todo_repo: PostgresTodoRepo::connect(&env_var("DATABASE_URL")?).await?,
        storage: S3Storage::from_env().await?,
        file_picker: None,        // automatically excluded from capabilities
        shell_service: None,      // automatically excluded from capabilities
        signal_broker: Some(RedisSignalBroker::connect(&env_var("REDIS_URL")?).await?),
        lifecycle_hooks: SaasLifecycleTelemetry::new(),
    });

    let app = AxumRouter::new()
        .route(
            "/_ipc",
            ws_route(ipc_router, verify_session_cookie)
                .allowed_origins(["https://app.example.com"]),
        )
        .fallback_service(serve_static_frontend());

    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

### Stage 3: Embedded Desktop / Mobile App (`crates/app-desktop/src/main.rs` — Zero TCP)
The desktop/mobile shell mounts `ipc_router` directly onto its native in-process webview transport. Zero WebSocket server, zero TCP ports:

```rust
use desktop_common_ipc::Target;
use some_shell_runtime::DesktopShell;

fn main() -> anyhow::Result<()> {
    let shell = DesktopShell::builder()
        .app_id("com.example.myapp")
        .url_scheme("my-app") // my-app:// deep links + single-instance handoff
        .build()?;

    let ipc_router = app_core::build_app_router(AppDeps {
        todo_repo: SqliteTodoRepo::open(shell.paths().app_data("app.db"))?,
        storage: LocalFsStorage::new(shell.paths().documents()),
        file_picker: Some(shell.native_file_picker()),
        shell_service: Some(DesktopShellService::new(shell.handle())),
        signal_broker: None, // in-process broadcast across all windows/tabs/dialogs
        lifecycle_hooks: DesktopLifecycleHooks::new(shell.handle()),
    });

    // Native in-process webview binding (zero TCP)
    shell.mount_ipc(ipc_router.clone(), |_endpoint| async { Ok(Principal::local("local")) });

    // Warm deep links -> active window/tab
    shell.on_deep_link(move |deep_link| {
        ipc_router.emit_lifecycle(Target::active(), LifecycleSignals::DEEP_LINK, &deep_link);
    });

    shell.run()?;
    Ok(())
}
```

> **Non-blocking host thread rule:** `desktop-common-ipc` executes async handlers on a Tokio executor off the native GUI thread. When a handler opens a native modal dialog or child webview window, it dispatches onto the GUI thread asynchronously and awaits a oneshot channel — never blocking the native event loop or deadlocking a child webview's `Hello`/`Welcome` handshake.

---

## 7. Testing Rust Services (`cargo test` + Cross-Language E2E)

### Layer 1 — In-Memory Contract & Router Tests (`cargo test`, Zero Sockets)
```rust
#[tokio::test]
async fn tenant_isolation_and_stream_cancellation() {
    let router = app_core::build_app_router(test_deps());

    let (alice_tx, alice_handle) = MemoryPair::new(Principal::tenant("alice", "org_1"));
    let (bob_tx, bob_handle) = MemoryPair::new(Principal::tenant("bob", "org_2"));
    alice_handle.mount(&router);
    bob_handle.mount(&router);

    let alice = TestClient::<AppContract>::new(alice_tx);
    let bob = TestClient::<AppContract>::new(bob_tx);

    let mut bob_sub = bob.todos().subscribe_list_added().await;
    alice.todos().create_list(CreateListReq { name: "Private".into() }).await.unwrap();

    assert!(tokio::time::timeout(Duration::from_millis(50), bob_sub.next()).await.is_err());
}
```

### Layer 2 — Real Rust WS Server + Bun / Playwright Tests
Start `app-server` on `127.0.0.1:0` and run your Bun protocol tests and Playwright browser E2E suite against it over `@mrowr/desktop-common-ipc-ws`, then run the same Playwright suite inside `app-desktop`.

---

## 8. Other Backend Languages (Python, C++, Go)

`desktop-common-ipc` is defined at the **wire & contract-descriptor level**, not coupled to TypeScript or Rust:
- Any language implementing the 6-frame binary protocol + JSON Contract Schema descriptor can host the exact same `@mrowr/desktop-common-ipc` TypeScript frontend over WebSockets (localhost/SaaS) or an in-process native webview binding.
- Rust and Bun/TypeScript are the first-class maintained SDKs; Python or C++ backends follow the exact same service/DTO/signal/capability semantics.

---

## 9. Rules & Anti-Patterns (Checklist for Humans & Agents)

- **DO** define all DTOs, calls, streams, signals, reverse calls, and domain error enums in `app-contract` and regenerate `@my-app/contract` (`--check` in CI).
- **DO** keep `app-contract` and `app-core` free of Axum, WebSocket, and desktop-shell crate dependencies.
- **DO** pass `ctx.cancel_token()` into DB queries, HTTP calls, and `tokio::select!` inside `rpc_stream!` loops.
- **DO** use `bytes::Bytes` and `RpcStream<Bytes>` for binary payloads — never base64-encode files into `String`.
- **DO** scope all repository queries and `ctx.emit(...)` calls to `ctx.auth().tenant_id` / `ctx.auth().scope`.
- **DO NOT** hand-edit generated TypeScript files in `web/packages/contract/`.
- **DO NOT** run blocking I/O or synchronous GUI-thread modal waits directly inside an async IPC handler — offload blocking I/O via `spawn_blocking` and GUI calls via async channels.
- **DO NOT** spawn a local TCP/WebSocket server inside `app-desktop`.
- **DO NOT** return raw `anyhow::Error` strings across the boundary — map failures to structured `RpcError` codes.
