# SweetIPC 1.0 Specification

**Status:** Final normative specification (Protocol Version `1`)  
**Deliverables:** Authoritative TypeScript declarations ([`api.d.ts`](./api.d.ts), [`shell.d.ts`](./shell.d.ts)), compile-time contract checks ([`contract-checks.ts`](./contract-checks.ts), [`tsconfig.json`](./tsconfig.json)), and normative behavioral and wire specifications (`01`–`06`).

This directory is completely self-contained. Two independent engineers can build compatible SweetIPC clients, backends, web mounts, and host adapters from these files alone without consulting any prototype, proposal, or historical discussion.

---

## 1. Conformance Language & Document Precedence

1. The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are to be interpreted as described in RFC 2119 and RFC 8174.
2. **Single source of truth:**
   - [`api.d.ts`](./api.d.ts) and [`shell.d.ts`](./shell.d.ts) are the sole authoritative source for TypeScript names, types, overloads, and inference. Markdown documents do not duplicate full TypeScript declarations and defer to the `.d.ts` files for exact signatures.
   - The normative Markdown documents (`01`–`06`) control observable runtime behavior and wire interoperability.
   - A contradiction between a `.d.ts` declaration and a normative Markdown rule is a specification defect.
3. **Mechanical verification of declarations:**
   ```bash
   tsc -p tsconfig.json
   ```
   MUST pass with zero errors under `strict: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`, and `skipLibCheck: false`.

---

## 2. Four Separated Layers of Concern

To support multiple independent implementations without burdening simple deployments, this specification keeps four concerns strictly distinguishable:

1. **Consumer-facing TypeScript API & observable guarantees** ([`api.d.ts`](./api.d.ts), [`01`](./01-data-model-and-contracts.md), [`02`](./02-client-api-and-routing.md), [`04`](./04-backend-api.md) §1–§6): everything an application frontend or TypeScript backend author relies on, independent of wire encoding or desktop hosts.
2. **Wire interoperability between independent implementations** ([`03`](./03-wire-protocol-and-transports.md) §1–§4): the 11-frame self-describing JSON Pipe protocol, monotonic composite operation IDs, staged subscription confirmation, credit pacing, and canonical wire semantics enabling cross-language interoperability (e.g., TypeScript frontend talking to a Bun, Node, Rust, C++, or Go backend).
3. **Transport-specific profiles** ([`03`](./03-wire-protocol-and-transports.md) §5–§6): independent profiles for HTTP JSON-only, HTTP NDJSON streaming, Pure-GET SSE, Multiplexed SSE, WebSocket, Ordered Duplex Pipe, and Range Resource URLs.
4. **Optional desktop shell services & host integration conventions** ([`shell.d.ts`](./shell.d.ts), [`05`](./05-desktop-iframes-and-hosts.md)): multi-window & iframe integration, the optional `Shell` service contract, OS single-instance locking, and native WebView host integration.

**Primary target platforms:** TypeScript frontend; TypeScript backend in Bun; HTTP JSON, SSE, and WebSocket deployments in any combination; Bun desktop main process with custom C++ or Rust WebView bindings.  
**Secondary target platforms:** Node, Electron, Tauri 2, and Qt.

---

## 3. Conformance Roles & Profiles

An implementation declares which role(s) and transport profile(s) it claims. An implementation inherits **ONLY** the requirements of its claimed roles and profiles — for example, a plain HTTP JSON backend inherits **zero** requirements concerning WebSockets, SSE, NDJSON streaming, desktop windows, native event loops, or single-instance locking.

| Role / Profile | Normative Sections Required |
|---|---|
| **TypeScript Client (Core)** | [`api.d.ts`](./api.d.ts), `01`, `02`, `03` (§3–§4, plus claimed transport profiles), `06` (applicable sections) |
| **TypeScript Backend (Core)** | [`api.d.ts`](./api.d.ts), `01`, `04` (§1–§6), `03` (claimed transport profiles), `06` (applicable sections) |
| **Non-TypeScript Backend** | `01` (§1–§4), `03` (claimed wire/transport profiles), `04` (§4, §7), `06` (wire/transport sections) |
| **Profile: HTTP JSON Only** | `01` (§1–§4), `03` (§3.1, §5.1–§5.3 Routes 1–2, §5.4), `06` (HTTP JSON subset) |
| **Profile: HTTP NDJSON Streams** | Profile HTTP JSON + `03` (§3.2, §5.3 Route 3) |
| **Profile: Pure-GET SSE** | `01` (§1–§4), `03` (§3.3, §4, §5.1–§5.3 Route 4b, §5.4) |
| **Profile: Multiplexed SSE** | `01` (§1–§4), `03` (§3.3, §4, §5.1–§5.3 Route 4a, §5.4) |
| **Profile: Ordered Duplex Pipe / WebSocket** | `01` (§1–§4), `03` (§1–§4, §5.3 Route 5 for WebSocket) |
| **Profile: Resource URLs (`fileUrl`)** | `03` (§5.3 Route 6), `04` (§6) |
| **Profile: Iframe Relay** | `03` (§2, §4), `05` (§1–§2) |
| **Profile: Optional Desktop `Shell` & Host** | [`shell.d.ts`](./shell.d.ts), `05` (§1, §3–§5) |

---

## 4. Deployment Capability Matrix

HTTP JSON-only is a first-class deployment requiring no persistent connection, WebSocket, SSE, NDJSON, or streaming response decoder. HTTP response streaming (`streams: true`) is independently configurable and explicitly discoverable:

| Deployment | `call` | `signal` | `stream` | Notes |
|---|:---:|:---:|:---:|---|
| **HTTP JSON only** | Yes | No | No | Plain `POST` JSON request/response; zero persistent connections or streaming decoders |
| **HTTP JSON + NDJSON** | Yes | No | Yes | Independent `streams: true` opt-in adds `POST /stream/<operation>` |
| **SSE only** | No | Yes | No | Pure `GET` SSE; zero `POST` endpoints required |
| **HTTP JSON + SSE** | Yes | Yes | No | `POST` calls + 1-connection multiplexed SSE; `ipc.has(stream) === false` |
| **HTTP JSON + NDJSON + SSE** | Yes | Yes | Yes | `POST` calls + NDJSON streams + 1-connection multiplexed SSE |
| **WebSocket** | Yes | Yes | Yes | 11-frame JSON Pipe protocol over `GET /websocket`; works with or without HTTP endpoints |
| **Desktop IPC** | Yes | Yes | Yes | 11-frame JSON Pipe protocol over native WebView bridge; multi-window × multi-iframe |
| **Mixed / Legacy** | Per member | Per member | Per member | Explicit `via(...)` ownership and `customRoutes(...)` without requiring discovery |

---

## 5. Three Primitives & Explicit Non-Goals

SweetIPC defines **three** closed primitives:

| Primitive | Application Receives | On Unexpected Connection Loss |
|---|---|---|
| **`call`** | One `Promise<Output>` | Reject (`DISCONNECTED`/`unknown`). **Never replay automatically.** |
| **`signal`** | Callable `Unsubscribe` with `ready` and `closed` | Restore active listeners on reconnect, re-confirm each, and deliver fresh snapshot where stateful. |
| **`stream`** | Single-use ordered `AsyncIterable<Item>` | Fail iterator (`DISCONNECTED`/`unknown`). **Never restart automatically.** |

**Explicit non-goals (implementations MUST NOT introduce silently):**
- Automatic replay of failed or disconnected `call`s, or automatic restart of `stream`s.
- Durable event logs or missed-event replay for transient `signal`s across offline gaps.
- Transparent failover or migration of operations from their assigned transport to another transport.
- Binary wire framing (large binary data MUST travel out-of-band via `Range`-capable resource URLs).
- Backend-to-page reverse RPC primitives or raw duplex channel primitives.
- Mandatory runtime schemas or mandatory code generation.

---

## 6. Specification Files

| File | Role |
|---|---|
| [`api.d.ts`](./api.d.ts) | Authoritative core TypeScript declarations (errors, schemas, contracts, client, backend, transport SPI, ownership routing, standard transports). |
| [`shell.d.ts`](./shell.d.ts) | Authoritative optional desktop profile TypeScript declarations (`Shell`, `acquireSingleInstance`, `Window.__sweetipc__`). |
| [`contract-checks.ts`](./contract-checks.ts) | Compile-only positive & `@ts-expect-error` negative contract tests for `api.d.ts` and `shell.d.ts`. |
| [`tsconfig.json`](./tsconfig.json) | Standalone strict TypeScript configuration (`tsc -p tsconfig.json`). |
| [`01-data-model-and-contracts.md`](./01-data-model-and-contracts.md) | Naming grammar, JSON & `void` value model, canonical topic equality, errors & outcomes, schema validation & async ordering, contracts, and `current()`. |
| [`02-client-api-and-routing.md`](./02-client-api-and-routing.md) | Client lifecycle, strict positional signatures, explicit per-member ownership (`via`, `customRoutes`), conflict rejection, logical client ID propagation, discovery, `has`, `state`, deadlines, and `close()`. |
| [`03-wire-protocol-and-transports.md`](./03-wire-protocol-and-transports.md) | `Pipe` contract, 11-frame self-describing JSON wire protocol, monotonic non-reusable composite operation IDs, operation state machines, stream EOF & credit pacing, staged `sub.ready` confirmation, reconnection, and all 6 HTTP/SSE/WebSocket/Range routes. |
| [`04-backend-api.md`](./04-backend-api.md) | Backend registration, positional `emit`/`emitTo`, staged `startSubscription` algorithm, multi-connection logical presence, `context()` authentication, `fileUrl`/`revokeFileUrl`, and cross-language backend rules. |
| [`05-desktop-iframes-and-hosts.md`](./05-desktop-iframes-and-hosts.md) | Multi-window & iframe identity (`I1`–`I7`), `MessageChannel` relay protocol, optional `Shell` profile (`D1`–`D10`), `acquireSingleInstance` protocol, and host adapter integration requirements. |
| [`06-conformance-checklist.md`](./06-conformance-checklist.md) | Numbered conformance test matrix (`CONF-01`–`CONF-57`) partitioned by role and transport profile. |
