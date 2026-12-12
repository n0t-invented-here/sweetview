# Files larger than RAM

Keep the service contract about *what the app wants to do*. Most uses of a 40 GiB archive don't require transferring 40 GiB through JavaScript. The case that does needs bounded memory in both processes.

| UI needs | Recommended operation |
| --- | --- |
| Extract, hash, export or thumbnail | Run next to the file. Return a result or job ID and expose progress. |
| Seek in a video or render a PDF | Request a scoped URL usable by that engine. |
| Inspect a directory at the end of an archive | Read just the tail, then any index ranges the parser requests. |
| Parse or save the full file in JS | Iterate bounded byte chunks and await the destination. |
| Import from a browser | Use a dedicated upload or staged writes. |

## One small extension owned by the files service

```ts
type FileRef = {
  handle: string
  version: string
  size: number
  mediaType: string
}
type Part = { handle: string, version: string, offset: number, length: number }

const Files = service("files", {
  describe: call<{ documentId: string }, FileRef>(),
  readRange: call<Part, { base64: string }>(),
  mediaUrl: call<{ handle: string }, { url: string, expiresAt: number }>(),
  release: call<{ handle: string }, null>(),
})
```

This is the text-only baseline. `readRange` and `mediaUrl` are optional bindings. A deployment with only ordinary JSON need not expose either. Reuse the same byte-reader interface for a binary path. The control protocol never has to learn about file descriptors or shared memory.

A handle is an opaque reference to an authorized, versioned resource. Keep the durable document ID for reopening. On every read check the issuing authority, caller, grant lifetime, bounds and version. Pin a stable snapshot or reject changes so two reads can't silently splice versions. Revoke on release, expiry and owning-document teardown. A local grant never lets a cloud service open a path on the user's machine.

## Give the UI a pull reader

```ts
type ReadPart = (part: Part, signal: AbortSignal) => Promise<Uint8Array>

async function* readBytes(ref: FileRef, readPart: ReadPart, signal: AbortSignal,
                          start = 0, end = ref.size) {
  if (![start, end, ref.size].every(Number.isSafeInteger) ||
      start < 0 || start > end || end > ref.size) throw new RangeError()

  for (let offset = start; offset < end;) {
    signal.throwIfAborted()
    const length = Math.min(256 * 1024, end - offset)
    const part = { handle: ref.handle, version: ref.version, offset, length }
    const bytes = await readPart(part, signal)
    signal.throwIfAborted()
    if (bytes.byteLength !== length) throw new Error("Invalid range response")
    offset += length
    yield bytes
  }
}
```

```ts
// An archive parser only needs the final 64 KiB.
const start = Math.max(0, file.size - 65_536)
for await (const chunk of readBytes(file, readPart, signal, start)) {
  parser.push(chunk)
}
```

For a full copy, omit the bounds and `await writer.write(chunk)` inside the loop. Close the sink only on success. On failure abort the sink and release the grant in cleanup. `break` stops new reads. Abort interrupts the in-flight request. The host independently limits each request and simultaneous readers. Include temporary encoding copies in the limit.

At 256 KiB per call, a full 40 GiB transfer takes 163,840 round trips. A tail read takes one. The simple reader makes a good fallback and an awful bulk media transport. For sustained transfers, measure the target runtime and supply a binary stream or a small bounded read-ahead buffer behind the same iterator.

## Map it to each host

- **XHR JSON, WS text or C++ string bridge.** Decode one bounded base64 reply per call. This can ship with the first generic text adapter. Keep base64 out of whole-file payloads.
- **HTTP binary.** For `[1024, 2048)` request `Range: bytes=1024-2047`. Verify [206 and Content-Range](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Range_requests), version and representation before consuming. Cancel an unexpected full response without buffering it. Enforce the cap as bytes arrive.
- **WS only.** For high throughput, add correlated binary range replies or an adapter-specific binary stream. Bound outstanding requests and include the request ID in each binary reply. Don't stall all UI commands behind a whole file.
- **Native.** Prefer bounded binary responses where available, e.g. [Tauri IPC responses](https://v2.tauri.app/develop/calling-rust/). For Sweetview, a file-backed resource handler can serve authorized slices without opening a port. Keep the document and file lifetimes independent of queued native callbacks.
- **Media.** The provider mints a URL for the exact resource with an expiry. A player may need many ranges, so the grant must survive multiple requests. Serve on a separate data origin. Verify playback, seeking, cancellation and a stalled consumer on the actual engine. Until that path works, leave that capability absent. A deployment that permits a loopback server can use a scoped URL there.

A binary implementation may replace the entire `readBytes` helper. Its inputs and yielded `Uint8Array` values stay stable. Select a provider at setup. Never return raw binary to a descriptor promising JSON.

## Uploads

Prefer existing authenticated HTTP uploads or native import when the host already owns the file. Otherwise use `beginUpload`, `writePart` and `finishUpload` as calls. Bind the staging ID to its owner, enforce a real total quota and the expected offset before each write, and acknowledge the next offset. Pull more data only as the destination accepts it.

Publish the final file atomically after explicit completion and size verification. Empty files still finish. Abort or premature EOF leaves no partial published file. Expire abandoned stages, including a lost allocation reply. A dropped finish reply can follow a successful commit. Query by upload ID before retrying.
