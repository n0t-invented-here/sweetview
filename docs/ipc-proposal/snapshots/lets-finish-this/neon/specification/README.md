# SweetIPC 1.0 Specification (`@mrowr/ipc` Package Family)

**Status:** Final normative specification (Protocol Version `1`)  
**Packages:** Five independently consumable scoped packages — `@mrowr/ipc` (core), `@mrowr/ipc.web`, `@mrowr/ipc.browser`, `@mrowr/ipc.resources`, and `@mrowr/ipc.desktop` (with `@mrowr/ipc.<module>` as the naming convention for future optional packages).  
**Deliverables:** Five authoritative TypeScript declaration files ([`api.d.ts`](./api.d.ts), [`web.d.ts`](./web.d.ts), [`browser.d.ts`](./browser.d.ts), [`resources.d.ts`](./resources.d.ts), [`desktop.d.ts`](./desktop.d.ts)), two strict compile-time verification suites ([`tsconfig.core.json`](./tsconfig.core.json) + [`core-contract-checks.ts`](./core-contract-checks.ts), [`tsconfig.json`](./tsconfig.json) + [`contract-checks.ts`](./contract-checks.ts)), and normative specifications (`01`–`09`).

This directory is completely self-contained. Independent engineers can build compatible clients, backends, web hosts, browser bridges, resource providers, and desktop host adapters from these files alone without consulting any prototype, proposal, or historical discussion.

---

## 1. Conformance Language & Document Precedence

1. The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be interpreted as described in RFC 2119 and RFC 8174.
2. **Single source of truth:**
   - [`api.d.ts`](./api.d.ts), [`web.d.ts`](./web.d.ts), [`browser.d.ts`](./browser.d.ts), [`resources.d.ts`](./resources.d.ts), and [`desktop.d.ts`](./desktop.d.ts) are the sole authoritative source for TypeScript names, types, overloads, and inference. Markdown documents do not duplicate full declarations and defer to the `.d.ts` files for exact signatures.
   - The normative Markdown documents (`01`–`09`) control observable runtime behavior and wire interoperability.
   - A contradiction between a `.d.ts` declaration and a normative Markdown rule is a specification defect.
3. **Mechanical verification of declarations:**
   ```bash
   tsc -p tsconfig.core.json   # Proves @mrowr/ipc compiles standalone (ES2022 + AbortSignal only)
   tsc -p tsconfig.json        # Proves all five @mrowr/ipc* packages and examples compile cleanly
   ```
   Both MUST pass with zero errors under `strict: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, and `skipLibCheck: false`.

---

## 2. Package Architecture & Dependency Graph

SweetIPC separates general-purpose typed service communication from environment-specific integrations across **five independently consumable npm packages** with zero mandatory third-party runtime dependencies:

| Package | Declaration | Normative Spec | Owns | Depends On |
|---|---|---|---|---|
| **`@mrowr/ipc`** | [`api.d.ts`](./api.d.ts) | `01`–`04` | Service contracts (`defineService`, `call`, `signal`, `stream`), `createIpc`, `createBackend`, `implement`, routing (`via`, `customRoutes`), `TransportDiscovery`, error semantics, `current()`, `relayPipe()`, `pipeTransport`, `memoryTransport`, and the `BackendDispatcher` / `Transport` SPIs. Zero DOM, Fetch, Bun, or Node type dependencies (ES2022 + `AbortSignal` only). | None |
| **`@mrowr/ipc.web`** | [`web.d.ts`](./web.d.ts) | [`05-web.md`](./05-web.md) | `httpTransport`, `sseTransport`, `webSocketTransport`, `webTransports` (HTTP discovery), and `createWebHost` (`WebHost` owning `base`, `match`, `fetch`, `attach`, and structural `bunOptions()`). | `@mrowr/ipc`, optional `@mrowr/ipc.resources` |
| **`@mrowr/ipc.browser`** | [`browser.d.ts`](./browser.d.ts) | [`06-browser.md`](./06-browser.md) | `browserTransports` (desktop host pipe → parent iframe → web discovery) and `createBrowserBridge` (`BrowserBridge` owning `relayIframe`, `enableIframeBridge`, `close`). | `@mrowr/ipc`, `@mrowr/ipc.web` |
| **`@mrowr/ipc.resources`** | [`resources.d.ts`](./resources.d.ts) | [`07-resources.md`](./07-resources.md) | `createResources` (`Resources` owning `fileUrl`, `revokeFileUrl`, `match`, `fetch`, `close`), 128-bit tokenized HTTP `Range` serving, and custom `ResourceProvider` integration. | `@mrowr/ipc` |
| **`@mrowr/ipc.desktop`** | [`desktop.d.ts`](./desktop.d.ts) | [`08-desktop.md`](./08-desktop.md) | Optional `Shell` service contract, `createDesktopHost` (`DesktopHost` owning `shellService`, `pushLaunch`, `emitCommand`, `close`), `acquireSingleInstance`, `singleInstanceEndpoint`, and host adapter conventions. | `@mrowr/ipc`, optional `@mrowr/ipc.resources` |

```text
@mrowr/ipc (core — zero environment dependencies beyond ES2022 + AbortSignal)
  ├── @mrowr/ipc.resources
  ├── @mrowr/ipc.web       (optionally composes @mrowr/ipc.resources)
  │     └── @mrowr/ipc.browser
  └── @mrowr/ipc.desktop   (optionally composes @mrowr/ipc.resources)
```

**Architectural invariants:**
- Always use `createIpc(...)` and `createBackend(...)` from `@mrowr/ipc` — no alternative `createWebIpc()`, `createBrowserIpc()`, or `createWebBackend()` factories.
- No plugin system, no `extensions: []`, no global registration, no monkey-patching, no TypeScript module augmentation, and no dynamically added methods on `IpcClient` or `Backend`.
- Each integration owns its own instance methods (`ipc.use(...)`, `backend.emit(...)`, `web.fetch(...)`, `browser.relayIframe(...)`, `resources.fileUrl(...)`, `desktop.pushLaunch(...)`) composed through ordinary dependency injection.

---

## 3. Complete Composition Examples (With Imports)

### 3.1 Minimal Headless Application (Named Pipe / Unix Socket / Worker — Core Only)

A headless daemon or CLI process imports **only `@mrowr/ipc`** — zero HTTP, browser, iframe, resource, or desktop shell knowledge:

```ts
// shared/jobs.ts
import { call, defineService, signal } from "@mrowr/ipc";

export const Jobs = defineService("jobs", {
  run: call<{ command: string }, { exitCode: number }>(),
  progress: signal<{ jobId: string }, { percent: number }>(),
});
```

```ts
// daemon.ts
import { createBackend, implement, type Pipe } from "@mrowr/ipc";
import { Jobs } from "./shared/jobs";

const jobsService = implement(Jobs, ({ emit }) => ({
  async run({ command }) {
    emit.progress({ jobId: command }, { percent: 100 });
    return { exitCode: 0 };
  },
}));

const backend = createBackend([jobsService]);

export function acceptConnection(pipe: Pipe) {
  return backend.attach(pipe, { transport: "named-pipe" });
}
```

```ts
// cli.ts
import { createIpc, pipeTransport, type Pipe } from "@mrowr/ipc";
import { Jobs } from "./shared/jobs";

export async function runRemoteJob(pipe: Pipe) {
  const ipc = createIpc({ transports: pipeTransport(pipe, { label: "named-pipe" }) });
  const jobs = ipc.use(Jobs);
  await ipc.ready;
  const result = await jobs.run({ command: "build" });
  ipc.close();
  return result;
}
```

### 3.2 Typical Browser / WebView Frontend

The frontend initializes once with `browserTransports` and optionally bridges iframes via `createBrowserBridge`:

```ts
// frontend/ipc.ts
import { createIpc } from "@mrowr/ipc";
import { browserTransports, createBrowserBridge } from "@mrowr/ipc.browser";

export const ipc = createIpc({
  transports: browserTransports({ url: "/ipc" }),
});

export const browser = createBrowserBridge(ipc);
browser.enableIframeBridge();
```

```ts
// frontend/app.ts
import { Shell } from "@mrowr/ipc.desktop";
import { Jobs } from "./shared/jobs";
import { ipc } from "./ipc";

export async function startApp() {
  const jobs = ipc.use(Jobs);
  const shell = ipc.use(Shell);
  await ipc.ready;

  const subscription = jobs.on.progress({ jobId: "build" }, (event) => {
    console.log(event.percent);
  });
  await subscription.ready;

  if (ipc.has(Shell.openWindow)) {
    await shell.openWindow({ route: "/settings", key: "settings" });
  }

  return subscription;
}
```

### 3.3 Bun Web Backend (With Resources)

```ts
// server/resources.ts
import { createResources } from "@mrowr/ipc.resources";

export const resources = createResources({
  baseUrl: "/ipc/file",
});
```

```ts
// server/main.ts
import { call, createBackend, defineService, implement } from "@mrowr/ipc";
import { createWebHost } from "@mrowr/ipc.web";
import { resources } from "./resources";

const Files = defineService("files", {
  download: call<{ path: string }, { url: string }>(),
});

const filesService = implement(Files, () => ({
  download({ path }) {
    return { url: resources.fileUrl(path) };
  },
}));

const backend = createBackend([filesService]);
const web = createWebHost(backend, {
  base: "/ipc",
  http: true,
  streams: true,
  sse: true,
  webSocket: true,
  resources,
});

export const server = Bun.serve({
  port: 3000,
  ...web.bunOptions(),
});
```

### 3.4 Sweetview Desktop Backend (Bun + Native WebView Bindings)

```ts
// desktop/main.ts
import { createBackend } from "@mrowr/ipc";
import { acquireSingleInstance, createDesktopHost } from "@mrowr/ipc.desktop";
import { createResources } from "@mrowr/ipc.resources";
import { windows, webview } from "./native";
import { notesService } from "./services/notes";

const resources = createResources({
  provider: {
    fileUrl: (filePath) => webview.registerFile(filePath),
    revokeFileUrl: (url) => webview.unregisterFile(url),
  },
});

const desktop = createDesktopHost({
  windows,
  resources,
});

const backend = createBackend([
  notesService,
  desktop.shellService,
]);

windows.onConnect((window, pipe) => {
  backend.attach(pipe, {
    transport: "sweetview",
    window: window.id,
  });
});

export const singleInstance = await acquireSingleInstance({
  appId: "com.example.notes",
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  onSecondLaunch: (launch) => desktop.pushLaunch(launch),
});
```

---

## 4. Core vs Optional Module & Profile Conformance

An implementation declares which package(s) and transport profile(s) it claims. It inherits **ONLY** the normative obligations of its claimed packages and profiles — a headless daemon implementing `@mrowr/ipc` inherits zero HTTP, browser, resource, or desktop obligations; a plain HTTP JSON-only backend inherits zero WebSocket, SSE, NDJSON, iframe, resource, or desktop obligations.

| Package / Profile | Normative Sections Required |
|---|---|
| **`@mrowr/ipc` (Core Client & Backend)** | [`api.d.ts`](./api.d.ts), `01`, `02`, `03`, `04`, `09` (Sections A–C, E, F core) |
| **Non-TypeScript Backend** | `01` (§1–§4), `03` (§4, §7), `04` (Pipe) and/or `05` (claimed web profiles), `09` (applicable wire sections) |
| **`@mrowr/ipc.web` — HTTP JSON Only** | [`web.d.ts`](./web.d.ts), `01`, `04` (§3.1), `05` (§1–§3, §4 Routes 1–2, §5), `09` (HTTP JSON subset) |
| **`@mrowr/ipc.web` — HTTP NDJSON Streams** | HTTP JSON + `04` (§3.2), `05` (§4 Route 3) |
| **`@mrowr/ipc.web` — Pure-GET SSE** | `01`, `04` (§3.3, §4), `05` (§1–§3, §4 Route 4b, §5) |
| **`@mrowr/ipc.web` — Multiplexed SSE** | `01`, `04` (§3.3, §4), `05` (§1–§3, §4 Route 4a, §5) |
| **`@mrowr/ipc.web` — WebSocket** | `01`, `04` (§1–§4), `05` (§1–§3, §4 Route 5, §5) |
| **`@mrowr/ipc.browser` (Bootstrap & Iframes)** | [`browser.d.ts`](./browser.d.ts), `02`, `04` (§2, §4), `06`, `09` (Section G) |
| **`@mrowr/ipc.resources` (Resource URLs & Range)** | [`resources.d.ts`](./resources.d.ts), `07`, `09` (`CONF-29`, `CONF-61`) |
| **`@mrowr/ipc.desktop` (`Shell`, Single-Instance & Hosts)** | [`desktop.d.ts`](./desktop.d.ts), `08`, `09` (Section G desktop) |

---

## 5. Deployment Capability Matrix

HTTP JSON-only is a first-class deployment requiring no persistent connection, WebSocket, SSE, NDJSON, or streaming response decoder. HTTP response streaming (`streams: true`) is independently configurable and explicitly discoverable:

| Deployment | `call` | `signal` | `stream` | Packages Used (Client / Server) |
|---|:---:|:---:|:---:|---|
| **Headless Pipe (Named Pipe / Unix Socket / Worker)** | Yes | Yes | Yes | `@mrowr/ipc` only |
| **HTTP JSON only** | Yes | No | No | `@mrowr/ipc` + `@mrowr/ipc.web` (`streams: false, sse: false, webSocket: false`) |
| **HTTP JSON + NDJSON** | Yes | No | Yes | `@mrowr/ipc` + `@mrowr/ipc.web` (`streams: true`) |
| **SSE only** | No | Yes | No | `@mrowr/ipc` + `@mrowr/ipc.web` (Pure-GET SSE; zero `POST` routes) |
| **HTTP JSON + SSE** | Yes | Yes | No | `@mrowr/ipc` + `@mrowr/ipc.web` (`POST /call` + 1-connection multiplexed SSE) |
| **HTTP JSON + NDJSON + SSE** | Yes | Yes | Yes | `@mrowr/ipc` + `@mrowr/ipc.web` |
| **WebSocket** | Yes | Yes | Yes | `@mrowr/ipc` + `@mrowr/ipc.web` (`GET /websocket`; works with or without HTTP) |
| **Desktop WebView IPC** | Yes | Yes | Yes | `@mrowr/ipc` + `@mrowr/ipc.browser` (frontend) / `@mrowr/ipc.desktop` (host) |
| **Mixed / Legacy** | Per member | Per member | Per member | Explicit `via(...)` ownership and `customRoutes(...)` without requiring discovery |

---

## 6. Three Primitives & Explicit Non-Goals

| Primitive | Application Receives | On Unexpected Connection Loss |
|---|---|---|
| **`call`** | One `Promise<Output>` | Reject (`DISCONNECTED`/`unknown`). **Never replay automatically.** |
| **`signal`** | Callable `Unsubscribe` with `ready` and `closed` | Restore active listeners on reconnect, re-confirm each, and deliver fresh snapshot where stateful. |
| **`stream`** | Single-use ordered `AsyncIterable<Item>` | Fail iterator (`DISCONNECTED`/`unknown`). **Never restart automatically.** |

**Explicit non-goals (implementations MUST NOT introduce silently):**
- Automatic replay of failed or disconnected `call`s, or automatic restart of `stream`s.
- Durable event logs or missed-event replay for transient `signal`s across offline gaps.
- Transparent failover or migration of operations from their assigned transport to another transport.
- Binary wire framing (large binary data MUST travel out-of-band via `@mrowr/ipc.resources` `Range`-capable URLs).
- Backend-to-page reverse RPC primitives or raw duplex channel primitives.
- Mandatory runtime schemas, mandatory code generation, or plugin/extension systems.

---

## 7. Specification Files

| File | Role |
|---|---|
| [`api.d.ts`](./api.d.ts) | Authoritative `@mrowr/ipc` core declarations (ES2022 + `AbortSignal` only). |
| [`web.d.ts`](./web.d.ts) | Authoritative `@mrowr/ipc.web` declarations (HTTP/SSE/WebSocket transports, `webTransports`, `createWebHost`, structural `bunOptions()`). |
| [`browser.d.ts`](./browser.d.ts) | Authoritative `@mrowr/ipc.browser` declarations (`browserTransports`, `createBrowserBridge`). |
| [`resources.d.ts`](./resources.d.ts) | Authoritative `@mrowr/ipc.resources` declarations (`createResources`, `ResourceProvider`, `Resources`). |
| [`desktop.d.ts`](./desktop.d.ts) | Authoritative `@mrowr/ipc.desktop` declarations (`Shell`, `createDesktopHost`, `DesktopWindowsAdapter`, `acquireSingleInstance`). |
| [`tsconfig.core.json`](./tsconfig.core.json) | Core-only strict TypeScript config verifying zero DOM/Fetch/Bun/Node/optional dependencies. |
| [`tsconfig.json`](./tsconfig.json) | Full 5-package strict TypeScript config mapping all `@mrowr/ipc*` packages. |
| [`core-contract-checks.ts`](./core-contract-checks.ts) | Compile-only core isolation, `TransportDiscovery`, and negative contract checks. |
| [`contract-checks.ts`](./contract-checks.ts) | Compile-only 5-package composition and authoring example verification. |
| [`01-data-model-and-contracts.md`](./01-data-model-and-contracts.md) | Naming grammar, JSON & `void` value model, canonical topic equality, errors & outcomes, schemas, contracts, and `current()`. |
| [`02-client-api-and-routing.md`](./02-client-api-and-routing.md) | Positional signatures, explicit per-member ownership (`via`, `customRoutes`), `TransportDiscovery`, logical identity, `has`, `state`, deadlines, `close()`, and `relayPipe()`. |
| [`03-backend-api.md`](./03-backend-api.md) | `implement`, `createBackend`, positional `emit`/`emitTo`, multi-connection presence, staged `startSubscription`, `context()`, `BackendDispatcher` SPI, and cross-language backends. |
| [`04-pipe-protocol.md`](./04-pipe-protocol.md) | `Pipe` contract, 11-frame self-describing JSON wire protocol, monotonic composite operation IDs, state machines, credit pacing, staged `sub.ready`, and reconnection. |
| [`05-web.md`](./05-web.md) | `@mrowr/ipc.web`: HTTP/SSE/WebSocket transports, `webTransports`, `createWebHost`, `bunOptions()`, CORS, headers, all web routes, SSE/WS readiness, and HTTP error revival precedence. |
| [`06-browser.md`](./06-browser.md) | `@mrowr/ipc.browser`: `browserTransports` bootstrap, `createBrowserBridge`, `MessageChannel` handshake, multi-window/iframe identity (`I1`–`I7`), allowlists, and disposal coordination. |
| [`07-resources.md`](./07-resources.md) | `@mrowr/ipc.resources`: `createResources`, token-backed `Range` file serving (`200`/`206`/`416`/`404`), custom providers, revocation, and web/desktop integration. |
| [`08-desktop.md`](./08-desktop.md) | `@mrowr/ipc.desktop`: `Shell` profile (`D1`–`D10`), `createDesktopHost` partial adapter mapping, single-instance lock (`D6`), and native WebView host conventions. |
| [`09-conformance-checklist.md`](./09-conformance-checklist.md) | Numbered conformance matrix (`CONF-01`–`CONF-62`) partitioned by package and transport profile. |
