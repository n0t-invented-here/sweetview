# The proofs

The design in this folder is not only written down. One library file, one
demo app and one frontend function were run three ways: in Bun, in a real
browser, and in real desktop windows.

| File | What it is |
|---|---|
| [ipc.ts](ipc.ts) | The library as a sketch: both ends, every web carrier, the iframe relay. About 1,200 lines, no dependencies, Web APIs only. |
| [app.ts](app.ts) | The demo app: a mod manager's profile editor. One contract, one backend, and **one frontend function that never names a transport**. |
| [page.ts](page.ts) | What a real page runs: that frontend function, in a top document and in each iframe. |
| [run.ts](run.ts), [browser.ts](browser.ts), [native.ts](native.ts) | The three runners. |
| [single-instance.ts](single-instance.ts) | A second start handing its command line to the first. |
| [types.ts](types.ts) | Mistakes the contract catches at compile time. |

All commands run from the repository root. Each prints tables and exits
non-zero if anything is not what the pages in this folder say.

## 1. Every transport, in Bun

```bash
bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/run.ts
```

Real sockets on a loopback port the OS picks. One backend, mounted three
ways; the same frontend function against each.

| Row | Reached by | call / stream / signal | Followed revisions | Stale write | Bad input | Sent to caller only | A stream, start to end | Backend saw |
|---|---|---|---|---|---|---|---|---|
| 1 | plain HTTP | yes / yes / no | 1, then 3 on asking again | `CONFLICT` | `BAD_INPUT` | | 0, 50, 100 | `http` |
| 2 | an event stream alone | no / no / yes | 1, 2 | | | | | `http` |
| 3 | HTTP + an event stream | yes / yes / yes | 1, 2, 3 | `CONFLICT` | `BAD_INPUT` | 1 | 0, 50, 100 | `http` |
| 4 | a WebSocket | yes / yes / yes | 1, 2, 3 | `CONFLICT` | `BAD_INPUT` | 1 | 0, 50, 100 | `ws` |
| 5 | HTTP calls + WebSocket signals | yes / yes / yes | 1, 2, 3 | `CONFLICT` | `BAD_INPUT` | 1 | 0, 50, 100 | `http` |
| 6 | a desktop window's pipe | yes / yes / yes | 1, 2, 3 | `CONFLICT` | `BAD_INPUT` | 1 | 0, 50, 100 | `native`, window `main` |
| 7 | an iframe relayed through that window | yes / yes / yes | 1, 2, 3 | `CONFLICT` | `BAD_INPUT` | 1 | 0, 50, 100 | `native`, window `main`, frame `sidebar` |
| 8 | an old REST API wrapped by hand | yes / no / no | 1, then 3 | `CONFLICT` | | | | |
| 9 | that API + an event stream | yes / no / yes | 1, 2, 3 | `CONFLICT` | | | | `http` |

How to read it:

- **Followed revisions.** Revision 1 is the profile as found, 2 is the page's
  own write, 3 is an edit made by another window during the run. With
  signals the page hears all three. Without them (rows 1 and 8) it reads
  once and reads again, and that is the same frontend function taking its
  `ipc.has()` branch.
- **Row 1** is plain HTTP and nothing else: calls and a stream work, signals
  are simply not there.
- **Row 2** has no calls at all and still shows the profile, because the
  signal's first value is the current state.
- **Row 3** is worth a second look: a call over HTTP and a signal over the
  event stream are recognised as one page, so a value sent "to the caller
  only" arrives.
- **Rows 8 and 9**: the old server is untouched. Row 9 adds live updates to it
  without changing it.
- Also checked: in every row with signals, a second listener with another key
  heard only its own first value; in rows 1 and 3 to 7, leaving a stream's
  loop early stopped the backend's generator; in every row, a member the
  backend does not serve failed with `UNSUPPORTED` before anything was sent;
  and in rows 1 and 3 to 7, a ranged read of a 1 MiB file by URL returned
  `206` and the right ten bytes.

Then four behaviours on their own:

| | Observed |
|---|---|
| **10. The server drops the WebSocket mid-run** | The stream that was in flight threw `DISCONNECTED` and was not started again. A call made during the gap failed with `OFFLINE` and was not sent. State went `reconnecting → open`. The `on` listener heard `1, 1, 2`: the profile, the profile again after it listened again by itself, then the next edit. |
| **11. The `context()` hook** | With the token, `ctx.user` reached the handler over a WebSocket, over HTTP and in memory. Without it, the WebSocket and the HTTP call were both refused with `UNAUTHENTICATED`. |
| **12. A capability switched off in a test** | The same backend in memory with signals off: `has(get)` and `has(progress)` true, `has(changed)` false. |
| **13. A slow reader holds a fast stream back** | A stream able to produce a million items was read slowly. The backend never got more than 60 items ahead of the reader over a WebSocket or a window's pipe (the window is 64), and 92 ahead through a relayed iframe (two hops, 128). |

## 2. A real browser

```bash
bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/browser.ts
```

Starts headless Edge or Chrome three times with throwaway profiles
(`BROWSER=<path>` picks another). The pages load `ipc.ts`, `app.ts` and
`page.ts` themselves, with the types stripped.

- **One page** runs rows 1 to 5 above with the browser's own `fetch`, event
  stream and `WebSocket`. Same results as in Bun.
- **Window A** connects over HTTP + an event stream and relays for three real
  iframes. **Window B** connects over a WebSocket and does the same.

| Document | Transport it reports | Backend saw | Result |
|---|---|---|---|
| A | `http+sse` | `http` | as row 3 |
| A's iframes `a`, `b`, `c` | `frame` | `http`, frame `a` / `b` / `c` | as row 3, through A's one event stream |
| B | `ws` | `ws` | as row 4 |
| B's iframes `a`, `b`, `c` | `frame` | `ws`, frame `a` / `b` / `c` | as row 4, through B's one socket |

All eight documents also follow one shared profile. The runner edits it once
all eight are listening, and every one of them sees `1, 2`.

The script ends the browser processes it started and removes their profile
folders.

## 3. Real desktop windows

```bash
bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/native.ts
```

Two real windows open for a few seconds. This uses the webview library this
repository ships, **with nothing added to it**: `webview_bind`,
`webview_eval` and `webview_init` are the bridge. The backend is in the same
process; the IPC has no listening port.

| Step | Observed (Windows, WebView2) |
|---|---|
| Two windows, three iframes each | All eight documents ran the full frontend function (calls, a stream, signals) with the same results as row 6 and row 7. The backend saw `native:w1`, `native:w1:a`, … and held two clients, one per window. All eight saw the shared profile's edit. |
| A window navigated to a new document | The page said `hello` again on the same bridge. The backend dropped the old document; the new one, and a new iframe in it, ran clean. No native "navigated" hook is used. |
| A window closed | The other window navigated, relayed for an iframe and ran everything again. |
| A big file | A page at `http://webview.localhost` read bytes 2 to 11 of a 1 MiB file from the loopback file URL: `206`, the right ten bytes. |
| The shell's own service | The top document listed the windows. An iframe relayed with an allow-list could not. |

## 4. One instance

```bash
bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/single-instance.ts
```

The script starts itself a second time, from another directory, with other
arguments. The second process hands over `["--open", ".\\saves\\one.ess",
"second start"]` and its own working directory over a named pipe (a Unix
socket elsewhere) and exits; the first receives both. No C++, no TCP port.

## 5. Types

[types.ts](types.ts) is type-checked, not run (its header has the command).
Eighteen `@ts-expect-error` lines are mistakes the contract catches. Among
them: a wrong input, a missing input, a wrong result type, a keyed signal
without its key, a missing handler, an emit with the wrong value, and the
three that keep the lifetimes apart:

- **a stream cannot be listened to with `on`**, so a dropped connection can
  never start a run again;
- a stream cannot be emitted to;
- a signal cannot be fed by a generator.

If any of the eighteen stopped being an error, the type check would fail.

## What these do not prove

| Not run | Why it matters |
|---|---|
| macOS | The real-window proof ran on Windows only. The same script should run on macOS unchanged. |
| The backend in a Worker | `native.ts` keeps the backend on the UI thread, under `runEventLoop`. The bridge is the same with a Worker; the thread hop is not exercised here. |
| Electron, Tauri, wry, Qt | Written from their documentation in [../hosts.md](../hosts.md). |
| A second language | No Rust backend exists. The wire is small; nobody has implemented it twice. |
| Load | Nothing here measures throughput, and the sketch has no size limits. |

What the sketch leaves out, described in the guides: returning the existing
client when `createIpc()` is called twice inside a shell, `ipc.reconnect()`,
an `origins` allow-list, and the `Shell` service itself.
