# The 40 GB file

The question that changes the design is what the frontend wants to do with the file. Most requests never need all the bytes in JavaScript. One of them absolutely does.

| Goal | What the UI gets |
| --- | --- |
| Copy, hash, extract or transcode | Job ID, progress signal, result |
| Display a thumbnail | Small derived preview |
| Seek in audio or video | A scoped, seekable URL if this host provides one |
| Read an archive directory | The last few bounded ranges |
| Parse or save the entire file in JS | An async sequence of bounded byte chunks |
| Import a file owned by the browser | A staged upload, completed explicitly |

## A call for metadata and an optional byte reader

```ts
type FileRef = {
  handle: string
  size: number          // safe integer, bytes
  version: string
  mediaType: string
}

async function inspectTail(documentId: string, signal: AbortSignal) {
  const ref = await files.describe({ documentId }, { signal })
  if (!ipc.has(Files.readRange)) return ui.showMetadata(ref)

  const start = Math.max(0, ref.size - 65_536)
  const indexParser = makeIndexParser()
  for await (const bytes of files.read(ref, { start, endExclusive: ref.size, signal })) {
    indexParser.push(bytes)
  }
  return indexParser.finish()
}
```

`files.read` is a files-library helper over a bounded `readRange` operation. A byte-capable adapter can supply raw bytes directly. The universal fallback on a text-only bridge is an ordinary call carrying **one** encoded chunk. TypeScript callers always get `Uint8Array`. The transport cost stays local to that binding.

```ts
async function* read(ref: FileRef, opts: ReadOptions) {
  const { start = 0, endExclusive = ref.size, signal } = opts
  checkRange(start, endExclusive, ref.size)
  for (let offset = start; offset < endExclusive;) {
    signal.throwIfAborted()
    const length = Math.min(256 * 1024, endExclusive - offset)
    const chunk = await reader.readRange(
      { handle: ref.handle, version: ref.version, offset, length }, { signal },
    )
    if (chunk.byteLength !== length) throw new Error("Incomplete range")
    offset += length
    yield chunk
  }
}
```

`reader` is paired with the issuing authority. `checkRange` requires safe integers and `0 ≤ start ≤ endExclusive ≤ size`. The host independently enforces these bounds, the maximum length, grant owner, expiry and version on every request. Pin an immutable version or reject when it changes. Holding an open file alone doesn't stop in-place edits. Issue a new grant for another view. Persist a durable document ID instead of the handle.

For a full transfer, leave the bounds at their defaults and `await sink.write(bytes)` in the loop. No next request until that write completes. Close the sink on success, abort it on error and release the grant when finished. Breaking the loop stops new reads. Aborting interrupts the outstanding one. With no prefetch and one bounded request per reader, memory depends on chunk size and simultaneous readers, independent of file size. Cap both. Count encoded bytes and any bridge copies too.

### Choose an implementation by capability

- **Plain XHR JSON.** No bytes unless there's a real binding. A new JSON endpoint can serve a bounded base64 chunk where speed doesn't matter. A JSON-only product can also expose just metadata and host jobs.
- **HTTP byte endpoint.** For `[1024, 2048)` request `Range: bytes=1024-2047`. Verify [206 and Content-Range](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Range_requests), identity representation and version. Reject a full `200` before buffering it. Enforce the byte cap while reading the response body.
- **WS only.** A bounded binary reply correlated to a range request is enough. No interleaving ambiguity if each reply includes its request ID. A pre-existing socket speaking only JSON can use the same text fallback.
- **Bun + C++** can start with text chunks and then add a binary response path or a scheme handler for large data. Keep app-visible offsets, validation and cancellation unchanged. For media URLs test playback, seeking, cancellation and a stalled consumer on each engine. A stream of small native writes alone proves nothing about queued bytes.
- **Tauri or Electron.** Prefer bounded native binary replies when available. For example [Tauri's IPC response](https://v2.tauri.app/develop/calling-rust/) can return bytes. Use a dedicated media path for a player.

A 40 GiB sequential pass at 256 KiB per request takes **163,840 round trips**. A 64 KiB tail read takes **one**. The pull reader is a useful correctness baseline for every shell. For sustained throughput, measure on the actual bridge, then replace the reader with a native stream, a small bounded read-ahead window or a host-side job. The component still iterates over bytes. A base64 fallback is a poor default for playing video.

### Media and upload have different completion rules

A media URL must support the repeated range requests a player actually makes. Have the media provider mint the scoped URL, carry its expiry, and serve it from a data origin isolated from application code. Pass the provider to the storage service. An origin string alone can't sign anything. If a host can't do this, leave `mediaUrl` absent. A bounded reader still works.

For uploads, prefer the existing HTTP upload or a direct host import. On a socket or native bridge the same call pattern works in reverse.

1. `beginUpload({ name, size })` returns an owner-bound staging ID and a practical maximum chunk length. Enforce a real total storage quota before allocation and again before each write.
2. `writePart({ id, offset, ... })` accepts the next bounded chunk, checks the expected offset and returns the next offset. Await it before pulling another chunk from the source. A client never gets to supply an arbitrary destination path.
3. `finishUpload({ id, size })` verifies the total and commits atomically. An empty file still finishes. A lost finish reply is ambiguous. Look up the upload or resulting document before retrying.
4. Abort or early EOF discards staging without publishing a partial file. Expire abandoned stages server-side, including when the begin reply never reaches the client. Cancellation after commit can't undo it.

These are operations of a files service. A project with only `profiles.get` doesn't ship a stream state machine.
