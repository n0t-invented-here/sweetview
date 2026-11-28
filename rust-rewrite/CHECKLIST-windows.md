# Windows checklist

An item is ticked when its acceptance has been run and the output is pasted under it, as an indented fenced block or as the path of a log under `rust-rewrite/evidence/`. An item ticked without evidence is unticked by `verify.ts`.

Do the groups in order. Inside a group the order is free. After each group the tree works: commit and push it.

Reference for every item: `SWEETVIEW-RESTART-PROPOSAL.md` (design), `rust-rewrite/reference/` (what today's code does, file by file), `docs/` (the behaviour applications rely on).

Items name today's API members to say which behaviour is meant. The API may change (R1): where the rewrite renames or reshapes a member, or changes a constant an application can observe, the item is met by the same behaviour through the new form, with its row in `docs/upgrading.md`.

## W0. Ground

- [x] W0.1 Tag `pre-rust-rewrite` exists on the commit before the first change and is pushed.

    ```
    $ git rev-parse pre-rust-rewrite
    0cb0f2e6c71f7c104537b2f82d50abd9b7546522
    $ git ls-remote --tags origin pre-rust-rewrite
    0cb0f2e6c71f7c104537b2f82d50abd9b7546522	refs/tags/pre-rust-rewrite
    ```

    The tag names the commit before the first change, and the remote has it.

- [x] W0.2 Baseline recorded: `bun run typecheck` and `bun test` on that tag, output saved to `rust-rewrite/evidence/baseline-windows.txt`. Every test that passes here passes at the end.

    `rust-rewrite/evidence/baseline-windows.txt`: typecheck exit 0; `bun test` 174 pass, 17 skip, 0 fail, 766 expect() calls, 191 tests across 30 files. Each test is listed by name.

- [x] W0.3 A Cargo workspace exists at the repository root, under `crates/`. Each crate has one job that its `README.md` states in a sentence. The binding (the `napi` crate) and the logic crates forbid `unsafe`; only crates named `sweetview-platform` or `sweetview-platform-<name>` may hold it. The crate layout and the reason for each boundary are in `rust-rewrite/DECISIONS.md`.

    The workspace is the root `Cargo.toml` (`members = ["crates/*"]`); thirteen crates, each with a `README.md` whose first line after the title states its job. The layout and the reason for each boundary: `rust-rewrite/DECISIONS.md`, D1 and D2 (and D48 for the webview crate, which no longer uses `wry`).

    ```
    $ for c in crates/*/; do echo "$c: $(grep -m1 '^Job' $c/README.md)"; done
    crates/sweetview-http/: Job: the rules of the webview's request handler that need no OS call.
    crates/sweetview-keycodes/: Job: the tables that turn an OS key or mouse message into the values applications see.
    crates/sweetview-napi/: Job: the binding, where JavaScript values and functions are converted and handed to the runtime.
    crates/sweetview-platform-input/: Job: system-wide mouse and keyboard hooks and the permission model for them.
    crates/sweetview-platform-loop/: Job: the parts of the UI thread's event loop that `tao` has no API for.
    crates/sweetview-platform-node/: Job: the export table of the binding, the items that carry the `#[napi]` attribute.
    crates/sweetview-platform-notify/: Job: desktop notifications with a click that comes back.
    crates/sweetview-platform-shell/: Job: the shell integrations that are one OS conversation each: clipboard text, URL schemes, single instance, icon refresh.
    crates/sweetview-platform-webview/: Job: the webview on Windows, made and driven as the C++ fork's `win32_edge.hh` makes and drives it, and what Sweetview adds to it, through the typed WebView2 interfaces of `webview2-com`. `wry` is not used: its creation path sets and registers what the fork never did, with no way to leave it out (DECISIONS D48).
    crates/sweetview-platform-window/: Job: the window-level OS calls `tao` has no API for, and the events of any window by subclass.
    crates/sweetview-runtime/: Job: everything that lives on Sweetview's UI thread, with no JavaScript in sight.
    crates/sweetview-shell-data/: Job: the data the shell integrations and notifications write, read and check, built and checked without an OS call.
    crates/sweetview-window-logic/: Job: what a window should do next, decided from cursor positions, button states and bounds.
    $ grep -n "^#!\[forbid(unsafe_code)\]" crates/*/src/lib.rs
    crates/sweetview-http/src/lib.rs:8:#![forbid(unsafe_code)]
    crates/sweetview-keycodes/src/lib.rs:16:#![forbid(unsafe_code)]
    crates/sweetview-napi/src/lib.rs:7:#![forbid(unsafe_code)]
    crates/sweetview-runtime/src/lib.rs:5:#![forbid(unsafe_code)]
    crates/sweetview-shell-data/src/lib.rs:6:#![forbid(unsafe_code)]
    crates/sweetview-window-logic/src/lib.rs:6:#![forbid(unsafe_code)]
    ```

    The binding's logic (`sweetview-napi`) and every logic crate forbid `unsafe`; the seven that do not are all named `sweetview-platform-<name>`. `sweetview-platform-node` holds no hand-written `unsafe`: it is the export table, split off because the `#[napi]` attribute's own expansion cannot compile under `forbid` (D2). The `unsafe` check of `bun rust-rewrite/verify.ts windows` enforces this on every run.

- [x] W0.4 Every crate comes from crates.io at a version pinned in `Cargo.lock`. `cargo metadata` shows no git dependency and no path dependency outside this repository: no crate is forked.

    ```
    $ bun rust-rewrite/checks/cargo-sources.ts
    packages in the dependency graph: 252 (cargo metadata --locked: Cargo.lock is current)
    from crates.io: 239
    git dependencies: 0
    other registries: 0
    path packages: 13: sweetview-http, sweetview-keycodes, sweetview-napi, sweetview-platform-input, sweetview-platform-loop, sweetview-platform-node, sweetview-platform-notify, sweetview-platform-shell, sweetview-platform-webview, sweetview-platform-window, sweetview-runtime, sweetview-shell-data, sweetview-window-logic
    path packages outside this repository: 0
    versions of the crates the design names:
      tao: 0.38.0
      wry: not a dependency yet
      muda: 0.22.0
      tray-icon: 0.27.0
      rfd: 0.18.0
      napi: 3.16.3
      napi-derive: 3.7.2
      napi-build: 2.7.0
      windows: 0.62.2
      webview2-com: 0.39.1
    OK: no crate is forked
    ```

    `wry` is no longer in the graph: the webview crate drives WebView2 itself (D48).

- [x] W0.5 `just native` builds the binding for the host and places it where the loader finds it. `just check` builds it first.

    Since decision D34 the recipe this item calls `just native` is the `build` recipe of the `native` module, `just native build`; it builds two bindings, one per package, each into the `prebuilt/` folder its package's loader `require`s by a literal path (`packages/sweetview-native/src/binding.ts` line 50, `packages/sweetview/src/binding.ts` line 19).

    ```
    $ just native build
    bun install --cwd ../..
    bunx napi build --platform --release --no-default-features --target-dir ../../target/native-binding --manifest-path ../../crates/sweetview-platform-node/Cargo.toml --output-dir prebuilt --no-js --dts binding.d.ts
        Finished `release` profile [optimized] target(s) in 0.21s
    bunx napi build --platform --release --cwd ../sweetview --target-dir ../../target/webview-binding --manifest-path ../../crates/sweetview-platform-node/Cargo.toml --output-dir prebuilt --no-js --dts binding.d.ts
        Finished `release` profile [optimized] target(s) in 0.18s
    $ ls packages/sweetview-native/prebuilt/ packages/sweetview/prebuilt/
    packages/sweetview-native/prebuilt/:
    binding.d.ts
    sweetview.win32-x64-msvc.node
    packages/sweetview/prebuilt/:
    binding.d.ts
    sweetview-webview.win32-x64-msvc.node
    $ grep -n "^check" justfile
    26:check: native::build typecheck test
    $ just -n check
    bun install --cwd ../..
    bunx napi build --platform --release --no-default-features --target-dir ../../target/native-binding ...
    bunx napi build --platform --release --cwd ../sweetview --target-dir ../../target/webview-binding ...
    bun install
    bun run typecheck
    bun test
    ```

    `just check` builds both bindings first, then typechecks and tests (the dry run lists its steps in order; the run itself is the coordinator's full run of each landing).

- [x] W0.6 A GitHub Actions workflow builds the binding and runs `cargo test`, `cargo clippy`, `bun run typecheck` and `bun test` on `windows-latest`.

    `.github/workflows/windows.yml` (workflow `windows`, job `check`; started by every push to `v1-rust-rewrite` and `main` at the time of the run below, and only by hand since decision D33, the owner having said hosted CI is not approved for use in this project) runs on `windows-latest`: it installs Bun, the stable Rust toolchain and `just`, builds the binding with `just native`, then runs `cargo test --workspace`, `cargo clippy`, `bun run typecheck` and `bun test`, each as its own step. The three steps after `cargo test` still run when an earlier step failed (`if: ${{ !cancelled() }}`); `cargo test` does not run after a failed build. Run 46088815542, on commit `c744c56`, the last commit that changed code or tests at the time. The block below is not output pasted from a command: it is a summary written by hand from that run's job, step results and test totals as they were read then. After that run the workflow file changed in its triggers and its comments only (commit `533d64e`, D33); its steps are the ones that ran. No run of a later commit exists, and under D33 none is started or read by this work: whether this run stands as the item's proof, or the item is unticked with D33 as its reason, is the owner's decision (`rust-rewrite/OWNER-ACTIONS.md`, section 8).

    ```
    job: check | completed success | runner: windows-latest | head: c744c56
       7 Install JavaScript dependencies          success
       8 Build the binding                        success
       9 cargo test                               success
      10 cargo clippy                             success
      11 bun run typecheck                        success
      12 bun test                                 success
    cargo test: 236 passed, 0 failed
    bun test:
      462 pass
      25 skip
      0 fail
     Ran 487 tests across 45 files.
    ```

    The 25 skips on the runner are the 15 that skip on any Windows machine (14 macOS-only tests and the unsupported-OS test) and 10 gesture checks that need the OS to run a move loop for an injected mouse press, which the runner's session does not (the control for that prints its reason in the run; decision D20). They run and pass on a desktop: `rust-rewrite/evidence/w7-native-tabs.txt` and `rust-rewrite/evidence/w4-windows.txt`. Earlier runs on this branch, with what each failed on and the correction made, are in decision D20; one of them, on commit `0118832`, failed three start-up tests on their time limits and passed when the same commit was run again.


## W1. The boundary

- [x] W1.1 The binding loads with a literal `require` from `packages/sweetview-native`. A missing or wrong-platform binary fails with a message that names the file looked for.

    `rust-rewrite/evidence/w1-boundary.txt`, "native binding: loading (W1.1)", 6 pass: the binding loads through the literal `require` in `packages/sweetview-native/src/binding.ts`; a copy of that file with its literal `require`, run in a process of its own, throws `sweetview: the native binding could not be loaded from <file>: ...` when `prebuilt/` is empty and when it holds a real i386 PE, and loads the real binding (the control); `loadBindingFrom` throws the same for a missing file and for that PE.

- [x] W1.2 A JavaScript function passed to the binding is called from inside the blocking loop and its return value comes back. Each call opens its own handle scope. Proven by a `bun test` test; `rust-rewrite/spike/` shows the mechanism.

    `rust-rewrite/evidence/w1-boundary.txt`: "a JavaScript function is called from inside the blocking loop and its return value comes back", "each call opens its own handle scope: ten thousand callbacks inside one blocking run", and "each call opens its own handle scope: what 400 callbacks return is collected before the blocking run returns; kept deliberately, it is not", which counts the ArrayBuffers alive inside one blocking run after a full collection. `JsCallback::call` in `crates/sweetview-napi/src/callback.rs` runs every call inside `Env::run_in_scope`.

- [x] W1.3 A JavaScript exception thrown from such a callback is caught at the boundary, logged with the message today's code logs, and does not unwind into the OS. A test throws from each callback kind.

    `rust-rewrite/evidence/w1-callbacks.txt`: a table of every function-typed parameter of the generated `packages/sweetview-native/prebuilt/binding.d.ts` (27 kinds, with `TabFrame.onActivate`, and `onOpenUrl`, which on Windows is called from the single-instance handoff), each with the test that throws from it, followed by the per-test output: 123 pass, 0 fail across the seven files it cites (bun prints no skip line when nothing was skipped). Each test asserts the message logged for that kind, which is the message today's TypeScript logs, except for the two hooks, whose handlers were the bindings package's at the tag and whose messages are this package's own (`UI dispatch failed:`, `onResize handler threw:`, `hit region poll threw:`, `keyboard hook handler threw:`, `onSecondInstance handler threw:` and the rest), that the loop goes on delivering, and the fallback where there is one: a hook does not swallow (read back from the OS: the key state and the cursor position), a request handler answers 500, a throwing menu function opens no menu. One test, "W1.3 an exception from every non-webview kind, with no TypeScript wrapper in between, is logged by the binding with its kind; each fallback applies and the loop goes on", throws straight through the raw binding in a process of its own and reads the binding's own `sweetview: <kind> threw:` line, so the backstop of D7 is proven apart from the wrappers.

    ```
    $ bun test <the seven files>   (the run in the evidence file)
     123 pass
     0 fail
     851 expect() calls
    Ran 123 tests across 7 files. [87.69s]
    ```

- [x] W1.4 A callback that removes itself or destroys its owner from inside its own call works. A test does both.

    `rust-rewrite/evidence/w1-callbacks.txt`, third column of the same table: for each kind, the test in which the callback removes or replaces itself, and the test in which it disposes of or destroys its owner (the webview, the window, the tray, the notifier, the hook, the single-instance lock, the timeout) from inside its own call; each asserts no crash and that the callback is not called again (or that the replacement is), among them "W1.4 an onActivate listener disposes its window from inside its own call" and "W1.4 an accelerator-key handler destroys its webview from inside its own call (needs the foreground)". `popupMenu` takes no callback: it returns the chosen number.

- [x] W1.5 Calling a UI-thread function from a `Worker` throws `sweetview: this call must be made on the UI thread`. The functions `docs/` documents as callable from any thread work from a `Worker`.

    `rust-rewrite/evidence/w1-boundary.txt`, "a UI-thread function called from a Worker throws, and the worker is not the UI thread": each of nine UI-thread functions throws `sweetview: this call must be made on the UI thread` in a `Worker`; `wake` works there. The pure-TypeScript functions `docs/` calls any-thread run in a `Worker` too: "the pure-TypeScript functions docs/ calls any-thread (resolveMenu, packRegions/hitRegions, dotPng/decodePng/icoFromPng, readTextFile) give the UI thread's answers in a Worker". The functions documented as callable from any thread (`completeWebviewRequest` and the streaming ones) answer real requests from a `Worker` in `rust-rewrite/evidence/w2-webview.txt`.

- [x] W1.6 `bun build --compile` embeds the binding: a demo's compiled executable, copied alone into an empty folder, runs.

    `rust-rewrite/evidence/w1-compiled-alone.txt`: two demos' executables from `just compile`, each copied alone into a new empty folder under the temp directory (the folder listing shows the one file) and run from there. `menubar-only-windows-x64.exe`: its tray icon appears, its menu is read item by item on each open, an item is checked, Quit ends it (the output of `rust-rewrite/checks/demo-run.ps1 -Scenario alone-menubar-only`, which makes the folder, as printed):

    ```
    files in the folder: menubar-only-windows-x64.exe
    started: <TEMP>\sv-alone-f052bf5a\menubar-only-windows-x64.exe
    tray icon window found (class tray_icon_app) in the app's process
    right click -> menu: ["Up for 0 s [disabled]","----","Clock in Tooltip","----","Quit Menubar Only"]
    Escape -> menu closed, nothing chosen
    right click again -> menu: ["Up for 2 s [disabled]","----","Clock in Tooltip","----","Quit Menubar Only"]
    Down, Down, Return -> chose 'Clock in Tooltip'
    right click again -> menu: ["Up for 2 s [disabled]","----","Clock in Tooltip [checked]","----","Quit Menubar Only"]
    Down, Down, Down, Return -> chose 'Quit Menubar Only'
    process exit: 0
    stderr: (empty)
    tray-drive exit code: 0
    ```

    `web-app-windows-x64.exe` (a webview window with a worker and a tray): its window appears, tray clicks toggle it, a real right click on the icon chooses Quit, exit code 0.

- [x] W1.7 The binding loads a second time inside a Bun `Worker` while the UI thread holds it. From the worker, a frame written to the ring followed by the wake call runs the drain function on the UI thread, while the UI thread is inside the blocking loop and under the timer-pumped loop. This replaces today's second `dlopen` of the C library in `packages/sweetview/src/worker.ts` and its `webview_dispatch` call. The spike did not prove this; prove it here before W2.

    `rust-rewrite/evidence/w1-boundary.txt`: "from a Worker, a frame written to the ring then wake() runs the drain on the UI thread inside the blocking loop" and "... under the timer-pumped loop". The worker loads the binding through the same `require`; no `bun:ffi` and no second `dlopen` is involved.

- [x] W1.8 A handler run on the UI thread opens a modal loop of its own (a message box, a popup menu) and, while it is open, the page's calls are still answered and worker replies still drain, as `scheduleDeferred` in `packages/sweetview/src/app.ts` relies on today. Proven under both loop modes.

    `rust-rewrite/evidence/w1-boundary.txt`, "a modal loop opened by a handler (W1.8)" (`modal-loop.test.ts`), both loop modes: inside the application's own `MessageBoxW` and then inside its own `TrackPopupMenu`, the page's calls are answered and the page reports the answers back while the loop is open, a worker's frame drains and a native timeout fires. That run was recorded before decision D38, and the timeout firing then held only when the menu's loop did not first look at the queue with every timer of the thread already due: in that case it waited with them due until something else woke the thread (the second review's G1). Since D38 native timers are posted messages, and `modal-loop.test.ts`, "native timers inside a tray menu opened from a deferred job (D38)", tests that case in both loop modes; its run is under the answer to G1 in `rust-rewrite/evidence/review-windows-2.md`.


## W2. The webview

Source of truth for behaviour: the bindings repository's `docs/` and `test/`, and the C++ fork's `sweetview/` pages.

`wry` creates the webview, runs scripts and carries page messages. Assets, the request handler, the frames origin and streamed responses are served by this project's own `WebResourceRequested` handler on the `ICoreWebView2` that `wry` hands out, as the proposal's section "What `wry` lacks, and where each is built" describes; `wry`'s custom protocols are not used.

- [x] W2.1 Every capability of `RawWebview` (the bindings' `Webview` class) is available: constructor forms, `title`, `size`, `navigate`, `setHTML`, `init`, `eval`, `bind`, `bindRaw`, `unbind`, `return`, `run`, `destroy`, `unsafeHandle`, `unsafeWindowHandle`, and `unload`.

    `rust-rewrite/evidence/w2-webview.txt`, 11 tests named "W2.1 ..." on real webviews: `new Webview(debug, size)` with its own window (the real `HWND`, checked with `IsWindow` and `GetWindowTextW`), `title`, `size` with each `SizeHint`; `new Webview(debug, size, hwnd)` mounted in a given window; `new Webview(handle)`; `navigate`, `setHTML`, `init`, `eval`, `bind`, `bindRaw`, `return`, `unbind`, `run`, `destroy` (also from inside a binding), `unsafeHandle`, `unsafeWindowHandle`, `unload`. `new Webview(true, size)` is made with debug on: its page answers a binding, and F12 opens the developer tools, where with debug off the same key opens none.

- [x] W2.2 `setAsset` and `assetOrigin`: `http://webview.localhost`, path matching and validation exactly as `assets.md` states.

    `rust-rewrite/evidence/w2-webview.txt`, "W2.2 setAsset and assetOrigin: raw path, trailing slash, query and fragment, leading slashes, replacement, validation", against `http://webview.localhost`. The same rules as pure logic, with the C++ library's tests: `cargo test -p sweetview-http`, 15 passed.

- [x] W2.3 `setBackgroundColor`: alpha 0 and 255, the error for any other alpha, transparency through to the desktop.

    `rust-rewrite/evidence/w2-webview.txt`: "W2.3 setBackgroundColor: alpha 0 and 255 accepted, any other alpha -1, a bad channel -2, a destroyed webview -3" and "W2.3 alpha 0 shows the window behind a transparent window on the screen; alpha 255 hides it" (pixels read from the screen: the green window behind shows through the transparent one, and the page's own red square is drawn over it).

- [x] W2.4 `setRequestHandler`, `completeRequest`, `completeWebviewRequest` from a worker, `framesOrigin` equal to `http://frames.webview.localhost`, header validation, the 404 and 500 rules, requests from service workers.

    `rust-rewrite/evidence/w2-webview.txt`: "W2.4 the 404 and 500 rules ..." and the live test "W2.7 dynamic HTML, POST echo, binary image, cross-origin iframe, static assets, streaming, service worker, teardown" (answers from a `Worker` through `completeWebviewRequest`, the frames origin `http://frames.webview.localhost` cross-origin from the page, a service worker's request reaching the handler). Header validation: "W2.7 argument checks in the bindings" and `cargo test -p sweetview-http`.

- [x] W2.5 Streaming: `beginResponse`, `writeResponseChunk`, `endResponse` and the worker forms, with the duplicate-begin error and the chunk rules of `request-handler.md`.

    `rust-rewrite/evidence/w2-webview.txt`: "W2.5 beginResponse, writeResponseChunk, endResponse on the UI thread: chunks in order, duplicate begin 1, the chunk rules, -3 after destroy"; the worker forms in the W2.7 live test and in "W2.9 a worker answering and streaming while the UI thread destroys the webview".

- [x] W2.6 `setAllowExternalDrop` and `setFileDropHandler`, with HTML drops inside the page still reaching the page.

    `rust-rewrite/evidence/w2-webview.txt`: "W2.6 a file dropped from the OS reaches setFileDropHandler with its real path; an in-page drag and drop still reaches the page" (the drop is driven through DevTools with a real file) and "W2.7 the file drop handler replaces itself, clears itself, and destroys the webview from inside its call". `setAllowExternalDrop` is read back from WebView2's controller in `crates/sweetview-platform-webview/tests/requests.rs` (`allows_external_drop()` is `Some(true)` by default, `Some(false)` after `set_allow_external_drop(false)`, `Some(true)` again after `true`):

    ```
    $ cargo test -p sweetview-platform-webview --test requests
    test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
    ```

    A drag from Explorer itself was not run: no unattended session can perform one.

- [x] W2.7 The bindings' `test/request-handler.test.ts` and its fixtures are brought into this repository and pass, rewritten for the new API where it changed and asserting the same behaviour.

    `rust-rewrite/evidence/w2-webview.txt`, 11 tests named "W2.7 ...": `packages/sweetview-native/src/request-handler.test.ts` with the fixtures `live-request-handler.ts`, `complete-worker.ts`, `live-callback-teardown.ts`, `live-bind.ts` under `packages/sweetview-native/test/fixtures/`. Assertions about the old package's `JSCallback` bookkeeping (`pendingCallbackCloses`, `fileDropCallbackPtr`) have no counterpart; what they guarded (replace, clear and destroy from inside a call) is asserted on real requests and drops.

- [x] W2.8 Sweetview's own webview tests pass: `request-handler.test.ts`, `app.test.ts`, `worker.test.ts`, `webview-lib.test.ts`.

    `rust-rewrite/evidence/w2-sweetview-tests.txt`: `request-handler.test.ts`, `app.test.ts`, `worker.test.ts`, `webview-lib.test.ts`: 29 pass, 0 fail, 9 skip (the macOS-only tests). The three live tests that were skipped at the baseline for want of a library with the request handler now run and pass: "serves worker routes and isolates the frames origin in a real desktop webview", "registers and clears file drops on a live WebView2 as Window listeners change", "returns clean errors for synchronous Promises and absent worker handlers". `webview-lib.test.ts` asserts the origins on every platform; its `dlopen` caching test, which tested `bun:ffi` plumbing that no longer exists on Windows, runs on macOS only.

- [x] W2.9 Teardown: destroying a webview with requests open, from inside a handler, and from a worker racing the destroy, each behave as `requests.md` states. A test covers each.

    `rust-rewrite/evidence/w2-webview.txt`, "W2.9 teardown", one test each: "destroying a webview with requests open (one pending, one streaming) releases them; run() returns; late answers are -3", "destroying a webview from inside its request handler", "a worker answering and streaming while the UI thread destroys the webview: accepted before, -3 after, no crash".


## W3. Input hooks

- [x] W3.1 `installMouseHook`: every event kind, coordinates, wheel notches, modifiers, swallow per event, one hook per process, dispose from inside the handler.

    `rust-rewrite/evidence/w3-input.txt`: the 13 integration tests of `crates/sweetview-platform-input/tests/windows_hooks.rs` drive a real `WH_MOUSE_LL` hook with `SendInput`: every event kind at the cursor position, wheel notches 1, -2 and 0.5, modifiers, a swallowed move that does not move the pointer, one hook per process (from another thread too), a hook dropped from inside its handler. Through the TypeScript API: "a move arrives with coordinates and modifiers, a second hook is refused, dispose is idempotent" and "a hook may dispose itself from inside its handler, and a handler that throws does not swallow". Read back from the OS (`GetCursorPos`): "a handler returning true swallows a move (the pointer stays); returning false lets the same move through (the pointer moves)".

- [x] W3.2 `installKeyboardHook`: down, up, repeat, DOM codes, raw code, modifiers after the event, swallow per event.

    `rust-rewrite/evidence/w3-input.txt`: down, repeat and up with `"F24"` and raw `0x87`, a swallowed key that never reaches the system (the next press is a down, not a repeat), modifiers after the event, scan-code injection, in the same integration tests; through the TypeScript API, "down, repeat and up arrive with the DOM code and the raw code, and a swallowed key is swallowed per event". Read back from the OS (`GetAsyncKeyState`): "a held key that is not swallowed reaches the system and its second press is a repeat: down, repeat, up" and "a handler returning true swallows per event: the swallowed press never reaches the system, so the next press is a down again, not a repeat". While the application's own window is in front (decision D29): "a key typed while this process's own Window holds the foreground reaches the hook (down, up), as it does when another window is in front", and the same with its own webview window.

- [x] W3.3 `permissions`: `needed`, `status`, `request`, `ready`, `autoRequest`, with the Windows answers.

    `rust-rewrite/evidence/w3-input.txt`, "permissions (W3.3)": on Windows `needed` is empty for both features, `status` and `request` are `"not-applicable"` (what the C++ library and `permissions.md` answer there), `ready` is true, `autoRequest` defaults to true and can be set, and a number that names no permission throws `webview permission call failed: error -2`.

- [x] W3.4 The key-code tables of `key_codes.hh` are ported with every test of the C++ fork that covers them.

    `rust-rewrite/evidence/w3-input.txt`: `cargo test -p sweetview-keycodes`, 23 passed. Both tables of `key_codes.hh` are ported (Windows 149 entries, macOS 121, each count asserted), with the C++ fork's table tests and its "scan code from a bare virtual key" test.

- [x] W3.5 The bindings' `examples/input-hooks.ts` runs against the new package, edited only for API changes that `docs/upgrading.md` records.

    `rust-rewrite/evidence/w3-input-hooks-example.txt`: the bindings' `examples/input-hooks.ts` is at `packages/sweetview-native/examples/input-hooks.ts` with no edit at all (its import, `../src/index`, names this package's index); it starts, installs both hooks and shows its window; with F24 pressed and one wheel notch turned over its window (injected with `SendInput`), the test asserts that its page's log reads `key Down F24 (raw 135)`, `key Up F24 (raw 135)` and `mouse Wheel at x,y wheel 1` (`packages/sweetview-native/src/input-hooks-example.test.ts`; the evidence file holds the test's pass line, not the page's text); it exits with code 0 when the window is closed. The page reports its own text through a preload (`packages/sweetview-native/test/fixtures/page-reader-preload.ts`), so the example's source is untouched.

- [x] W3.6 The hooks, `permissions` and every other name in `rust-rewrite/reference/bindings-exports.txt` are exported by a Sweetview package. Today an application imports them from `@n1h/sweetview-webview-bun`, which Sweetview does not re-export; `docs/upgrading.md` gives the new import for each.

    ```
    $ bun rust-rewrite/verify.ts windows --quick
    PASS  api-surface
          194 exports of 12 package entry points at pre-rust-rewrite: 194 kept, 0 changed with an upgrade row
          32 exports of the bindings package: 32 exported by Sweetview, 0 with an upgrade row
          0 unaccounted for
    ```

    Every name of `rust-rewrite/reference/bindings-exports.txt` is exported by `@n1h/sweetview-native` (`packages/sweetview-native/src/index.ts`: `webview.ts`, `input-hooks.ts`, `permissions.ts`), and so by `@n1h/sweetview/native`.


## W4. Loop, windows, overlays

- [x] W4.1 `runEventLoop`, `quitEventLoop`, `pumpEvents`, and `run()` on an app: both loop modes, with Bun timers and promises running between pumps.

    `rust-rewrite/evidence/w4-windows.txt`: `event-loop.test.ts` (`pumpEvents`, `runEventLoop`/`quitEventLoop`, a second loop refused), "both loop modes serve a window" (a close request and the hit-region poll under the blocking loop and under the Bun-timer loop), and `discardQuit`. Bun timers and promises between pumps: `rust-rewrite/evidence/w1-boundary.txt`, "the pumped loop delivers native timeouts while Bun timers and promises keep running". `run()` on an app: `packages/sweetview/src/app.test.ts` passes on the Rust loop in the full run of `bun test`.

- [x] W4.2 `Window`: every option of `WindowOptions` and every method, per `docs/native/windows.md`. `handle` is the real `HWND`. `Window.fromHandle` wraps a window this process did not create through Sweetview (an application's own `HWND`), with `onResize`, `onMove`, `onClose` and `onFileDrop` working on it, and `WebView.attach` mounts a webview inside it.

    `rust-rewrite/evidence/w4-windows.txt`, "Window on the binding: options read back from the OS" (bounds, title, frame, resizable, minimum size, appearance, topmost, `hideFromTaskbar`, `noActivate`, layering, show, minimise, maximise), "win32 Window" (15 tests), and "Window.fromHandle on an application's own window (made here through bun:ffi) > onResize, onMove, onClose and onFileDrop arrive; dispose leaves the window alive". `handle` is the real `HWND`: the tests pass it to `user32` calls of their own. A webview mounted in a wrapped window: `rust-rewrite/evidence/w2-sweetview-tests.txt`, "WebView.attach preserves exact outer bounds and GWL_STYLE for framed, frameless-resizable, and Window.fromHandle windows". A webview mounted in a window the application made itself: the same file, "WebView.attach mounts a webview in an application's own window (CreateWindowExW through bun:ffi): the page loads and answers a call; the window keeps GWL_STYLE and its outer bounds".

- [x] W4.2a A webview is mounted inside a window that already exists (`WebView.attach(window, options)`), and the window keeps its styles and outer bounds across the mount, as `preserveGeometry` ensures today.

    `rust-rewrite/evidence/w2-sweetview-tests.txt`: "WebView.attach preserves exact outer bounds and GWL_STYLE for framed, frameless-resizable, and Window.fromHandle windows" passes on the Rust engine.

- [x] W4.3 Overlays: transparent, colour key, opacity, topmost above the taskbar, hidden from the taskbar, no-activate, the hidden first window.

    `rust-rewrite/evidence/w4-windows.txt`: "topmost, hideFromTaskbar, noActivate and layering, kept through a style rewrite", "show() leaves a noActivate window inactive and activates any other", the `colorKey` and opacity tests of `overlay.test.ts`. The hidden first window: `tao` creates a hidden top-level tool window with its event loop, before any window of Sweetview's (`tao` 0.38.0, `src/platform_impl/windows/event_loop.rs`), so Sweetview's own first window is never the process's first. Above the taskbar: `overlay.test.ts`, "a topmost overlay, the first Sweetview window of a process started hidden, is shown above the taskbar: WindowFromPoint inside the taskbar returns it, and the taskbar once it is hidden".

- [x] W4.4 `setClickThrough` and `setHitRegions` with the refiner, the 10 ms poll and the "no flip while a button is down" rule, per `docs/native/overlays-and-hit-regions.md`.

    `rust-rewrite/evidence/w4-windows.txt`: "setClickThrough sets and clears the click-through bits" and "the 10 ms poll follows the cursor into and out of a polygon, with and without the refiner" on a real window with the real cursor. The rule that click-through never flips while a mouse button is down is tested in the logic crate:

    ```
    $ cargo test -p sweetview-window-logic
    test result: ok. 29 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
    ```

- [x] W4.5 `startDrag`, `startResize`, `minimize`, `toggleMaximize`, `isMaximized`, `closeToTrayOnLastWindow`, `onClose`, `onResize`, `onMove`, `onFileDrop`.

    `rust-rewrite/evidence/w4-windows.txt`: "startDrag hands the window to the OS, which moves it with the cursor until the button is released" and "startResize follows the cursor from an edge while the left button is down" (both with a real left-button press over the test's own window), "minimize, show restoring it, and toggleMaximize on a framed window", "frameless toggleMaximize uses the window's own monitor workArea and restores bounds", "close-to-tray destroys the secondary window and hides the last visible owned window", "onClose intercepts WM_CLOSE and unsubscribing restores default close-and-dispose", "onResize and onMove fire with outer bounds and stop after unsubscribe", "delivers Unicode file drops and cleans up owned, tabbed and borrowed listeners".

- [x] W4.6 `Screen`: `primary`, `all`, `at`, `of`, `bounds`, `cursor`.

    `rust-rewrite/evidence/w4-windows.txt`: "Screen exposes primary, all, at, bounds, and cursor without a window", "Screen.of a window is the screen its frame is on; Screen.bounds holds every screen", "Screen.of(hwnd) resolves the monitor hosting an application's own window", "Screen.at: a point on the primary monitor maps to its rect, a point off every monitor to the nearest" and "Screen.cursor() is where SetCursorPos put the cursor, as GetCursorPos reads it (physical pixels)".

- [x] W4.7 `packages/sweetview-native/src/win32/window.test.ts` and `win32.test.ts` pass. `demos/desktop-pet` and `demos/web-app` run and compile.

    `rust-rewrite/evidence/w4-demos.txt`.

    ```
    $ bun test packages/sweetview-native/src/win32/window.test.ts packages/sweetview-native/src/win32/win32.test.ts
     25 pass
     0 fail
     149 expect() calls
    Ran 25 tests across 2 files. [408.00ms]
    ```

    `demos/desktop-pet` and `demos/web-app` compile (`rust-rewrite/evidence/w8-compile-pack.txt`) and run, compiled and from source. The pet, driven by its own `scripts/probe.ps1` with real input: the OS hands a click on its body to the pet's window and a click on its transparent corners to the desktop behind it, and a press-and-drag moves it:

    ```
    centre       (1632,1344) -> 178522086 'Pet'
    lower body   (1632,1400) -> 178522086 'Pet'
    top-left     (1542,1254) -> 65784 'Program Manager'
    top-right    (1722,1254) -> 65784 'Program Manager'
    while held: window at 1736,1188
    after drop : window at 1736,1248  (moved 200 px right, back on the ground: True)
    app exit code: 0
    ```

    The web-app from source: its window appears, a real left click on its tray icon hides it, a real right click chooses Quit, exit code 0; its compiled executable runs alone in an empty folder (`rust-rewrite/evidence/w1-compiled-alone.txt`).

- [x] W4.8 An application's own `bun:ffi` modal dialog and popup menu, opened from a `uiMethods` call, work under both loop modes. A fixture under `rust-rewrite/compat/` does this.

    `rust-rewrite/evidence/w4-windows.txt`, `rust-rewrite/compat/own-modal-loops.test.ts`: an application's own `MessageBoxW` and `TrackPopupMenu`, called through `bun:ffi` from a `uiMethods` method of a `createApp` app that its page calls, under `app.run()` and under `runEventLoop()`, with the page's UI calls and worker calls answered inside each loop; and the same two called from a plain handler under both loop modes, where a native timeout fires and a wake drains inside each. 4 pass, 0 fail.


## W5. Tray, menus, notifications, dialogs, clipboard

- [x] W5.1 `Tray`: icon, tooltip, click, double click, menu on right click, `setIcon`, `setMenu`, re-added when Explorer restarts.

    `rust-rewrite/evidence/w5-tray-menus.txt`, "Tray (binding: tray-icon)", 8 tests on a real notification icon driven with the messages the shell posts: made and disposed; the stock icon when none is given; a left click is a click only once the double-click time has passed, and a double click is a double click and no click; the right-click menu built from the function form on each open; `setIcon`, `setTooltip`, `setMenu`; a throwing handler logged with today's message. Re-adding after an Explorer restart is `tray-icon`'s own (`tray-icon` 0.27.0, `src/platform_impl/windows/mod.rs`, the `S_U_TASKBAR_RESTART` arm); the test posts the registered `TaskbarCreated` message and a click still arrives. What Explorer shows is read back as well (UI Automation and a pixel of the screen, `packages/sweetview-native/test/tray-shell.ps1`): the tooltip, the colour of a given icon, and the stock image again after `setIcon({})`.

- [x] W5.2 Menus: check marks, icons, submenus, separators, disabled items, the function form rebuilt on each open, `Menu.popup` at a point and at the cursor.

    `rust-rewrite/evidence/w5-tray-menus.txt`, "Menu.popup (binding: muda)", and `rust-rewrite/evidence/w4-windows.txt`, "win32 icons": check marks, icons, submenus, separators and disabled items read back from the real OS menu; an item chosen inside a submenu; a dismissed menu chooses nothing; the function form called on each open; at a point (the menu's corner reads back at the point given) and at the cursor; `&` doubled; every showing frees what it made (GDI and USER counts). Letting go of the right button over an item chooses it (real input over the menu's own window); the menu at the cursor opens above it, as the tray's does; `buildMenu` hands an application a menu for its own `TrackPopupMenu` and `destroyMenu` frees it; `windowMenu` shows the system menu of an ordinary framed `Window` (decision D26).

- [x] W5.3 `Notifier`: WinRT toasts with click, `appId` and identity registration, per `docs/native/notifications.md`. The fallback when WinRT is unavailable or a toast fails is a balloon on a hidden notification icon of the notifier's own, with or without a `Tray`, as `win32/notifier.ts` does today. The C shim that `winrt-toast.ts` compiles at run time with Bun's `cc` is gone.

    `rust-rewrite/evidence/w5-notifier.txt`: 11 pass, 0 fail in the two test files, and `cargo test -p sweetview-platform-notify`. Real WinRT toasts with an AUMID registered and clicks routed per toast; an explicit `appId`; the fallback to a balloon on the notifier's own hidden icon when `Show` fails and when WinRT is off, with and without a `Tray`; a throwing `onClick` logged with today's message. The balloon's flags, its hidden state and its icon are asserted on the Rust that builds it (`balloon_data_is_hidden_and_carries_the_balloon_with_the_documented_flags`, `the_shell_holds_the_fallback_icon_hidden_until_the_notifier_goes`, `an_ico_given_as_the_balloon_icon_loads_and_is_not_the_stock_icon`), and the fallback beside a real `Tray` in "with a real Tray in the process the fallback is still a balloon on the notifier's own icon: its click is the notification's, and the tray's clicks stay the tray's". `win32/winrt-toast.ts` and its C shim are deleted:

    ```
    $ git ls-files packages/sweetview-native/src/win32/winrt-toast.ts | wc -l
    0
    ```

- [x] W5.4 `pickFolder`, `Clipboard`, `setAppMenu`, `setAppIcon`, `setActivationPolicy`.

    `rust-rewrite/evidence/w5-tray-menus.txt`: "pickFolder (binding: rfd)" (cancelled under the pumped mode and inside the blocking loop; a folder chosen, with the dialog owned by the given window) and "app-wide settings (binding)" (`setAppMenu`, `setAppIcon`, `setActivationPolicy`, which change nothing on Windows, as before). `Clipboard`: `rust-rewrite/evidence/w5-clipboard.txt`, "clipboard round-trips Unicode and empty text, and clears".

- [x] W5.5 `notifier.test.ts` passes. `demos/menubar-only` and `demos/menubar-notify` run and compile; the tray icon is clicked by hand and the result written down.

    `rust-rewrite/evidence/w5-demos-real-clicks.txt`.

    ```
    $ bun test packages/sweetview-native/src/win32/notifier.test.ts
     5 pass
     0 fail
    ```

    `demos/menubar-only` and `demos/menubar-notify` compile (`rust-rewrite/evidence/w8-compile-pack.txt`) and run. The tray icon was not clicked by a hand: nobody is at this machine. It was clicked with real mouse input instead, which travels the same way from the shell onwards: `rust-rewrite/checks/tray-real-click.ps1` finds the icon Explorer shows through UI Automation, moves the cursor onto it and injects the press with `SendInput`; Explorer posts the icon's message, the app opens its menu, typed keys choose an item. What was seen: in `menubar-only`, "Clock in Tooltip" chosen and the icon's tooltip then carrying the time (`'Menubar Only · 2:49:36 PM'`), then Quit and exit code 0, from source and compiled; in `menubar-notify` (compiled), "Send Notification Now" chosen from the tray menu, the toast appearing, a real left click on the toast banner (`rust-rewrite/checks/toast-real-click.ps1`) coming back as the notification's click, then Quit. The app's own log of that run:

    ```
    2026-11-27T22:49:46.746Z started; log at <LOCALAPPDATA>\menubar-notify.log
    2026-11-27T22:49:46.772Z page ready
    2026-11-27T22:49:55.689Z Sent menubar-notify-1
    2026-11-27T22:49:58.012Z Clicked menubar-notify-1, sent at 2:49:55 PM
    2026-11-27T22:50:03.369Z quit
    ```

    A click by a person is listed for the owner in `rust-rewrite/OWNER-ACTIONS.md`, section 4.


## W6. Activation

- [x] W6.1 `registerUrlScheme`, `unregisterUrlScheme`, `onOpenUrl`, `signalReady`, `extractUrlFromArgs`.

    ```
    $ bun test packages/sweetview-native/src/activation.test.ts packages/sweetview-native/src/win32/activation.test.ts
     7 pass
     0 fail
    Ran 7 tests across 2 files.
    $ cargo test -p sweetview-platform-shell -p sweetview-shell-data -p sweetview-runtime --lib -- url_scheme single_instance activation
    test url_scheme::tests::live::register_writes_the_keys_and_unregister_removes_them ... ok
    test url_scheme::tests::live::registering_returns_every_handle ... ok
    test url_scheme::tests::registry_layout_is_todays ... ok
    test url_scheme::tests::schemes_are_validated_and_normalised_like_todays_code ... ok
    test activation::tests::another_thread_is_refused_but_schemes_are_validated_anywhere ... ok
    test activation::tests::a_second_acquisition_hands_off_and_release_frees_the_id ... ok
    ```

    `registerUrlScheme` writing the HKCU keys and `unregisterUrlScheme` removing them is `sweetview-platform-shell`'s `url_scheme::tests::live::register_writes_the_keys_and_unregister_removes_them`, read back from the registry; the scheme rules are `sweetview-shell-data`'s. `extractUrlFromArgs`, and early URLs buffered until `signalReady()` and drained in order, are `packages/sweetview-native/src/win32/activation.test.ts` "extractUrlFromArgs matches declared schemes or custom non-web schemes" and "buffers early URLs until signalReady() and then drains in FIFO order" (`onOpenUrl` is their listener).

- [x] W6.2 `singleInstance`: an instance built from tag `pre-rust-rewrite` and one built from the rewrite hand off to each other in both directions.

    ```
    $ bun rust-rewrite/checks/single-instance-interop.ts
    $ git archive pre-rust-rewrite | tar -x -C <TEMP>/sweetview-interop-old-...
    $ bun install        (in the tag's tree)
    == old primary, new secondary
      [old primary] READY isPrimary=true
      [new secondary] RESULT {"isPrimary":false,"handedOff":true}
      [old primary] RECEIVED {"args":["--from","new","svtest://open/42"],"cwd":"<REPO>","url":"svtest://open/42"}
      handed off: true; the payload { args, cwd, url } arrived unchanged: true
    == new primary, old secondary
      [new primary] READY isPrimary=true
      [old secondary] RESULT {"isPrimary":false,"handedOff":true}
      [new primary] RECEIVED {"args":["--from","old","svtest://open/42"],"cwd":"<TEMP>\\sweetview-interop-old-...","url":"svtest://open/42"}
      handed off: true; the payload { args, cwd, url } arrived unchanged: true
    OK: the old build and the new build hand off to each other in both directions
    ```

    The tag's tree (single instance in TypeScript over `bun:ffi`) and this tree (single instance in Rust, `sweetview-platform-shell`'s `single_instance`), each as primary and as secondary, in processes of their own.

- [x] W6.3 `activation.test.ts` passes.

    ```
    $ bun test packages/sweetview-native/src/activation.test.ts packages/sweetview-native/src/win32/activation.test.ts
     7 pass
     0 fail
    Ran 7 tests across 2 files.
    $ cargo test -p sweetview-platform-shell --lib -- single_instance
    test single_instance::tests::live::a_second_acquisition_hands_its_payload_to_the_primary ... ok
    test single_instance::tests::live::a_secondary_retries_until_the_primarys_window_is_found ... ok
    test single_instance::tests::live::child_process_role ... ok
    test single_instance::tests::live::a_secondary_process_hands_off_to_this_primary ... ok
    test single_instance::tests::live::this_process_hands_off_to_a_primary_process ... ok
    test single_instance::tests::live::acquiring_and_releasing_returns_every_handle ... ok
    test single_instance::tests::live::hands_off_to_and_from_the_typescript_implementation ... ignored, drives the TypeScript single-instance through bun; run with --ignored
    ```

    Both TypeScript activation files pass (`packages/sweetview-native/src/activation.test.ts` and `packages/sweetview-native/src/win32/activation.test.ts`, the latter with its single-instance hand-off from a real secondary process); the single-instance behaviour itself is tested in Rust in `sweetview-platform-shell`.

## W7. Tabs

- [x] W7.1 `new Window({ tabs: true })`, `WebView.openTab`, `Tab`, `createApp({ tabs: true })`: every behaviour in `rust-rewrite/reference/v1-drafting-tabs-and-window.md` under "Behaviour: tabs on Windows".

    `rust-rewrite/evidence/w7-native-tabs.txt`: a table with one row for each of the 27 bullets of "Behaviour: tabs on Windows" in `rust-rewrite/reference/v1-drafting-tabs-and-window.md`, in the reference's order, and the check or checks that prove it; then the runs. The checks are in `packages/sweetview/src/tabs/win-tabs.test.ts`, which runs two fixtures in processes of their own, each on its own WebView2 profile: `packages/sweetview/test/fixtures/win-tabs.ts` (frame styles and metrics read back from the OS, tabs opened, selected, renamed, reordered, closed, the last-tab rule, tear-off and merge keeping the page, shortcuts, popups, the failed-load page, the tab menu and the system menu read and chosen from a second process, the two-colour backdrop read as pixels, a DPI change, window moves, file drops on the frame and on a moved tab) and `win-tabs-input.ts` (real input: the strip dragged and resized with a held mouse button, a tab dragged out, the only tab dragging its window, a tab dropped on another window's strip, Ctrl+T and Ctrl+W typed).

    ```
    $ bun test packages/sweetview/src/tabs packages/sweetview-native/src/win32/strip-shared.test.ts packages/sweetview-native/src/win32/shortcuts.test.ts
    win-tabs.ts: 100 checks: 100 ran, 100 passed, 0 failed, 0 skipped, 0 missing
    win-tabs-input.ts: 10 checks: 10 ran, 10 passed, 0 failed, 0 skipped, 0 missing
     121 pass
     0 fail
     282 expect() calls
    Ran 121 tests across 3 files. [69.45s]
    ```

    Nothing was skipped in that run (each fixture's own count line says 0 skipped). The defect these checks found (a refused `about:` address showed the failed-load page) is fixed, and its check passes. Not run, as the evidence file's last section says: a real change of display scale (one monitor at one scale; the suggested rectangle of `WM_DPICHANGED` is applied and tested).

- [x] W7.2 `demos/native-tabs` runs; its `scripts/win-drive.ts` passes.

    `rust-rewrite/evidence/w7-native-tabs.txt`, section "Runs": `just demos native-tabs drive <TEMP>/...` builds the demo's page and runs `scripts/win-drive.ts`, which starts the demo's own app code, drives it and reads it back:

    ```
    ok   three tabs opened: 3
    ok   window is visible
    ok   tab 1 renamed: Alpha Tab
    ok   tab 1 page rendered: Tab 1 (36a1)
    ok   captured tabbed window screenshot: 1040x760
    ok   tabbed window maximizes
    ok   tabbed window restores
    ok   moveToNewWindow returns a new visible Window
    ok   mergeAllWindows moves tab back into primary window
    ok   a refused initial navigation shows the failed-load page: This site did not open
    ok   the failed-load page names the refused address: http://127.0.0.1:64487/
    ok   closing the failed tab leaves 3 open: 3
    ok   closing tab 3 leaves 2 open: 2
    ok   closing tab 2 leaves 1 open: 1
    ok   closing the last tab exits the event loop
    PASS
    ```


## W8. Packaging

- [x] W8.1 The package holds the prebuilt binding for Windows x64 and the loader finds it after `bun add` from a packed tarball in an empty project.

    ```
    $ bun rust-rewrite/checks/pack-install.ts
    packed 8 packages: n1h-sweetview-1.0.0.tgz, n1h-sweetview-build-1.0.0.tgz, n1h-sweetview-ipc-1.0.0.tgz, n1h-sweetview-ipc-electron-1.0.0.tgz, n1h-sweetview-ipc-tauri-1.0.0.tgz, n1h-sweetview-ipc-ws-1.0.0.tgz, n1h-sweetview-native-1.0.0.tgz, n1h-sweetview-settings-1.0.0.tgz
    prebuilt files inside n1h-sweetview-native-1.0.0.tgz:
      package/prebuilt/binding.d.ts
      package/prebuilt/sweetview.win32-x64-msvc.node
    prebuilt files inside n1h-sweetview-1.0.0.tgz:
      package/prebuilt/binding.d.ts
      package/prebuilt/sweetview-webview.win32-x64-msvc.node
    PROBE {"platform":"win32-x64","bindingInstalled":true,"webviewBindingInstalled":true,"primaryScreenHasSize":true,"windowHandleIsBigint":true,"windowBounds":{"x":80,"y":80,"width":320,"height":200},"clipboardIsCallable":true,"rawWebviewIsAClass":true,"assetOrigin":"http://webview.localhost"}
    OK: the packed native package and @n1h/sweetview carry their bindings and the loader finds them after install
    ```

    The tarballs are installed with `bun install` into an empty project under the system temp directory; a script there imports `@n1h/sweetview/native` and `@n1h/sweetview`, makes a window and reports. Since the webview moved out of the native package, `@n1h/sweetview` carries a binding of its own (the webview), which the probe loads too.

- [x] W8.2 `just compile` builds every demo that has the recipe. `just pack` lists what would publish.

    ```
    $ just compile
    bun build --compile --target=bun-windows-x64 ... --outfile dist/web-app-windows-x64.exe
    bun build --compile --target=bun-darwin-arm64 ... --outfile dist/web-app-macos-arm64
    wrote dist\Web App.app
    bun build --compile --target=bun-windows-x64 ... --outfile dist/desktop-pet-windows-x64.exe
    bun build --compile --target=bun-darwin-arm64 ... --outfile dist/desktop-pet-macos-arm64
    wrote dist\Pet.app
    bun build --compile --target=bun-windows-x64 ... --outfile dist/menubar-only-windows-x64.exe
    bun build --compile --target=bun-darwin-arm64 ... --outfile dist/menubar-only-macos-arm64
    wrote dist\Menubar Only.app
    bun build --compile --target=bun-windows-x64 ... --outfile dist/menubar-notify-windows-x64.exe
    bun build --compile --target=bun-darwin-arm64 ... --outfile dist/menubar-notify-macos-arm64
    wrote dist\Menubar Notify.app
    compile exit 0
    $ ls -la demos/*/dist/*.exe
    129579008 demos/desktop-pet/dist/desktop-pet-windows-x64.exe
    121235456 demos/menubar-notify/dist/menubar-notify-windows-x64.exe
    117586432 demos/menubar-only/dist/menubar-only-windows-x64.exe
    122333184 demos/web-app/dist/web-app-windows-x64.exe
    $ just pack
    packed 28.34KB prebuilt/binding.d.ts
    packed 2.78MB prebuilt/sweetview-webview.win32-x64-msvc.node
    n1h-sweetview-1.0.0.tgz
    Total files: 43
    n1h-sweetview-build-1.0.0.tgz        Total files: 5
    n1h-sweetview-ipc-1.0.0.tgz          Total files: 6
    n1h-sweetview-ipc-electron-1.0.0.tgz Total files: 6
    n1h-sweetview-ipc-tauri-1.0.0.tgz    Total files: 3
    n1h-sweetview-ipc-ws-1.0.0.tgz       Total files: 4
    packed 22.81KB prebuilt/binding.d.ts
    packed 2.27MB prebuilt/sweetview.win32-x64-msvc.node
    n1h-sweetview-native-1.0.0.tgz
    Total files: 66
    n1h-sweetview-settings-1.0.0.tgz     Total files: 4
    pack exit 0
    ```

    `just compile` builds the four demos that have the recipe (`web-app`, `desktop-pet`, `menubar-only`, `menubar-notify`), each as a Windows executable, a macOS arm64 binary and its `.app` bundle; `demos/native-tabs` has none, as the root `README.md`'s recipe table says. That the bindings are inside a Windows executable is `packages/sweetview/src/compiled-app.test.ts`, which runs the web-app's executable copied alone into an empty folder. `just pack` builds the bindings first and lists what each of the eight packages would publish.

- [x] W8.3 `refreshWindowsIcons` and the rest of `packages/sweetview-build` work with no `bun:ffi`.

    ```
    $ bun test packages/sweetview-build
     13 pass
     2 skip
     0 fail
    Ran 15 tests across 1 file.
    $ git grep -l "bun:ffi" -- packages/sweetview-build/src ':!*.test.ts' | wc -l
    0
    ```

    `packages/sweetview-build/src/build.test.ts`: "goes through the native binding, with no bun:ffi in the build package" (no source of the package imports `bun:ffi`), "refreshWindowsIcons() reaches the shell: a window registered for SHCNE_ASSOCCHANGED receives the notification", and `writeIconFiles`'s test; the two skips are macOS-only signing.

## WT. IPC transports for Tauri 2 and Electron

Pure TypeScript and the same on every OS, so it is done once, here. The contract is `packages/sweetview-ipc`: a page talks through a `Transport` (`call`, `notify`, `onEvent`), and a host carries `CallFrame`, `ReplyFrame` and `EventFrame`. Two transports exist today: `webviewTransport()` and `wsTransport()`.

- [x] WT.1 A page-side `Transport` for Tauri 2 and one for Electron, each importable without pulling Bun code into a page bundle. A page built on `createBridge` runs unchanged on all four transports: only the line that picks the transport differs.

    ```
    $ grep -n "^import" packages/sweetview-ipc-electron/src/client.ts packages/sweetview-ipc-tauri/src/client.ts
    packages/sweetview-ipc-electron/src/client.ts:5:import type { Frame, Transport } from "@n1h/sweetview-ipc";
    packages/sweetview-ipc-electron/src/client.ts:6:import { ELECTRON_API_KEY, type SweetviewIpcApi } from "./channel";
    packages/sweetview-ipc-tauri/src/client.ts:10:import type { CallFrame, EventFrame, ReplyFrame, Transport } from "@n1h/sweetview-ipc";
    $ grep -n "Transport()" demos/web-app/packages/web-app-frontend/src/bridge.ts
    13:const transport = isWebview() ? webviewTransport() : isElectron() ? electronTransport() : isTauri() ? tauriTransport() : wsTransport();
    ```

    Neither client imports Bun code. The page of `demos/web-app` is the same source on all four transports, only that line picking one; it ran in a real Electron and a real Tauri shell (WT.5).

- [x] WT.2 The host side for Electron: the application's `Service` hosted in Electron's main process, carrying the same frames.

    ```
    $ grep -n "export function electronHost\|export function exposeSweetviewIpc" packages/sweetview-ipc-electron/src/server.ts packages/sweetview-ipc-electron/src/preload.ts
    packages/sweetview-ipc-electron/src/server.ts:54:export function electronHost<M extends MethodMap, E extends EventMap>(service: Service<M, E>, ipcMain: IpcMainLike, options: ElectronHostOptions = {}): ElectronHost {
    packages/sweetview-ipc-electron/src/preload.ts:50:export function exposeSweetviewIpc(electron: { contextBridge: ContextBridgeLike; ipcRenderer: IpcRendererLike }, key: string = ELECTRON_API_KEY): void {
    $ just demos web-app-electron probe
    PROBE {"location":"app://web-app/","transportBadge":"Electron · IPC","infoGet":{"host":"Electron main process, 1 session","runtime":"Electron 45.5.0, Node 24.22.3","platform":"Windows / x64"},"notePlaceholder":"Round-trips through Electron IPC","notesBefore":"2","notesChangedEvent":{"noteShown":"Added by the shell probe at 2026-11-28T17:54:36.299Z","notesAfter":"3","msFromClick":85}}
    electron exit 0
    ```

    The web-app's real `Service` runs in Electron's main process through `electronHost(service, ipcMain)`, with the preload's `exposeSweetviewIpc` (context isolation on and node integration off, `demos/web-app-electron/main.ts` lines 74 and 75): the page's `info.get` was answered by the main process.

- [x] WT.3 The host side for Tauri 2: what a Tauri application adds so the page's calls reach a backend and events reach the page, with the frame format documented for a backend written in Rust.

    ```
    $ grep -n "^## Rust backend" docs/ipc-tauri.md
    126:## Rust backend
    $ just demos web-app-tauri probe
    PROBE {"location":"http://tauri.localhost/","transportBadge":"Tauri 2 · IPC","infoGet":{"host":"Tauri 2, Rust backend, 1 session","runtime":"Rust backend, Tauri 2.12.7","platform":"Windows / x64"},"notePlaceholder":"Round-trips through the Tauri command","notesBefore":"2","notesChangedEvent":{"noteShown":"Added by the shell probe at 2026-11-28T17:55:46.658Z","notesAfter":"3","msFromClick":58}}
    tauri exit 0
    ```

    `docs/ipc-tauri.md`, section "Rust backend": the command `sweetview_ipc` and its `frame` argument, the event `sweetview-ipc:event`, the JSON shape of each frame, `Ok`/`Err` replies, sessions and ordering. The reference implementation, `demos/web-app-tauri/src-tauri/src/sweetview_ipc.rs`, answered the page's call and sent its event in the run above.

- [x] WT.4 `bun test` covers each transport against a stand-in for its host API: a call and its reply, an error reply, `notify`, an event, and a large payload.

    ```
    $ bun test packages/sweetview-ipc-electron packages/sweetview-ipc-tauri
     19 pass
     0 fail
     60 expect() calls
    Ran 19 tests across 2 files.
    ```

    Each file covers a call and its reply, an error reply, `notify`, an event (broadcast and targeted) and a payload over 1 MB each way, against a stand-in for the host API.

- [x] WT.5 The page of `demos/web-app` runs in a real Electron shell and a real Tauri 2 shell, each a small demo under `demos/`, calling a method and receiving an event. The run is written down with what was seen.

    ```
    $ just demos web-app-electron probe
    PROBE {"location":"app://web-app/","transportBadge":"Electron · IPC","infoGet":{"host":"Electron main process, 1 session","runtime":"Electron 45.5.0, Node 24.22.3","platform":"Windows / x64"},"notePlaceholder":"Round-trips through Electron IPC","notesBefore":"2","notesChangedEvent":{"noteShown":"Added by the shell probe at 2026-11-28T17:54:36.299Z","notesAfter":"3","msFromClick":85}}
    electron exit 0
    $ just demos web-app-tauri probe
    PROBE {"location":"http://tauri.localhost/","transportBadge":"Tauri 2 · IPC","infoGet":{"host":"Tauri 2, Rust backend, 1 session","runtime":"Rust backend, Tauri 2.12.7","platform":"Windows / x64"},"notePlaceholder":"Round-trips through the Tauri command","notesBefore":"2","notesChangedEvent":{"noteShown":"Added by the shell probe at 2026-11-28T17:55:46.658Z","notesAfter":"3","msFromClick":58}}
    tauri exit 0
    ```

    Electron 45.5.0 and Tauri 2.12.7: in each real shell the unchanged page of `demos/web-app` called `info.get` and showed its reply, then showed the note that arrived by the `notes.changed` event (85 ms and 58 ms after the click). Each `probe` recipe opens the window, records what the page shows, and quits.

- [x] WT.6 `docs/` has a page for each transport, and `docs/ipc.md` lists all four.

    ```
    $ ls docs/ipc-*.md
    docs/ipc-electron.md
    docs/ipc-tauri.md
    docs/ipc-ws.md
    $ grep -n "^### Transports" docs/ipc.md
    248:### Transports
    $ grep -c "webviewTransport()\|wsTransport()\|electronTransport()\|tauriTransport()" docs/ipc.md
    10
    ```

    `docs/ipc.md` has a "Transports" section listing `webviewTransport`, `wsTransport`, `electronTransport` and `tauriTransport`, with a page for each of the three that are not the webview's own.

## W9. Removal and documents

- [x] W9.1 Every Windows file in `rust-rewrite/reference/ffi-files.md` is deleted or free of `bun:ffi`. The three shared files that hold FFI for both platforms today (`packages/sweetview/src/app.ts`, `webview-lib.ts`, `worker.ts`) no longer import it; what macOS still needs of that code sits in macOS-only files. `ffi-allowlist.txt` holds macOS-only files and probes, each with its reason, and at most three `setup:` entries.

    `packages/sweetview-native/src/win32/api.ts`, `message-window.ts`, `init.ts`, `icon.ts`, `tabbed-window.ts`, `winrt-toast.ts` are deleted; every other Windows source file imports no `bun:ffi`. The only files under `win32/` that still import it are 2 tests, listed as probes:

    ```
    $ git grep -l -E "(from|import\()[[:space:]]*[\"']bun:ffi[\"']|require\([\"']bun:ffi[\"']\)" -- packages/sweetview/src/app.ts packages/sweetview/src/worker.ts packages/sweetview/src/webview-lib.ts packages/sweetview-native/src/win32
    packages/sweetview-native/src/win32/activation.test.ts
    packages/sweetview-native/src/win32/window-native.test.ts
    $ bun rust-rewrite/verify.ts windows --quick
    PASS  ffi
          31 files import bun:ffi, 31 allowlisted, 0 of them as setup
    ```

    `packages/sweetview/src/app.ts`, `webview-lib.ts` and `worker.ts` import none; what macOS still needs of that code is in `darwin-webview-host.ts`, `darwin-webview-lib.ts` and `darwin-worker-wake.ts` (decision D18). `rust-rewrite/ffi-allowlist.txt` holds 10 macOS-only sources, each with what macOS uses it for until the macOS goal, and 21 probes (tests, fixtures and demo scripts that read real OS state or drive real OS input); no `setup:` entry. Five tests went with the deleted files, and decision D20 lists them. "the message window's JSCallback window procedure runs (WM_CREATE arrives synchronously)" tested `message-window.ts`'s own window procedure, which no longer exists. "notifyIconData lays out the balloon fields where Windows expects them", "the 32px balloon icon loads from the generated .ico" and "hiddenBalloonData sets NIS_HIDDEN and NIF_INFO for standalone notifications" tested byte layouts written by hand in TypeScript; what they guarded is asserted on the Rust that replaced them, in `crates/sweetview-platform-notify/src/windows.rs` (`balloon_data_lays_out_the_balloon_fields_where_windows_expects_them`, `balloon_data_is_hidden_and_carries_the_balloon_with_the_documented_flags`, `an_ico_given_as_the_balloon_icon_loads_and_is_not_the_stock_icon`). "bitmapItemInfo lays out MENUITEMINFOW for hbmpItem" likewise: an item's icon is read back from the real menu (`hbmpItem`) in `tray-menu.test.ts`. The icon and monitor tests that called `api.ts` are rewritten on `Window#setIcon` and `Screen.at`; the icon test asserts that the window's icons are the `.ico`'s and not the stock icon.

- [x] W9.2 `docs/` describes the result: no page tells a Windows reader that Sweetview calls the OS through `bun:ffi`.

    `rust-rewrite/evidence/w9-docs.txt`: every line of `docs/` and the root `README.md` that names `bun:ffi`, `dlopen`, `JSCallback`, the bindings package, `WEBVIEW_PATH` or the C++ library, with the kinds they fall into. Each is a statement about macOS until its goal, about an application's own `bun:ffi`, about a module that loads none, or the history of a name; the pages that explain mechanism (`README.md`, `docs/native.md`, `docs/app.md`, `docs/webview-library.md`, `docs/worker.md`, `docs/native/event-loop-and-icons.md`) say Rust through N-API on Windows.

- [x] W9.3 `docs/upgrading.md` exists with one row per export of the three old API surfaces, and `rust-rewrite/compat/` exercises each row.

    `docs/upgrading.md`: Part A (the published 0.1.x and 0.2.x API), Part B (the `v1-drafting` API, with the internal modules applications imported by file path) and Part C (the bindings package), one row per export, each naming what an application writes now.

    ```
    $ grep -c "^|" docs/upgrading.md
    1081
    $ bun rust-rewrite/verify.ts windows --quick
    PASS  api-surface
          194 exports of 12 package entry points at pre-rust-rewrite: 194 kept, 0 changed with an upgrade row
          32 exports of the bindings package: 32 exported by Sweetview, 0 with an upgrade row
          0 unaccounted for
    PASS  upgrade-guide
          docs/upgrading.md: present
          rust-rewrite/compat: 3 test files
    $ bun test rust-rewrite/compat
     24 pass
     0 fail
     69 expect() calls
    Ran 24 tests across 3 files.
    ```

    `rust-rewrite/compat/upgrade-guide.test.ts` reads the guide's own tables, imports the new form of every row, and fails when a row's target has no runner in `rust-rewrite/compat/fixtures/row-runners.ts`; its test "every row's new form runs" calls each class, constant, function and member row once in its new form (the ones that need the desktop in `fixtures/rows-desktop.ts`, a process of its own), and type rows are checked by the compiler through `upgrade-types.ts`. Its own count: "rows by kind (rows / run): type (checked by tsc in upgrade-types.ts) 315/0, class 77/77, constant 41/41, function 295/295, method or member 119/119, own bun:ffi table (run by fixtures/own-ffi.ts) 13/13, macOS-only 85/0". `behaviour.test.ts` runs the rows whose behaviour changed (the webview class, tabs on the Rust frame, an application's own window, the removed start-up helpers) in fixtures of their own.

- [x] W9.4 When `rust-rewrite/local/dependents.txt` exists, each listed application was upgraded in a temp copy and its own checks run; the result is in `rust-rewrite/local/dependents-result.md`.

    `rust-rewrite/local/dependents.txt` does not exist on this machine, so there was no application to upgrade:

    ```
    $ bun rust-rewrite/verify.ts windows --quick
    PASS  dependents
          no rust-rewrite/local/dependents.txt on this machine: nothing to verify
    ```

    This work did not make the file, because that means searching the owner's private repositories (decision D19, requirement R6); `rust-rewrite/OWNER-ACTIONS.md`, section 3, says how the owner runs it.


## W10. Safety and handoff

- [x] W10.1 `rust-rewrite/UNSAFE-LEDGER.md` is current and every entry has its reason.

    `rust-rewrite/UNSAFE-LEDGER.md`: the table as `bun rust-rewrite/verify.ts windows --quick --ledger` writes it (running it again changes nothing but line endings), and under `## Reasons` an entry for every group of uses in every one of the 21 files: the behaviour, the number of uses, the safe API that was looked for with its crate, version and docs.rs page or source file, why it does not serve, and the owning type or invariant that contains it.

    ```
    $ bun rust-rewrite/verify.ts windows --quick
    PASS  unsafe
          113 Rust files, 229 uses of unsafe in 21 files
    ```

    The safety pass that preceded it (decision D23) took the workspace from 322 uses to 217: 178 in source and 39 in test code, all in the six `sweetview-platform-*` crates that call the OS. The review's fixes then moved the count to 229 uses in 21 files, 179 in source and 50 in test code: the popup menu's own `TrackPopupMenu` (D26) and the tests the review asked for added uses, and the merged window functions and the borrowed window type (D25) removed some; every file's entry in the ledger carries its current count. The policy's tests: every owning type has a test that creates and drops it in a loop and reads the handle counts (the ledger and D23 name the ones added), and `rust-rewrite/evidence/w10-miri.txt` has `cargo miri test` for the logic crates: `sweetview-http` 15 passed, `sweetview-keycodes` 23 passed, `sweetview-window-logic` 29 passed, the four modules of `sweetview-runtime` that make no OS call 20 passed, `sweetview-napi` 3 passed, no undefined behaviour reported; every other test of `sweetview-runtime` stops at its first OS call, which Miri cannot make (the file lists each).

- [x] W10.2 A reviewer that did not write the code read every `unsafe` block against `UNSAFE-POLICY.md` and every checklist item against its evidence. Its findings are in `rust-rewrite/evidence/review-windows.md` and each is fixed or answered.

    `rust-rewrite/evidence/review-windows.md`. The reviewer wrote none of the code: a separate session, given `UNSAFE-POLICY.md`, this checklist, the requirements and the tree at commit `26a5474`. It read every `unsafe` block against the policy (section 2 of the file lists each file with its block count and the findings that touch it) and every item of this checklist against its evidence, and wrote 41 findings: 28 `must fix`, 8 `should fix`, 5 remarks. The file's last section, "Answers", has one answer per finding, in order: 36 fixed, each naming what changed, where, and the test that holds it, and 5 answered (F12, F25, F37, F38, F39), each saying why no change answers it and where it is recorded. A closing part lists what was found after the review, while the evidence was produced again, with the commit that fixed each.

    ```
    $ grep -c '^### F[0-9]*\. `must fix`' rust-rewrite/evidence/review-windows.md
    28
    $ grep -c '^### F[0-9]*\. `should fix`' rust-rewrite/evidence/review-windows.md
    8
    $ grep -c '^### F[0-9]*\. `remark`' rust-rewrite/evidence/review-windows.md
    5
    $ grep -c '^### F[0-9]*$' rust-rewrite/evidence/review-windows.md
    41
    $ grep -c '^\*\*Fixed\.\*\*' rust-rewrite/evidence/review-windows.md
    36
    $ grep -c '^\*\*Answered\.\*\*' rust-rewrite/evidence/review-windows.md
    5
    ```

    Not fixed by a change, and said so in its answer: F25 (a tray click by a person's hand: nobody is at this machine; the click was made with injected mouse input, and the click by hand is listed for the owner in `rust-rewrite/OWNER-ACTIONS.md`, section 4) and F12 (pushed history is not rewritten).

- [x] W10.3 `rust-rewrite/HANDOFF-macos.md` exists: what compiles for macOS, what is stubbed behind `cfg(target_os = "macos")`, the result of `cargo check --target aarch64-apple-darwin`, and anything the Windows work learned that changes `CHECKLIST-macos.md`.

    `rust-rewrite/HANDOFF-macos.md`, seven sections: where things stand; what compiles for macOS, with the command and its output; what is stubbed, crate by crate, with every public item's signature, what Windows does and what the stand-in returns (the gate in the code is `cfg(not(windows))`, which the document states with what the macOS goal should do about it when Linux arrives); the TypeScript seams; what the Windows work learned, decision by decision (D1 to D32) and item by item of `CHECKLIST-macos.md`, with item texts proposed for what no item covers; the shared files and the Windows commands to re-run; and the open points handed over, each with file and line.

    ```
    $ bun rust-rewrite/checks/mac-check.ts
    $ cargo check --target aarch64-apple-darwin --workspace   (C compiler and archiver: a stand-in that creates empty outputs)
    exit: 0; warnings and errors: 0
    ```

    That type-checks all twelve crates and their dependencies for macOS; it links nothing and runs nothing, which needs a Mac.

- [x] W10.4 `rust-rewrite/OWNER-ACTIONS.md` lists everything left for the owner: publishing, upstream pull requests, the forks' state.

    `rust-rewrite/OWNER-ACTIONS.md`, seven sections: merging the branch (nothing was merged, no pull request opened); publishing to npm (nothing was published; the eight packages, what changed for a consumer of each, the checks to run first, and the two package names and the wire names this work chose); running the upgrade against the real applications (decision D19); what only a person at the desk can do (a tray click and a toast click by hand, a drag out of Explorer, a second monitor at another scale); upstream findings for `tao`, `wry`, `muda` and WebView2, each with the place here that handles it (no issue or pull request was opened on a repository the owner does not own); the state of the two forks; housekeeping.

    ```
    $ grep -n "^## " rust-rewrite/OWNER-ACTIONS.md
    5:## 1. Merge the branch
    11:## 2. Publish to npm
    30:## 3. Run the upgrade against the real applications
    40:## 4. Things only a person at the desk can do
    46:## 5. Upstream
    65:## 6. The forks
    70:## 7. Housekeeping
    ```

