# SweetIPC 1.0 Specification

**Status:** Normative specification (Protocol Version `1`)  
**Scope:** Transport-independent, typed IPC architecture for web applications and desktop shells.

This directory is the complete, self-contained specification for implementing SweetIPC clients, backends, web mounts, desktop host adapters, and iframe relays in TypeScript or any other language. It does not depend on any external document or reference implementation.

---

## 1. Conformance Language

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** in this specification are to be interpreted as described in RFC 2119 and RFC 8174.

An implementation is **conformant** for a given role if and only if it satisfies every **MUST** and **MUST NOT** requirement for that role across all documents in this specification.

---

## 2. Conformance Roles

An implementation MAY implement one or more of the following independent roles:

| Role | Description | Required Sections |
|---|---|---|
| **TypeScript Client** | Browser / WebView / Bun / Node client implementing `createIpc`, `defineService`, transport composition, routing, reconnection, and `sub.ready`. | `01`, `02`, `03`, `05` (§2–§3), `06` |
| **Backend (TypeScript)** | Server/host backend implementing `implement`, `createBackend`, `attach`, `web`, and `fileUrl`. | `01`, `03`, `04`, `05` (§1, §4), `06` |
| **Backend (Non-TypeScript)** | Rust, C++, Go, or other backend speaking the Pipe JSON wire protocol and/or HTTP/SSE/WS routes. | `01` (§1–§3), `03`, `04` (§7), `05` (§1, §4), `06` |
| **Web Mount** | HTTP/SSE/WebSocket/Range-file server adapter exposing the 6 HTTP/WS routes. | `01` (§2–§3), `03` (§5), `04` (§5–§6), `06` |
| **Desktop Pipe Host** | Native shell (Sweetview, Electron, Tauri 2, Rust `wry`, C++ Qt) bridging top-level WebViews to a backend via `Pipe`. | `03` (§1–§2), `05` (§1, §4–§6), `06` |
| **Iframe Relay** | Parent-window bridge forwarding child `<iframe>` traffic over `MessageChannel` with frame identity and optional allowlists. | `03` (§2, §4), `05` (§2), `06` |

---

## 3. Architectural Overview

SweetIPC defines **three** communication primitives and **two** layers:

1. **Primitives:**
   - **`call`** — Request → single reply (`Promise<Out>`).
   - **`signal`** — Server → client push subscription (optional topic key, optional snapshot-first registration hook, confirmed via `sub.ready`, automatically restored across reconnects).
   - **`stream`** — Request → ordered sequence of typed items (`AsyncIterable<Item>`) delivered to the invoking caller only, with cancellation and backpressure.

2. **Layers:**
   - **Layer 2 (Typed Service Layer):** Independently defined service contracts (`defineService`), optional runtime schema validation (`StandardSchemaV1` or `{ parse }`), strictly positional invocation and emit signatures, synchronous capability detection (`ipc.has`), and structured delivery-outcome errors (`IpcError`).
   - **Layer 1A (Operation-Level `Transport` SPI):** Composable carriers declaring only the operation kinds they support (`calls`, `streams`, `signals`), governed by explicit per-member ownership (`via(...)`) and unambiguous wildcard fallbacks.
   - **Layer 1B (11-Frame JSON Pipe Protocol + Native Web Routes):** One ordered text `Pipe` protocol shared across WebSockets, desktop shells, iframe relays, and in-memory tests, paired with native HTTP JSON (`POST`), HTTP NDJSON streams, 1-connection multiplexed SSE, pure-GET SSE, and HTTP `206 Range` file URLs.

---

## 4. Supported Deployment Topologies

A conformant TypeScript Client and Web Mount MUST support all of the following deployments without changes to feature code:

| Deployment | `call` | `stream` | `signal` | Notes |
|---|:---:|:---:|:---:|---|
| **HTTP JSON only** | Supported (`POST`) | Supported (NDJSON) | Unavailable (`ipc.has = false`) | Zero persistent connections |
| **SSE only** | Unavailable | Unavailable | Supported (pure `GET` SSE) | Zero `POST` endpoints required |
| **HTTP + SSE** | Supported (`POST`) | Supported (NDJSON) | Supported (1-conn mux SSE) | `x-ipc-client` & `x-ipc-frame` correlate HTTP and SSE |
| **WebSocket only** | Supported (Pipe) | Supported (credit-paced) | Supported (Pipe) | Zero HTTP RPC routes |
| **Desktop Pipe** | Supported (Pipe) | Supported (credit-paced) | Supported (Pipe) | Multi-window × multi-iframe on one shared backend |
| **Mixed / Legacy** | Per member | Per member | Per member | Explicit `via(...)` ownership and `customRoutes(...)` |

---

## 5. Explicit Non-Goals

Implementations MUST NOT silently introduce behavior that contradicts these boundaries:

- **No automatic replay of `call`s.** Disconnected or timed-out calls fail with `outcome: "unknown"`; calls attempted while reconnecting fail with `OFFLINE` (`outcome: "not-sent"`).
- **No automatic restart of `stream`s.** Disconnected streams terminate with `DISCONNECTED` (`outcome: "unknown"`).
- **No durable event log or missed-event replay for transient `signal`s.** Reconnecting restores active subscriptions; stateful signals recover current state via snapshot-first `onSubscribe`, while transient event signals MAY miss events emitted while offline.
- **No transparent transport failover.** A runtime failure on an operation's owning transport MUST NOT silently migrate or replay the operation on another transport.
- **No binary wire frames.** Large files and media MUST be transferred out-of-band via `Range`-capable URLs (`fileUrl`), never serialized into JSON IPC frames.
- **No backend-to-page reverse RPC primitive or raw duplex channel primitive.** The three primitives (`call`, `signal`, `stream`) are closed and complete.
- **No mandatory runtime schemas or mandatory code generation.**

---

## 6. Specification Documents

| Document | Contents |
|---|---|
| [`01-data-model-and-contracts.md`](./01-data-model-and-contracts.md) | Naming grammar, JSON & `void` representation, canonical topic equality, `IpcError` / `WireError` / `ErrorOutcome`, schema validation rules, `defineService` / `call` / `signal` / `stream` TypeScript API, and `current()`. |
| [`02-client-api-and-routing.md`](./02-client-api-and-routing.md) | Client TypeScript API (`createIpc`, `ServiceProxy`, `Unsubscribe`), strict positional signatures, `Transport` SPI, explicit per-member ownership (`via`, `customRoutes`), conflict rejection, bootstrap & auto-discovery, `ipc.has`, `ipc.state`, and `memoryTransport`. |
| [`03-wire-protocol-and-transports.md`](./03-wire-protocol-and-transports.md) | `Pipe` contract, all 11 JSON wire frames, operation state machines, stream credit backpressure, reconnection & recovery rules, per-transport `sub.ready` confirmation rules (WS, pipes, multiplexed SSE, pure-GET SSE, iframe relays, custom adapters), HTTP/SSE/WS/Range routes, and proxy error mapping. |
| [`04-backend-api.md`](./04-backend-api.md) | Backend TypeScript API (`implement`, `implement.partial`, `createBackend`, `HandlerContext`, `SignalSink`, `emit` / `emitTo`), exact `startSub` ordering, `context()` auth hook, `fileUrl` security, and cross-language backend rules. |
| [`05-desktop-iframes-and-hosts.md`](./05-desktop-iframes-and-hosts.md) | Multi-window & iframe `ClientInfo` identity, `MessageChannel` iframe handshake & relay rules, optional `Shell` service contract, `acquireSingleInstance` OS IPC protocol, and host adapter requirements (Sweetview, Electron, Tauri 2, Rust `wry`, C++ Qt). |
| [`06-conformance-checklist.md`](./06-conformance-checklist.md) | Numbered conformance test matrix covering every normative requirement in this specification. |
