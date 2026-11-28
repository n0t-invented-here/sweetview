# The Rust port of Sweetview's Windows native layer: cancelled, not complete

The project was cancelled by its owner on 2026-11-28. It did not reach its goal. This file is the full state it was left in: where the work is, what works, what is broken, what was never done, and why it failed.

Nothing in this file is a claim that something is finished unless the table says DONE.

## 1. What the project was

Goal: take Sweetview as it stood on branch `v1-rust-rewrite` and end with the same product on Windows, with its native layer (TypeScript calling the OS through `bun:ffi`, over a C++ webview library) rebuilt in Rust. Nothing an application could do before was to be lost. The goal's own completion test was a full run of `bun rust-rewrite/verify.ts windows` ending in `SWEETVIEW-REWRITE WINDOWS: COMPLETE mode=full`, after several rounds of adversarial review.

- Started: 2026-11-27 (tag `pre-rust-rewrite`, commit `0cb0f2e`, is the tree before the first change).
- Cancelled: 2026-11-28.
- Size: 869 commits after the tag, 214 of them merges; 13 Rust crates, about 40,000 lines of Rust; 50 recorded decisions (`rust-rewrite/DECISIONS.md`, D1 to D50).
- Result: **not complete.** The completion run was never produced on the final tree. No final review was run.

## 2. Where everything is

| Thing | Where |
|---|---|
| All of the port's work | branch `v1-rust-rewrite` |
| The tree before the port | tag `pre-rust-rewrite` (`0cb0f2e`) |
| Untouched by the port | branches `main` and `v1-drafting` |
| Last commit whose full test run had no failure | `c90c848` |
| Last commit with a full run at all | `144b45d` (one failing test, see section 6) |
| Head when work stopped, before this file | `be7d3e5a` |

Every work branch of the port was merged into `v1-rust-rewrite` with `--no-ff` and then deleted from the remote. Every worktree was removed after its work was committed and pushed.

Three branches were merged **as history only**: their commits are in `v1-rust-rewrite`'s history, but none of their file changes were applied, because they conflict with newer code and could not be combined and built.

| Branch merged as history only | What it held |
|---|---|
| `rust-rewrite-api-gaps` | one half-written commit, never built: a window with a page created under the blocking `run()` |
| `scratch-quit-flash-on-rebuild` | an early version of the "show a window only once its page has drawn" work; the later version is in the tree |
| `scratch-quit-flash-on-rebuild-2` | a merge of the same early version |

Two remote branches that have nothing to do with the port were left alone because they are not merged anywhere: `mac-permissions` and `web-pets`.

## 3. The state of the tree at the head: unverified

**The head of `v1-rust-rewrite` has never been built as a whole and never been tested.** Everything after `144b45d` went in by merge when the project was cancelled.

What is known about the head:

- It contains three commits marked `wip`: uncommitted work taken from three worktrees at the moment everything was stopped. They are unfinished, mid-edit, and were never built or tested. They touch the webview crate and its tests, the runtime's real-input tests, the tests-in-Rust work, and one tabs test fixture.
- It contains the first round of fixes to the webview split. Those fixes are known to break one test: `packages/sweetview-native/src/callbacks.test.ts`, "a sink a Worker set straight through the binding, having loaded it first, is released when the worker's environment ends".
- Two merges had source conflicts that were resolved by hand by keeping both sides (`crates/sweetview-runtime/src/lib.rs`, `window.rs`, `engine_tests.rs`), and one test call that the merged branches left not compiling was changed to the helper's current form (`reclaim_tests.rs`). After that, the runtime, napi and export-table crates passed `cargo check` with and without the `webview` feature. Nothing else was checked: no full workspace build, no TypeScript typecheck, no lint, no test.
- `rust-rewrite/UNSAFE-LEDGER.md` is a generated file and was not regenerated after the last merges; its counts may be wrong.
- The built bindings (`.node` files) are not in git. They are built by `just native build`.

Anyone who wants a tree that was actually run should start from `c90c848`, not from the head.

## 4. What the port built

Thirteen crates under `crates/`. `unsafe` is allowed only in the crates named `sweetview-platform-*`; the others forbid it.

| Crate | Job |
|---|---|
| `sweetview-runtime` | everything on the UI thread: the loop in both modes, windows, tabs, tray, menus, the webview engine |
| `sweetview-napi` | the binding: converts JavaScript values and functions and calls the runtime |
| `sweetview-platform-node` | the export table (the items carrying `#[napi]`) |
| `sweetview-platform-loop` | the parts of the event loop the `tao` crate has no API for; the record of which binding owns the process |
| `sweetview-platform-window` | window-level OS calls, popup menus, the folder dialog, the tab frame |
| `sweetview-platform-webview` | the Windows webview, made directly on WebView2 through `webview2-com` (the `wry` crate is not used) |
| `sweetview-platform-input` | system-wide mouse and keyboard hooks |
| `sweetview-platform-notify` | notifications (toasts and the balloon fallback) |
| `sweetview-platform-shell` | clipboard, URL schemes, single instance, icon refresh |
| `sweetview-http` | request-handler rules with no OS call |
| `sweetview-keycodes` | key and mouse code tables |
| `sweetview-window-logic` | window decisions with no OS call (hit regions, resize, sizes) |
| `sweetview-shell-data` | data rules of the shell integrations and notifications with no OS call |

Other things the port changed:

- The webview was moved out of the native package: the same crates are built twice, into a binding with no webview (for `@n1h/sweetview-native`) and one with the webview (for `@n1h/sweetview`), with one binding owning a process.
- New public calls: `Window#isMinimized`, `Menu.popup` with `{ above }`, `contentSize`, `backgroundColor`, `onMaximizeChange`, `showSystemMenu`, `windowChromeEvents`, `onCallbackError`.
- A window is hidden, then its webviews are destroyed, then the window, on every close path; a window with a page is shown only once the page has drawn.
- No Windows product source imports `bun:ffi` any more.
- IPC transports for Electron and Tauri 2, in TypeScript.
- Most tests of Rust behaviour were moved from TypeScript into Rust.
- An upgrade guide, `docs/upgrading.md`.

## 5. Windows features: done or not done

DONE means: in Rust, running, and no known defect or untested behaviour. Everything else is NOT DONE.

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
| Webview page calls (navigate, eval, bind) | **NOT DONE** | 17 known defects (section 6) |
| Windows (create, show, move, resize, events) | **NOT DONE** | display scale and second monitor never tested; `startDrag` returns early |
| Closing a window and quitting | **NOT DONE** | 15 known defects; "a closed window gives everything back" is unproven |
| Tray | **NOT DONE** | the icon after an Explorer restart was never tested for real |
| Menus and popup menus | **NOT DONE** | 6 known defects |
| Notifications | **NOT DONE** | a click in the notification centre was never tested |
| Folder dialog | **NOT DONE** | its failure test could open a real dialog and hang; the fix was never run |
| Event loop (blocking and pumped) | **NOT DONE** | `pumpEvents()` inside a running loop does nothing; before, it pumped |
| Packaging | **NOT DONE** | no binding for Windows ARM64 |
| A tray-only app carries no webview code | **NOT DONE** | 15 known defects |

The features marked DONE were last run at `144b45d`. They have not been run at the head.

## 6. Every known defect

"Fix" is one of:

- **none**: nothing written.
- **in the tree, never run**: a fix was written and is merged, but the tree was never built or tested after it went in.

### Webview page calls

| Defect | Fix |
|---|---|
| Two navigations sent back to back, or one that redirects: a page script can run in the earlier document | in the tree, never run (`1039d99`) |
| A `#fragment` navigation whose address is spelled differently (upper case, no path, `:80`): every later page call waits for ever | in the tree, never run (`739bb57`) |
| A second navigation is refused after the first already loaded: every later page call waits for ever | in the tree, never run (`3f75a0e`) |
| `destroy()` called inside a `bind` callback does not wait for the callback to return | in the tree, never run (`27b724b`) |
| The window is destroyed while the webview is being set up: a webview object is handed out whose container is gone | none |
| Setup fails before the webview exists (no WebView2 runtime): its own window stays until the loop turns again | none |
| A webview still alive when the UI thread ends (`process.exit()` inside its callback) is not shown to end cleanly | none |
| Destroying a webview's container can act on a window handle Windows has reused | none |
| A webview that follows its window's activation keeps moving focus after it is moved into a window the app supplied | none |
| If the hook that tells WebView2 its window moved fails to install, the webview is created anyway and says nothing | none |
| Two entry points do not check that the window belongs to the calling thread | none |
| Two completion handlers are not declared UI-thread-only like the others | none |
| A deferred popup handler can still run after `destroy()` | none |
| The docs say `debug` turns the context menu on; it is on either way | none |
| Test: the download test can count a window that lost the foreground and got it back | none |
| Test: nothing fails if the move hook is never removed | none |
| Tests missing: reparent with a live page; `window.open` with and without a handler; the clipboard-read permission | none |

One of the `wip` commits (`bf387e4`) holds unfinished edits toward some of the "none" rows above. It is not a fix.

### Menus and popup menus

| Defect | Fix |
|---|---|
| A `noActivate` window's system menu and tab menu make it the foreground window | none |
| A second menu asked for while one is open dismisses the open one and loses the focus hand-back | none |
| An item that shows a window and opens a second menu: closing it gives focus to the wrong, older window | none |
| When the earlier window is gone, focus can land on a `noActivate` window or stay on a hidden one | none |
| Test: two cases pass without judging when another program takes the foreground | none |
| Test: the throwing-listener test counts printed lines by prefix only | none |

### Closing a window and quitting

| Defect | Fix |
|---|---|
| A window hidden until its page has drawn can stay invisible for ever (no timeout; a tabbed window waiting on an unselected tab) | in the tree, never run |
| That hidden window takes the focus, and `toggle()` hides it | in the tree, never run |
| A reveal can complete for the wrong window | in the tree, never run |
| Exiting from inside a WebView2 callback is not handled in the new order | in the tree, never run |
| With the colour variable set, a tabbed frame's page area takes a different colour from its pages | in the tree, never run |
| The colour variable set to transparent is ignored; the webview gets an opaque colour | in the tree, never run |
| The colour order is described differently on three doc pages | in the tree, never run |
| The draw-before-show steps also ran on macOS | in the tree, never run |
| The test that a closed window gives everything back failed about half the time: one USER object appeared once per process. Its author traced it to the timer thread making its input context at its first tick instead of at the first timer | in the tree, never run (`b63887d`) |
| Forcing the last tab closed with an `onClose` listener removes the page before the window | none |
| A webview attached through a `Window.fromHandle` wrapper: at the end of `run()` the hide is skipped | none |
| Disposing the selected tab shows an empty page area until the next tab appears | none |
| Test: the screen watcher can count a frame that is not the window's | none |
| Test: a white frame blended into pink passes the white-frame check | none |
| The Rust test of a closed window on four close paths (`reclaim_tests.rs`) is in the tree and has never run | none |

### A tray-only app carries no webview code (the webview split)

| Defect | Fix |
|---|---|
| A Worker that loads the binding first becomes the UI thread | in the tree, never run |
| In a compiled app or a Worker a second runtime can start | in the tree, never run |
| The binding with no webview still contains two WebView2 strings | in the tree, never run |
| With `SWEETVIEW_NATIVE_PATH` set, a `createApp` app throws a false import-order error | in the tree, never run |
| A macOS cross-compile embeds the Windows binary | in the tree, never run |
| `WebviewHandle` has no row in the upgrade guide; the import-first rule is stated in one place only | in the tree, never run |
| macOS `unload()` no longer closes the library for an app of the native package alone | in the tree, never run |
| Those fixes break one test (the callback-sink test named in section 3) | none |
| The loader loads whatever file path the owner record holds, even one this process did not write | none |
| Importing `@n1h/sweetview` for a pure helper loads the binding, and throws if it is missing, on ARM64, or in a page bundle | none |
| `SWEETVIEW_NATIVE_PATH` set in code before the first native call still gives the false error | none |
| A Worker's copy of the owner record is never released | none |
| A Worker in a webview app maps both binding files | none |
| A new function was added to the internal entry the packages share | none |
| `README.md` still describes one binding; nothing tests the import-order error | none |

### Other features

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
| Native tabs | Test: shortcuts are typed without confirming the page has the focus | none |
| Native tabs | Test: the shadow test reads invisible borders, which remain with the shadow off | none |
| Overlays and hit regions | Test: the held-button test can pass if another program moves the pointer | none |
| Overlays and hit regions | Test: the transparency test samples two points only | none |

One of the `wip` commits (`68fb965`) holds unfinished edits toward the four test rows marked "none" for tabs and overlays. It is not a fix.

## 7. Never done

- The completion run: `bun rust-rewrite/verify.ts windows` without `--quick`, on the final tree.
- A final review of the whole port.
- A full run of anything on the head (section 3).
- The checklist's evidence for groups W1, W2, W3, W4, W5, W7, W9 and W10 was not produced again on the current tree. The boxes in `rust-rewrite/CHECKLIST-windows.md` are all ticked; those ticks record runs made before most of the later work and prove nothing about the head.
- Three things found missing during the work and never started: an error a person can see when a packaged app with no console fails before it has a window; a notification sent with no identity showing under the name "Sweetview"; and the real-world tests named in section 6 (Explorer restart, display scale, notification centre).

## 8. Reviews

Every change set was reviewed by two independent reviewers. A change set had to pass both.

| Change set | Rounds run | Outcome |
|---|---|---|
| Safe logic moved out of the `unsafe` crates | 2 | **passed both** |
| New public calls | 6 | code found sound by both in round 6; only wording was left, since fixed |
| `onCallbackError` | 6 | passed one; the other asked for one sentence and one test, since done |
| Internal entries not for applications | 6 | passed one; the other's two sentences since fixed |
| One popup-menu path (the tab menu folded in) | 2 | passed one; the other asked for a test, since done |
| Webview rebuilt without `wry` | 5 | **failed every round** |
| The webview split | 2 | **failed both** |
| White window at Quit and at reveal | 2 | **failed both** |
| Popup menu foreground handling | 3 | **failed all three** |
| Tests moved into Rust | 1 | **failed** |
| Tests that prove previously unproven behaviour | 1 | **failed** |

Only one change set passed both reviewers outright.

## 9. Why it failed

1. **The work never converged.** On the four largest changes (the rebuilt webview, the split, close and quit order, popup menus) every round of fixes was followed by a review that found new real defects of the same size. Section 6 is what was open when the project was cancelled: 67 known defects.
2. **Too much was rebuilt at once.** The first version of the webview used the `wry` crate. Reviews showed its Windows behaviour could not be made to match the old library without workarounds, so the webview was rebuilt directly on WebView2, late. The split of the webview out of the native package and the new close order were then built on top of code that was itself still failing review.
3. **One shared desktop serialised all real testing.** Tests that drive real input, every author's and every full run, had to take turns on one desktop. Full runs held it for about 13 minutes each, and on the last day a mistake in how the coordinator released the turn blocked every author for about 17 minutes at a stretch.
4. **Finished work was held back.** For most of a day no code reached `v1-rust-rewrite`: branches were kept off it until both reviewers passed them, and none had. The rule was changed too late.
5. **"Complete" was claimed once and withdrawn.** At `c8dab02` the checklist was fully ticked and the verifier printed `COMPLETE`. An audit then found the checks could pass without the product working for a real application, and the claim was withdrawn. Much of the later work was repair of what that audit found.
6. **Tests that could pass without judging.** Many real-input tests passed, or could pass, when the desktop was busy or the thing under test was broken. A large share of review findings were of this kind, so a green run was weaker evidence than it looked.

## 10. Not part of the Windows port

- **macOS** was not ported. It still runs the code of `pre-rust-rewrite` (TypeScript through `bun:ffi`, and the C++ webview library). Shared TypeScript changed during the port, and new behaviour was held back from macOS behind one check (`macosKeepsTagPath()`), but **nothing on this branch has ever been run on a Mac**. `rust-rewrite/VERIFY-macos.md` is a prompt written for that check; it was never used.
- **Linux** was not started.
- **Real applications.** The upgrade path was being tried on private applications outside this repository. That was not finished, and the verifier's `dependents` check still reports "nothing to verify".

## 11. Other documents, and how far to trust them

| File | Trust |
|---|---|
| `rust-rewrite/STATUS.md` | accurate up to `144b45d`; does not know about the cancellation or the final merges |
| `rust-rewrite/DECISIONS.md` | the reasons behind the design (D1 to D50); still accurate as history |
| `rust-rewrite/PORT-STATUS.md` | what was and was not ported, as of an earlier tree; partly stale |
| `rust-rewrite/CHECKLIST-windows.md` | every box ticked; **do not read the ticks as done** (section 7) |
| `rust-rewrite/UNSAFE-LEDGER.md` | generated; not regenerated after the last merges |
| `rust-rewrite/HANDOFF-macos.md` | what a macOS port would inherit; never exercised |
| `README.md` and `docs/` | describe the port as the shipping 1.0.0 product; they were not changed when the project was cancelled |
