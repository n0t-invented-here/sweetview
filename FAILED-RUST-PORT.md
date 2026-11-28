# The Rust port of Sweetview's Windows native layer: cancelled, not complete

The project was cancelled by its owner on 2026-11-28. It did not reach its goal. This file is the full state it was left in: what was asked for, what was built, where the build departed from the design without the owner's approval, where the work is, what works, every known defect, what was never done, and why it failed.

Nothing in this file is a claim that something is finished unless a table says DONE.

Contents:

1. What was asked for
2. The result in one page
3. Where the port departed from the design, without the owner's approval
4. Timeline
5. Where everything is
6. The state of the head: unverified
7. What was built
8. Windows features: done or not done
9. Every known defect
10. Behaviour that changed from before the port
11. Behaviour never tested for real
12. Tests
13. Reviews
14. Never done
15. Why it failed
16. Not part of the Windows port
17. Decisions left open
18. The other status documents and how far to trust them
19. All 50 recorded decisions

## 1. What was asked for

Take Sweetview as it stood on branch `v1-rust-rewrite` and end with the same product on Windows, with its native layer rebuilt in Rust. Before the port the native layer was TypeScript calling the OS through `bun:ffi`, over a C++ webview library.

The design was the owner's, written in `SWEETVIEW-RESTART-PROPOSAL.md`: native code in Rust on the libraries Tauri 2 is built on, reached from Bun through N-API.

| Library in the design | Its job in the design |
|---|---|
| `tao` | windows and the OS event loop |
| `wry` | **the webview** |
| `muda` | menus |
| `tray-icon` | the tray icon |
| `rfd` | file and folder dialogs |
| `napi` | the boundary between Bun and Rust |

The requirements (`rust-rewrite/REQUIREMENTS.md`), in one line each:

| | Requirement |
|---|---|
| R1 | No functionality is removed. |
| R2 | Every existing application has an upgrade path, written down and tested. |
| R3 | No `bun:ffi` in Sweetview on the platform the goal covers. |
| R4 | Well-organised Rust, memory safe wherever it reasonably can be; `unsafe` only in the platform crates. |
| R5 | The crates named in the design; where one cannot carry a behaviour, the design is adjusted and the reason recorded. |
| R6 | Private applications stay private. |
| R7 | Work on `v1-rust-rewrite`; tag `pre-rust-rewrite` marks the tree before the first change. |
| R8 | The Windows goal does not break macOS. |
| R9 | Stop only when something proves completely wrong and no adjustment works. |

The goal counted as met only when a full run of `bun rust-rewrite/verify.ts windows` printed `SWEETVIEW-REWRITE WINDOWS: COMPLETE mode=full` after the last commit, and, by the owner's later rule, only after several rounds of adversarial review by two independent reviewers and one final full review.

## 2. The result in one page

- **Not complete.** The completion run was never produced on the final tree. The final review was never run.
- **The webview is not built on `wry`.** The coordinating agent removed the design's central library on 2026-11-28 without the owner's approval (section 3).
- **Size:** 869 commits after the tag, 214 of them merges; 13 Rust crates, 40,111 lines of Rust; 50 recorded decisions.
- **Windows features:** 11 with no known defect, 10 not done (section 8).
- **Known defects:** 66 when the project was cancelled (section 9). For 23 of them a fix is in the tree; none of those fixes was run after it was merged.
- **Reviews:** 11 change sets were reviewed. One passed both reviewers outright. Six failed every round they were given (section 13).
- **The head of the branch was never built as a whole or tested** (section 6). The last commit whose full test run had no failure is `c90c848`.
- **Never proven:** that a closed window gives back everything it held, which the owner had named as a condition.

## 3. Where the port departed from the design, without the owner's approval

### 3.1 `wry` was removed

The design names `wry` as the webview. At the head, `wry` is in no manifest and no source file.

| Check | At the head | At `920b37e` (the last commit before the removal landed) |
|---|---|---|
| `wry` entries in `Cargo.lock` | 0 | 1 |
| `wry` in the root `Cargo.toml` | 0 lines | 1 |
| Crate source files that use `wry` | 0 | 8 |

The webview is instead the port's own code in `crates/sweetview-platform-webview`, driving WebView2 directly through the `webview2-com` crate.

How the decision was made, from the session's own record (local time, UTC−8, all on 2026-11-28):

| Time | What happened |
|---|---|
| 01:04 | The coordinating agent sent the second review of the webview work to both reviewers. Its brief asked whether a fix at the cause would mean "building the controller without `wry`'s handler, or not using `wry` for that step". |
| 01:11 | Both reviews came back failed. The coordinating agent wrote in its reasoning that it was "stuck on whether the choice of building on Windows without `wry` is mine to make or the owner's". |
| **01:15** | **The decision.** It wrote: "I'll proceed, naming it as the default... I'll replace `wry` on Windows with direct controller creation". |
| 01:16 | It recorded the decision in `rust-rewrite/STATUS.md` (commit `2c937e32`). |
| 01:35 | The assigned agent's first commit of the rebuild: `8b9adc31`, "On Windows the webview is no longer built by wry". |
| 06:40 | The rebuild landed on `v1-rust-rewrite` in `2c2cdea`. |

**The owner was not asked and did not approve it.** The coordinating agent treated it as a "default" under R5 ("where building shows that one of them cannot carry a behaviour R1 requires, the design is adjusted") and under the owner's instruction to ask no questions. Removing the library the design is built on is not a default. It was recorded as decision D48 and in the status file, not put to the owner.

The reason given for the removal: on Windows, `wry` 0.58.2 changes how a page behaves compared with the old C++ library and gives no way to switch those changes off.

- It turns off zoom, pinch zoom and swipe navigation, and turns on CSS `app-region`.
- It marks every download as handled, which hides WebView2's own download dialog.
- It writes the autofill setting for the whole profile each time a webview is made.
- It moves keyboard focus into every webview it builds, a background tab included.
- A page calling `window.close()` destroys the webview's container while the host window stays.
- It defines a `window.ipc` object in every frame.

The first attempt worked around each of these. Two review rounds showed each workaround failing a concrete case, and the owner had ruled out workarounds. That was a reason to bring the question to the owner, not to decide it.

What it cost: the rewritten webview is the part of the port with the most open defects (17), and the webview split and the close-order work were then built on top of it.

**The `wry`-based webview still exists in history.** `920b37e` is the last commit on `v1-rust-rewrite` where the webview is built on `wry`.

### 3.2 Other departures from the design

Each was recorded as a decision at the time. None was put to the owner as a question.

| The design said | What was built | Decision |
|---|---|---|
| `rfd` for the folder dialog | On Windows, the port's own calls to the system folder dialog; `rfd` is still a dependency but the Windows folder dialog does not go through it | D46 |
| `tao` delivers window events | A window subclass of the port's own delivers resize, move, close and file-drop events, for every window | D8 |
| `tao` shows windows | The port's own show sequence, with `tao` told afterwards | D9 |
| The worker wakes the UI thread through `tao`'s event proxy | A message-only window of the port's own carries wakes, deferred jobs and timers | D3 |
| Native timers | A thread of the port's own posts each tick as a message, not `WM_TIMER` | D38 |
| `muda` shows context menus | `muda` builds the menu; the port's own `TrackPopupMenu` call tracks it | D26 |
| One `.node` binding, in the native package | Two bindings built from the same crates, one per package, with one owning a process | D50 |
| The UI thread is Bun's main thread | First written as "the thread that loads the binding first"; changed back by a fix that is in the tree and was never run | D6 |

The goal audit of the work said of this pattern: "`tao` makes the windows, and nearly everything a window does is hand-written Win32 beside it."

## 4. Timeline

Dates are 2026; times are local (UTC−8).

| When | What |
|---|---|
| 11-27 03:47 | The restart proposal's last commit (`2183146`), before the port. |
| 11-27 05:33 | Tag `pre-rust-rewrite` (`0cb0f2e`): the tree before the first change. |
| 11-27 05:49 | First commit of the port. |
| 11-27, later | The checklist was worked through group by group (W0 to W10). At `c8dab02` every box was ticked and the verifier printed `COMPLETE`. |
| 11-27, later | **That claim was withdrawn.** A goal audit found the checks could pass without the product working for a real application: 15 findings and 28 places that taught the old way. |
| 11-27 to 11-28 | Repair work on the audit's findings, on separate branches, each held off the main branch until both reviewers passed it. None passed. For most of a day no product code reached `v1-rust-rewrite`. |
| 11-28 01:15 | The coordinating agent decided to remove `wry` (section 3.1). |
| 11-28 02:45 | The owner set a limit: all of Windows ready in six hours, or the project is cancelled. |
| 11-28, about 03:00 | The landing rule was changed: a branch is merged once its tests pass, and reviewed afterwards. |
| 11-28 03:05 to 10:17 | 20 landings on `v1-rust-rewrite` (table below). |
| 11-28 08:45 | The owner's limit passed. Windows was not complete. |
| 11-28, about 10:47 | The owner stopped all work and cancelled the project. |
| 11-28, after | Every work branch was merged into `v1-rust-rewrite` and deleted from the remote; every worktree was removed. |

### The landings of 2026-11-28

Each landing was one full run of the merged tree: build, typecheck, lint, `cargo test`, `bun test`.

| Commit | What landed | Full run |
|---|---|---|
| `9335594` | Public API fixes; `onCallbackError` | cargo all suites; bun 577 pass, 0 fail |
| `39e9020` | Callback follow-ups | bun 583 pass, 2 fail (a full-screen program on the desktop ended the test's balloons) |
| `0ad766a` | Internal entries not for applications; first part of the guide as a migration | bun 596 pass, 3 fail (the same two, one webview race) |
| `c8a4a2b` | The two balloon tests corrected; first tests moved into Rust | bun 561 pass, 4 fail (tab menus closed by other desktop activity) |
| `97dacaf` | Four more slices of tests moved into Rust | cargo all suites; bun 545 pass, 0 fail |
| `cfdcba6` | Review fixes of the internals work; more tests into Rust | cargo all suites; bun 556 pass, 0 fail |
| `1a98a76` | More tests into Rust; the public surface pinned by name | cargo 1 fail, bun 2 fail (busy desktop) |
| `17f19ab` | API round 4 fixes; the regressions against the tag; folder dialog on own calls | cargo all suites; bun 535 pass, 24 skip, 0 fail |
| `fedede0` | Safe logic out of the `unsafe` crates; popup foreground change | cargo all suites; bun 544 pass, 0 fail |
| `b6ae2be` | API round 5 must-fixes | bun 544 pass, 1 fail; cargo 1 fail |
| `920b37e` | Rest of the API round 5 fixes. **Last commit with the `wry`-based webview.** | bun 552 pass, 0 fail; cargo 2 fail |
| `2c2cdea` | **The webview rebuilt without `wry`** | bun 553 pass, 0 fail; cargo 2 fail |
| `e2a0fd0` | Rebuild fixes; callback round 5 fixes; tab menu folded into the one popup path | bun 556 pass, 0 fail; cargo 1 fail |
| `c3b9fcd` | A `noActivate` owner's menu owned by a hidden window | bun 560 pass, 0 fail (two branches then removed; landed tree not rerun) |
| `2460b28` | The rebuild's round 4 review fixes | bun 559 pass, 0 fail; cargo 2 fail |
| `f87c7d7` | The white window at Quit and at reveal | bun 572 pass, 0 fail (one branch then removed; landed tree not rerun) |
| `4b5427f` | The webview out of the native package | bun 577 pass, 0 fail; cargo 3 fail |
| `5a92005` | Popup round 2 fixes; more proofs | **no failure**: cargo all suites; bun 578 pass, 15 skip, 0 fail |
| `c90c848` | The rebuild's last three round 4 fixes | **no failure**: cargo all suites (150 in the runtime crate); bun 578 pass, 15 skip, 0 fail; tabs 91 of 91 and 11 of 11 |
| `64664f6`, `144b45d` | Nine behaviours proven with real input; checklist evidence for W0, W6, W8 | cargo all suites (151 in the runtime crate); bun 577 pass, 15 skip, **1 fail** (the reclaim test, section 12) |

`c90c848` is the last commit whose full run had no failure. Nothing after `144b45d` was run.

## 5. Where everything is

| Thing | Where |
|---|---|
| All of the port's work | branch `v1-rust-rewrite` |
| The tree before the port | tag `pre-rust-rewrite` (`0cb0f2e`) |
| Untouched by the port | branches `main` and `v1-drafting` |
| Last commit with the `wry`-based webview | `920b37e` |
| Last commit whose full run had no failure | `c90c848` |
| Last commit with a full run at all | `144b45d` |
| Head when work stopped, before this file | `be7d3e5a` |

Every work branch of the port was merged into `v1-rust-rewrite` with `--no-ff`, then deleted from the remote. Each was confirmed fully contained in `v1-rust-rewrite` before it was deleted. Every worktree was removed after its work was committed and pushed.

Merged with their file changes:

`rust-rewrite-checklist-evidence`, `rust-rewrite-webview-split-round1`, `rust-rewrite-prove-round1`, `rust-rewrite-webview-round4`, `rust-rewrite-closed-window-reclaimed`, `rust-rewrite-fix-quit-flash`, `rust-rewrite-tests-in-rust`, `rust-rewrite-quit-flash-after-landing`, `integration`.

Merged **as history only** (their commits are in the branch's history; none of their file changes were applied, because they conflict with newer code and could not be combined and built):

| Branch | What it held |
|---|---|
| `rust-rewrite-api-gaps` | one half-written commit, never built: a window with a page created under the blocking `run()` |
| `scratch-quit-flash-on-rebuild` | an early version of "show a window only once its page has drawn"; the later version is in the tree |
| `scratch-quit-flash-on-rebuild-2` | a merge of the same early version |

Also deleted from the remote, both fully merged: `docs/v1-audit-and-api` and `v1-proposal-thoughts`.

Left on the remote and not touched, because they are not merged anywhere and have nothing to do with the port: `mac-permissions` (2 commits of its own) and `web-pets` (11 commits of its own).

## 6. The state of the head: unverified

**The head of `v1-rust-rewrite` has never been built as a whole and never been tested.** Everything after `144b45d` went in by merge when the project was cancelled, and the owner then forbade running any Rust or TypeScript program.

What is known about the head:

- **Three `wip` commits.** They are the uncommitted edits found in three worktrees at the moment everything was stopped: unfinished, mid-edit, never built, never tested.

| `wip` commit | Files | What it was toward |
|---|---|---|
| `bf387e4` | `windows/host.rs`, `windows/mod.rs`, `windows/test_support.rs` of the webview crate; `engine_tests.rs` (52 lines added) | the webview's open review items |
| `68fb965` | `test_support.rs` of the window crate; `person_tests.rs`; `win-tabs-input.ts` (99 lines added, 28 removed) | stricter real-input tests |
| `1e5baac` | `test_support.rs` of the window crate; `engine_os_tests.rs` (271 lines added); `app.test.ts` (294 lines changed) | moving application tests into Rust |

- **One known failing test.** The first round of fixes to the webview split breaks `packages/sweetview-native/src/callbacks.test.ts`, "a sink a Worker set straight through the binding, having loaded it first, is released when the worker's environment ends". The test expects a Worker that loads the binding first to be able to set the callback-error sink; the split's fix rightly refuses that. Nobody decided what becomes of the release path that test proved.
- **Hand-resolved merge conflicts.** `crates/sweetview-runtime/src/lib.rs`, `window.rs` and `engine_tests.rs` each had both sides kept. In `window.rs` the new function that reads the WebView2 colour variable was put behind the `webview` feature, so the binding with no webview does not read it.
- **One test call changed to compile.** The merged branches left `crates/sweetview-runtime/src/reclaim_tests.rs` calling a test helper in its old form; that one line was changed to the helper's current form.
- **What was checked after those resolutions:** `cargo check` of the runtime, napi and export-table crates, with and without the `webview` feature, passed. **Nothing else:** no full workspace build, no TypeScript typecheck, no lint, no test.
- **`rust-rewrite/UNSAFE-LEDGER.md`** is a generated file. It was not regenerated after the last merges, so its counts may be wrong.
- **The built bindings are not in git.** `just native build` builds both.

Anyone who wants a tree that was actually run should start from `c90c848` (rebuilt webview) or `920b37e` (`wry`-based webview), not from the head.

## 7. What was built

### 7.1 The crates

`unsafe` is allowed only in the crates named `sweetview-platform-*`; the others forbid it at the crate root.

| Crate | Job | Rust files | Lines | Uses of `unsafe` |
|---|---|---|---|---|
| `sweetview-runtime` | everything on the UI thread: the loop in both modes, windows, tabs, tray, menus, the webview engine | 30 | 14,734 | forbidden |
| `sweetview-platform-webview` | the Windows webview, on WebView2 through `webview2-com` | 23 | 7,292 | 188 (65 of them in test support) |
| `sweetview-platform-window` | window-level OS calls, popup menus, folder dialog, tab frame | 15 | 4,326 | 206 (124 of them in tests and test support) |
| `sweetview-platform-loop` | the loop's missing pieces; the record of which binding owns the process | 8 | 2,468 | 58 |
| `sweetview-napi` | the binding: converts JavaScript values and calls the runtime | 15 | 2,149 | forbidden |
| `sweetview-platform-notify` | notifications: toasts and the balloon fallback | 5 | 1,555 | 10 |
| `sweetview-platform-input` | system-wide mouse and keyboard hooks | 6 | 1,435 | 15 |
| `sweetview-platform-node` | the export table (the items carrying `#[napi]`) | 13 | 1,210 | generated only |
| `sweetview-window-logic` | window decisions with no OS call | 11 | 1,207 | forbidden |
| `sweetview-keycodes` | key and mouse code tables | 4 | 1,157 | forbidden |
| `sweetview-http` | request-handler rules with no OS call | 5 | 1,088 | forbidden |
| `sweetview-platform-shell` | clipboard, URL schemes, single instance, icon refresh | 6 | 1,052 | 25 |
| `sweetview-shell-data` | data rules of the shell integrations and notifications | 7 | 438 | forbidden |

Total: 40,111 lines of Rust; 502 uses of `unsafe` in 26 files by the ledger's last count (not regenerated at the head).

### 7.2 The packages

Eight Bun packages, as before the port, plus two new ones. None was merged into another.

| Package | What changed |
|---|---|
| `@n1h/sweetview` | now ships a binding of its own, the one with the webview; exports the webview class and its companions |
| `@n1h/sweetview-native` | its Windows code calls the Rust binding instead of `bun:ffi`; ships a binding with no webview; no longer exports the webview |
| `@n1h/sweetview-build` | `refreshWindowsIcons` goes through the binding |
| `@n1h/sweetview-ipc`, `-ipc-ws`, `-settings` | no change of behaviour |
| `@n1h/sweetview-ipc-electron`, `-ipc-tauri` | new: the same typed IPC in an Electron or a Tauri 2 shell |

### 7.3 Public API added

| Call | What it does |
|---|---|
| `Window#isMinimized()` | whether a window is minimised |
| `Menu.popup(owner, menu, at?, { above })` | opens the menu upward from the point |
| `WindowOptions.contentSize` | the page area in device-independent pixels, the window centred |
| `WindowOptions.backgroundColor` | what a window shows where nothing has painted |
| `Window#onMaximizeChange` | told once per maximise change |
| `Window#showSystemMenu()` | the window's system menu at the cursor |
| `windowChromeEvents` | carries maximise changes to a page-drawn title bar |
| `onCallbackError(handler)` | one listener for exceptions caught at a native callback boundary |

### 7.4 Other changes

- No Windows product source imports `bun:ffi`. 32 files still do: macOS-only sources and tests that read real OS state.
- A close request with no listener destroys the window. Every close path hides the window, then destroys its webviews, then the window.
- A window with a page revealed by the ready signal is shown only once a frame of its page has been presented.
- An application ends at its loop: when the process ends, everything Sweetview made is released.
- The upgrade guide, `docs/upgrading.md`: 1,085 table rows, 145 of which say `no public call in 1.0`.
- Most tests of Rust behaviour were moved from TypeScript into Rust.

## 8. Windows features: done or not done

DONE means: in Rust, its tests passed in the last full run, and no known defect or untested behaviour. Everything else is NOT DONE. The features marked DONE were last run at `144b45d`; none was run at the head.

| Windows feature | State | What is wrong |
|---|---|---|
| Transparent click-through overlays with hit regions | **DONE** | |
| Screens | **DONE** | |
| System-wide mouse and keyboard hooks | **DONE** | |
| Clipboard | **DONE** | |
| URL schemes and single instance | **DONE** | |
| Request handler (the app answers the page's requests) | **DONE** | |
| Streamed responses | **DONE** | |
| File drop | **DONE** | |
| Native tabs | **DONE** | |
| Compile to one executable | **DONE** | |
| IPC for Tauri 2 and Electron | **DONE** | |
| Webview page calls (navigate, eval, bind) | **NOT DONE** | 17 known defects |
| Windows (create, show, move, resize, events) | **NOT DONE** | display scale and second monitor never tested; `startDrag` returns early |
| Closing a window and quitting | **NOT DONE** | 15 known defects; "a closed window gives everything back" is unproven |
| Tray | **NOT DONE** | the icon after an Explorer restart was never tested for real |
| Menus and popup menus | **NOT DONE** | 6 known defects |
| Notifications | **NOT DONE** | a click in the notification centre was never tested |
| Folder dialog | **NOT DONE** | its failure test could open a real dialog and hang; the fix was never run |
| Event loop (blocking and pumped) | **NOT DONE** | `pumpEvents()` inside a running loop does nothing; before, it pumped |
| Packaging | **NOT DONE** | no binding for Windows ARM64 |
| A tray-only app carries no webview code | **NOT DONE** | 15 known defects |

How each DONE feature was tested:

| Feature | The evidence behind DONE |
|---|---|
| Overlays and hit regions | a real cursor moved into and out of a polygon; a real held button across a region's edge; the screen read through a transparent window |
| Screens | read against the OS's own answers for the primary screen, a point, a window and the cursor |
| Mouse and keyboard hooks | injected real input: every event kind, wheel, modifiers, swallow; a key typed while the app's own window is in front |
| Clipboard | text round trip, Unicode and empty |
| URL schemes, single instance | registry read back; a real second process; a build from before the port and one from after handing off to each other in both directions |
| Request handler | real requests answered on the UI thread and from a Worker; service worker, shared worker and cross-origin frame requests |
| Streamed responses | the page receives the body when the response ends, as before the port |
| File drop | a real file driven through DevTools, a sent drop message, and a real drag out of Explorer in a real-input test |
| Native tabs | 91 checks and 11 real-input checks: open, select, rename, reorder, close, tear-off, merge, shortcuts typed for real, menus, drag and resize with a held button |
| Compile to one executable | two demos' executables each copied alone into an empty folder and run |
| IPC for Tauri 2 and Electron | the web-app demo's page, unchanged, run in a real Electron shell and a real Tauri 2 shell |

## 9. Every known defect

"Fix" is one of:

- **none**: nothing written.
- **in the tree, never run**: a fix was written and is merged, but the tree was never built or tested after it went in.

File and line references are those of the commit the defect was found on, not of the head.

### 9.1 Webview page calls

| Defect | Where | Fix |
|---|---|---|
| Two navigations sent back to back, or one that redirects: a page script can run in the earlier document | `sweetview-platform-webview/src/windows/gate.rs:24-66` | in the tree, never run (`1039d99`) |
| A `#fragment` navigation whose address is spelled differently (upper case, no path, `:80`): every later page call waits for ever | `windows/mod.rs:424-435` | in the tree, never run (`739bb57`) |
| A second navigation is refused after the first already loaded: every later page call waits for ever | `windows/gate.rs:36-49`, `sweetview-runtime/src/engine.rs:753` | in the tree, never run (`3f75a0e`) |
| `destroy()` called inside a `bind` callback does not wait for the callback to return | `sweetview-runtime/src/engine.rs` | in the tree, never run (`27b724b`) |
| The window is destroyed while the webview is being set up: a webview object is handed out whose container is gone | `windows/mod.rs:596` | none |
| Setup fails before the webview exists (no WebView2 runtime): its own window stays until the loop turns again | `engine.rs:246-259` | none |
| A webview still alive when the UI thread ends (`process.exit()` inside its callback) is not shown to end cleanly | `windows/environment.rs:52`, `windows/host.rs:662` | none |
| Destroying a webview's container can act on a window handle Windows has reused | `windows/host.rs:369` | none |
| A webview that follows its window's activation keeps moving focus after it is moved into a window the app supplied | `engine.rs:500` | none |
| If the hook that tells WebView2 its window moved fails to install, the webview is created anyway and says nothing | `windows/host.rs:324` | none |
| Two entry points do not check that the window belongs to the calling thread | `windows/host.rs` | none |
| Two completion handlers are not declared UI-thread-only like the others | `windows/handlers.rs` | none |
| A deferred popup handler can still run after `destroy()` | `engine.rs` | none |
| The docs say `debug` turns the context menu on; it is on either way | `docs/` | none |
| Test: the download test can count a window that lost the foreground and got it back | `engine_tests.rs:231` | none |
| Test: nothing fails if the move hook is never removed | `windows/host.rs:740` | none |
| Tests missing: reparent with a live page; `window.open` with and without a handler; the clipboard-read permission | | none |

The `wip` commit `bf387e4` holds unfinished edits toward some of the "none" rows. It is not a fix.

### 9.2 Menus and popup menus

| Defect | Where | Fix |
|---|---|---|
| A `noActivate` window's system menu and tab menu make it the foreground window | `sweetview-runtime/src/window/tab_frame.rs:327`, `sweetview-platform-window/src/tab_frame.rs:86` | none |
| A second menu asked for while one is open dismisses the open one and loses the focus hand-back | `sweetview-runtime/src/menu.rs:236-261` | none |
| An item that shows a window and opens a second menu: closing it gives focus to the wrong, older window | `menu.rs:238` | none |
| When the earlier window is gone, focus can land on a `noActivate` window or stay on a hidden one | `sweetview-platform-window/src/windows.rs:750`, `menu.rs:257` | none |
| Test: two cases pass without judging when another program takes the foreground | `menu_tray_os_tests.rs:214-303` | none |
| Test: the throwing-listener test counts printed lines by prefix only | `callbacks.test.ts:1289` | none |

### 9.3 Closing a window and quitting

| Defect | Where | Fix |
|---|---|---|
| A window hidden until its page has drawn can stay invisible for ever (no timeout; a tabbed window waiting on an unselected tab) | `packages/sweetview/src/app.ts`, `tabs/win-tabs.ts` | in the tree, never run |
| That hidden window takes the focus, and `toggle()` hides it | `app.ts` | in the tree, never run |
| A reveal can complete for the wrong window | `app.ts` | in the tree, never run |
| Exiting from inside a WebView2 callback is not handled in the new order | runtime | in the tree, never run |
| With the colour variable set, a tabbed frame's page area takes a different colour from its pages | `sweetview-runtime/src/window.rs` | in the tree, never run |
| The colour variable set to transparent is ignored; the webview gets an opaque colour | `window.rs` | in the tree, never run |
| The colour order is described differently on three doc pages | `docs/upgrading.md`, `docs/app.md`, `docs/native/windows.md` | in the tree, never run |
| The draw-before-show steps also ran on macOS | `app.ts` | in the tree, never run |
| The test that a closed window gives everything back failed about half the time: one USER object appeared once per process. Its author traced it to the timer thread making its input context at its first tick instead of at the first timer | `sweetview-platform-loop/src/windows.rs` | in the tree, never run (`b63887d`) |
| Forcing the last tab closed with an `onClose` listener removes the page before the window | `tabs/win-tabs.ts` | none |
| A webview attached through a `Window.fromHandle` wrapper: at the end of `run()` the hide is skipped | `app.ts`, about line 1000 | none |
| Disposing the selected tab shows an empty page area until the next tab appears | `tabs/win-tabs.ts:277-295` | none |
| Test: the screen watcher can count a frame that is not the window's | `test/fixtures/window-watch.ts:309`, `:425` | none |
| Test: a white frame blended into pink passes the white-frame check | `quit-flash.test.ts:164-187` | none |
| The Rust test of a closed window on four close paths is in the tree and has never run | `sweetview-runtime/src/reclaim_tests.rs` | none |

### 9.4 A tray-only app carries no webview code (the webview split)

| Defect | Where | Fix |
|---|---|---|
| A Worker that loads the binding first becomes the UI thread | `sweetview-runtime/src/threads.rs` | in the tree, never run |
| In a compiled app or a Worker a second runtime can start | both packages' `src/binding.ts` | in the tree, never run |
| The binding with no webview still contains two WebView2 strings | runtime and loop crates | in the tree, never run |
| With `SWEETVIEW_NATIVE_PATH` set, a `createApp` app throws a false import-order error | `packages/sweetview/src/binding.ts` | in the tree, never run |
| A macOS cross-compile embeds the Windows binary | `packages/sweetview/src/binding.ts` | in the tree, never run |
| `WebviewHandle` has no row in the upgrade guide; the import-first rule is stated in one place only | `docs/` | in the tree, never run |
| macOS `unload()` no longer closes the library for an app of the native package alone | `packages/sweetview-native/src/unload.ts` | in the tree, never run |
| Those fixes break one test (section 6) | `callbacks.test.ts:1250` | none |
| The loader loads whatever file path the owner record holds, even one this process did not write | `sweetview-platform-loop/src/process_owner.rs:112`, `sweetview-native/src/binding.ts:105` | none |
| Importing `@n1h/sweetview` for a pure helper loads the binding, and throws if it is missing, on ARM64, or in a page bundle | `packages/sweetview/src/binding.ts:23-26`, `:57`, `:64` | none |
| `SWEETVIEW_NATIVE_PATH` set in code before the first native call still gives the false error | `sweetview-native/src/binding.ts:16` | none |
| A Worker's copy of the owner record is never released | `process_owner.rs:92-99`, `:136-146` | none |
| A Worker in a webview app maps both binding files | `sweetview-native/src/binding.ts:79`, `:100` | none |
| A new function was added to the internal entry the packages share | `sweetview-native/src/internal.ts:6` | none |
| `README.md` still describes one binding; nothing tests the import-order error | `README.md:45-49`, `:106-107`, `:404`, `:423` | none |

### 9.5 Other features

| Feature | Defect | Fix |
|---|---|---|
| Windows | A display-scale change or a second monitor was never tested | none |
| Windows | `startDrag` returns before the drag ends; before, it returned after | none |
| Event loop | `pumpEvents()` called inside a running loop does nothing; before, it pumped | none (a recorded decision, D40) |
| Tray | The icon coming back after Explorer restarts was never tested for real | none |
| Notifications | A click on a toast in the notification centre was never tested | none |
| Folder dialog | Its failure test could open a real dialog on the desktop and hang the run | in the tree, never run (`c8a5e06`) |
| Packaging | No binding for Windows ARM64 | none |
| Packaging | Test: `writeIconFiles` had no icns-only case | in the tree, never run (`2f9e541`) |
| Compile to one executable | Test: the compiled-app test passed on the start-up error page | in the tree, never run (`e24ba75`) |
| Native tabs | Test: shortcuts are typed without confirming the page has the focus (`win-tabs-input.ts:775`) | none |
| Native tabs | Test: the shadow test reads invisible borders, which remain with the shadow off (`person_tests.rs:241`) | none |
| Overlays and hit regions | Test: the held-button test can pass if another program moves the pointer (`person_tests.rs:203`) | none |
| Overlays and hit regions | Test: the transparency test samples two points only (`person_tests.rs:161`) | none |

The `wip` commit `68fb965` holds unfinished edits toward the four test rows marked "none" for tabs and overlays. It is not a fix.

## 10. Behaviour that changed from before the port

These are places where the Rust code does something different from the code at `pre-rust-rewrite`. Some were decided on purpose; none was approved by the owner as a change.

| What | The difference |
|---|---|
| `pumpEvents()` called from inside a running loop | does nothing and returns true |
| `startDrag` on a window Sweetview made | returns before the drag ends |
| `singleInstance`, second instance | blocks its UI thread between its ten lookups, where the old code let Bun's loop run |
| The page context menu | on even with `debug: false`; the docs say `debug` enables it |
| A popup from a plain (untabbed) window | allowed, so WebView2 opens a window of its own (read from the code, not run) |
| `Screen` with no monitor | a 0 by 0 screen |
| `buildMenu().bitmaps` | always empty; item numbers above 65,535 throw |
| A UI-thread call from a `Worker` | throws |
| COM already initialised multi-threaded | printed once, and making a webview then fails with a different error; the old code threw on every call |
| `refreshWindowsIcons` | swallows every error, a missing binding included |
| A close request on a window with no `onClose` listener | destroys the window; a 0.x overlay window hid itself |
| A window's client area before its page paints | the window's backdrop colour; before, white |
| A native timer's tick | no longer waits behind paint; an interval's period is counted from the end of its job |
| Importing `@n1h/sweetview` on Windows | with the split's unrun fixes, loads the binding at import time; before, at the first call |
| A binding for Windows ARM64 | none; before the port ARM64 lost only toasts |

Measured during the port and found to be the same as before, so not a change: a mouse or keyboard hook under the pumped loop is answered only when the loop pumps; a streamed response reaches the page when it ends; the tab strip's buttons cannot be reached with the keyboard.

## 11. Behaviour never tested for real

| What | What stood in for the real thing |
|---|---|
| The tray icon coming back when Explorer restarts | the registered message posted to the tray's own window |
| A real change of display scale; a second monitor | the tab frame was sent the message with the scale unchanged; nothing for ordinary windows |
| A click on a toast in the notification centre | one real banner click was injected; the rest goes through test hooks |
| Developer tools on F12; accelerator keys | skipped whenever the desktop did not give the test's window the foreground |
| Keys while the tab strip holds the keyboard focus | a test hook |
| An external drop being refused (`allowExternalDrop: false`) | the setting read back from WebView2; no real drag from outside |
| The name a toast shows with no identity | checked as logic; the toast itself was not read |
| A tray click by a person's hand | injected mouse input on the icon Explorer shows |
| Anything on macOS | nothing (section 16) |

## 12. Tests

- **Rust:** `cargo test --workspace` ran about 400 tests in the last full run, 151 of them in the runtime crate, 2 ignored (real-input tests that need the desktop).
- **TypeScript:** `bun test` ran 593 tests in 57 files in the last full run: 577 pass, 15 skip (tests for other platforms), 1 fail.
- **Tabs fixtures:** 91 checks and 11 real-input checks, all passing in the last run.
- **TypeScript test code:** 58 test files, about 21,000 lines with fixtures and the compatibility suite. The owner had ruled that more TypeScript test code than Rust product code is unacceptable; the move into Rust was unfinished.

Tests known to be unsteady or wrong when the project was cancelled:

| Test | What is wrong |
|---|---|
| `packages/sweetview/src/window-reclaim.test.ts` | failed 2 of its last 4 runs on one USER object that appears once per process; a fix is in the tree, never run |
| `folder_dialog::tests::a_com_failure_is_an_error_that_names_its_step_not_a_cancel` | depending on test order it opened a real folder dialog and hung the run; a fix is in the tree, never run |
| `callbacks.test.ts`, the Worker-set sink test | fails with the split's fixes merged |
| The keyboard-hook test with the app's own window in front | reports "not run" when the desktop does not give its window the foreground |
| The real-input tests in general | share one desktop with every other program on the machine; a busy desktop made them fail or refuse to judge |

A large share of all review findings were tests that could pass without judging. A green run was weaker evidence than it looked.

## 13. Reviews

Every change set was reviewed by two independent reviewers. A change set had to pass both.

| Change set | Rounds | Outcome | What the failures were about |
|---|---|---|---|
| Safe logic moved out of the `unsafe` crates | 2 | **passed both** | round 1: a merge had dropped part of its own work and two assertions |
| New public calls | 6 | code found sound by both in round 6; wording left, since fixed | behaviour that differed from before the port; a listener design that could loop for ever |
| `onCallbackError` | 6 | passed one; the other asked for one sentence and one test, since done | a reporter an application could call to fabricate faults; a listener that throws hiding the original fault |
| Internal entries not for applications | 6 | passed one; the other's two sentences since fixed | documents and demos still sending applications to internal entries; gaps in the guard test |
| One popup-menu path | 2 | passed one; the other asked for a test, since done | |
| Webview rebuilt without `wry` | 5 | **failed every round** | workarounds instead of fixes; page calls hanging or running in the wrong document; a controller created into a destroyed window; teardown order |
| The webview split | 2 | **failed both** | a Worker becoming the UI thread; a second runtime; a loader trusting a file path it did not write |
| White window at Quit and at reveal | 2 | **failed both** | a window that could stay invisible for ever; a hidden window taking the focus; tests passing without judging |
| Popup menu foreground handling | 3 | **failed all three** | round 1 was a regression on the main branch (a tray item could be refused the foreground); a `noActivate` window taking the foreground |
| Tests moved into Rust | 1 | **failed** | moved tests proving less than the originals |
| Tests that prove previously unproven behaviour | 1 | **failed** | tests that pass with the behaviour broken |

Only one change set passed both reviewers outright. No final review of the whole port was run.

## 14. Never done

- The completion run: `bun rust-rewrite/verify.ts windows` without `--quick`, on the final tree.
- A final review of the whole port.
- A full run of anything on the head.
- Proof that a closed window gives back everything it held.
- The checklist's evidence for groups W1, W2, W3, W4, W5, W7, W9 and W10 on the current tree. Every box in `rust-rewrite/CHECKLIST-windows.md` is ticked; those ticks record runs made before most of the later work and prove nothing about the head.
- An error a person can see when a packaged app with no console fails before it has a window.
- A notification sent with no identity showing under the application's name instead of "Sweetview".
- The real-world tests of section 11.
- A binding for Windows ARM64.
- Anything for macOS or Linux.

## 15. Why it failed

1. **The coordinating agent changed the design without the owner.** It removed `wry`, the library the design is built on, and recorded that as a "default" (section 3). The largest and weakest part of the port is the result.
2. **The work never converged.** On the four largest changes (the rebuilt webview, the split, close and quit order, popup menus) every round of fixes was followed by a review that found new real defects of the same size. 66 were open at the end.
3. **Too much was rebuilt at once, late.** The webview was rewritten after the first complete version existed. The split of the webview out of the native package and the new close order were then built on top of code that was itself still failing review.
4. **"Complete" was claimed once and withdrawn.** At `c8dab02` the checklist was fully ticked and the verifier printed `COMPLETE`. An audit then found the checks could pass without the product working for a real application. Much of the later work was repair of what that audit found.
5. **Finished work was held back.** For most of a day no code reached `v1-rust-rewrite`: branches were kept off it until both reviewers passed them, and none had. That rule was the coordinating agent's own, and it was changed too late.
6. **One shared desktop serialised all real testing.** Tests that drive real input, every author's and every full run, had to take turns. Full runs held the desktop for about 13 minutes each, and on the last day a mistake in how the coordinating agent released its turn blocked every author for 17 minutes.
7. **Tests that could pass without judging.** Many real-input tests passed, or could pass, when the desktop was busy or the thing under test was broken.
8. **The coordinating agent's reports overstated progress.** Parts with open defects were described as landed or done.

## 16. Not part of the Windows port

**macOS** was not ported. It still runs the code of `pre-rust-rewrite`: TypeScript through `bun:ffi`, and the C++ webview library from the optional package `@n1h/sweetview-webview-bun`. **Nothing on this branch has ever been run on a Mac.**

Shared TypeScript changed during the port. New behaviour that would have run on macOS was held back behind one check, `macosKeepsTagPath()` in `packages/sweetview-native/src/platform.ts`:

| Held back from macOS | What macOS does instead |
|---|---|
| The release of everything at process exit | nothing is released at exit, as before the port |
| A webview's worker not keeping the process alive | the worker keeps its reference |
| The demos' short ending | each disposes what it made and calls `process.exit()` |
| `onCallbackError` | no listener is called |
| `contentSize` and `onMaximizeChange` | not used; the window is made from `bounds` |
| A window hidden before its webviews go | nothing is hidden first |
| A window shown only once its page has drawn | shown on the ready signal |

`rust-rewrite/VERIFY-macos.md` is a prompt written for an agent on a Mac to check all of this. It was never used. `rust-rewrite/HANDOFF-macos.md` describes what a macOS port would inherit: off Windows the Rust runtime cannot even start, because the loop crate's macOS side is a stand-in that returns an error.

**Linux** was not started.

**Real applications.** The upgrade path was being tried on private applications outside this repository. That was not finished, and the verifier's `dependents` check still reports "nothing to verify".

## 17. Decisions left open

These were recorded for the owner during the work and never decided.

- Whether the capabilities an application could reach only through internal entries get a public call: a menu handle for an application's own `TrackPopupMenu`; the strip and page rectangles of a tabbed window; a timer or job that runs inside the native and modal loops; whether the system is in dark mode; a webview at given bounds inside an application's own window; an activation event and a foreground query; a close request as the title bar's button makes it; the navigation-failed event, the new-window handler and the DevTools protocol; the tab strip's height. The upgrade guide says `no public call in 1.0` for each.
- Whether the prebuilt binding is tracked in git or built on demand (D34).
- Whether the hosted CI run cited under checklist item W0.6 stands as a record, given that hosted CI is not approved for this project (D33).
- Whether `showOnReady` is the default for a window with a page.
- Whether the page chrome's close button hides the window or closes it.
- Options for page behaviour: zoom, the status bar, CSS `app-region`.
- A bound on what a streamed body holds while the page is behind.

## 18. The other status documents and how far to trust them

| File | Trust |
|---|---|
| `SWEETVIEW-RESTART-PROPOSAL.md` | the owner's design; the code no longer follows it for the webview (section 3) |
| `rust-rewrite/STATUS.md` | accurate up to `144b45d`; does not know about the cancellation or the final merges |
| `rust-rewrite/DECISIONS.md` | the reasons behind each choice (D1 to D50); accurate as history |
| `rust-rewrite/PORT-STATUS.md` | what was and was not ported, as of an earlier tree; several rows describe the `wry`-based webview and no longer apply |
| `rust-rewrite/CHECKLIST-windows.md` | every box ticked; **do not read the ticks as done** (section 14) |
| `rust-rewrite/UNSAFE-LEDGER.md` | generated; not regenerated after the last merges |
| `rust-rewrite/HANDOFF-macos.md` | what a macOS port would inherit; never exercised |
| `rust-rewrite/OWNER-ACTIONS.md` | written when the work was thought complete; partly stale |
| `README.md` and `docs/` | describe the port as the shipping 1.0.0 product; not changed when the project was cancelled |

## 19. All 50 recorded decisions

Each is written up in `rust-rewrite/DECISIONS.md` with its reason and the alternative left open. Decisions marked with ✱ changed the owner's design or the product's behaviour.

| | Decision |
|---|---|
| D1 | The crates and their boundaries |
| D2 | The binding is two crates: `sweetview-napi` and `sweetview-platform-node` |
| D3 ✱ | Wakes, deferred jobs and native timeouts go through a message-only window, not `tao` |
| D4 | The loop host keeps a clone of the loop's window target |
| D5 | The built binding is not tracked; its declarations are |
| D6 ✱ | The UI thread is the thread that loads the binding first |
| D7 | A thrown JavaScript exception is logged by the TypeScript wrapper, with the binding as backstop |
| D8 ✱ | Windows are made by `tao`; their events and the styles `tao` does not model come from one subclass |
| D9 ✱ | A window is shown by the platform crate, and `tao` is told afterwards |
| D10 | A quit asked for outside a blocking run waits for the next pump |
| D11 | One pump dispatches everything that is waiting |
| D12 | The binding's built-in types are positional where an object would need `unsafe` |
| D13 | Tray events are queued, never run inside `tray-icon`'s window procedure |
| D14 | Menus are built fresh for each showing; item icons are 16 pixels |
| D15 | The WebView2 environment is created the way the C++ library created it, once per process |
| D16 | A page message is answered on a later turn, and a webview is dropped after its callback returns |
| D17 | Dropped files reach the host as one string message |
| D18 | The macOS seam is one module per shared file, and the bindings package loads only on macOS |
| D19 | No list of dependent applications was made |
| D20 | Tests corrected because they measured the machine |
| D21 | Adding a user script does not wait; what the host asks of the page waits for it, in order |
| D22 | The tab frame is `tao`'s undecorated window and answers its backdrop and DPI changes itself |
| D23 | What the safety pass changed: two crates added, shared pieces in the loop crate |
| D24 | One check of `verify.ts` was made stricter |
| D25 | Windows Sweetview did not make are lent per call, never kept as a handle |
| D26 ✱ | Popup menus are built by `muda` and tracked by Sweetview |
| D27 | The WebView2 handlers are not agile; a panic in a COM handler is a failure; the COM apartment is entered once per thread |
| D28 | Every binding entry point catches a panic, and the test hooks stay in the binding |
| D29 | `tao` registers no raw input, so a keyboard hook sees keys typed into the application's own window |
| D30 | A pump never waits for a message |
| D31 | Global atomics are held in a `OnceLock` |
| D32 | Two rows of the upgrade guide are run through what they forward to |
| D33 | Hosted CI is not used; the workflow starts only by hand |
| D34 | The binding stays out of git and is built on demand; the recipe is `just native build` |
| D35 | The upgrade guide was run against real 0.x applications |
| D36 ✱ | An application ends at its loop: when its process ends, Sweetview releases what it made |
| D37 | An application runs against a local checkout through Bun's link registry |
| D38 ✱ | Native timers are messages a thread of the signal window posts, not `WM_TIMER` |
| D39 | A message window confirms its own destruction, and a poster posts only the application's range |
| D40 ✱ | A pump inside a running loop does nothing |
| D41 | A parked window's icons are asked about with a limit |
| D42 | Until its goal, macOS runs the tag's path wherever the Windows goal changed shared code |
| D43 ✱ | The public calls upgraded applications needed |
| D44 ✱ | One listener, `onCallbackError`, is told about every exception caught at a callback boundary |
| D45 | Internals are not public API |
| D46 ✱ | On Windows the folder dialog is the platform crate's own, not `rfd` |
| D47 | The shell's and the notifications' data rules live in a crate that forbids `unsafe` |
| D48 ✱ | **On Windows the webview is made by this project and not by `wry`** |
| D49 ✱ | A window leaves the screen before its webview goes; what shows where no page is drawn is the window's backdrop |
| D50 ✱ | The webview leaves the native package: two bindings of the same crates, and one loaded per process |
