# What is and is not ported to Rust on Windows

Tree: `bf5881d` (the main branch with the first part of `rust-rewrite-api-gaps` merged). Updated on 2026-11-28 to the main branch at `e35f80f` with `rust-rewrite-no-win32-subpaths` merged, by reading the tree for each row that had changed; no new run of the checks was taken, so the run below is the one at `bf5881d`. macOS and Linux are other goals and are not covered.

## How this was established

- Three read-only reviewers each read one slice of the code and its tests (webview and input hooks; loop, windows and shell; tabs, packaging and a sweep for what is not Rust). They ran nothing. They were told to take no status from the checklist, the decisions, the evidence files or the upgrade guide.
- One full run of the checks on this tree: `cargo test --workspace` every suite passed, 1 test ignored; `bun test` 510 pass, 20 skip, 0 fail; the tabs fixtures 100 of 100 and 10 of 10 checks passed. `bun test` prints no line per passing test, so "passed" below means: the reviewer read the test, and the run had no failure and did not report it skipped.
- Of the 20 skips, 15 are tests for other platforms. Five were skipped because the desktop did not give the test's window the foreground: the two keyboard-hook tests with the application's own window in front, the F12 developer-tools test, and the two accelerator-key tests.
- The old webview library and the old bindings package are not in this tree, and the reference inventories have no section on the webview, page calls, the input hooks, the tray, the folder dialog or the event loop. For those areas nobody compared the new behaviour with the old.

## 1. Not ported, or not there

| What | State | Where |
|---|---|---|
| A streamed response reaching the page as it is written | **The same as before the rewrite, so nothing was lost.** The page receives the body when the response ends. The old C++ library's own page (`sweetview/request-handler.md`, citing WebView2Feedback issue 3519) and the old bindings' test say the same of Windows; two independent reviewers read those sources and confirmed it. It is a property of WebView2. | `packages/sweetview-native/src/webview.ts:177-181` |
| WebView2's own download interface | **Lost.** `wry` marks every download handled, which hides WebView2's download dialog; the old library never did. A download now saves with nothing shown. Found in review; fixed on `rust-rewrite-fix-webview-behaviour`, not merged. | `wry` 0.58.2 `src/webview2/mod.rs:976` |
| The page behaviour the C++ library left at WebView2's defaults (zoom, pinch zoom, swipe navigation) and CSS `app-region` off, with the status bar turned off as the C++ library turned it off (`win32_edge.hh` 1909 to 1923) | Restored: the webview is made as the C++ library made it, with no `wry` (D48), on the main branch; `engine_tests.rs` reads every setting back. | `crates/sweetview-platform-webview/src/windows/host.rs` |
| A display-scale change on an ordinary window | No handling of its own; left to `tao`. No test. Only the tabbed frame applies the rectangle Windows suggests. | `crates/sweetview-platform-window/src/windows.rs:925-990` |
| Keyboard access to the tab strip's own buttons and tabs | Not implemented: every control is `tabindex="-1"` and the strip marks every key handled. | `packages/sweetview/src/tabs/win-strip-assets.ts:8-12` |
| A binding for Windows ARM64 or 32-bit | None: the loader throws for any target but `win32-x64`. | `packages/sweetview-native/src/binding.ts:68-71` |
| A public call for: the navigation-failed event, the new-window (popup) handler, a child webview at given bounds, native timeouts and deferred jobs, the DevTools protocol, removing an `init` script | Implemented in Rust, reachable only through `@n1h/sweetview-native/internal`, or not at all. Only native timeouts have a row in the upgrade guide (`scheduleNativeTimeout`, `no public call in 1.0`); the others were never an export of any old surface, so the guide has nothing to map. No document tells an application to import the internal entry (D45). | `packages/sweetview-native/src/internal.ts` |
| `buildMenu`, `destroyMenu` | Implemented, reachable only through the `/win32/menu` subpath, which is still exported. No document tells an application to import it: the guide's rows say `no public call in 1.0` (D45). `windowMenu` of `/win32/tab-window` has a public call now: `Window#showSystemMenu()`, for any window of the thread through `Window.fromHandle(hwnd)`. | `docs/upgrading.md`, `docs/native/menus-and-tray.md` |
| `Window#close()` | Still does not exist: no public call asks a window to close as its X does (`close()` is a tab's, on `TabHandle`). | `packages/sweetview-native/src/window.ts` |
| `setAppMenu`, `setAppIcon`, `setActivationPolicy`, `permissions`, a native URL event | Do nothing or return constants on Windows, as before the rewrite: they are macOS features. | `crates/sweetview-runtime/src/app.rs:23-35` |

## 2. Ported, and behaves differently from before

Found by reading the new code against the reference inventory, or stated by the new code itself.

| What | Difference |
|---|---|
| `pumpEvents()` called from inside a running loop | Does nothing and returns true (`crates/sweetview-runtime/src/runtime.rs:214`). |
| `startDrag` on a window Sweetview made | Returns before the drag ends. |
| `singleInstance`, second instance | Sleeps the UI thread between its ten lookups, where the old code let Bun's loop run (`crates/sweetview-platform-shell/src/single_instance.rs:131-135`). |
| `tab.webview.window` | Names the frame the tab opened in. After a tear-off or merge it can name a destroyed window (`packages/sweetview/src/tabs/win-tabs.ts`). Fixed on `rust-rewrite-fix-regressions` (inside `rust-rewrite-api-round4`), not merged. |
| The page context menu | On even with `debug: false`; the docs say `debug` enables it (`crates/sweetview-runtime/src/engine.rs:214-215`). |
| Keyboard focus when a webview is created | `wry` moves focus into every webview it builds, a child webview and a background tab included; the old library focused only a window it owned. Found in review; fixed on `rust-rewrite-fix-webview-behaviour`, not merged. |
| A page calling `window.close()` in an embedded webview | `wry` destroys the webview's container window while the host window stays; the old library did not handle the event. Found in review; fixed on `rust-rewrite-fix-webview-behaviour`, not merged. |
| Autofill on a profile where it was turned off | `wry` turns general autofill on for the whole profile each time a webview is created; the old library left the preference alone. Found in review; fixed on `rust-rewrite-fix-webview-behaviour`, not merged. |
| A popup from a plain (untabbed) window | Allowed, so WebView2 opens a window of its own. Inferred, not run. |
| `pickFolder` on a COM failure | Returns `null`, where the docs say it throws. Inferred. |
| `Screen.of` | Largest overlap of the outer rectangle, not `MonitorFromWindow`. What that answers for a minimised window was not checked. |
| `Screen` with no monitor | A 0 by 0 screen. |
| `buildMenu().bitmaps` | Always empty. Item numbers above 65,535 throw. |
| A UI-thread call from a `Worker` | Throws. |
| COM already initialised multi-threaded | Printed once, and making a webview then fails with a different error; the old code threw on every call. |
| A mouse or keyboard hook under `runEventLoop` | Answered only when the loop pumps (every 16 ms by default). Inferred from the code; never measured. |
| `refreshWindowsIcons` | Swallows every error, a missing binding included. |

## 3. Ported, and not proven

The Rust exists. The proof is a simulated message, a test hook, a test that did not run, or nothing.

| What | What the proof is |
|---|---|
| Keyboard hook while the application's own window is in front | Its two tests were skipped in the run: no foreground. |
| Developer tools on F12; accelerator keys | Skipped in the run: no foreground. |
| A click on a real notification | Test hook only. One real toast is shown; no click on one has ever been run. |
| The tray icon coming back when Explorer restarts | The message is posted to the tray's own window; Explorer was never restarted. |
| A file dragged from Explorer onto a window or a page | Simulated through DevTools, or a sent `WM_DROPFILES`. |
| A real change of display scale; a second monitor | The tab frame is sent the message with the scale unchanged. Nothing else. |
| Keys while the tab strip holds the keyboard focus | Through a test hook: the strip holds the focus only after a click on it, which starts a strip gesture. |
| An external drop being refused (`allowExternalDrop: false`) | The setting is read back from WebView2 (`allows_external_drop`, in `sweetview-platform-webview`'s `tests/requests.rs`); no real drag from outside the application is made: that needs an OLE drag driven by real input, from another application or a COM drag source in the test, which is not built. |
| The name a toast shows with no identity | Pure logic; the toast is not read. |

## 4. Ported, with a test that reads the real OS or drives real input, and the run passed

| Area | Capabilities |
|---|---|
| Webview | Its own window, a given window, wrapping a handle; `title`; `size` with each hint; `navigate`, `setHTML`, `init`, `eval`; `bind`, `bindRaw`, `unbind`, `return`; `run`; `destroy`, also from inside a handler; `unload`; assets and `assetOrigin`; background colour, read as screen pixels; the request handler with the 404 and 500 rules, POST and binary bodies; answers from a `Worker`; the frames origin; requests from a service worker and a cross-origin iframe; bindings in the top-level document only; teardown with requests open; the WebView2 environment and profile folder; the ready handshake with its watchdog; the worker's ring and wake in both loop modes |
| Input hooks | Mouse hook: every event kind, coordinates, wheel, modifiers, swallow. Keyboard hook: down, repeat, up, DOM codes, swallow. One of each per process. All with injected input. |
| Event loop | The blocking `run()`; `runEventLoop`, `quitEventLoop`, `pumpEvents`; native timeouts and intervals; deferred jobs; page calls, wakes and timers served inside a modal dialog and a popup menu, both loop modes |
| Windows | Options: `title`, `bounds`, `contentSize`, minimum size, `frame`, `resizable`, `appearance`, `icon`, `colorKey`, `opacity`, `backgroundColor`, `topmost`, `hideFromTaskbar`, `noActivate`. Methods: show, hide, bounds, move, resize, `setTitle`, `setIcon`, minimise, maximise and restore (framed and frameless), `isMinimized`, `onMaximizeChange`, the system menu, `setTopmost`, `startDrag` and `startResize` with a held button, click-through, hit regions with the refiner, `onResize`, `onMove`, `onClose`, `onFileDrop` (sent message), dispose with every handle given back. `handle` is the real `HWND`; `Window.fromHandle`; `WebView.attach` keeping styles and bounds; `closeToTrayOnLastWindow`; an overlay above the taskbar |
| Screens | `Screen.at`, `Screen.of`, `Screen.cursor` |
| Tray | Icon and tooltip read back from the shell; `setIcon`, `setTooltip`, `setMenu`; click, double click and the menu (posted messages) |
| Menus | Check marks, icons, submenus, separators and disabled items read from the real menu; the right button choosing an item; at the cursor; opening upward; `buildMenu` |
| Notifications | A real toast under a registered identity; an explicit `appId`; the balloon fallback on the notifier's own hidden icon |
| Dialog, clipboard | `pickFolder` cancelled in both loop modes and choosing a folder with an owner; clipboard text round trip |
| Activation | `registerUrlScheme` and `unregisterUrlScheme` in the registry; `singleInstance` with a real second process |
| End of the application | Everything released at process exit, in spawned processes |
| Native tabs | Frame styles and metrics; the strip; one webview per tab; open, select, rename, reorder, close; the last-tab rule; tear-off and merge keeping the page; popups as tabs; the failed-load page; the tab menu and system menu; strip drag and resize with real input; minimum size; dark mode |
| Packaging | The binding loading; the missing-file and wrong-platform errors; `refreshWindowsIcons` reaching the shell |
| A person closing a window | A real click on the title bar's close button and a real Alt+F4 (injected input) close a framed window with no `onClose` listener, and reach a listener once with the window kept: `person_tests::a_person_closes_a_framed_window_with_its_close_button_and_with_alt_f4` |
| Per-pixel transparency of a `transparent` window | The screen read through a frameless `transparent` window whose webview has a transparent background, over a window of a known colour: the page's opaque square shows its own colour and the window behind shows through everywhere else: `person_tests::a_transparent_window_shows_its_pages_opaque_shape_and_the_window_behind_everywhere_else` |
| `writeIconFiles` | Writes `app.ico` and `AppIcon.icns` byte for byte into a folder it makes, returns their paths in that order, and writes only the files it is given: `build.test.ts` "writeIconFiles writes app.ico and AppIcon.icns into a folder it makes, ..." |
| UI-thread calls from a `Worker` | `new Window`, `Window.fromHandle`, `Screen.all`, `Screen.primary`, `Screen.at`, `Screen.cursor`, `createTray` and `Menu.popup`, called from a `Worker`, throw `sweetview: this call must be made on the UI thread`: `binding.test.ts` "the public window, screen, tray and menu calls made from a Worker throw that they must be made on the UI thread" |
| Requests from a shared worker | A shared worker's own script and a `fetch` it makes are both answered by the request handler: `sweetview-platform-webview` `tests/shared_worker.rs` `requests_from_a_shared_worker_reach_the_request_handler` |
| A whole application compiled to one executable | The web-app demo built by its own recipe (`just demos web-app compile-win`), its executable copied alone into a new empty folder under the system temp directory and started there: its bundled page, at the asset origin, shows the worker's `info.get` reply and a note that arrived by the worker's `notes.changed` event, read back from the running executable before the start-up watchdog could fire, with nothing on stderr and exit code 0: `compiled-app.test.ts` "the web-app demo's compile recipe gives one executable that, copied alone into an empty folder and started there, runs its bundled page and worker" |
| "No click-through flip while a mouse button is down" | The real left button pressed over a hit region's solid part and held while the cursor crosses its edge: the window stays solid while the button is down and lets clicks through once it is let go: `person_tests::a_held_button_freezes_click_through_across_a_hit_regions_edge_until_it_is_let_go` |
| Tab keyboard shortcuts | Typed for real into a focused tab page: Ctrl+T and Ctrl+W; Ctrl+1, Ctrl+2, Ctrl+3 and Ctrl+9, Ctrl+Tab and Ctrl+Shift+Tab, Ctrl+PageDown and Ctrl+PageUp select the tab they name, wrapping; a key that is no shortcut reaches the page; Alt+F4 closes the window: `win-tabs.test.ts` (fixture `win-tabs-input.ts`) "real keys: Ctrl+1, Ctrl+2, Ctrl+9, Ctrl+Tab, ..." and "real keys: Ctrl+T opens a tab and Ctrl+W closes it ..." |
| Snap and shadow of the tabbed frame | A tab frame's visible frame (`DWMWA_EXTENDED_FRAME_BOUNDS`) sits inside its window rectangle, the invisible borders that carry its shadow around it; given the foreground, a real Win+Up maximises it, Win+Down restores its bounds, and Win+Left snaps it to the left half of the work area: `person_tests::a_tab_frame_maximises_restores_and_snaps_with_win_and_the_arrows_and_has_its_shadow_borders` |

## The Rust itself

- No Windows product source imports `bun:ffi`; every such import is in a macOS module behind a platform check.
- No `todo!` or `unimplemented!` on a Windows path.
- `unsafe` appears only in the six `sweetview-platform-*` crates that call the OS (220 occurrences in source by word count).
- `sweetview-runtime` is 5,582 lines in one crate.
- Seventeen binding exports have no caller in `packages/*/src` outside tests, by a search of the tree at the update for each exported name of `prebuilt/binding.d.ts` (a name used anywhere counts as called, so this is the least number): the functions `debugLiveToastHandlers`, `decodeIcon`, `isLoopBlocking`, `isUiThread`, `probeRoundTrip` and `scheduleInterval`, and the methods `Engine.movesTold`, `TabFrame.stripHeight` and nine `Notifier.debug*`. Most are test hooks that ship in the binding. The figure at `bf5881d` was nineteen.
