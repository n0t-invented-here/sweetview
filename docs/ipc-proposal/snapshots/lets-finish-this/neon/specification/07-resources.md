# 07 — Resource URLs, Token Lifetime, Revocation, and Range File Servicing (`@mrowr/ipc.resources`)

**Package:** `@mrowr/ipc.resources`  
**Authoritative TypeScript declarations:** [`resources.d.ts`](./resources.d.ts)  
**Dependencies:** `@mrowr/ipc` (error semantics only).

Large binary files (audio, video, PDFs, images, exports) MUST NEVER be serialized inline in JSON IPC frames. `@mrowr/ipc.resources` owns capability-tokenized resource URLs, custom native file URL providers, revocation, and HTTP `Range` servicing. Backends that never serve files do not import or know about this package; services that do need file URLs receive a `Resources` instance via ordinary module imports or dependency injection.

---

## 1. Creating a `Resources` Instance (`createResources`)

`createResources(options)` supports two mutually exclusive modes (`resources.d.ts`):

1. **Token-backed HTTP Range mode (`{ baseUrl, cacheControl? }`):**
   - For web backends (`@mrowr/ipc.web`) or loopback desktop file servers.
   - `baseUrl` MUST be a non-empty URL path prefix (trailing `/` stripped, e.g., `"/ipc/file"`).
2. **Custom provider mode (`{ provider: { fileUrl, revokeFileUrl?, close? } }`):**
   - For native desktop WebView asset/custom-protocol handlers (e.g., Sweetview `app-file://`, Electron custom protocol, Tauri asset protocol).
3. **Configuration validation:** Supplying NEITHER `baseUrl` nor `provider`, supplying BOTH, or supplying an empty `baseUrl` MUST synchronously throw `IpcError("CONFIG_ERROR", ..., { outcome: "not-sent" })`.

**Complete examples (with imports):**

```ts
// Web service using token-backed resources + @mrowr/ipc.web
import { call, createBackend, defineService, implement } from "@mrowr/ipc";
import { createResources } from "@mrowr/ipc.resources";
import { createWebHost } from "@mrowr/ipc.web";

const Files = defineService("files", {
  download: call<{ id: string }, { name: string; url: string }>(),
});

const resources = createResources({
  baseUrl: "/ipc/file",
});

const filesService = implement(Files, () => ({
  async download({ id }) {
    const filePath = `/var/data/${id}.pdf`;
    return {
      name: `${id}.pdf`,
      url: resources.fileUrl(filePath, { type: "application/pdf", name: `${id}.pdf` }),
    };
  },
}));

const backend = createBackend([filesService]);
const web = createWebHost(backend, { resources });

export const server = Bun.serve({
  port: 3000,
  ...web.bunOptions(),
});
```

```ts
// Desktop custom protocol provider
import { createResources } from "@mrowr/ipc.resources";
import { webview } from "./native";

export const resources = createResources({
  provider: {
    fileUrl: (filePath) => webview.registerFile(filePath),
    revokeFileUrl: (url) => webview.unregisterFile(url),
  },
});
```

---

## 2. Instance Methods & Lifecycle Guarantees

1. **`resources.fileUrl(filePath, options?)`:**
   - **Token-backed mode:** Mints `${baseUrl}/${token}/${encodeURIComponent(name)}` where:
     - `token` MUST contain at least **128 bits** of cryptographically secure randomness (e.g., 16 CSPRNG bytes hex/base64url encoded).
     - `name` defaults to the basename of `filePath` when `options?.name` is omitted.
     - `type` (optional MIME type) defaults from file extension detection or `"application/octet-stream"`.
   - **Provider mode:** Delegates directly to `provider.fileUrl(filePath, options)`.
   - **Closed state:** Calling `resources.fileUrl(...)` after `resources.close()` MUST throw `IpcError("DISCONNECTED", ..., { outcome: "not-sent" })`.
2. **`resources.revokeFileUrl(url)`:**
   - MUST be **idempotent** (revoking an unknown or already-revoked URL is a safe no-op).
   - **Token-backed mode:** Removes the token so all subsequent origin reads return `404 Not Found`.
   - **Provider mode:** Delegates to `provider.revokeFileUrl?.(url)`.
   - Revocation prevents future origin reads; it cannot retract bytes already delivered or cached by a client.
3. **`resources.close()`:**
   - MUST be **synchronous and idempotent**.
   - **Token-backed mode:** Immediately clears all active tokens so all subsequent `fetch(request)` calls return `404 Not Found`.
   - **Provider mode:** Invokes `provider.close?.()` once.
4. **Security boundary:** Servers MUST NEVER resolve arbitrary filesystem paths from client-supplied URLs — ONLY tokens previously minted by `resources.fileUrl(...)`.

---

## 3. HTTP `Range`-Capable File Servicing (`match`, `fetch`)

When `resources` is created in token-backed mode (and mounted either directly in an HTTP server or via `createWebHost(backend, { resources })` in [`05-web.md`](./05-web.md)):

1. **`resources.match(request)`:**
   - In token-backed mode: returns `true` iff `new URL(request.url).pathname.startsWith(baseUrl + "/")`.
   - In provider mode: returns `false`.
2. **`resources.fetch(request)` (`GET <baseUrl>/<token>/<name>`):**
   - Non-`GET`/`HEAD` requests → `405 Method Not Allowed`.
   - Unknown or revoked `<token>`, closed `resources`, or missing underlying file → `404 Not Found`.
   - Response headers on `200`/`206`:
     - `Accept-Ranges: bytes`
     - `Content-Type: <mimeType>`
     - `Cache-Control: <cacheControl>` (default: `private, max-age=60`)
   - **No `Range` header:** `200 OK`, `Content-Length: <size>`, full file body (streamed without buffering entire file in RAM).
   - **`Range` header present:**
     - Single byte-range grammar `^bytes=(\d*)-(\d*)$` (trimmed):
       - `bytes=<start>-<end>` → `start = Number(m[1])`, `end = min(size - 1, Number(m[2]))`.
       - `bytes=<start>-` → `start = Number(m[1])`, `end = size - 1`.
       - `bytes=-<suffix>` → if `suffix <= 0` or `size === 0`, return `416`; else `start = max(0, size - suffix)`, `end = size - 1`.
     - Invalid syntax, empty bounds, `start > end`, or `start >= size` → `416 Range Not Satisfiable` with `Content-Range: bytes */<size>`.
     - Valid range → `206 Partial Content`, `Content-Range: bytes <start>-<end>/<size>`, `Content-Length: <end - start + 1>`, exact byte slice `[start, end + 1)`.
   - In provider mode: returns `404 Not Found` (files are served by the custom provider's protocol handler, which SHOULD implement equivalent `200`/`206`/`416`/`404` Range semantics for smooth media/PDF seeking).
