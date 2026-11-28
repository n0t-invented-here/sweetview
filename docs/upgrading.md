# Upgrading to Sweetview 1.0

This page is for developers moving an application to this version of
Sweetview, whose native layer is Rust reached through N-API instead of
TypeScript calling the operating system through `bun:ffi`. It maps every
export of the earlier API surfaces to what an application writes now, one
table row per export, and lists the steps and the behaviour changes an
application notices.

Read [what changes](#what-changes-in-the-order-you-meet-it) first: it is
short. Three kinds of application upgrade here; find yours, follow its steps,
then look up each import in its part:

- **A.** On the published `@n1h/sweetview` 0.1.x or 0.2.x, with `@n1h/sweetview-webview-bun` 2.x. See [Part A](#part-a-published-0x-packages).
- **B.** On the `v1-drafting` API: `@n1h/sweetview` 1.0.0 and its workspace packages as they were before the native layer moved to Rust (tag `pre-rust-rewrite` of `n0t-invented-here/sweetview`). See [Part B](#part-b-the-v1-drafting-api).
- **C.** Importing the bindings package `@n1h/sweetview-webview-bun` directly (2.x, `n0t-invented-here/sweetview-webview-bun`). See [Part C](#part-c-the-bindings-package).

An application can be more than one kind: a B application that also imports
the input hooks from the bindings package follows the steps of B and of C.

## What changes, in the order you meet it

Each line is the 1.0 way; the [details](#what-changed-for-every-application)
and the [steps](#steps-for-each-kind-of-application) follow, and the tables
after them give every export its row.

1. **Install.** Move `@n1h/sweetview` to 1.0. On Windows drop
   `@n1h/sweetview-webview-bun`; keep it for macOS, which runs the code it
   ran before 1.0 until the macOS goal of the rewrite. With Bun's isolated
   installs, an application that imports `@n1h/sweetview-native` or runs the
   build scripts names those packages in its own `package.json`
   ([step 1](#a-published-01x-or-02x)).
2. **Imports.** A name of the `v1-drafting` API keeps its module and its
   name. The 0.x names that changed (`createWebviewApp`, the overlay
   functions, `maximized()`, `close()` and the rest) have their rows in
   [Part A](#part-a-published-0x-packages). An import of one of Sweetview's
   internal modules has a row naming its public call, or saying
   `no public call in 1.0` for that capability.
3. **Creating the window.** `createWebviewApp(options)` is
   `createApp(options)`, which makes the window too; window options go in the
   same object.
4. **Its size.** `contentSize: { width, height }` is the page's size in DIPs,
   the window centred; `bounds` is the outer frame in physical pixels (on
   macOS, until its goal, a window is made from `bounds`).
5. **Showing it.** Pass `showOnReady: true` and call `signalReady()` from
   `@n1h/sweetview/page` once the page has rendered, with `readyTimeoutMs`
   (15 s, say) so a page that fails first still gets a window.
6. **Closing it.** A close disposes the window. A tray application declares
   close-to-tray: `closeToTrayOnLastWindow(win, onHide)`.
7. **The end.** Delete the teardown lines after the loop and, on Windows, any `unload()`:
   the last line is `app.run()`, and Sweetview releases what it made (on
   macOS, until its goal, keep them).
8. **Faults in your callbacks.** On Windows, an exception Sweetview catches
   at a callback boundary (a UI-thread callback, an input hook) follows the
   reporting and fallback rules of the linked section and no longer reaches
   `uncaughtException`
   ([exceptions](#what-changed-for-every-application)); a `Menu.popup`
   item's `click`, which runs after the menu has closed, throws to the
   caller of `Menu.popup` instead. `onCallbackError`
   is told of the faults
   [its list](native.md#exceptions-thrown-by-your-callbacks) names, and not
   of a throwing `onReady` or `onReadyTimeout` (printed), a `uiMethods`
   handler's (an RPC error to the page), the facade's other catches, or any
   on macOS, where until its goal the faults are handled as before.
9. **Notifications.** Pass the application's identity
   (`identity: defineAppIdentity({ appId, appName })`), or toasts show as
   "Sweetview"; no tray is needed first.
10. **Menus and the window's own state.** `Menu.popup(owner, menu, at)` opens
    downward and, with `{ above: true }`, upward as a tray menu does (on
    Windows; macOS ignores it);
    `Window#isMinimized()`, `Window#onMaximizeChange(fn)` and
    `Window#showSystemMenu()` replace an application's own `IsIconic`, a
    polling timer and the system menu's internal call (on macOS, until its
    goal, `onMaximizeChange` registers nothing and `showSystemMenu` does
    nothing).
11. **Threads and handles.** On Windows, `Clipboard`, `singleInstance` and
    the other UI-thread calls throw from a `Worker`, and `Window.fromHandle`
    throws for a handle that names no window (on macOS only nil is refused).
    On Windows, `Webview.unsafeHandle` is an opaque number, not a pointer
    (on macOS it is still the library's pointer). A worker of your own written against the init message gets
    `wake` in place of its four old fields.
12. **The loop.** `app.run()`, or `runEventLoop()` to keep Bun's event loop
    on the UI thread. On Windows, `pumpEvents()` inside a running loop does
    nothing.
13. **Your own native calls.** `Window.handle` is the real `HWND` on Windows
    (the `NSWindow` pointer on macOS), and an application's own `bun:ffi`
    calls, its dialogs and menus included, run inside Sweetview's loop.
14. **Environment.** On Windows, `SWEETVIEW_NATIVE_PATH` replaces
    `WEBVIEW_PATH`; on macOS, until its goal, `WEBVIEW_PATH` still names the
    webview library.
15. **Building.** `make-app.ts` is in `@n1h/sweetview-build`, and
    `refreshWindowsIcons()` of `@n1h/sweetview/build` tells the shell a
    rebuilt program's icon changed.

## What changed for every application

- **The end of the application.** Delete the teardown lines an older
  application has after its loop (`notifier.dispose()`, `tray.dispose()`,
  `app.dispose()`, `win.dispose()`, `lock.dispose()`, `process.exit(0)`):
  the application's last line is `app.run()` (or the end of its script
  under `runEventLoop`). When the
  process ends (the script ends, `process.exit`, an uncaught exception),
  Sweetview releases what it made that is still alive, and a webview's worker
  no longer keeps the process alive, so it ends by itself with the exit code
  the application set. Nothing an application made is taken from it while it
  runs: code after `run()` and a second `run()` keep every tray, notifier,
  window and lock, and notifications it showed stay for the user to read. A
  timer or server of the application's own still keeps the process running
  after Quit: `unref()` or clear it ([the end of the application](app.md#the-end-of-the-application)).
  On macOS, until the macOS goal of the rewrite, keep those lines: macOS still
  runs the code it ran before 1.0, which releases nothing at exit.
- **The engine on Windows.** The webview is WebView2 driven by Rust (this
  project's own crates, which make it as the C++ library made it), and windows, the tray, menus, dialogs,
  notifications, input hooks and the event loop are Rust too. The native
  code is one file per target in `@n1h/sweetview-native`:
  `prebuilt/sweetview.win32-x64-msvc.node`. It is loaded with `require`, so
  `bun build --compile` embeds it in the executable. On Windows the package
  `@n1h/sweetview-webview-bun` is not needed and never loaded. On macOS it is
  still the engine until the macOS goal of the rewrite.
- **The macOS engine and the Windows executable.** An application that also
  builds for macOS keeps `@n1h/sweetview-webview-bun` installed. Its Windows
  executable does not contain it: the native package imports it only when
  `process.platform` is `"darwin"`, which `bun build --compile` decides from
  `--target`, so `--target=bun-windows-x64` leaves the package's sources and
  its native library out, and `--target=bun-darwin-arm64` keeps them. No
  build flag is needed.
- **Closing a window.** A close request (the frame's X, Alt+F4) on a
  `Window` with no `onClose` listener disposes the window. When that window is
  a single-window `createApp` app's, disposing it ends `run()`, even while
  another window of the application is visible; a tabbed app's loop
  (`runEventLoop`) ends only when no other window is visible. A tray
  application, which keeps running with its window closed, declares it:
  `closeToTrayOnLastWindow(win, onHide)` hides the last visible window on a
  close request and disposes the others, and the application quits from its
  tray menu (`app.quit()`, `quitEventLoop()`). Any other `onClose` listener
  keeps the window open and decides what a close request means.
- **The window's background.** On Windows what a window shows where
  nothing covers it (before its page paints, and where its webview was once
  it has gone) is the window's `backgroundColor`; without one, `WEBVIEW2_DEFAULT_BACKGROUND_COLOR` when it is set (WebView2 starts the webview with it, and the window's own fill is it when it is opaque); without either, the page colour of its `appearance`, `#15161a` dark and `#f9f9fb` light. It was white before. A `transparent` or
  colour-keyed (`colorKey`) window takes none of them
  ([`WindowOptions`](native/windows.md#windowoptions)).
- **The window after `run()`.** As `run()` returns, the window is hidden
  before its webview goes, and it stays a window: `isVisible()` is `false`
  and it is not in `Window.visibleWindows()`, where it stayed on the screen
  with its page gone before. The next webview attached to it that runs shows
  it again, as does `show()`; a window the application hid itself stays
  hidden ([`run()`](app.md#run-the-blocking-loop)). macOS keeps the behaviour
  it had before 1.0 until the macOS goal of the rewrite.
- **Showing and sizing a window.** `createApp` and `new Window` make the
  window hidden, and the page says when it is ready: pass
  `showOnReady: true`, and call `signalReady()` from `@n1h/sweetview/page`
  once the page has rendered; the window appears then, with no blank frame
  first. Pass `readyTimeoutMs` (15 s, say) too: the ready watchdog is off
  without it, and with it a page that fails before it signals still gets its
  window, with a start-up error page. A window with no page is shown
  with `show()`. `contentSize: { width, height }` is the page's size in
  DIPs, as 0.x's `width` and `height` were, the window centred on the primary
  work area; `bounds` is the outer frame in physical pixels. See the
  [`width` row](#webviewappoptions-members-that-changed).
- **Environment variables.** `WEBVIEW_PATH`, which named a custom build of
  the C++ webview library, has no effect on Windows. `SWEETVIEW_NATIVE_PATH`
  names a custom build of the Rust binding (a `.node` file); it is read once,
  when the binding first loads, by both packages, and a file that cannot be
  loaded throws
  `sweetview: the native binding could not be loaded from <path> (SWEETVIEW_NATIVE_PATH): <reason>`.
  For an application of `@n1h/sweetview` it must name a build with the webview
  (the binding `@n1h/sweetview` ships); one without it throws
  `sweetview: the binding <path> (SWEETVIEW_NATIVE_PATH) has no webview: …`.
- **Handles.** `Window.handle` and `Webview.unsafeWindowHandle` are still
  the real `HWND` (the `NSWindow` pointer on macOS), for your own native
  calls. `Webview.unsafeHandle` is an opaque number that names the webview to
  the worker functions (`completeWebviewRequest` and the streaming ones) and
  to `new Webview(handle)`; it is not a pointer, so do not pass it to
  `bun:ffi`. The third argument of `bindRaw` is any value, handed back to the
  callback as it is.
- **Enums.** `SizeHint`, `MouseEvent`, `KeyEvent`, `Modifier`, `Feature` and
  `Permission` are ordinary `enum`s. They were `const enum`s, which exist only
  at compile time; now their members are values at run time too
  (`Object.values(MouseEvent)`, `SizeHint[3]`).
- **Errors and threads.** The UI thread is the thread that loads the binding
  first, which is Bun's main thread. `Clipboard.*` and `singleInstance`
  called from a `Worker` throw `sweetview: this call must be made on the UI thread`.
  `Window.fromHandle(h)` with an `h` that names no window throws
  `sweetview: not a window: 0x…` (it used to wrap it silently), a window
  that was destroyed included, even while an older wrapper of it is still
  held, and
  subscribing to events (`onClose`, `onResize`, `onMaximizeChange`, `onMove`,
  `onFileDrop`) on a wrapper of a window that belongs to another thread throws
  `sweetview: a window of another thread cannot be observed`.
- **Exceptions thrown by your callbacks.** An exception thrown by a handler
  Sweetview calls on the UI thread (a tray's or a menu item's click, a
  `Window` listener, a notification click, a hit-region refiner, an input
  hook, a page's UI-thread method, a request handler) is caught by Sweetview
  and never reaches `process.on("uncaughtException")` by itself. With no
  listener, most are logged with `console.error`
  (`sweetview: message window handler threw: …`,
  `sweetview: onClose handler threw: …`), and a page's UI-thread method or a
  request handler that throws only rejects the call or answers `500`. One
  listener, set once, is told about the native module's and an `onEvent`
  listener's, with the kind of callback each came from:
  [`onCallbackError`](native.md#exceptions-thrown-by-your-callbacks). One kind
  changed from 0.x on Windows: the input hooks. 0.x's were the bindings
  package's (`@n1h/sweetview-webview-bun` 2.x), which does not catch a
  handler's exception: Bun throws it at the JavaScript that called into the
  native loop (`run()` or `pumpEvents()`), which passes it on unless
  something there catches it. On Windows a hook handler's exception is now
  caught, logged and reported like the others, and the event is not
  swallowed. One more changed, on Windows: a function bound with the raw
  webview class's `bind` that throws a value whose reading throws (a `Proxy`
  whose `getPrototypeOf` trap throws) left the page's call pending for ever
  in 0.x; the call is now rejected. On macOS it is as in 0.x until the macOS
  goal.
- **Window styles.** A frameless `Window` (`frame: false`) no longer has
  `WS_POPUP` in `GWL_STYLE`: it is an undecorated top-level window. An
  application that reads the style itself sees the difference;
  `Window.fromHandle` of Sweetview's own frameless window still reports it as
  frameless. A window moved to a monitor with another DPI is rescaled by the
  standard `WM_DPICHANGED` handling.
- **Menus, the tray and the folder dialog.** A popup menu chooses an item
  on a left or right click or from the keyboard, as before. The tray menu
  opens upward from the cursor, as before. `Menu.popup` opens a menu
  downward from its point, and upward with `{ above: true }`
  (`Menu.popup(owner, menu, at, { above: true })`), which is the public form
  of 0.x's `popupMenuAtCursor`. Menu item icons are drawn at 16 px. Tray
  click handlers run one loop turn after the click. A tray icon that is not a
  valid `.ico` throws `sweetview: the tray icon could not be decoded: …`.
- **Additions.** `Menu.popup(owner, menu, at, { above: true })` opens a menu upward, as the tray's does; `Window#isMinimized()`, `Window#onMaximizeChange(fn)` and `Window#showSystemMenu()` answer what needed `IsIconic`, a timer polling `isMaximized()` and the internal `windowMenu`; `WindowOptions` `contentSize` (the page's size in CSS pixels, centred) and `backgroundColor` size a window from its page at any screen scale and colour it before the page paints; `windowChromeEvents` sends maximise changes to a page-drawn chrome.
- **Notifications on Windows.** A `Notifier` shows a WinRT toast and needs
  no `Tray`. 0.x showed the balloon of the application's tray icon (and threw
  without a tray), which Windows shows under the name of the running
  executable. A toast is shown under the identity the notifier is given:
  `identity` (its `appId` and `appName`) or `appId`; with neither, under
  Sweetview's own, the id `Sweetview.DesktopApp` shown as "Sweetview". Pass
  the application's:
  `createNotifier({ identity: defineAppIdentity({ appId: "com.example.my-app", appName: "My App" }), onClick })`
  (`defineAppIdentity` is exported by `@n1h/sweetview/native`). The first
  toast registers the id under `HKCU\Software\Classes\AppUserModelId`. Each
  notifier gets the clicks of its own notifications, and a notification's
  default `id` is `sweetview-<n>` (it was `sweetnative-<n>`).
- **The WebView2 profile folder** is the same as before:
  `%APPDATA%\<exe file name>` (for example `%APPDATA%\bun.exe` under `bun`,
  or `%APPDATA%\my-app.exe` for a compiled executable), so cookies, storage
  and caches carry over. `WEBVIEW2_USER_DATA_FOLDER` still overrides it.
- **The page behaves as it did.** A webview on Windows has the settings the
  C++ library gave it: Ctrl+wheel, Ctrl+plus, Ctrl+minus, Ctrl+0 and a touch
  pinch zoom the page; a horizontal swipe on a touch screen goes back and
  forward; no status bar shows a link's address while the pointer is over it;
  the right-click menu is the browser's; the browser's keys (Ctrl+F, Ctrl+P,
  F5) work; the developer tools follow `debug`. CSS
  `app-region` (`-webkit-app-region: drag`, from a stylesheet written for
  another shell) does nothing, so such an area gets its mouse events and does
  not drag the window: drag a frameless window with `Window.startDrag`
  ([window chrome](window-chrome.md)). A webview made in a window the
  application gives it does not take the keyboard focus; a page's
  `window.close()` does nothing; a download shows WebView2's own download
  interface and goes to the user's downloads folder; making a webview leaves
  the profile's autofill preference as it was ([page behaviour](webview-library.md#page-behaviour)).
  Sweetview has no option to change any of these yet; zoom cannot be turned
  off for an application-like page.
- **Your own `bun:ffi` calls keep working.** An application's own `dlopen`
  tables, including its own modal dialogs and popup menus, run inside
  Sweetview's event loop in both of its modes (the blocking `run()` and the
  loop pumped from a Bun timer by `runEventLoop`). Sweetview's own `bun:ffi`
  tables were internal modules, each with its section in Part B, and the
  package does not export them now: each of their exports has a
  row that names the public call that serves the same use, and for your own
  Win32 calls you declare your own `dlopen` table.

## Steps for each kind of application

### A. Published 0.1.x or 0.2.x

1. In `package.json`, move `@n1h/sweetview` to this version. On Windows,
   drop `@n1h/sweetview-webview-bun`; keep it (`^2.7.0`) for macOS (a Windows
   executable leaves it out by itself). Add, as dependencies of the application
   itself, `@n1h/sweetview-build` when a build recipe runs `make-app.ts` (or
   `refresh-icons.ts`) by path, and `@n1h/sweetview-native` when the
   application imports that package by name (or its `@n1h/sweetview-native/hit-regions`
   entry): with Bun's isolated installs an application's
   `node_modules` holds only the packages it names, so a package that
   `@n1h/sweetview` depends on is not reachable from the application.
   Everything under `@n1h/sweetview` itself needs nothing more.
   Until 1.0.0 is on npm, install it from a Sweetview checkout: [Running an application against a local Sweetview checkout](local-checkout.md).
2. Replace `createWebviewApp(options)` with `createApp(options)` from
   `@n1h/sweetview`. It makes the window as well, and window options
   (`frame`, `transparent`, `topmost`, `icon`, …) go in the same object. What
   it returns is an `App`: `call` is `notify`, `windowHandle` is
   `app.window.handle`, `webview.raw` is the webview class.
3. Sizes: `width` and `height` were the page's client size in DIPs, the
   window centred: that is `contentSize: { width, height }` now, the frame
   sized around the page at the screen's scale and the window centred on the
   primary work area (pass `contentSize: { width: 1100, height: 800 }` for
   0.x's default). `bounds` is the other way: the window's outer frame in
   physical pixels; give one or the other. Drop `width` and `height` when the
   window already has its bounds (an overlay made with
   `createOverlayWindow`'s `bounds`). On macOS, until the macOS goal of the
   Rust rewrite, `contentSize` is not used: a macOS window is made from
   `bounds` (its outer frame, in points) or the default, so an application
   that also runs on macOS passes `bounds` there, as before.
4. Showing: the window is created hidden. Pass `showOnReady: true` and call
   `signalReady()` from `@n1h/sweetview/page` once the page has rendered,
   with `readyTimeoutMs` (15 s, say) so a page that fails first still gets
   its window, with a start-up error page.
5. Closing: a close request on a window with no `onClose` listener disposes
   it and ends `run()`. A tray application declares close-to-tray with
   `closeToTrayOnLastWindow(app.window, onHide)`.
6. Replace `nativeWindow(handle)` with `Window.fromHandle(handle)`, or use
   `app.window`; `onCloseRequest` is `onClose`.
7. An overlay: replace `makeOverlay` and `createOverlayWindow` with window
   options on `createApp` (or on `new Window(...)` and then
   `WebView.attach(win, options)`). An overlay in 1.0 is a window that says
   what it is: frameless, transparent, above other windows, off the taskbar,
   and not taking focus when shown:
   `createApp({ frame: false, transparent: true, topmost: true, hideFromTaskbar: true, noActivate: true, … })`.
   The screen questions the overlay answered (`cursor()`, `screen()`,
   `workArea()`, …) are on `Screen`.
8. Notifications: pass the application's identity, or its toasts show as
   "Sweetview":
   `createNotifier({ identity: defineAppIdentity({ appId: "com.example.my-app", appName: "My App" }), onClick })`.
   The tray no longer has to exist first.
9. A build recipe that ran `bun node_modules/@n1h/sweetview/src/make-app.ts …`
   runs `bun node_modules/@n1h/sweetview-build/src/make-app.ts …`, with the
   same flags ([Scripts run by path](#scripts-run-by-path)).
10. Renames: `dotIcon` is `dotIco`, `installAppMenu` is `setAppMenu`,
    `maximized()` is `isMaximized()`, `HitRelay.enabled()` is `isEnabled()`,
    the `close` option of `windowChromeMethods` is `onClose`, and a WebSocket
    host's or transport's `close()` is `dispose()`.
11. On Windows, if you set `WEBVIEW_PATH`, set `SWEETVIEW_NATIVE_PATH` to a
    binding you built instead, or nothing to use the one in the package; on
    macOS, until its goal, `WEBVIEW_PATH` still applies.
12. Faults: an exception a callback throws on the UI thread is caught and
    printed, and no longer reaches `process.on("uncaughtException")`. To see
    these faults in a shipped executable, which has no console, set
    [`onCallbackError`](native.md#exceptions-thrown-by-your-callbacks) once and
    hand each to the application's own reporter there. A page's own calls fail in the page:
    `await` them there. On macOS, until its goal, the listener is not called
    and the faults are printed as before.
13. Check what an overlay application notices, in [What changed for every
    application](#what-changed-for-every-application): the opaque
    `unsafeHandle`, the error messages, the UI-thread checks, the frameless
    style.
14. Look up each remaining import in [Part A](#part-a-published-0x-packages).

### B. The `v1-drafting` API

1. In `package.json`, move the Sweetview packages to this version. On
   Windows, drop `@n1h/sweetview-webview-bun`; keep it (`^2.7.0`) for macOS
   (a Windows executable leaves it out by itself).
   `@n1h/sweetview-build` now depends on `@n1h/sweetview-native`, which the
   package manager installs with it; an application that imports
   `@n1h/sweetview-native` itself names it in its own dependencies.
   Until 1.0.0 is on npm, install it from a Sweetview checkout: [Running an application against a local Sweetview checkout](local-checkout.md).
2. The public entry points are unchanged: every export of every entry point
   still exists under the same name. Check the rows marked other than
   `unchanged` in [Part B](#part-b-the-v1-drafting-api).
3. Imports of Sweetview's internal modules by file path or by an internal
   subpath change: the `dlopen` helpers of `webview-lib.ts` are `RawWebview`
   methods, `win32/winrt-toast.ts` and `hiddenBalloonData` are `Notifier`,
   `colorRef` is the `colorKey` option, and every export of Sweetview's own
   `bun:ffi` table modules has a row in their Part B sections naming its
   public call. For your own Win32 calls, declare your own
   `dlopen` table.
4. On Windows, if you set `WEBVIEW_PATH`, set `SWEETVIEW_NATIVE_PATH` instead;
   on macOS, until its goal, `WEBVIEW_PATH` still applies.
5. A worker you wrote against the internal init message (`InitMessage`)
   gets `wake` instead of `webviewHandle`, `drainCallbackPtr`, `drainToken`
   and `libPath`; `hostService` and `hostRequestHandler` handle it for you.
6. Check the behaviour changes in [What changed for every
   application](#what-changed-for-every-application).

### C. The bindings package, imported directly

1. In `package.json`, replace `@n1h/sweetview-webview-bun` with
   `@n1h/sweetview` if the application uses the webview, which only it
   exports (D50), or with `@n1h/sweetview-native` if it uses only the input
   hooks and `permissions`. On macOS keep `@n1h/sweetview-webview-bun`
   installed as well: `@n1h/sweetview-native` loads it there, and a Windows
   executable leaves it out ([What changed for every
   application](#what-changed-for-every-application)).
   Until 1.0.0 is on npm, install it from a Sweetview checkout: [Running an application against a local Sweetview checkout](local-checkout.md).
2. Change the module name in each import; every name is the same, `Webview`
   aside, which is `RawWebview`:
   `import { RawWebview as Webview } from "@n1h/sweetview"` and
   `import { installMouseHook, permissions } from "@n1h/sweetview/native"`.
3. Treat `Webview.unsafeHandle` as an opaque number: pass it to
   `completeWebviewRequest` and the streaming functions, or to
   `new Webview(handle)`, and nowhere else. Calls you made on the library
   yourself through `bun:ffi` with that handle are `Webview` methods now.
4. The input-hook and permission enums are values now; code that inlined
   their numbers keeps working.
5. On Windows, if you set `WEBVIEW_PATH`, set `SWEETVIEW_NATIVE_PATH` instead;
   on macOS, until its goal, `WEBVIEW_PATH` still applies.
6. Delete the `unload()` call on Windows: the end of the application
   destroys every live webview itself, and there is no library to close.
   On macOS, until the macOS goal, keep it: it still closes the webview
   library there.

## Reading the tables

Each row has three columns:

- **Old**: the name the application imported, from the entry point the
  section names. A member row names the member (`maximized()`).
- **Write now**: code. The first span is the import. The spans after it say
  what to use: `name(…)` is a function, `new Name(…)` a class,
  `Name.member` a static member or a property of an object, `Name#member` a
  member of an instance, and `Name === value` a constant's value. A row
  whose first span is `import { dlopen } from "bun:ffi"`, followed by
  `dlopen("name.dll", { … })`, means the application declares its own
  `bun:ffi` table for its own calls. A row whose span starts with `type` is a
  declaration the application keeps in its own code. A row whose Write now
  is `no public call in 1.0`, with no code, is a capability 1.0 has no public
  call for; the Change column says which, and what the public API covers of
  it where it covers a part (a row that names no part names no substitute).
- **Change**: what is different, in a few words. `unchanged` means the
  import and the call stay as they are.

`rust-rewrite/compat/upgrade-guide.test.ts` reads this page and checks each
row by its kind. A row whose new form is a value is imported, checked against what the row says, and run once on Windows.
A row whose new form is a type is checked by the TypeScript compiler and not run.
A row of a module that loads only on macOS is checked from its source and not run on Windows.
A row that says `no public call in 1.0` is checked by
name: the test pins the list of those rows, checks that no public entry point
exports what each names, and that each public call its Change column names
exists.

## Part A: published 0.x packages

One table per entry point of `@n1h/sweetview` 0.1.x and 0.2.x. A name that
only one of the two versions exported says so. The member tables after them
cover old types and classes whose members have new names.

### `@n1h/sweetview`

| Old | Write now | Change |
|---|---|---|
| `Asset` | `import type { Asset } from "@n1h/sweetview"` | unchanged |
| `IndexHtmlOptions` | `import type { IndexHtmlOptions } from "@n1h/sweetview"` | unchanged |
| `Ring` | `import { Ring } from "@n1h/sweetview"`; `new Ring(sab)` | unchanged; it also has `dispatch` and `stopDispatch` |
| `SizeHint` | `import { SizeHint } from "@n1h/sweetview"`; `SizeHint.NONE === 0`; `SizeHint.MIN === 1`; `SizeHint.MAX === 2`; `SizeHint.FIXED === 3` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `UiMethods` | `import type { UiMethods } from "@n1h/sweetview"` | unchanged |
| `WEBVIEW_VERSION` | `import { WEBVIEW_VERSION } from "@n1h/sweetview"`; `WEBVIEW_VERSION === "0.12.0"` | unchanged |
| `Webview` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | the same class as `RawWebview`; `unsafeHandle` is an opaque number (Part C) |
| `WebviewApp` | `import type { App } from "@n1h/sweetview"` | `createApp` returns an `App`; members in the table below |
| `WebviewAppOptions` | `import type { AppOptions } from "@n1h/sweetview"` | window options and webview options in one object; members in the table below |
| `WindowChromeInfo` | `import type { WindowChromeInfo } from "@n1h/sweetview"` | unchanged |
| `WindowChromeKind` | `import type { WindowChromeKind } from "@n1h/sweetview"` | unchanged |
| `WindowChromeMethodTable` | `import type { WindowChromeMethodTable } from "@n1h/sweetview"` | unchanged |
| `WindowChromeMethods` | `import type { WindowChromeMethods } from "@n1h/sweetview"` | unchanged |
| `WindowChromeOptions` | `import type { WindowChromeOptions } from "@n1h/sweetview"` | the `close` option is `onClose` |
| `assetMime` | `import { assetMime } from "@n1h/sweetview"`; `assetMime(…)` | unchanged |
| `createWebviewApp` | `import { createApp } from "@n1h/sweetview"`; `createApp(options)` | renamed; it makes the window too, so window options (`bounds`, `frame`, `transparent`, …) go in the same object; the window is created hidden and shown when the page is ready (`showOnReady: true`, the page's `signalReady()`, and `readyTimeoutMs` for a page that fails first; `app.window.show()` for a window that appears later), and a close request with no `onClose` listener disposes it and ends `run()`; `width` and `height` are in the table below |
| `indexHtml` | `import { indexHtml } from "@n1h/sweetview"`; `indexHtml({ title, js = "main.js", css = "main.css", head = "", body = '<div id="root"></div>' })` | unchanged |
| `indexHtmlText` | `import { indexHtmlText } from "@n1h/sweetview"`; `indexHtmlText({ title, js = "main.js", css = "main.css", head = "", body = '<div id="root"></div>' })` | unchanged |
| `windowChromeMethods` | `import { windowChromeMethods } from "@n1h/sweetview"`; `windowChromeMethods(window, options)` | takes the `Window`; the `close` option is `onClose` |
| `ActivationPolicy` (0.2.x only) | `import type { ActivationPolicy } from "@n1h/sweetview"` | unchanged |
| `EventLoopOptions` (0.2.x only) | `import type { EventLoopOptions } from "@n1h/sweetview"` | unchanged |
| `pumpEvents` (0.2.x only) | `import { pumpEvents } from "@n1h/sweetview"`; `pumpEvents()` | On Windows, unchanged for a loop of the application's own, and called from inside a running loop (a handler under `app.run()` or `runEventLoop`) it does nothing, so a long handler no longer keeps its windows painting by pumping: run the work off the UI thread; on macOS, until the macOS goal, it pumps as it did, inside a running loop too |
| `quitEventLoop` (0.2.x only) | `import { quitEventLoop } from "@n1h/sweetview"`; `quitEventLoop()` | unchanged |
| `runEventLoop` (0.2.x only) | `import { runEventLoop } from "@n1h/sweetview"`; `runEventLoop(options)` | unchanged |
| `setActivationPolicy` (0.2.x only) | `import { setActivationPolicy } from "@n1h/sweetview"`; `setActivationPolicy(policy)` | does nothing on Windows, which has no process-wide policy: taskbar and Alt+Tab presence is per window (`WindowOptions#hideFromTaskbar`); on macOS it sets the policy as before |

### `@n1h/sweetview/worker`

| Old | Write now | Change |
|---|---|---|
| `hostService` | `import { hostService } from "@n1h/sweetview/worker"`; `hostService(service)` | unchanged |

### `@n1h/sweetview/page`

| Old | Write now | Change |
|---|---|---|
| `isWebview` | `import { isWebview } from "@n1h/sweetview/page"`; `isWebview(…)` | unchanged |
| `webviewTransport` | `import { webviewTransport } from "@n1h/sweetview/page"`; `webviewTransport()` | unchanged |

### `@n1h/sweetview/build`

| Old | Write now | Change |
|---|---|---|
| `MacAppOptions` | `import type { MacAppOptions } from "@n1h/sweetview/build"` | unchanged |
| `makeMacApp` | `import { makeMacApp } from "@n1h/sweetview/build"`; `makeMacApp(options)` | unchanged |
| `writeIconFiles` | `import { writeIconFiles } from "@n1h/sweetview/build"`; `writeIconFiles(dir, files)` | unchanged |

### `@n1h/sweetview/settings-store`

| Old | Write now | Change |
|---|---|---|
| `SettingsStore` | `import { SettingsStore } from "@n1h/sweetview/settings-store"`; `new SettingsStore(…)` | a class now: `new SettingsStore(…)`; `createSettingsStore(options)` still returns one |
| `SettingsStoreOptions` | `import type { SettingsStoreOptions } from "@n1h/sweetview/settings-store"` | unchanged |
| `appDataDir` | `import { appDataDir } from "@n1h/sweetview/settings-store"`; `appDataDir(app)` | unchanged |
| `createSettingsStore` | `import { createSettingsStore } from "@n1h/sweetview/settings-store"`; `createSettingsStore(options)` | unchanged |

### `@n1h/sweetview/window-chrome`

| Old | Write now | Change |
|---|---|---|
| `ResizeHandle` | `import type { ResizeHandle } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeControls` | `import type { WindowChromeControls } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeInfo` | `import type { WindowChromeInfo } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeKind` | `import type { WindowChromeKind } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeMethodTable` | `import type { WindowChromeMethodTable } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeMethods` | `import type { WindowChromeMethods } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeOptions` | `import type { WindowChromeOptions } from "@n1h/sweetview/window-chrome"` | the `close` option is `onClose` |
| `resizeHandles` | `import { resizeHandles } from "@n1h/sweetview/window-chrome"`; `resizeHandles(thickness)` | unchanged |
| `windowChromeControls` | `import { windowChromeControls } from "@n1h/sweetview/window-chrome"`; `windowChromeControls(transport)` | unchanged |
| `windowChromeMethods` | `import { windowChromeMethods } from "@n1h/sweetview/window-chrome"`; `windowChromeMethods(window, options)` | takes the `Window`; the `close` option is `onClose` |

### `@n1h/sweetview/ipc`

| Old | Write now | Change |
|---|---|---|
| `AnyEvent` | `import type { AnyEvent } from "@n1h/sweetview/ipc"` | unchanged |
| `Bridge` | `import type { Bridge } from "@n1h/sweetview/ipc"` | unchanged |
| `CallFrame` | `import type { CallFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `Ctx` | `import type { Ctx } from "@n1h/sweetview/ipc"` | unchanged |
| `Emit` | `import type { Emit } from "@n1h/sweetview/ipc"` | unchanged |
| `EventFrame` | `import type { EventFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `EventMap` | `import type { EventMap } from "@n1h/sweetview/ipc"` | unchanged |
| `Frame` | `import type { Frame } from "@n1h/sweetview/ipc"` | unchanged |
| `Handlers` | `import type { Handlers } from "@n1h/sweetview/ipc"` | unchanged |
| `MethodMap` | `import type { MethodMap } from "@n1h/sweetview/ipc"` | unchanged |
| `ReplyFrame` | `import type { ReplyFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `Service` | `import type { Service } from "@n1h/sweetview/ipc"` | unchanged |
| `ServiceDefinition` | `import type { ServiceDefinition } from "@n1h/sweetview/ipc"` | unchanged |
| `Session` | `import type { Session } from "@n1h/sweetview/ipc"` | unchanged |
| `SessionKind` | `import type { SessionKind } from "@n1h/sweetview/ipc"` | unchanged |
| `Transport` | `import type { Transport } from "@n1h/sweetview/ipc"` | unchanged |
| `TransportKind` | `import type { TransportKind } from "@n1h/sweetview/ipc"` | unchanged |
| `createBridge` | `import { createBridge } from "@n1h/sweetview/ipc"`; `createBridge(transport)` | unchanged |
| `defineService` | `import { defineService } from "@n1h/sweetview/ipc"`; `defineService(setup)` | unchanged |
| `memoryTransport` | `import { memoryTransport } from "@n1h/sweetview/ipc"`; `memoryTransport(service, session)` | unchanged |

### `@n1h/sweetview/ipc-ws`

| Old | Write now | Change |
|---|---|---|
| `WsData` | `import type { WsData } from "@n1h/sweetview/ipc-ws"` | unchanged |
| `WsHost` | `import type { WsHost } from "@n1h/sweetview/ipc-ws"` | `close()` is `dispose()` |
| `WsHostOptions` | `import type { WsHostOptions } from "@n1h/sweetview/ipc-ws"` | unchanged |
| `WsTransport` | `import type { WsTransport } from "@n1h/sweetview/ipc-ws"` | `close()` is `dispose()` |
| `wsHost` | `import { wsHost } from "@n1h/sweetview/ipc-ws"`; `wsHost(service, options)` | unchanged |
| `wsTransport` | `import { wsTransport } from "@n1h/sweetview/ipc-ws"`; `wsTransport(url)` | unchanged |
| `wsUrl` | `import { wsUrl } from "@n1h/sweetview/ipc-ws"`; `wsUrl(path)` | unchanged |

### `@n1h/sweetview/ipc-ws/server`

| Old | Write now | Change |
|---|---|---|
| `WsData` | `import type { WsData } from "@n1h/sweetview/ipc-ws/server"` | unchanged |
| `WsHost` | `import type { WsHost } from "@n1h/sweetview/ipc-ws/server"` | `close()` is `dispose()` |
| `WsHostOptions` | `import type { WsHostOptions } from "@n1h/sweetview/ipc-ws/server"` | unchanged |
| `wsHost` | `import { wsHost } from "@n1h/sweetview/ipc-ws/server"`; `wsHost(service, options)` | unchanged |

### `@n1h/sweetview/ipc-ws/client`

| Old | Write now | Change |
|---|---|---|
| `WsTransport` | `import type { WsTransport } from "@n1h/sweetview/ipc-ws/client"` | `close()` is `dispose()` |
| `wsTransport` | `import { wsTransport } from "@n1h/sweetview/ipc-ws/client"`; `wsTransport(url)` | unchanged |
| `wsUrl` | `import { wsUrl } from "@n1h/sweetview/ipc-ws/client"`; `wsUrl(path)` | unchanged |

### `@n1h/sweetview/native`

| Old | Write now | Change |
|---|---|---|
| `AppMenuOptions` | `import type { AppMenuOptions } from "@n1h/sweetview/native"` | unchanged |
| `DecodedPng` | `import type { DecodedPng } from "@n1h/sweetview/native"` | unchanged |
| `DotIconOptions` | `import type { DotIconOptions } from "@n1h/sweetview/native"` | unchanged |
| `HitPolygon` | `import type { HitPolygon } from "@n1h/sweetview/native"` | unchanged |
| `HitProbe` | `import type { HitProbe } from "@n1h/sweetview/native"` | unchanged |
| `HitRefiner` | `import type { HitRefiner } from "@n1h/sweetview/native"` | unchanged |
| `HitRelay` | `import { HitRelay } from "@n1h/sweetview/native"`; `new HitRelay(…)` | a class now: `new HitRelay(…)`; `createHitRelay(window, probe)` still returns one; `enabled()` is `isEnabled()` |
| `Icon` | `import type { Icon } from "@n1h/sweetview/native"` | unchanged |
| `MenuItem` | `import type { MenuItem } from "@n1h/sweetview/native"` | unchanged |
| `MenuSource` | `import type { MenuSource } from "@n1h/sweetview/native"` | unchanged |
| `MenuTemplate` | `import type { MenuTemplate } from "@n1h/sweetview/native"` | unchanged |
| `NativeWindow` | `import { Window } from "@n1h/sweetview/native"`; `Window.fromHandle(handle)` | a `Window` (`app.window` for a window of `createApp`); members in the table below |
| `NotificationOptions` | `import type { NotificationOptions } from "@n1h/sweetview/native"` | the same fields; the default `id` is `sweetview-<n>` (it was `sweetnative-<n>`) |
| `Notifier` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(…)` | a class now: `new Notifier(…)`; `createNotifier(options)` still returns one; Windows: a toast under the notifier's `identity` or `appId`, Sweetview's own without them (see `createNotifier`) |
| `NotifierOptions` | `import type { NotifierOptions } from "@n1h/sweetview/native"` | new `identity` and `appId`, the Windows toast identity: pass `identity` for toasts under the application's own name; 0.1.x: `onClick` is called with `{ id, data }` of the clicked notification |
| `Overlay` | `import { Window } from "@n1h/sweetview/native"`; `new Window(options)` | a `Window`; members in the table below; a close request disposes it unless an `onClose` listener keeps it; a tray application declares close-to-tray with `closeToTrayOnLastWindow(win, onHide)` |
| `OverlayOptions` | `import type { WindowOptions } from "@n1h/sweetview/native"`; `WindowOptions#topmost`; `WindowOptions#hideFromTaskbar`; `WindowOptions#noActivate` | the same option names; `topmost`, `hideFromTaskbar` and `noActivate` default to `false` now, so name them |
| `OverlayWindowOptions` | `import type { WindowOptions } from "@n1h/sweetview/native"`; `WindowOptions#frame`; `WindowOptions#appearance` | the same option names but `dark` (use `appearance`); members in the table below; a `frame: true` window's close button disposes it now, where it hid it; a tray application declares close-to-tray with `closeToTrayOnLastWindow(win, onHide)`, and only a window that must never close keeps an `onClose` listener of its own that hides it |
| `Point` | `import type { Point } from "@n1h/sweetview/native"` | unchanged |
| `Rect` | `import type { Rect } from "@n1h/sweetview/native"` | unchanged |
| `ResizeEdge` | `import type { ResizeEdge } from "@n1h/sweetview/native"` | unchanged |
| `Tray` | `import { Tray } from "@n1h/sweetview/native"`; `new Tray(…)` | a class now: `new Tray(…)`; `createTray(options)` still returns one |
| `TrayIcon` | `import type { TrayIcon } from "@n1h/sweetview/native"` | unchanged |
| `TrayOptions` | `import type { TrayOptions } from "@n1h/sweetview/native"` | unchanged |
| `WindowHandle` | `import type { WindowHandle } from "@n1h/sweetview/native"` | unchanged |
| `convexHull` | `import { convexHull } from "@n1h/sweetview/native"`; `convexHull(points)` | unchanged |
| `createHitRelay` | `import { createHitRelay } from "@n1h/sweetview/native"`; `createHitRelay(window, probe)` | takes the `Window` (anything with `setHitRegions`) |
| `createNotifier` | `import { createNotifier } from "@n1h/sweetview/native"`; `createNotifier(options)` | Windows: it needs no tray (it threw without one) and shows a WinRT toast, where it showed the balloon of the tray's icon, which Windows shows under the running executable's name; the toast is under `identity` (or `appId`), and with neither under Sweetview's own, shown as "Sweetview": pass `createNotifier({ identity: defineAppIdentity({ appId: "com.example.my-app", appName: "My App" }), onClick })`; each notifier gets the clicks of its own notifications |
| `createOverlayWindow` | `import { Window } from "@n1h/sweetview/native"`; `new Window(options)` | an overlay names what it is: `frame: false, topmost: true, hideFromTaskbar: true, noActivate: true`; a close request disposes it, and a tray application declares close-to-tray with `closeToTrayOnLastWindow(win, onHide)`; host the page with `WebView.attach(win, options)` |
| `createTray` | `import { createTray } from "@n1h/sweetview/native"`; `createTray(options)` | unchanged |
| `decodePng` | `import { decodePng } from "@n1h/sweetview/native"`; `decodePng(bytes)` | unchanged |
| `dotIcns` | `import { dotIcns } from "@n1h/sweetview/native"`; `dotIcns(opts)` | unchanged |
| `dotIcon` | `import { dotIco } from "@n1h/sweetview/native"`; `dotIco(opts)` | renamed |
| `dotPng` | `import { dotPng } from "@n1h/sweetview/native"`; `dotPng(size, opts)` | unchanged |
| `encodeIcns` | `import { encodeIcns } from "@n1h/sweetview/native"`; `encodeIcns(images)` | unchanged |
| `encodeIco` | `import { encodeIco } from "@n1h/sweetview/native"`; `encodeIco(images)` | unchanged |
| `encodePng` | `import { encodePng } from "@n1h/sweetview/native"`; `encodePng(size, rgba)` | unchanged |
| `flattenRegions` | `import { flattenRegions } from "@n1h/sweetview/native"`; `flattenRegions(polygons)` | unchanged |
| `hitRegions` | `import { hitRegions } from "@n1h/sweetview/native"`; `hitRegions(packed, x, y)` | unchanged |
| `icnsFromPng` | `import { icnsFromPng } from "@n1h/sweetview/native"`; `icnsFromPng(png, sizes)` | unchanged |
| `icnsFromRgba` | `import { icnsFromRgba } from "@n1h/sweetview/native"`; `icnsFromRgba(size, rgba, sizes)` | unchanged |
| `icoFromPng` | `import { icoFromPng } from "@n1h/sweetview/native"`; `icoFromPng(png, sizes)` | unchanged |
| `icoFromRgba` | `import { icoFromRgba } from "@n1h/sweetview/native"`; `icoFromRgba(size, rgba, sizes)` | unchanged |
| `installAppMenu` | `import { setAppMenu } from "@n1h/sweetview/native"`; `setAppMenu(options)` | renamed |
| `makeOverlay` | `import { createApp } from "@n1h/sweetview"`; `createApp(options)` | the overlay is made with its page: `createApp({ frame: false, transparent: true, topmost: true, hideFromTaskbar: true, noActivate: true, … })`; a close request (Alt+F4) disposes it and ends `run()`, and a tray application declares close-to-tray with `closeToTrayOnLastWindow(app.window, onHide)` |
| `nativeWindow` | `import { Window } from "@n1h/sweetview/native"`; `Window.fromHandle(handle)` | wraps a window by handle; for a window of `createApp` use `app.window` |
| `packRegions` | `import { packRegions } from "@n1h/sweetview/native"`; `packRegions(polygons)` | unchanged |
| `pickFolder` | `import { pickFolder } from "@n1h/sweetview/native"`; `pickFolder(owner, title)` | unchanged; `owner` may be a `Window` or a handle |
| `renderDot` | `import { renderDot } from "@n1h/sweetview/native"`; `renderDot(size, opts)` | unchanged |
| `resolveMenu` | `import { resolveMenu } from "@n1h/sweetview/native"`; `resolveMenu(…)` | unchanged |
| `setAppIcon` | `import { setAppIcon } from "@n1h/sweetview/native"`; `setAppIcon(icon)` | does nothing on Windows, which has no run-time application icon: a window's icon is its `icon` option or `Window#setIcon(icon)`, and the executable's is set when it is built; on macOS it sets the Dock icon as before |
| `trimTransparent` | `import { trimTransparent } from "@n1h/sweetview/native"`; `trimTransparent(image, margin, threshold)` | unchanged |
| `unpackRegions` | `import { unpackRegions } from "@n1h/sweetview/native"`; `unpackRegions(flat)` | unchanged |
| `ActivationPolicy` (0.2.x only) | `import type { ActivationPolicy } from "@n1h/sweetview/native"` | unchanged |
| `Appearance` (0.2.x only) | `import type { Appearance } from "@n1h/sweetview/native"` | unchanged |
| `EventLoopOptions` (0.2.x only) | `import type { EventLoopOptions } from "@n1h/sweetview/native"` | unchanged |
| `NotificationClick` (0.2.x only) | `import type { NotificationClick } from "@n1h/sweetview/native"` | unchanged |
| `pumpEvents` (0.2.x only) | `import { pumpEvents } from "@n1h/sweetview/native"`; `pumpEvents()` | On Windows, unchanged for a loop of the application's own, and called from inside a running loop (a handler under `app.run()` or `runEventLoop`) it does nothing, so a long handler no longer keeps its windows painting by pumping: run the work off the UI thread; on macOS, until the macOS goal, it pumps as it did, inside a running loop too |
| `quitEventLoop` (0.2.x only) | `import { quitEventLoop } from "@n1h/sweetview/native"`; `quitEventLoop()` | unchanged |
| `runEventLoop` (0.2.x only) | `import { runEventLoop } from "@n1h/sweetview/native"`; `runEventLoop(options)` | unchanged |
| `setActivationPolicy` (0.2.x only) | `import { setActivationPolicy } from "@n1h/sweetview/native"`; `setActivationPolicy(policy)` | does nothing on Windows, which has no process-wide policy: taskbar and Alt+Tab presence is per window (`WindowOptions#hideFromTaskbar`); on macOS it sets the policy as before |

### `@n1h/sweetview/native/hit-regions`

| Old | Write now | Change |
|---|---|---|
| `HitPolygon` | `import type { HitPolygon } from "@n1h/sweetview/native/hit-regions"` | unchanged |
| `HitProbe` | `import type { HitProbe } from "@n1h/sweetview/native/hit-regions"` | unchanged |
| `HitRelay` | `import { HitRelay } from "@n1h/sweetview/native/hit-regions"`; `new HitRelay(…)` | a class now: `new HitRelay(…)`; `createHitRelay(window, probe)` still returns one; `enabled()` is `isEnabled()` |
| `convexHull` | `import { convexHull } from "@n1h/sweetview/native/hit-regions"`; `convexHull(points)` | unchanged |
| `createHitRelay` | `import { createHitRelay } from "@n1h/sweetview/native/hit-regions"`; `createHitRelay(window, probe)` | takes the `Window` (anything with `setHitRegions`) |
| `flattenRegions` | `import { flattenRegions } from "@n1h/sweetview/native/hit-regions"`; `flattenRegions(polygons)` | unchanged |
| `hitRegions` | `import { hitRegions } from "@n1h/sweetview/native/hit-regions"`; `hitRegions(packed, x, y)` | unchanged |
| `packRegions` | `import { packRegions } from "@n1h/sweetview/native/hit-regions"`; `packRegions(polygons)` | unchanged |
| `unpackRegions` | `import { unpackRegions } from "@n1h/sweetview/native/hit-regions"`; `unpackRegions(flat)` | unchanged |

### `@n1h/sweetview-webview-bun` 2.x, as a 0.x application imports it

The webview and its companions come from `@n1h/sweetview` now, the input hooks, `permissions` and `unload` from `@n1h/sweetview/native` (D50). Part C has the details of each.

| Old | Write now | Change |
|---|---|---|
| `Feature` | `import { Feature } from "@n1h/sweetview/native"`; `Feature.MouseHook === 0`; `Feature.KeyboardHook === 1` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `KeyEvent` | `import { KeyEvent } from "@n1h/sweetview/native"`; `KeyEvent.Down === 0`; `KeyEvent.Up === 1`; `KeyEvent.Repeat === 2` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `KeyHandler` | `import type { KeyHandler } from "@n1h/sweetview/native"` | unchanged |
| `KeyMessage` | `import type { KeyMessage } from "@n1h/sweetview/native"` | unchanged |
| `KeyboardHook` | `import type { KeyboardHook } from "@n1h/sweetview/native"` | unchanged |
| `Modifier` | `import { Modifier } from "@n1h/sweetview/native"`; `Modifier.Shift === 1`; `Modifier.Control === 2`; `Modifier.Alt === 4`; `Modifier.Meta === 8` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `Modifiers` | `import type { Modifiers } from "@n1h/sweetview/native"` | unchanged |
| `MouseEvent` | `import { MouseEvent } from "@n1h/sweetview/native"`; `MouseEvent.Move === 0`; `MouseEvent.LeftDown === 1`; `MouseEvent.LeftUp === 2`; `MouseEvent.RightDown === 3`; `MouseEvent.RightUp === 4`; `MouseEvent.MiddleDown === 5`; `MouseEvent.MiddleUp === 6`; `MouseEvent.Wheel === 7` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `MouseHandler` | `import type { MouseHandler } from "@n1h/sweetview/native"` | unchanged |
| `MouseHook` | `import type { MouseHook } from "@n1h/sweetview/native"` | unchanged |
| `MouseMessage` | `import type { MouseMessage } from "@n1h/sweetview/native"` | unchanged |
| `Permission` | `import { Permission } from "@n1h/sweetview/native"`; `Permission.DeviceControl === 1`; `Permission.InputMonitoring === 2` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `PermissionStatus` | `import type { PermissionStatus } from "@n1h/sweetview/native"` | unchanged |
| `Size` | `import type { Size } from "@n1h/sweetview"` | unchanged |
| `SizeHint` | `import { SizeHint } from "@n1h/sweetview"`; `SizeHint.NONE === 0`; `SizeHint.MIN === 1`; `SizeHint.MAX === 2`; `SizeHint.FIXED === 3` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `WEBVIEW_VERSION` | `import { WEBVIEW_VERSION } from "@n1h/sweetview"`; `WEBVIEW_VERSION === "0.12.0"` | unchanged |
| `Webview` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | the same class, as `RawWebview` of `@n1h/sweetview`, which has the webview (the native package has none: D50); `unsafeHandle` is an opaque number (Part C, `Webview` members) |
| `installKeyboardHook` | `import { installKeyboardHook } from "@n1h/sweetview/native"`; `installKeyboardHook(handler)` | unchanged |
| `installMouseHook` | `import { installMouseHook } from "@n1h/sweetview/native"`; `installMouseHook(handler)` | unchanged |
| `modifiersFrom` | `import { modifiersFrom } from "@n1h/sweetview/native"`; `modifiersFrom(bits)` | unchanged |
| `permissions` | `import { permissions } from "@n1h/sweetview/native"` | unchanged |
| `unload` | `import { unload } from "@n1h/sweetview/native"`; `unload()` | On macOS, until the macOS goal, keep the call: it still closes the webview library there. On Windows delete it: the end of the application destroys every live webview itself, and `app.dispose()` (or `Webview#destroy()`) destroys one the application is done with earlier; there is no library to unload |

### Members

#### `WebviewApp` members (the result of `createWebviewApp`)

`createApp(options)` returns an `App`.

| Old | Write now | Change |
|---|---|---|
| `webview` | `import type { App } from "@n1h/sweetview"`; `App#webview` | a `WebView`; its `raw` is the `RawWebview` |
| `window` | `import type { App } from "@n1h/sweetview"`; `App#window` | a `Window` |
| `windowHandle` | `import { Window } from "@n1h/sweetview/native"`; `Window#handle` | `app.window.handle` |
| `emit(name, payload)` | `import type { App } from "@n1h/sweetview"`; `App#emit` | unchanged |
| `call(method, params)` | `import type { App } from "@n1h/sweetview"`; `App#notify` | renamed `notify` |
| `onEvent(fn)` | `import type { App } from "@n1h/sweetview"`; `App#onEvent` | unchanged |
| `run()` | `import type { App } from "@n1h/sweetview"`; `App#run` | unchanged; a close request ends it, as before, unless an `onClose` listener keeps the window |
| `quit()` | `import type { App } from "@n1h/sweetview"`; `App#quit` | unchanged |
| `dispose()` | `import type { App } from "@n1h/sweetview"`; `App#dispose` | unchanged |

#### `WebviewAppOptions` members that changed

Every other option (`page`, `title`, `assets`, `index`, `worker`, `debug`, `uiMethods`, `ringBytes`) keeps its name in `AppOptions`.

| Old | Write now | Change |
|---|---|---|
| `width` | `import type { AppOptions } from "@n1h/sweetview"`; `AppOptions#contentSize` | the same quantity, in one option with `height`: `contentSize: { width, height }` is the page's size in DIPs (CSS pixels), the frame sized around it at the screen's scale and the window centred on the primary work area, as 0.x's was. 0.x defaulted to 1100 x 800; without `contentSize` or `bounds` a window is 320 x 240 outer, so pass `contentSize: { width: 1100, height: 800 }` to keep that size. `bounds` (the outer frame in physical pixels) is the other way to place a window; give one, not both. With `window`, drop it: the window already has its size; on macOS, until its goal, `contentSize` is not used and the window is made from `bounds`, as step A.3 says |
| `height` | `import type { AppOptions } from "@n1h/sweetview"`; `AppOptions#contentSize` | the same quantity: the `height` of `contentSize`, as for `width`; on macOS, until its goal, `contentSize` is not used and the window is made from `bounds`, as step A.3 says |
| `window` | `import { WebView } from "@n1h/sweetview"`; `WebView.attach(window, options)` | mount the page in a window you made: `WebView.attach(win, options)`; it keeps the window's size (the library resized it to `width` x `height`), and showing the window and what a close request does are yours, as before |
| `transparent` | `import type { AppOptions } from "@n1h/sweetview"`; `AppOptions#transparent` | a window option now; it makes the window and the page background transparent |
| `resizable` | `import type { AppOptions } from "@n1h/sweetview"`; `AppOptions#resizable` | a window option; defaults to `true` for a framed window (with `window` it defaulted to `false`) |

#### `NativeWindow` members (the result of `nativeWindow`)

`Window.fromHandle(handle)` or `app.window` gives a `Window`.

| Old | Write now | Change |
|---|---|---|
| `isVisible()` | `import { Window } from "@n1h/sweetview/native"`; `Window#isVisible()` | unchanged |
| `show()` | `import { Window } from "@n1h/sweetview/native"`; `Window#show()` | unchanged |
| `hide()` | `import { Window } from "@n1h/sweetview/native"`; `Window#hide()` | unchanged |
| `toggle()` | `import { Window } from "@n1h/sweetview/native"`; `Window#toggle()` | unchanged |
| `setIcon(icon)` | `import { Window } from "@n1h/sweetview/native"`; `Window#setIcon(icon)` | unchanged |
| `onCloseRequest(handler)` | `import { Window } from "@n1h/sweetview/native"`; `Window#onClose(handler)` | renamed `onClose`; returns the function that unsubscribes; listeners add up (a second call no longer replaces the first), and once none is left a close request disposes a window Sweetview made |

#### `Overlay` members (the result of `makeOverlay` and `createOverlayWindow`)

A `Window` has the window members; the screen questions are `Screen`'s.
The overlay window of `createOverlayWindow` hid itself on a close request
(its frame's X, Alt+F4); a `Window` with no `onClose` listener is disposed
instead. An overlay that belongs to a tray application declares that with
`closeToTrayOnLastWindow(win, onHide)`.

| Old | Write now | Change |
|---|---|---|
| `handle` | `import { Window } from "@n1h/sweetview/native"`; `Window#handle` | unchanged |
| `show()` | `import { Window } from "@n1h/sweetview/native"`; `Window#show()` | unchanged; a `noActivate` window is shown without focus |
| `hide()` | `import { Window } from "@n1h/sweetview/native"`; `Window#hide()` | unchanged |
| `setIcon(icon)` | `import { Window } from "@n1h/sweetview/native"`; `Window#setIcon(icon)` | unchanged |
| `bounds()` | `import { Window } from "@n1h/sweetview/native"`; `Window#bounds()` | the outer frame |
| `moveTo(x, y)` | `import { Window } from "@n1h/sweetview/native"`; `Window#moveTo(x, y)` | unchanged |
| `resize(width, height)` | `import { Window } from "@n1h/sweetview/native"`; `Window#resize(width, height)` | unchanged |
| `setBounds(rect)` | `import { Window } from "@n1h/sweetview/native"`; `Window#setBounds(rect)` | unchanged |
| `setClickThrough(on)` | `import { Window } from "@n1h/sweetview/native"`; `Window#setClickThrough(on)` | unchanged |
| `setHitRegions(polygons, refine)` | `import { Window } from "@n1h/sweetview/native"`; `Window#setHitRegions(polygons, refine)` | unchanged |
| `setTopmost(on)` | `import { Window } from "@n1h/sweetview/native"`; `Window#setTopmost(on)` | unchanged |
| `startDrag()` | `import { Window } from "@n1h/sweetview/native"`; `Window#startDrag()` | unchanged |
| `startResize(edge)` | `import { Window } from "@n1h/sweetview/native"`; `Window#startResize(edge)` | unchanged |
| `minimize()` | `import { Window } from "@n1h/sweetview/native"`; `Window#minimize()` | unchanged |
| `toggleMaximize()` | `import { Window } from "@n1h/sweetview/native"`; `Window#toggleMaximize()` | unchanged |
| `maximized()` | `import { Window } from "@n1h/sweetview/native"`; `Window#isMaximized()` | renamed `isMaximized` |
| `scale()` | `import { Window } from "@n1h/sweetview/native"`; `Window#scale()` | unchanged |
| `cursor()` | `import { Screen } from "@n1h/sweetview/native"`; `Screen.cursor()` | on `Screen` |
| `screen()` | `import { Screen } from "@n1h/sweetview/native"`; `Screen.primary()` | `Screen.primary().bounds` |
| `screenAt(point)` | `import { Screen } from "@n1h/sweetview/native"`; `Screen.at(point)` | `Screen.at(point).bounds` |
| `workArea()` | `import { Screen } from "@n1h/sweetview/native"`; `Screen.primary()` | `Screen.primary().workArea` |
| `virtualScreen()` | `import { Screen } from "@n1h/sweetview/native"`; `Screen.bounds()` | on `Screen` |

#### `OverlayWindowOptions` and `OverlayOptions` members that changed

`title`, `bounds`, `frame`, `icon`, `transparent`, `colorKey` and `opacity` keep their names in `WindowOptions`.

| Old | Write now | Change |
|---|---|---|
| `dark` | `import type { WindowOptions } from "@n1h/sweetview/native"`; `WindowOptions#appearance` | `appearance: "dark"` |
| `topmost` | `import type { WindowOptions } from "@n1h/sweetview/native"`; `WindowOptions#topmost` | defaults to `false`; an overlay passes `true` |
| `hideFromTaskbar` | `import type { WindowOptions } from "@n1h/sweetview/native"`; `WindowOptions#hideFromTaskbar` | defaults to `false`; an overlay passes `true` |
| `noActivate` | `import type { WindowOptions } from "@n1h/sweetview/native"`; `WindowOptions#noActivate` | defaults to `false`; an overlay passes `true` |

#### `HitRelay` members

`HitRelay` is a class now; `createHitRelay(window, probe)` still makes one, given a `Window`.

| Old | Write now | Change |
|---|---|---|
| `setRegions(polygons)` | `import { HitRelay } from "@n1h/sweetview/native"`; `HitRelay#setRegions(polygons)` | unchanged |
| `answer(reply)` | `import { HitRelay } from "@n1h/sweetview/native"`; `HitRelay#answer` | unchanged (a bound function, so it can be passed on) |
| `setEnabled(on)` | `import { HitRelay } from "@n1h/sweetview/native"`; `HitRelay#setEnabled(on)` | unchanged |
| `enabled()` | `import { HitRelay } from "@n1h/sweetview/native"`; `HitRelay#isEnabled()` | renamed `isEnabled` |
| `apply()` | `import { HitRelay } from "@n1h/sweetview/native"`; `HitRelay#apply()` | unchanged |

#### Option and member renames in the page-side and IPC modules

These types keep their names; one member each changed.

| Old | Write now | Change |
|---|---|---|
| `WindowChromeOptions.close` | `import type { WindowChromeOptions } from "@n1h/sweetview/window-chrome"`; `WindowChromeOptions#onClose` | renamed `onClose` |
| `windowChromeMethods(overlay, options)` | `import { windowChromeMethods } from "@n1h/sweetview"`; `windowChromeMethods(window, options)` | takes a `Window` (anything with its `hide`, `isMaximized`, `startDrag`, `startResize`, `minimize`, `toggleMaximize`) |
| `WsHost.close()` | `import type { WsHost } from "@n1h/sweetview/ipc-ws"`; `WsHost#dispose` | renamed `dispose` |
| `WsTransport.close()` | `import type { WsTransport } from "@n1h/sweetview/ipc-ws"`; `WsTransport#dispose` | renamed `dispose` |
| `NotifierOptions.onClick` (0.1.x) | `import type { NotifierOptions } from "@n1h/sweetview/native"`; `NotifierOptions#onClick` | called with `{ id, data }` of the clicked notification (0.2.x already did) |
| `createHitRelay(overlay, probe)` | `import { createHitRelay } from "@n1h/sweetview/native"`; `createHitRelay(window, probe)` | takes the `Window` |

### Internal modules imported by file path

#### `src/webview-lib.ts`

The `dlopen` helpers opened the webview library. On Windows there is no library to open: use the `RawWebview` methods (`app.webview.raw`, or `new RawWebview(...)`). On macOS, until the macOS goal, Sweetview opens the library itself; those helpers are its own, with no public call in 1.0.

| Old | Write now | Change |
|---|---|---|
| `webviewLibPath` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | no library path on Windows; `SWEETVIEW_NATIVE_PATH` names a binding you built yourself |
| `backgroundColorCall` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setBackgroundColor(r, g, b, a)` | a method |
| `SetBackgroundColor` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setBackgroundColor(r, g, b, a)` | a method |
| `setAssetCall` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setAsset(path, mime, data)` | a method |
| `SetAsset` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setAsset(path, mime, data)` | a method |
| `ASSET_ORIGIN` | `import { ASSET_ORIGIN } from "@n1h/sweetview"` | public: `http://webview.localhost` on Windows, `webview://localhost` on macOS |

#### `src/messages.ts`

What crosses `postMessage` between the UI thread and the worker. `hostService` and `hostRequestHandler` read it; an application does not build it.

| Old | Write now | Change |
|---|---|---|
| `InitMessage` | `import { hostService } from "@n1h/sweetview/worker"`; `hostService(service, options)` | internal; it carries `wake` now, instead of `webviewHandle`, `drainCallbackPtr`, `drainToken` and `libPath` |
| `WorkerMessage` | `import { hostService } from "@n1h/sweetview/worker"`; `hostService(service, options)` | internal |
| `WEBVIEW_SESSION` | `import type { Session } from "@n1h/sweetview/ipc"` | a handler's `ctx.session` is `{ id: "webview", kind: "webview" }` |

#### `src/native/event-loop.ts`, `src/native/win32/color-ref.ts`

The other `src/native/win32/*.ts` files map as their sections of Part B do
(`popupMenuAtCursor` of `win32/menu.ts`, say, is the row of that name in Part B).
A row whose import is from `@n1h/sweetview-native` or one of its subpaths names a package a 0.x
application did not depend on: add `"@n1h/sweetview-native": "^1.0.0"` to the application's own
`dependencies`. With Bun's isolated installs an application's `node_modules` holds only the
packages it names, so the copy `@n1h/sweetview` depends on cannot be imported from the
application. A row whose import is from `@n1h/sweetview` or its subpaths needs nothing more.

| Old | Write now | Change |
|---|---|---|
| `discardQuit` | `import type { App } from "@n1h/sweetview"`; `App#dispose` | `App#dispose()`, and `WebView#dispose()`, take back the quit a destroyed webview asks the OS loop for, for a webview made through `createApp` or `WebView`; for a raw `RawWebview#destroy()` under `runEventLoop` there is no public call in 1.0 |
| `colorRef` | `import { Window } from "@n1h/sweetview/native"`; `new Window(options)` | pass `colorKey: "#rrggbb"` |

### Scripts run by path

The 0.x package shipped `src/make-app.ts`, which a build recipe ran by path
(`bun node_modules/@n1h/sweetview/src/make-app.ts …`). It is in the build
package now, `@n1h/sweetview-build`, with the same flags and a new
`--url-scheme` ([make-app command line](build.md#make-app-command-line));
`@n1h/sweetview` has no such file. The path exists only when the
application depends on `@n1h/sweetview-build` itself
(`"@n1h/sweetview-build": "^1.0.0"` in `dependencies`): with Bun's isolated
installs the copy `@n1h/sweetview` depends on is not in the application's
`node_modules`. The same holds for `src/refresh-icons.ts`, new in that
package (`bun node_modules/@n1h/sweetview-build/src/refresh-icons.ts`, on
Windows after a compile, refreshes Explorer's icon cache).

| Old | Write now | Change |
|---|---|---|
| `src/make-app.ts` | `import { makeMacApp } from "@n1h/sweetview-build"`; `makeMacApp(options)` | the script is `makeMacApp` as a command: run `bun node_modules/@n1h/sweetview-build/src/make-app.ts --name … --bundle-id … --binary … --out …` (it was `node_modules/@n1h/sweetview/src/make-app.ts`), with `@n1h/sweetview-build` in the application's own `dependencies` |

## Part B: the `v1-drafting` API

One table per entry point of the six workspace packages at tag
`pre-rust-rewrite`, the package's internal entries included, each under its
own heading. An internal export with a public equivalent names the public
call. One with none says `no public call in 1.0`, and its Change column
says which capability that is and what the public API covers of it; on
Windows and macOS alike, nothing tells an application to keep importing it.

### `@n1h/sweetview`

| Old | Write now | Change |
|---|---|---|
| `ASSET_ORIGIN` | `import { ASSET_ORIGIN } from "@n1h/sweetview"` | unchanged |
| `ActivationPolicy` | `import type { ActivationPolicy } from "@n1h/sweetview"` | unchanged |
| `App` | `import type { App } from "@n1h/sweetview"` | unchanged |
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview"` | unchanged |
| `AppOptions` | `import type { AppOptions } from "@n1h/sweetview"` | unchanged |
| `Asset` | `import type { Asset } from "@n1h/sweetview"` | unchanged |
| `EventLoopOptions` | `import type { EventLoopOptions } from "@n1h/sweetview"` | unchanged |
| `FRAMES_ORIGIN` | `import { FRAMES_ORIGIN } from "@n1h/sweetview"` | unchanged |
| `IndexHtmlOptions` | `import type { IndexHtmlOptions } from "@n1h/sweetview"` | unchanged |
| `NativeRequest` | `import type { NativeRequest } from "@n1h/sweetview"` | unchanged |
| `NativeResponse` | `import type { NativeResponse } from "@n1h/sweetview"` | unchanged |
| `RawWebview` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | the same class; `unsafeHandle` is an opaque number (Part C, `Webview` members) |
| `RegisterUrlSchemeOptions` | `import type { RegisterUrlSchemeOptions } from "@n1h/sweetview"` | unchanged |
| `Ring` | `import { Ring } from "@n1h/sweetview"`; `new Ring(sab)` | unchanged |
| `SecondInstanceEvent` | `import type { SecondInstanceEvent } from "@n1h/sweetview"` | unchanged |
| `SingleInstanceLock` | `import type { SingleInstanceLock } from "@n1h/sweetview"` | unchanged |
| `SingleInstanceOptions` | `import type { SingleInstanceOptions } from "@n1h/sweetview"` | unchanged |
| `SizeHint` | `import { SizeHint } from "@n1h/sweetview"`; `SizeHint.NONE === 0`; `SizeHint.MIN === 1`; `SizeHint.MAX === 2`; `SizeHint.FIXED === 3` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `Tab` | `import type { Tab } from "@n1h/sweetview"` | unchanged |
| `TabOptions` | `import type { TabOptions } from "@n1h/sweetview"` | unchanged |
| `UiMethods` | `import type { UiMethods } from "@n1h/sweetview"` | unchanged |
| `WEBVIEW_VERSION` | `import { WEBVIEW_VERSION } from "@n1h/sweetview"`; `WEBVIEW_VERSION === "0.12.0"` | unchanged |
| `WebView` | `import { WebView } from "@n1h/sweetview"`; `WebView.attach(…)` | unchanged |
| `WebViewOptions` | `import type { WebViewOptions } from "@n1h/sweetview"` | unchanged |
| `WindowChromeInfo` | `import type { WindowChromeInfo } from "@n1h/sweetview"` | unchanged |
| `WindowChromeKind` | `import type { WindowChromeKind } from "@n1h/sweetview"` | unchanged |
| `WindowChromeMethodTable` | `import type { WindowChromeMethodTable } from "@n1h/sweetview"` | unchanged |
| `WindowChromeMethods` | `import type { WindowChromeMethods } from "@n1h/sweetview"` | unchanged |
| `WindowChromeOptions` | `import type { WindowChromeOptions } from "@n1h/sweetview"` | unchanged |
| `assetMime` | `import { assetMime } from "@n1h/sweetview"`; `assetMime(…)` | unchanged |
| `createApp` | `import { createApp } from "@n1h/sweetview"`; `createApp(options)` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview"`; `defineAppIdentity(input)` | unchanged |
| `extractUrlFromArgs` | `import { extractUrlFromArgs } from "@n1h/sweetview"`; `extractUrlFromArgs(args, schemes)` | unchanged |
| `indexHtml` | `import { indexHtml } from "@n1h/sweetview"`; `indexHtml({ title, js = "main.js", css = "main.css", head = "", body = '<div id="root"></div>' })` | unchanged |
| `indexHtmlText` | `import { indexHtmlText } from "@n1h/sweetview"`; `indexHtmlText({ title, js = "main.js", css = "main.css", head = "", body = '<div id="root"></div>' })` | unchanged |
| `onOpenUrl` | `import { onOpenUrl } from "@n1h/sweetview"`; `onOpenUrl(handler)` | unchanged |
| `pumpEvents` | `import { pumpEvents } from "@n1h/sweetview"`; `pumpEvents()` | On Windows, unchanged for a loop of the application's own, and called from inside a running loop (a handler under `app.run()` or `runEventLoop`) it does nothing, so a long handler no longer keeps its windows painting by pumping: run the work off the UI thread; on macOS, until the macOS goal, it pumps as it did, inside a running loop too |
| `quitEventLoop` | `import { quitEventLoop } from "@n1h/sweetview"`; `quitEventLoop()` | unchanged |
| `registerUrlScheme` | `import { registerUrlScheme } from "@n1h/sweetview"`; `registerUrlScheme(scheme, options)` | unchanged |
| `runEventLoop` | `import { runEventLoop } from "@n1h/sweetview"`; `runEventLoop(options)` | unchanged |
| `setActivationPolicy` | `import { setActivationPolicy } from "@n1h/sweetview"`; `setActivationPolicy(policy)` | does nothing on Windows, which has no process-wide policy: taskbar and Alt+Tab presence is per window (`WindowOptions#hideFromTaskbar`); on macOS it sets the policy as before |
| `signalReady` | `import { signalReady } from "@n1h/sweetview"`; `signalReady()` | unchanged |
| `singleInstance` | `import { singleInstance } from "@n1h/sweetview"`; `singleInstance(options)` | unchanged |
| `unregisterUrlScheme` | `import { unregisterUrlScheme } from "@n1h/sweetview"`; `unregisterUrlScheme(scheme)` | unchanged |
| `windowChromeMethods` | `import { windowChromeMethods } from "@n1h/sweetview"`; `windowChromeMethods(window, options)` | unchanged |

### `@n1h/sweetview/worker`

| Old | Write now | Change |
|---|---|---|
| `HostServiceOptions` | `import type { HostServiceOptions } from "@n1h/sweetview/worker"` | unchanged |
| `RequestHandler` | `import type { RequestHandler } from "@n1h/sweetview/worker"` | unchanged |
| `hostRequestHandler` | `import { hostRequestHandler } from "@n1h/sweetview/worker"`; `hostRequestHandler(handler)` | unchanged |
| `hostService` | `import { hostService } from "@n1h/sweetview/worker"`; `hostService(service, options)` | unchanged |
| `writeWorkerCrash` | `import { writeWorkerCrash } from "@n1h/sweetview/worker"`; `writeWorkerCrash(ring, message, wake, encoder)` | unchanged |
| `writeWorkerFrame` | `import { writeWorkerFrame } from "@n1h/sweetview/worker"`; `writeWorkerFrame(ring, frame, wake, encoder)` | unchanged |

### `@n1h/sweetview/page`

| Old | Write now | Change |
|---|---|---|
| `isWebview` | `import { isWebview } from "@n1h/sweetview/page"`; `isWebview(…)` | unchanged |
| `signalReady` | `import { signalReady } from "@n1h/sweetview/page"`; `signalReady()` | unchanged |
| `webviewTransport` | `import { webviewTransport } from "@n1h/sweetview/page"`; `webviewTransport()` | unchanged |

### `@n1h/sweetview/build`

| Old | Write now | Change |
|---|---|---|
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview/build"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview/build"` | unchanged |
| `MacAppOptions` | `import type { MacAppOptions } from "@n1h/sweetview/build"` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview/build"`; `defineAppIdentity(input)` | unchanged |
| `makeMacApp` | `import { makeMacApp } from "@n1h/sweetview/build"`; `makeMacApp(options)` | unchanged |
| `refreshWindowsIcons` | `import { refreshWindowsIcons } from "@n1h/sweetview/build"`; `refreshWindowsIcons()` | unchanged |
| `writeIconFiles` | `import { writeIconFiles } from "@n1h/sweetview/build"`; `writeIconFiles(dir, files)` | unchanged |

### `@n1h/sweetview/settings-store`

| Old | Write now | Change |
|---|---|---|
| `SettingsStore` | `import { SettingsStore } from "@n1h/sweetview/settings-store"`; `new SettingsStore(options)` | unchanged |
| `SettingsStoreOptions` | `import type { SettingsStoreOptions } from "@n1h/sweetview/settings-store"` | unchanged |
| `appDataDir` | `import { appDataDir } from "@n1h/sweetview/settings-store"`; `appDataDir(app)` | unchanged |
| `createSettingsStore` | `import { createSettingsStore } from "@n1h/sweetview/settings-store"`; `createSettingsStore(options)` | unchanged |

### `@n1h/sweetview/window-chrome`

| Old | Write now | Change |
|---|---|---|
| `ResizeHandle` | `import type { ResizeHandle } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeControls` | `import type { WindowChromeControls } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeInfo` | `import type { WindowChromeInfo } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeKind` | `import type { WindowChromeKind } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeMethodTable` | `import type { WindowChromeMethodTable } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeMethods` | `import type { WindowChromeMethods } from "@n1h/sweetview/window-chrome"` | unchanged |
| `WindowChromeOptions` | `import type { WindowChromeOptions } from "@n1h/sweetview/window-chrome"` | unchanged |
| `resizeHandles` | `import { resizeHandles } from "@n1h/sweetview/window-chrome"`; `resizeHandles(thickness)` | unchanged |
| `windowChromeControls` | `import { windowChromeControls } from "@n1h/sweetview/window-chrome"`; `windowChromeControls(transport)` | unchanged |
| `windowChromeMethods` | `import { windowChromeMethods } from "@n1h/sweetview/window-chrome"`; `windowChromeMethods(window, options)` | unchanged |

### `@n1h/sweetview/ipc`

| Old | Write now | Change |
|---|---|---|
| `AnyEvent` | `import type { AnyEvent } from "@n1h/sweetview/ipc"` | unchanged |
| `Bridge` | `import type { Bridge } from "@n1h/sweetview/ipc"` | unchanged |
| `CallFrame` | `import type { CallFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `ChunkFrame` | `import type { ChunkFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `Ctx` | `import type { Ctx } from "@n1h/sweetview/ipc"` | unchanged |
| `Emit` | `import type { Emit } from "@n1h/sweetview/ipc"` | unchanged |
| `EventFrame` | `import type { EventFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `EventMap` | `import type { EventMap } from "@n1h/sweetview/ipc"` | unchanged |
| `Frame` | `import type { Frame } from "@n1h/sweetview/ipc"` | unchanged |
| `Handlers` | `import type { Handlers } from "@n1h/sweetview/ipc"` | unchanged |
| `MethodMap` | `import type { MethodMap } from "@n1h/sweetview/ipc"` | unchanged |
| `ReplyFrame` | `import type { ReplyFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `Service` | `import type { Service } from "@n1h/sweetview/ipc"` | unchanged |
| `ServiceDefinition` | `import type { ServiceDefinition } from "@n1h/sweetview/ipc"` | unchanged |
| `Session` | `import type { Session } from "@n1h/sweetview/ipc"` | unchanged |
| `SessionKind` | `import type { SessionKind } from "@n1h/sweetview/ipc"` | unchanged |
| `Transport` | `import type { Transport } from "@n1h/sweetview/ipc"` | unchanged |
| `TransportKind` | `import type { TransportKind } from "@n1h/sweetview/ipc"` | unchanged |
| `WireFrame` | `import type { WireFrame } from "@n1h/sweetview/ipc"` | unchanged |
| `createBridge` | `import { createBridge } from "@n1h/sweetview/ipc"`; `createBridge(transport)` | unchanged |
| `createFrameAssembler` | `import { createFrameAssembler } from "@n1h/sweetview/ipc"`; `createFrameAssembler()` | unchanged |
| `defineService` | `import { defineService } from "@n1h/sweetview/ipc"`; `defineService(setup)` | unchanged |
| `memoryTransport` | `import { memoryTransport } from "@n1h/sweetview/ipc"`; `memoryTransport(service, session)` | unchanged |

### `@n1h/sweetview/ipc-ws`

| Old | Write now | Change |
|---|---|---|
| `WsData` | `import type { WsData } from "@n1h/sweetview/ipc-ws"` | unchanged |
| `WsHost` | `import type { WsHost } from "@n1h/sweetview/ipc-ws"` | unchanged |
| `WsHostOptions` | `import type { WsHostOptions } from "@n1h/sweetview/ipc-ws"` | unchanged |
| `WsTransport` | `import type { WsTransport } from "@n1h/sweetview/ipc-ws"` | unchanged |
| `wsHost` | `import { wsHost } from "@n1h/sweetview/ipc-ws"`; `wsHost(service, options)` | unchanged |
| `wsTransport` | `import { wsTransport } from "@n1h/sweetview/ipc-ws"`; `wsTransport(url)` | unchanged |
| `wsUrl` | `import { wsUrl } from "@n1h/sweetview/ipc-ws"`; `wsUrl(path)` | unchanged |

### `@n1h/sweetview/ipc-ws/server`

| Old | Write now | Change |
|---|---|---|
| `WsData` | `import type { WsData } from "@n1h/sweetview/ipc-ws/server"` | unchanged |
| `WsHost` | `import type { WsHost } from "@n1h/sweetview/ipc-ws/server"` | unchanged |
| `WsHostOptions` | `import type { WsHostOptions } from "@n1h/sweetview/ipc-ws/server"` | unchanged |
| `wsHost` | `import { wsHost } from "@n1h/sweetview/ipc-ws/server"`; `wsHost(service, options)` | unchanged |

### `@n1h/sweetview/ipc-ws/client`

| Old | Write now | Change |
|---|---|---|
| `WsTransport` | `import type { WsTransport } from "@n1h/sweetview/ipc-ws/client"` | unchanged |
| `wsTransport` | `import { wsTransport } from "@n1h/sweetview/ipc-ws/client"`; `wsTransport(url)` | unchanged |
| `wsUrl` | `import { wsUrl } from "@n1h/sweetview/ipc-ws/client"`; `wsUrl(path)` | unchanged |

### `@n1h/sweetview/native`

| Old | Write now | Change |
|---|---|---|
| `APP_ICO_SIZES` | `import { APP_ICO_SIZES } from "@n1h/sweetview/native"` | unchanged |
| `ActivationPolicy` | `import type { ActivationPolicy } from "@n1h/sweetview/native"` | unchanged |
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview/native"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview/native"` | unchanged |
| `AppMenuOptions` | `import type { AppMenuOptions } from "@n1h/sweetview/native"` | unchanged |
| `Appearance` | `import type { Appearance } from "@n1h/sweetview/native"` | unchanged |
| `Clipboard` | `import { Clipboard } from "@n1h/sweetview/native"` | unchanged |
| `DecodedPng` | `import type { DecodedPng } from "@n1h/sweetview/native"` | unchanged |
| `DotIconOptions` | `import type { DotIconOptions } from "@n1h/sweetview/native"` | unchanged |
| `EventLoopOptions` | `import type { EventLoopOptions } from "@n1h/sweetview/native"` | unchanged |
| `HitPolygon` | `import type { HitPolygon } from "@n1h/sweetview/native"` | unchanged |
| `HitProbe` | `import type { HitProbe } from "@n1h/sweetview/native"` | unchanged |
| `HitRefiner` | `import type { HitRefiner } from "@n1h/sweetview/native"` | unchanged |
| `HitRelay` | `import { HitRelay } from "@n1h/sweetview/native"`; `new HitRelay(window, probe)` | unchanged |
| `Icon` | `import type { Icon } from "@n1h/sweetview/native"` | unchanged |
| `Menu` | `import { Menu } from "@n1h/sweetview/native"` | unchanged |
| `MenuItem` | `import type { MenuItem } from "@n1h/sweetview/native"` | unchanged |
| `MenuSource` | `import type { MenuSource } from "@n1h/sweetview/native"` | unchanged |
| `MenuTemplate` | `import type { MenuTemplate } from "@n1h/sweetview/native"` | unchanged |
| `NotificationClick` | `import type { NotificationClick } from "@n1h/sweetview/native"` | unchanged |
| `NotificationOptions` | `import type { NotificationOptions } from "@n1h/sweetview/native"` | unchanged |
| `Notifier` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | unchanged |
| `NotifierOptions` | `import type { NotifierOptions } from "@n1h/sweetview/native"` | unchanged |
| `Point` | `import type { Point } from "@n1h/sweetview/native"` | unchanged |
| `Rect` | `import type { Rect } from "@n1h/sweetview/native"` | unchanged |
| `RegisterUrlSchemeOptions` | `import type { RegisterUrlSchemeOptions } from "@n1h/sweetview/native"` | unchanged |
| `ResizeEdge` | `import type { ResizeEdge } from "@n1h/sweetview/native"` | unchanged |
| `Screen` | `import { Screen } from "@n1h/sweetview/native"` | unchanged |
| `ScreenInfo` | `import type { ScreenInfo } from "@n1h/sweetview/native"` | unchanged |
| `SecondInstanceEvent` | `import type { SecondInstanceEvent } from "@n1h/sweetview/native"` | unchanged |
| `SingleInstanceLock` | `import type { SingleInstanceLock } from "@n1h/sweetview/native"` | unchanged |
| `SingleInstanceOptions` | `import type { SingleInstanceOptions } from "@n1h/sweetview/native"` | unchanged |
| `TabHandle` | `import type { TabHandle } from "@n1h/sweetview/native"` | unchanged |
| `Tray` | `import { Tray } from "@n1h/sweetview/native"`; `new Tray(options)` | unchanged |
| `TrayIcon` | `import type { TrayIcon } from "@n1h/sweetview/native"` | unchanged |
| `TrayOptions` | `import type { TrayOptions } from "@n1h/sweetview/native"` | unchanged |
| `Window` | `import { Window } from "@n1h/sweetview/native"`; `new Window(options)` | unchanged |
| `WindowHandle` | `import type { WindowHandle } from "@n1h/sweetview/native"` | unchanged |
| `WindowOptions` | `import type { WindowOptions } from "@n1h/sweetview/native"` | unchanged |
| `closeAllFileHandles` | `import { closeAllFileHandles } from "@n1h/sweetview/native"`; `closeAllFileHandles()` | unchanged |
| `closeFileHandle` | `import { closeFileHandle } from "@n1h/sweetview/native"`; `closeFileHandle(handleId)` | unchanged |
| `closeToTrayOnLastWindow` | `import { closeToTrayOnLastWindow } from "@n1h/sweetview/native"`; `closeToTrayOnLastWindow(win, onHide)` | unchanged |
| `convexHull` | `import { convexHull } from "@n1h/sweetview/native"`; `convexHull(points)` | unchanged |
| `createHitRelay` | `import { createHitRelay } from "@n1h/sweetview/native"`; `createHitRelay(window, probe)` | unchanged |
| `createNotifier` | `import { createNotifier } from "@n1h/sweetview/native"`; `createNotifier(options)` | unchanged |
| `createTray` | `import { createTray } from "@n1h/sweetview/native"`; `createTray(options)` | unchanged |
| `createWindow` | `import { createWindow } from "@n1h/sweetview/native"`; `createWindow(options)` | unchanged |
| `decodePng` | `import { decodePng } from "@n1h/sweetview/native"`; `decodePng(bytes)` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview/native"`; `defineAppIdentity(input)` | unchanged |
| `dotIcns` | `import { dotIcns } from "@n1h/sweetview/native"`; `dotIcns(opts)` | unchanged |
| `dotIco` | `import { dotIco } from "@n1h/sweetview/native"`; `dotIco(opts)` | unchanged |
| `dotPng` | `import { dotPng } from "@n1h/sweetview/native"`; `dotPng(size, opts)` | unchanged |
| `encodeIcns` | `import { encodeIcns } from "@n1h/sweetview/native"`; `encodeIcns(images)` | unchanged |
| `encodeIco` | `import { encodeIco } from "@n1h/sweetview/native"`; `encodeIco(images)` | unchanged |
| `encodePng` | `import { encodePng } from "@n1h/sweetview/native"`; `encodePng(size, rgba)` | unchanged |
| `extractUrlFromArgs` | `import { extractUrlFromArgs } from "@n1h/sweetview/native"`; `extractUrlFromArgs(args, schemes)` | unchanged |
| `flattenRegions` | `import { flattenRegions } from "@n1h/sweetview/native"`; `flattenRegions(polygons)` | unchanged |
| `hitRegions` | `import { hitRegions } from "@n1h/sweetview/native"`; `hitRegions(packed, x, y)` | unchanged |
| `icnsFromPng` | `import { icnsFromPng } from "@n1h/sweetview/native"`; `icnsFromPng(png, sizes)` | unchanged |
| `icnsFromRgba` | `import { icnsFromRgba } from "@n1h/sweetview/native"`; `icnsFromRgba(size, rgba, sizes)` | unchanged |
| `icoFromPng` | `import { icoFromPng } from "@n1h/sweetview/native"`; `icoFromPng(png, sizes)` | unchanged |
| `icoFromRgba` | `import { icoFromRgba } from "@n1h/sweetview/native"`; `icoFromRgba(size, rgba, sizes)` | unchanged |
| `onOpenUrl` | `import { onOpenUrl } from "@n1h/sweetview/native"`; `onOpenUrl(handler)` | unchanged |
| `openFileHandle` | `import { openFileHandle } from "@n1h/sweetview/native"`; `openFileHandle(path)` | unchanged |
| `packRegions` | `import { packRegions } from "@n1h/sweetview/native"`; `packRegions(polygons)` | unchanged |
| `pickFolder` | `import { pickFolder } from "@n1h/sweetview/native"`; `pickFolder(owner, title)` | unchanged |
| `pumpEvents` | `import { pumpEvents } from "@n1h/sweetview/native"`; `pumpEvents()` | On Windows, unchanged for a loop of the application's own, and called from inside a running loop (a handler under `app.run()` or `runEventLoop`) it does nothing, so a long handler no longer keeps its windows painting by pumping: run the work off the UI thread; on macOS, until the macOS goal, it pumps as it did, inside a running loop too |
| `quitEventLoop` | `import { quitEventLoop } from "@n1h/sweetview/native"`; `quitEventLoop()` | unchanged |
| `readFileBytes` | `import { readFileBytes } from "@n1h/sweetview/native"`; `readFileBytes(path, options)` | unchanged |
| `readFileChunk` | `import { readFileChunk } from "@n1h/sweetview/native"`; `readFileChunk(handleId, offset, length)` | unchanged |
| `readTextFile` | `import { readTextFile } from "@n1h/sweetview/native"`; `readTextFile(path, options)` | unchanged |
| `registerUrlScheme` | `import { registerUrlScheme } from "@n1h/sweetview/native"`; `registerUrlScheme(scheme, options)` | unchanged |
| `renderDot` | `import { renderDot } from "@n1h/sweetview/native"`; `renderDot(size, opts)` | unchanged |
| `resolveMenu` | `import { resolveMenu } from "@n1h/sweetview/native"`; `resolveMenu(…)` | unchanged |
| `runEventLoop` | `import { runEventLoop } from "@n1h/sweetview/native"`; `runEventLoop(options)` | unchanged |
| `setActivationPolicy` | `import { setActivationPolicy } from "@n1h/sweetview/native"`; `setActivationPolicy(policy)` | does nothing on Windows, which has no process-wide policy: taskbar and Alt+Tab presence is per window (`WindowOptions#hideFromTaskbar`); on macOS it sets the policy as before |
| `setAppIcon` | `import { setAppIcon } from "@n1h/sweetview/native"`; `setAppIcon(icon)` | does nothing on Windows, which has no run-time application icon: a window's icon is its `icon` option or `Window#setIcon(icon)`, and the executable's is set when it is built; on macOS it sets the Dock icon as before |
| `setAppMenu` | `import { setAppMenu } from "@n1h/sweetview/native"`; `setAppMenu(options)` | does nothing on Windows, which has no application menu bar: the tray menu (`TrayOptions#menu`) is the application's menu; on macOS it sets the application menu as before |
| `signalReady` | `import { signalReady } from "@n1h/sweetview/native"`; `signalReady()` | unchanged |
| `singleInstance` | `import { singleInstance } from "@n1h/sweetview/native"`; `singleInstance(options)` | unchanged |
| `trimTransparent` | `import { trimTransparent } from "@n1h/sweetview/native"`; `trimTransparent(image, margin, threshold)` | unchanged |
| `unpackRegions` | `import { unpackRegions } from "@n1h/sweetview/native"`; `unpackRegions(flat)` | unchanged |
| `unregisterUrlScheme` | `import { unregisterUrlScheme } from "@n1h/sweetview/native"`; `unregisterUrlScheme(scheme)` | unchanged |

### `@n1h/sweetview/native/hit-regions`

| Old | Write now | Change |
|---|---|---|
| `HitPolygon` | `import type { HitPolygon } from "@n1h/sweetview/native/hit-regions"` | unchanged |
| `HitProbe` | `import type { HitProbe } from "@n1h/sweetview/native/hit-regions"` | unchanged |
| `HitRelay` | `import { HitRelay } from "@n1h/sweetview/native/hit-regions"`; `new HitRelay(window, probe)` | unchanged |
| `convexHull` | `import { convexHull } from "@n1h/sweetview/native/hit-regions"`; `convexHull(points)` | unchanged |
| `createHitRelay` | `import { createHitRelay } from "@n1h/sweetview/native/hit-regions"`; `createHitRelay(window, probe)` | unchanged |
| `flattenRegions` | `import { flattenRegions } from "@n1h/sweetview/native/hit-regions"`; `flattenRegions(polygons)` | unchanged |
| `hitRegions` | `import { hitRegions } from "@n1h/sweetview/native/hit-regions"`; `hitRegions(packed, x, y)` | unchanged |
| `packRegions` | `import { packRegions } from "@n1h/sweetview/native/hit-regions"`; `packRegions(polygons)` | unchanged |
| `unpackRegions` | `import { unpackRegions } from "@n1h/sweetview/native/hit-regions"`; `unpackRegions(flat)` | unchanged |

### `@n1h/sweetview-build`

| Old | Write now | Change |
|---|---|---|
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview-build"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview-build"` | unchanged |
| `MacAppOptions` | `import type { MacAppOptions } from "@n1h/sweetview-build"` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview-build"`; `defineAppIdentity(input)` | unchanged |
| `makeMacApp` | `import { makeMacApp } from "@n1h/sweetview-build"`; `makeMacApp(options)` | unchanged |
| `refreshWindowsIcons` | `import { refreshWindowsIcons } from "@n1h/sweetview-build"`; `refreshWindowsIcons()` | unchanged |
| `writeIconFiles` | `import { writeIconFiles } from "@n1h/sweetview-build"`; `writeIconFiles(dir, files)` | unchanged |

### `@n1h/sweetview-ipc`

| Old | Write now | Change |
|---|---|---|
| `AnyEvent` | `import type { AnyEvent } from "@n1h/sweetview-ipc"` | unchanged |
| `Bridge` | `import type { Bridge } from "@n1h/sweetview-ipc"` | unchanged |
| `CallFrame` | `import type { CallFrame } from "@n1h/sweetview-ipc"` | unchanged |
| `ChunkFrame` | `import type { ChunkFrame } from "@n1h/sweetview-ipc"` | unchanged |
| `Ctx` | `import type { Ctx } from "@n1h/sweetview-ipc"` | unchanged |
| `Emit` | `import type { Emit } from "@n1h/sweetview-ipc"` | unchanged |
| `EventFrame` | `import type { EventFrame } from "@n1h/sweetview-ipc"` | unchanged |
| `EventMap` | `import type { EventMap } from "@n1h/sweetview-ipc"` | unchanged |
| `Frame` | `import type { Frame } from "@n1h/sweetview-ipc"` | unchanged |
| `Handlers` | `import type { Handlers } from "@n1h/sweetview-ipc"` | unchanged |
| `MethodMap` | `import type { MethodMap } from "@n1h/sweetview-ipc"` | unchanged |
| `ReplyFrame` | `import type { ReplyFrame } from "@n1h/sweetview-ipc"` | unchanged |
| `Service` | `import type { Service } from "@n1h/sweetview-ipc"` | unchanged |
| `ServiceDefinition` | `import type { ServiceDefinition } from "@n1h/sweetview-ipc"` | unchanged |
| `Session` | `import type { Session } from "@n1h/sweetview-ipc"` | unchanged |
| `SessionKind` | `import type { SessionKind } from "@n1h/sweetview-ipc"` | unchanged |
| `Transport` | `import type { Transport } from "@n1h/sweetview-ipc"` | unchanged |
| `TransportKind` | `import type { TransportKind } from "@n1h/sweetview-ipc"` | unchanged |
| `WireFrame` | `import type { WireFrame } from "@n1h/sweetview-ipc"` | unchanged |
| `createBridge` | `import { createBridge } from "@n1h/sweetview-ipc"`; `createBridge(transport)` | unchanged |
| `createFrameAssembler` | `import { createFrameAssembler } from "@n1h/sweetview-ipc"`; `createFrameAssembler()` | unchanged |
| `defineService` | `import { defineService } from "@n1h/sweetview-ipc"`; `defineService(setup)` | unchanged |
| `memoryTransport` | `import { memoryTransport } from "@n1h/sweetview-ipc"`; `memoryTransport(service, session)` | unchanged |

### `@n1h/sweetview-ipc-ws`

| Old | Write now | Change |
|---|---|---|
| `WsData` | `import type { WsData } from "@n1h/sweetview-ipc-ws"` | unchanged |
| `WsHost` | `import type { WsHost } from "@n1h/sweetview-ipc-ws"` | unchanged |
| `WsHostOptions` | `import type { WsHostOptions } from "@n1h/sweetview-ipc-ws"` | unchanged |
| `WsTransport` | `import type { WsTransport } from "@n1h/sweetview-ipc-ws"` | unchanged |
| `wsHost` | `import { wsHost } from "@n1h/sweetview-ipc-ws"`; `wsHost(service, options)` | unchanged |
| `wsTransport` | `import { wsTransport } from "@n1h/sweetview-ipc-ws"`; `wsTransport(url)` | unchanged |
| `wsUrl` | `import { wsUrl } from "@n1h/sweetview-ipc-ws"`; `wsUrl(path)` | unchanged |

### `@n1h/sweetview-ipc-ws/server`

| Old | Write now | Change |
|---|---|---|
| `WsData` | `import type { WsData } from "@n1h/sweetview-ipc-ws/server"` | unchanged |
| `WsHost` | `import type { WsHost } from "@n1h/sweetview-ipc-ws/server"` | unchanged |
| `WsHostOptions` | `import type { WsHostOptions } from "@n1h/sweetview-ipc-ws/server"` | unchanged |
| `wsHost` | `import { wsHost } from "@n1h/sweetview-ipc-ws/server"`; `wsHost(service, options)` | unchanged |

### `@n1h/sweetview-ipc-ws/client`

| Old | Write now | Change |
|---|---|---|
| `WsTransport` | `import type { WsTransport } from "@n1h/sweetview-ipc-ws/client"` | unchanged |
| `wsTransport` | `import { wsTransport } from "@n1h/sweetview-ipc-ws/client"`; `wsTransport(url)` | unchanged |
| `wsUrl` | `import { wsUrl } from "@n1h/sweetview-ipc-ws/client"`; `wsUrl(path)` | unchanged |

### `@n1h/sweetview-native`

| Old | Write now | Change |
|---|---|---|
| `APP_ICO_SIZES` | `import { APP_ICO_SIZES } from "@n1h/sweetview-native"` | unchanged |
| `ActivationPolicy` | `import type { ActivationPolicy } from "@n1h/sweetview-native"` | unchanged |
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview-native"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview-native"` | unchanged |
| `AppMenuOptions` | `import type { AppMenuOptions } from "@n1h/sweetview-native"` | unchanged |
| `Appearance` | `import type { Appearance } from "@n1h/sweetview-native"` | unchanged |
| `Clipboard` | `import { Clipboard } from "@n1h/sweetview-native"` | unchanged |
| `DecodedPng` | `import type { DecodedPng } from "@n1h/sweetview-native"` | unchanged |
| `DotIconOptions` | `import type { DotIconOptions } from "@n1h/sweetview-native"` | unchanged |
| `EventLoopOptions` | `import type { EventLoopOptions } from "@n1h/sweetview-native"` | unchanged |
| `HitPolygon` | `import type { HitPolygon } from "@n1h/sweetview-native"` | unchanged |
| `HitProbe` | `import type { HitProbe } from "@n1h/sweetview-native"` | unchanged |
| `HitRefiner` | `import type { HitRefiner } from "@n1h/sweetview-native"` | unchanged |
| `HitRelay` | `import { HitRelay } from "@n1h/sweetview-native"`; `new HitRelay(window, probe)` | unchanged |
| `Icon` | `import type { Icon } from "@n1h/sweetview-native"` | unchanged |
| `Menu` | `import { Menu } from "@n1h/sweetview-native"` | unchanged |
| `MenuItem` | `import type { MenuItem } from "@n1h/sweetview-native"` | unchanged |
| `MenuSource` | `import type { MenuSource } from "@n1h/sweetview-native"` | unchanged |
| `MenuTemplate` | `import type { MenuTemplate } from "@n1h/sweetview-native"` | unchanged |
| `NotificationClick` | `import type { NotificationClick } from "@n1h/sweetview-native"` | unchanged |
| `NotificationOptions` | `import type { NotificationOptions } from "@n1h/sweetview-native"` | unchanged |
| `Notifier` | `import { Notifier } from "@n1h/sweetview-native"`; `new Notifier(options)` | unchanged |
| `NotifierOptions` | `import type { NotifierOptions } from "@n1h/sweetview-native"` | unchanged |
| `Point` | `import type { Point } from "@n1h/sweetview-native"` | unchanged |
| `Rect` | `import type { Rect } from "@n1h/sweetview-native"` | unchanged |
| `RegisterUrlSchemeOptions` | `import type { RegisterUrlSchemeOptions } from "@n1h/sweetview-native"` | unchanged |
| `ResizeEdge` | `import type { ResizeEdge } from "@n1h/sweetview-native"` | unchanged |
| `Screen` | `import { Screen } from "@n1h/sweetview-native"` | unchanged |
| `ScreenInfo` | `import type { ScreenInfo } from "@n1h/sweetview-native"` | unchanged |
| `SecondInstanceEvent` | `import type { SecondInstanceEvent } from "@n1h/sweetview-native"` | unchanged |
| `SingleInstanceLock` | `import type { SingleInstanceLock } from "@n1h/sweetview-native"` | unchanged |
| `SingleInstanceOptions` | `import type { SingleInstanceOptions } from "@n1h/sweetview-native"` | unchanged |
| `TabHandle` | `import type { TabHandle } from "@n1h/sweetview-native"` | unchanged |
| `Tray` | `import { Tray } from "@n1h/sweetview-native"`; `new Tray(options)` | unchanged |
| `TrayIcon` | `import type { TrayIcon } from "@n1h/sweetview-native"` | unchanged |
| `TrayOptions` | `import type { TrayOptions } from "@n1h/sweetview-native"` | unchanged |
| `Window` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | unchanged |
| `WindowHandle` | `import type { WindowHandle } from "@n1h/sweetview-native"` | unchanged |
| `WindowOptions` | `import type { WindowOptions } from "@n1h/sweetview-native"` | unchanged |
| `closeAllFileHandles` | `import { closeAllFileHandles } from "@n1h/sweetview-native"`; `closeAllFileHandles()` | unchanged |
| `closeFileHandle` | `import { closeFileHandle } from "@n1h/sweetview-native"`; `closeFileHandle(handleId)` | unchanged |
| `closeToTrayOnLastWindow` | `import { closeToTrayOnLastWindow } from "@n1h/sweetview-native"`; `closeToTrayOnLastWindow(win, onHide)` | unchanged |
| `convexHull` | `import { convexHull } from "@n1h/sweetview-native"`; `convexHull(points)` | unchanged |
| `createHitRelay` | `import { createHitRelay } from "@n1h/sweetview-native"`; `createHitRelay(window, probe)` | unchanged |
| `createNotifier` | `import { createNotifier } from "@n1h/sweetview-native"`; `createNotifier(options)` | unchanged |
| `createTray` | `import { createTray } from "@n1h/sweetview-native"`; `createTray(options)` | unchanged |
| `createWindow` | `import { createWindow } from "@n1h/sweetview-native"`; `createWindow(options)` | unchanged |
| `decodePng` | `import { decodePng } from "@n1h/sweetview-native"`; `decodePng(bytes)` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview-native"`; `defineAppIdentity(input)` | unchanged |
| `dotIcns` | `import { dotIcns } from "@n1h/sweetview-native"`; `dotIcns(opts)` | unchanged |
| `dotIco` | `import { dotIco } from "@n1h/sweetview-native"`; `dotIco(opts)` | unchanged |
| `dotPng` | `import { dotPng } from "@n1h/sweetview-native"`; `dotPng(size, opts)` | unchanged |
| `encodeIcns` | `import { encodeIcns } from "@n1h/sweetview-native"`; `encodeIcns(images)` | unchanged |
| `encodeIco` | `import { encodeIco } from "@n1h/sweetview-native"`; `encodeIco(images)` | unchanged |
| `encodePng` | `import { encodePng } from "@n1h/sweetview-native"`; `encodePng(size, rgba)` | unchanged |
| `extractUrlFromArgs` | `import { extractUrlFromArgs } from "@n1h/sweetview-native"`; `extractUrlFromArgs(args, schemes)` | unchanged |
| `flattenRegions` | `import { flattenRegions } from "@n1h/sweetview-native"`; `flattenRegions(polygons)` | unchanged |
| `hitRegions` | `import { hitRegions } from "@n1h/sweetview-native"`; `hitRegions(packed, x, y)` | unchanged |
| `icnsFromPng` | `import { icnsFromPng } from "@n1h/sweetview-native"`; `icnsFromPng(png, sizes)` | unchanged |
| `icnsFromRgba` | `import { icnsFromRgba } from "@n1h/sweetview-native"`; `icnsFromRgba(size, rgba, sizes)` | unchanged |
| `icoFromPng` | `import { icoFromPng } from "@n1h/sweetview-native"`; `icoFromPng(png, sizes)` | unchanged |
| `icoFromRgba` | `import { icoFromRgba } from "@n1h/sweetview-native"`; `icoFromRgba(size, rgba, sizes)` | unchanged |
| `onOpenUrl` | `import { onOpenUrl } from "@n1h/sweetview-native"`; `onOpenUrl(handler)` | unchanged |
| `openFileHandle` | `import { openFileHandle } from "@n1h/sweetview-native"`; `openFileHandle(path)` | unchanged |
| `packRegions` | `import { packRegions } from "@n1h/sweetview-native"`; `packRegions(polygons)` | unchanged |
| `pickFolder` | `import { pickFolder } from "@n1h/sweetview-native"`; `pickFolder(owner, title)` | unchanged |
| `pumpEvents` | `import { pumpEvents } from "@n1h/sweetview-native"`; `pumpEvents()` | On Windows, unchanged for a loop of the application's own, and called from inside a running loop (a handler under `app.run()` or `runEventLoop`) it does nothing, so a long handler no longer keeps its windows painting by pumping: run the work off the UI thread; on macOS, until the macOS goal, it pumps as it did, inside a running loop too |
| `quitEventLoop` | `import { quitEventLoop } from "@n1h/sweetview-native"`; `quitEventLoop()` | unchanged |
| `readFileBytes` | `import { readFileBytes } from "@n1h/sweetview-native"`; `readFileBytes(path, options)` | unchanged |
| `readFileChunk` | `import { readFileChunk } from "@n1h/sweetview-native"`; `readFileChunk(handleId, offset, length)` | unchanged |
| `readTextFile` | `import { readTextFile } from "@n1h/sweetview-native"`; `readTextFile(path, options)` | unchanged |
| `registerUrlScheme` | `import { registerUrlScheme } from "@n1h/sweetview-native"`; `registerUrlScheme(scheme, options)` | unchanged |
| `renderDot` | `import { renderDot } from "@n1h/sweetview-native"`; `renderDot(size, opts)` | unchanged |
| `resolveMenu` | `import { resolveMenu } from "@n1h/sweetview-native"`; `resolveMenu(…)` | unchanged |
| `runEventLoop` | `import { runEventLoop } from "@n1h/sweetview-native"`; `runEventLoop(options)` | unchanged |
| `setActivationPolicy` | `import { setActivationPolicy } from "@n1h/sweetview-native"`; `setActivationPolicy(policy)` | does nothing on Windows, which has no process-wide policy: taskbar and Alt+Tab presence is per window (`WindowOptions#hideFromTaskbar`); on macOS it sets the policy as before |
| `setAppIcon` | `import { setAppIcon } from "@n1h/sweetview-native"`; `setAppIcon(icon)` | does nothing on Windows, which has no run-time application icon: a window's icon is its `icon` option or `Window#setIcon(icon)`, and the executable's is set when it is built; on macOS it sets the Dock icon as before |
| `setAppMenu` | `import { setAppMenu } from "@n1h/sweetview-native"`; `setAppMenu(options)` | does nothing on Windows, which has no application menu bar: the tray menu (`TrayOptions#menu`) is the application's menu; on macOS it sets the application menu as before |
| `signalReady` | `import { signalReady } from "@n1h/sweetview-native"`; `signalReady()` | unchanged |
| `singleInstance` | `import { singleInstance } from "@n1h/sweetview-native"`; `singleInstance(options)` | unchanged |
| `trimTransparent` | `import { trimTransparent } from "@n1h/sweetview-native"`; `trimTransparent(image, margin, threshold)` | unchanged |
| `unpackRegions` | `import { unpackRegions } from "@n1h/sweetview-native"`; `unpackRegions(flat)` | unchanged |
| `unregisterUrlScheme` | `import { unregisterUrlScheme } from "@n1h/sweetview-native"`; `unregisterUrlScheme(scheme)` | unchanged |

### `@n1h/sweetview-native/hit-regions`

| Old | Write now | Change |
|---|---|---|
| `HitPolygon` | `import type { HitPolygon } from "@n1h/sweetview-native/hit-regions"` | unchanged |
| `HitProbe` | `import type { HitProbe } from "@n1h/sweetview-native/hit-regions"` | unchanged |
| `HitRelay` | `import { HitRelay } from "@n1h/sweetview-native/hit-regions"`; `new HitRelay(window, probe)` | unchanged |
| `convexHull` | `import { convexHull } from "@n1h/sweetview-native/hit-regions"`; `convexHull(points)` | unchanged |
| `createHitRelay` | `import { createHitRelay } from "@n1h/sweetview-native/hit-regions"`; `createHitRelay(window, probe)` | unchanged |
| `flattenRegions` | `import { flattenRegions } from "@n1h/sweetview-native/hit-regions"`; `flattenRegions(polygons)` | unchanged |
| `hitRegions` | `import { hitRegions } from "@n1h/sweetview-native/hit-regions"`; `hitRegions(packed, x, y)` | unchanged |
| `packRegions` | `import { packRegions } from "@n1h/sweetview-native/hit-regions"`; `packRegions(polygons)` | unchanged |
| `unpackRegions` | `import { unpackRegions } from "@n1h/sweetview-native/hit-regions"`; `unpackRegions(flat)` | unchanged |

### `@n1h/sweetview-native/internal`

| Old | Write now | Change |
|---|---|---|
| `discardQuit` | `import type { App } from "@n1h/sweetview"`; `App#dispose` | `App#dispose()`, and `WebView#dispose()`, take back the quit a destroyed webview asks the OS loop for, for a webview made through `createApp` or `WebView`; for a raw `RawWebview#destroy()` under `runEventLoop` there is no public call in 1.0 |
| `emitActivationUrl` | no public call in 1.0 | delivering an activation URL from the application's own code: no public call in 1.0; `onOpenUrl(handler)` receives the URLs the OS delivers |
| `emitWindowFileDrop` | no public call in 1.0 | raising a window's file-drop event from the application's own code: no public call in 1.0; `Window#onFileDrop(handler)` observes the drops the OS delivers |
| `emitWindowNewTab` | no public call in 1.0 | raising a window's new-tab event from the application's own code: no public call in 1.0; `Window#onNewTab(handler)` observes the requests the tab strip makes |
| `emitWindowTabClose` | no public call in 1.0 | raising a window's tab-close event from the application's own code: no public call in 1.0; `Window#onTabClose(handler)` observes the tabs the strip closes |
| `emitWindowTabSelect` | no public call in 1.0 | raising a window's tab-select event from the application's own code: no public call in 1.0; `Window#onTabSelect(handler)` observes the tabs the strip selects |
| `forwardWindowTabEvents` | no public call in 1.0 | forwarding one window's tab events to another window's listeners: no public call in 1.0; `Window#onNewTab(handler)`, `Window#onTabSelect(handler)` and `Window#onTabClose(handler)` observe each window's own |
| `getWindowBackend` | no public call in 1.0 | a window's platform backend object: no public call in 1.0; the `Window` methods are what an application calls |
| `getWindowMeta` | no public call in 1.0 | the options a `Window` was made with, as Sweetview keeps them: no public call in 1.0; `Window#bounds()` reads a window's current frame, not the options it was made with |
| `holdWindowNativeDispose` | no public call in 1.0 | keeping a window's native window after `Window#dispose()` until a hold is released: no public call in 1.0; `Window#dispose()` releases it at once, except while a webview is being made in the window (`WebView.attach`, while WebView2 creates it) or a `WebView#run()` of the window is in progress: the release then waits until that has finished. Disposing a `Window` made by `Window.fromHandle` never destroys the application's own window |
| `isWindowDisposed` | no public call in 1.0 | whether `Window#dispose()` has run: no public call in 1.0 |
| `onWindowDispose` | no public call in 1.0 | a function run just before a window is disposed: no public call in 1.0; `Window#onClose(handler)` observes a close request |
| `onWindowFileDropListenersChange` | no public call in 1.0 | notice that a window's file-drop listeners changed: no public call in 1.0; `Window#onFileDrop(handler)` returns the function that removes its own listener |
| `preserveWindowGeometry` | no public call in 1.0 | keeping a window's styles and outer bounds while a webview is made in it: no public call in 1.0; `WebView.attach(window, options)` does it for its own webview |
| `scheduleNativeTimeout` | no public call in 1.0 | a timer that fires inside the native loop, a modal loop or the blocking `App#run()` included: no public call in 1.0; under `runEventLoop(options)`, Bun's own timers run between the loop's pumps |
| `windowFileDropCount` | no public call in 1.0 | how many file-drop listeners a window has: no public call in 1.0 |

### `@n1h/sweetview-native/win32/api`

The package does not export this subpath now, and `src/win32/api.ts` is not
in it, so an import of either by file path follows these rows too.

| Old | Write now | Change |
|---|---|---|
| `CF_UNICODETEXT` | `import { Clipboard } from "@n1h/sweetview-native"`; `Clipboard.readText()` | and `Clipboard.writeText(text)`, on the UI thread |
| `COINIT_APARTMENTTHREADED` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | the binding initialises COM on the UI thread when it loads |
| `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2` | `import { Window } from "@n1h/sweetview-native"`; `Window#scale()` | the process is per-monitor DPI aware once the binding loads |
| `DWM_BB_BLURREGION` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `transparent: true` |
| `DWM_BB_ENABLE` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `transparent: true` |
| `ERROR_ALREADY_EXISTS` | `import { singleInstance } from "@n1h/sweetview-native"`; `singleInstance(options)` | the lock's `isPrimary` says which instance this is |
| `ERROR_FILE_NOT_FOUND` | `import { unregisterUrlScheme } from "@n1h/sweetview-native"`; `unregisterUrlScheme(scheme)` | unregistering a scheme that is not registered does nothing |
| `GMEM_MOVEABLE` | `import { Clipboard } from "@n1h/sweetview-native"`; `Clipboard.writeText(text)` | on the UI thread |
| `GWL_EXSTYLE` | `import { Window } from "@n1h/sweetview-native"`; `Window#setClickThrough(on)` | extended styles are window options and methods |
| `GWL_STYLE` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)` | the wrapper reads the frame from the window's style |
| `GW_CHILD` | `import { WebView } from "@n1h/sweetview"`; `WebView.attach(window, options)` | Sweetview places and sizes the webview inside the window itself |
| `HKEY_CURRENT_USER` | `import { registerUrlScheme } from "@n1h/sweetview-native"`; `registerUrlScheme(scheme, options)` | the registry writes are internal |
| `HTCAPTION` | `import { Window } from "@n1h/sweetview-native"`; `Window#startDrag()` | the OS move loop from a page's pointer-down |
| `HWND_MESSAGE` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | a hidden `new Window()` is the owner a menu or dialog needs (`Menu.popup`, `pickFolder`), and `dispose()` is `destroy()`; the other uses each have a public call: a second instance's arguments (`WM_COPYDATA`) arrive at `singleInstance`'s `onSecondInstance`, work handed to the UI thread is a `deferredUiMethods` handler, the tray's `TaskbarCreated` is Sweetview's own, and the clipboard, notifications and the tray need no window of yours. Two uses have no public call in 1.0: a global hotkey of the application's own (`RegisterHotKey`, `WM_HOTKEY`), and the system broadcasts (`WM_POWERBROADCAST`, `WM_DEVICECHANGE`, `WM_QUERYENDSESSION`) |
| `HWND_NOTOPMOST` | `import { Window } from "@n1h/sweetview-native"`; `Window#setTopmost(on)` | `setTopmost(false)` |
| `HWND_TOPMOST` | `import { Window } from "@n1h/sweetview-native"`; `Window#setTopmost(on)` | or `topmost: true` |
| `ICON_BIG` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | both icon sizes come from the `.ico` |
| `ICON_SMALL` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | both icon sizes come from the `.ico` |
| `KEY_WRITE` | `import { registerUrlScheme } from "@n1h/sweetview-native"`; `registerUrlScheme(scheme, options)` | the registry writes are internal |
| `LWA_ALPHA` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `opacity` from 0 to 1 |
| `LWA_COLORKEY` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `colorKey: "#rrggbb"` |
| `MDT_EFFECTIVE_DPI` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.of(window)` | `scale` of the `ScreenInfo`; `Window.scale()` for a window |
| `MONITORINFOF_PRIMARY` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.all()` | each `ScreenInfo` has `primary` |
| `MONITORINFO_SIZE` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.all()` | every monitor as a `ScreenInfo` |
| `MONITOR_DEFAULTTONEAREST` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.at(point)` | the monitor at a point, or the nearest one |
| `PM_REMOVE` | `import { runEventLoop } from "@n1h/sweetview-native"`; `runEventLoop(options)` | a loop of the application's own that peeked and dispatched messages is `app.run()`, or `runEventLoop()` to keep Bun's event loop on the UI thread |
| `REG_SZ` | `import { registerUrlScheme } from "@n1h/sweetview-native"`; `registerUrlScheme(scheme, options)` | the registry writes are internal |
| `RPC_E_CHANGED_MODE` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | the binding initialises COM on the UI thread when it loads |
| `SMTO_ABORTIFHUNG` | `import { singleInstance } from "@n1h/sweetview-native"`; `singleInstance(options)` | the hand-off to the first instance is internal |
| `SM_CXICON` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | Sweetview picks each size from the `.ico` |
| `SM_CXSCREEN` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.primary()` | `bounds` of the `ScreenInfo` |
| `SM_CXSMICON` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | Sweetview picks each size from the `.ico` |
| `SM_CXVIRTUALSCREEN` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.bounds()` | the rectangle around every monitor |
| `SM_CYSCREEN` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.primary()` | `bounds` of the `ScreenInfo` |
| `SM_CYVIRTUALSCREEN` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.bounds()` | the rectangle around every monitor |
| `SM_XVIRTUALSCREEN` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.bounds()` | the rectangle around every monitor |
| `SM_YVIRTUALSCREEN` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.bounds()` | the rectangle around every monitor |
| `SPI_GETWORKAREA` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.primary()` | `workArea` of the `ScreenInfo` |
| `SWP_FRAMECHANGED` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | styles are set when the window is made |
| `SWP_NOACTIVATE` | `import { Window } from "@n1h/sweetview-native"`; `Window#setBounds(rect)` | moving a window never activates it |
| `SWP_NOMOVE` | `import { Window } from "@n1h/sweetview-native"`; `Window#resize(width, height)` | resizes without moving |
| `SWP_NOSIZE` | `import { Window } from "@n1h/sweetview-native"`; `Window#moveTo(x, y)` | moves without resizing |
| `SWP_NOZORDER` | `import { Window } from "@n1h/sweetview-native"`; `Window#setBounds(rect)` | moves and resizes in one step |
| `SW_HIDE` | `import { Window } from "@n1h/sweetview-native"`; `Window#hide()` | use the method |
| `SW_MAXIMIZE` | `import { Window } from "@n1h/sweetview-native"`; `Window#toggleMaximize()` | use the method |
| `SW_MINIMIZE` | `import { Window } from "@n1h/sweetview-native"`; `Window#minimize()` | use the method |
| `SW_RESTORE` | `import { Window } from "@n1h/sweetview-native"`; `Window#show()` | `show()` restores a minimised window |
| `SW_SHOW` | `import { Window } from "@n1h/sweetview-native"`; `Window#show()` | use the method |
| `SW_SHOWNOACTIVATE` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `noActivate: true`; `show()` then never takes focus |
| `WM_APP` | `import { Tray } from "@n1h/sweetview-native"`; `new Tray(options)` | Sweetview's private messages are internal; tray and notification callbacks arrive as `Tray` and `Notifier` events |
| `WM_CLOSE` | `import { Window } from "@n1h/sweetview-native"`; `Window#onClose(handler)` | a close request reaches `onClose` listeners |
| `WM_COPYDATA` | `import { singleInstance } from "@n1h/sweetview-native"`; `singleInstance(options)` | a second instance's arguments arrive at `onSecondInstance` |
| `WM_DESTROY` | `import { Window } from "@n1h/sweetview-native"`; `Window#dispose()` | an owned window is destroyed by `dispose()` |
| `WM_DROPFILES` | `import { Window } from "@n1h/sweetview-native"`; `Window#onFileDrop(handler)` | use the event |
| `WM_GETMINMAXINFO` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `minWidth` and `minHeight` |
| `WM_LBUTTONDBLCLK` | `import { Tray } from "@n1h/sweetview-native"`; `new Tray(options)` | a tray double click is `onDoubleClick` |
| `WM_LBUTTONUP` | `import { Tray } from "@n1h/sweetview-native"`; `new Tray(options)` | a tray click is `onClick` |
| `WM_MOVE` | `import { Window } from "@n1h/sweetview-native"`; `Window#onMove(handler)` | use the event |
| `WM_NCDESTROY` | `import { Window } from "@n1h/sweetview-native"`; `Window#dispose()` | Sweetview releases its hooks in `dispose()` |
| `WM_NCLBUTTONDOWN` | `import { Window } from "@n1h/sweetview-native"`; `Window#startDrag()` | the OS move loop from a page's pointer-down |
| `WM_NULL` | `import { pumpEvents } from "@n1h/sweetview-native"`; `pumpEvents()` | a wake is internal; `pumpEvents()` dispatches what is waiting |
| `WM_QUIT` | `import { quitEventLoop } from "@n1h/sweetview-native"`; `quitEventLoop()` | ends the loop `runEventLoop` runs |
| `WM_RBUTTONUP` | `import { Tray } from "@n1h/sweetview-native"`; `new Tray(options)` | the tray's right-click menu is `menu` |
| `WM_SETICON` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | sets the title bar, taskbar and Alt+Tab icon |
| `WM_SETTINGCHANGE` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `appearance: "system"` follows the system's light or dark setting |
| `WM_SIZE` | `import { Window } from "@n1h/sweetview-native"`; `Window#onResize(handler)`; `Window#onMaximizeChange(handler)` | use the events: `onResize` for the new bounds, `onMaximizeChange` for `SIZE_MAXIMIZED` and `SIZE_RESTORED`, once per change |
| `WM_TIMER` | `import { runEventLoop } from "@n1h/sweetview-native"`; `runEventLoop(options)` | Bun's own timers run while `runEventLoop` pumps the loop |
| `WS_CLIPCHILDREN` | `import { WebView } from "@n1h/sweetview"`; `WebView.attach(window, options)` | Sweetview hosts the webview in the window itself |
| `WS_EX_APPWINDOW` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `hideFromTaskbar: false`, the default |
| `WS_EX_LAYERED` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `colorKey`, `opacity` or `transparent: true` |
| `WS_EX_NOACTIVATE` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `noActivate: true` |
| `WS_EX_TOOLWINDOW` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `hideFromTaskbar: true` |
| `WS_EX_TRANSPARENT` | `import { Window } from "@n1h/sweetview-native"`; `Window#setClickThrough(on)` | use the method |
| `WS_MAXIMIZEBOX` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `resizable: true` |
| `WS_OVERLAPPEDWINDOW` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `frame: true`, the default |
| `WS_POPUP` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `frame: false`; a frameless window no longer has `WS_POPUP` in `GWL_STYLE` |
| `WS_THICKFRAME` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `resizable: true` |
| `advapi32` | `import { dlopen } from "bun:ffi"`; `dlopen("advapi32.dll", { … })` | declare your own table; URL schemes are `registerUrlScheme` |
| `asPointer` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)` | a `WindowHandle` (number, bigint or `bun:ffi` pointer) is accepted as it is |
| `comctl32` | `import { dlopen } from "bun:ffi"`; `dlopen("comctl32.dll", { … })` | declare your own table for your own calls |
| `dwmapi` | `import { dlopen } from "bun:ffi"`; `dlopen("dwmapi.dll", { … })` | declare your own table; transparency is `new Window({ transparent: true })` |
| `gdi32` | `import { dlopen } from "bun:ffi"`; `dlopen("gdi32.dll", { … })` | declare your own table for your own calls |
| `hInstance` | `import { dlopen } from "bun:ffi"`; `dlopen("kernel32.dll", { … })` | call `GetModuleHandleW` from your own table |
| `kernel32` | `import { dlopen } from "bun:ffi"`; `dlopen("kernel32.dll", { … })` | declare your own table for your own calls |
| `lastError` | `import { dlopen } from "bun:ffi"`; `dlopen("kernel32.dll", { … })` | Sweetview's calls throw an `Error` that carries the OS error; for your own calls use your own table |
| `ole32` | `import { dlopen } from "bun:ffi"`; `dlopen("ole32.dll", { … })` | declare your own table; the binding initialises COM on the UI thread itself |
| `shcore` | `import { dlopen } from "bun:ffi"`; `dlopen("shcore.dll", { … })` | declare your own table; DPI and scale come from `Screen` and `Window.scale()` |
| `shell32` | `import { dlopen } from "bun:ffi"`; `dlopen("shell32.dll", { … })` | declare your own table; file drops are `Window.onFileDrop` |
| `toPointer` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)` | a `WindowHandle` (number, bigint or `bun:ffi` pointer) is accepted as it is |
| `user32` | `import { dlopen } from "bun:ffi"`; `dlopen("user32.dll", { … })` | declare your own table for your own calls; Sweetview's window, screen, menu and clipboard calls are `Window`, `Screen`, `Menu`, `Clipboard` (`IsIconic` is `Window#isMinimized()`, `IsZoomed` is `Window#isMaximized()`, a menu with `TPM_BOTTOMALIGN` is `Menu.popup(owner, menu, at, { above: true })`) |
| `wstr` | `import { Window } from "@n1h/sweetview-native"`; `Window#setTitle(title)` | public calls take JavaScript strings; for your own calls encode with `Buffer.from(text + "\0", "utf16le")` |

### `@n1h/sweetview-native/win32/shortcuts`

| Old | Write now | Change |
|---|---|---|
| `Key` | no public call in 1.0 | the key a tab shortcut is read from: no public call in 1.0 reads a key as a tab shortcut; the built-in tab strip of `createApp({ tabs: true })` and `WebView.openTab(window, options)` handles its shortcuts itself |
| `LAST_TAB` | no public call in 1.0 | the index Ctrl+9 selects: no public call in 1.0 reads a key as a tab shortcut; the built-in tab strip of `createApp({ tabs: true })` and `WebView.openTab(window, options)` handles its shortcuts itself |
| `Shortcut` | no public call in 1.0 | the tab command a key stands for: no public call in 1.0 reads a key as a tab shortcut; the built-in tab strip of `createApp({ tabs: true })` and `WebView.openTab(window, options)` handles its shortcuts itself |
| `shortcutFor` | no public call in 1.0 | the tab command a key stands for: no public call in 1.0 reads a key as a tab shortcut; the built-in tab strip of `createApp({ tabs: true })` and `WebView.openTab(window, options)` handles its shortcuts itself |

### `@n1h/sweetview-native/win32/strip-shared`

| Old | Write now | Change |
|---|---|---|
| `CAPTION_WIDTH` | no public call in 1.0 | the width the strip leaves for the caption buttons: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `DRAG_ROOM` | no public call in 1.0 | the width the strip leaves to drag the window by: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `NEW_TAB_WIDTH` | no public call in 1.0 | the width of the strip's + button: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `STRIP_HEIGHT` | no public call in 1.0 | the strip's height: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `StripEvents` | no public call in 1.0 | the messages the strip's page sends: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `StripMethods` | no public call in 1.0 | the calls the strip's page makes: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `StripPoint` | no public call in 1.0 | a point in the strip: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `StripState` | no public call in 1.0 | the state the strip's page draws: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `StripTab` | no public call in 1.0 | a tab as the strip's page draws it: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `TABS_LEFT` | no public call in 1.0 | the strip's left margin: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `TAB_MAX_WIDTH` | no public call in 1.0 | the widest a tab gets: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `TAB_MIN_WIDTH` | no public call in 1.0 | the narrowest a tab gets: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `dropIndex` | no public call in 1.0 | where a tab dropped on the strip goes: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `scrollToShow` | no public call in 1.0 | the strip's scroll to show a tab: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `tabWidth` | no public call in 1.0 | a tab's width: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |
| `tabsViewport` | no public call in 1.0 | the width the strip's tabs have: no public call in 1.0 reads or sets the built-in tab strip's layout; the tab API (`WebView.openTab(window, options)` and the `Tab` it returns, which selects and closes its tab) operates the built-in strip, which lays itself out |

### `@n1h/sweetview-native/win32/tab-window`

| Old | Write now | Change |
|---|---|---|
| `FrameCallbacks` | no public call in 1.0 | a tabbed window's frame callbacks (`onActivate`, `onResized`, `onMoved`): no public call in 1.0 reaches a tabbed window's frame; `Window#onResize(handler)`, `Window#onMove(handler)` and `Window#onClose(handler)` observe a tabbed window's events, and `WebView.openTab(window, options)` places tabs in its page area |
| `FrameWindow` | no public call in 1.0 | the tab side of a tabbed window, its strip and page rectangles: no public call in 1.0 reaches a tabbed window's frame; `Window#onResize(handler)`, `Window#onMove(handler)` and `Window#onClose(handler)` observe a tabbed window's events, and `WebView.openTab(window, options)` places tabs in its page area |
| `FrameWindowOptions` | `import type { WindowOptions } from "@n1h/sweetview-native"`; `WindowOptions#tabs` | the frame is a binding `Window` now: `new Window({ tabs: true, … })` takes every window option |
| `createFrameWindow` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | the frame is a binding `Window` now: `new Window({ tabs: true, … })`, and tabs open in it with `WebView.openTab(window, options)`; no public call in 1.0 reaches the frame itself, its strip and page rectangles or its frame callbacks |
| `cursorPosition` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.cursor()` | the public cursor position |
| `getTabFrame` | no public call in 1.0 | the tab frame of a tabbed window's handle: no public call in 1.0 reaches a tabbed window's frame; `Window#onResize(handler)`, `Window#onMove(handler)` and `Window#onClose(handler)` observe a tabbed window's events, and `WebView.openTab(window, options)` places tabs in its page area |
| `leftButtonDown` | `import { installMouseHook } from "@n1h/sweetview-native"`; `installMouseHook(handler)` | button state from `LeftDown` and `LeftUp` events |
| `setDarkWindows` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | `appearance: "system"` follows the system's setting |
| `showTabPopupMenu` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu)` | the same menu, at the cursor, owned by `owner`: a tabbed `Window`, or any window of the thread; `showTabPopupMenu(owner, template)` was this call |
| `windowExists` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)` | throws `sweetview: not a window: 0x…` for a handle that names no window |
| `windowMenu` | `import { Window } from "@n1h/sweetview-native"`; `Window#showSystemMenu()` | the system menu of a `Window` (a page-drawn title bar's right click; `window.systemMenu` of the window chrome), its choice carried out. For any other window of the thread, wrap it once, `const win = Window.fromHandle(hwnd)`, and call `win.showSystemMenu()` on that object each time: the wrapper is kept until `win.dispose()` or the end of the application, so wrapping again per call keeps one more each time. Unlike `windowMenu(hwnd)`, which did nothing there, `Window.fromHandle` throws for a null handle and for a value that names no window, and a window Sweetview did not make gets a subclass only while a listener is attached to a wrapper of it, as before |

#### `FrameWindow` and `FrameCallbacks` members that changed

The frame is a binding `Window`, and the strip and each tab are child
webviews of it that the tabs library makes, places, shows and moves. The
pane windows that held them have no counterpart, and no public call in 1.0
places a webview of the application's own in the frame or reads the frame's
strip and page rectangles; the tab API operates the built-in strip.

| Old | Write now | Change |
|---|---|---|
| `stripPane` | no public call in 1.0 | the strip's rectangle in the frame: no public call in 1.0 reaches a tabbed window's frame; `Window#onResize(handler)`, `Window#onMove(handler)` and `Window#onClose(handler)` observe a tabbed window's events, and `WebView.openTab(window, options)` places tabs in its page area |
| `createPane(…)` | no public call in 1.0 | a webview of the application's own made at a rectangle of a window's client area |
| `adoptPane(…)` | no public call in 1.0 | a webview of the application's own moved into another window without reloading it |
| `placePane(…)` | no public call in 1.0 | a webview of the application's own placed at a rectangle of its window |
| `showPane(…)` | no public call in 1.0 | a webview of the application's own shown |
| `hidePane(…)` | no public call in 1.0 | a webview of the application's own hidden |
| `destroyPane(…)` | no public call in 1.0 | a webview of the application's own destroyed apart from its window |
| `layout()` | no public call in 1.0 | placing the strip and the shown tab: no public call in 1.0 reaches a tabbed window's frame; `Window#onResize(handler)`, `Window#onMove(handler)` and `Window#onClose(handler)` observe a tabbed window's events, and `WebView.openTab(window, options)` places tabs in its page area |
| `destroy()` | `import { Window } from "@n1h/sweetview-native"`; `Window#dispose()` | dispose the `Window` the frame belongs to |
| `stripRect()` | no public call in 1.0 | the strip's rectangle on the screen: no public call in 1.0 reaches a tabbed window's frame; `Window#onResize(handler)`, `Window#onMove(handler)` and `Window#onClose(handler)` observe a tabbed window's events, and `WebView.openTab(window, options)` places tabs in its page area |
| `onCloseRequest` | `import { Window } from "@n1h/sweetview-native"`; `Window#onClose(handler)` | a close request on the frame, its close button or `FrameWindow#requestClose()`, reaches the `Window`'s `onClose` listeners; with none, the window is disposed |

#### `Tab` members that changed (tabs on Windows)

| Old | Write now | Change |
|---|---|---|
| `webview.window` | `import type { Tab } from "@n1h/sweetview"`; `Tab#window` | `tab.webview.window` was a wrapper of the tab's own pane window; no pane exists now, so it is `tab.window`, the logical window the tab is in, which changes on tear-off and merge |

### `@n1h/sweetview-native/win32/window`

| Old | Write now | Change |
|---|---|---|
| `_debugTrackedCount` | no public call in 1.0 | what Sweetview keeps for a window, a diagnostic of Sweetview's own tests: no public call in 1.0 |
| `asHwnd` | `import { Window } from "@n1h/sweetview-native"`; `Window#handle` | a window's handle is `Window#handle` (the `HWND` on Windows, the `NSWindow` pointer on macOS); converting a raw handle to the native layer's form, as this did (throwing for NULL), has no public call in 1.0 |
| `colorRef` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | pass `colorKey: "#rrggbb"`; Sweetview converts the colour itself |
| `createWindow` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | internal backend; the public window is `new Window(options)` |
| `fromHandle` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)` | internal backend; the public wrapper is `Window.fromHandle` |
| `systemIsDark` | no public call in 1.0 | whether Windows apps are set to dark: no public call in 1.0; a window made with `appearance: "system"` follows the setting |

### `@n1h/sweetview-native/win32/menu`

| Old | Write now | Change |
|---|---|---|
| `MII_HBMPITEM` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at)` | an item's picture is the `icon` field of its menu item |
| `MII_MASK` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at)` | an item's picture is the `icon` field of its menu item |
| `MII_SIZE` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at)` | an item's picture is the `icon` field of its menu item |
| `bitmapItemInfo` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at)` | an item's picture is the `icon` field of its menu item |
| `buildMenu` | no public call in 1.0 | an `HMENU` of Sweetview's menu items for the application's own `TrackPopupMenu`: no public call in 1.0; `Menu.popup(owner, menu, at)` builds, shows and tracks its own menu and runs the chosen item's `click` |
| `destroyMenu` | no public call in 1.0 | freeing an `HMENU` that `buildMenu` made: no public call in 1.0; `Menu.popup(owner, menu, at)` frees its own menu |
| `escapeLabel` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at)` | nothing to call: the native layer doubles `&` in a label itself |
| `popupMenu` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at)` | the same call: the menu's top-left corner at `at`, or at the cursor without it, so it opens downward; `owner` is a `Window` or its handle |
| `popupMenuAtCursor` | `import { Menu } from "@n1h/sweetview-native"`; `Menu.popup(owner, menu, at, { above: true })` | `{ above: true }` puts the menu's bottom-left corner at the cursor (`at` omitted) or at `at`, so it opens upward, as the tray's menu does; `popupMenuAtCursor` stays an internal call of the tray |

### `@n1h/sweetview-native/win32/message-window`

The package does not export this subpath now, and
`src/win32/message-window.ts` is not in it, so an import of either by file
path follows these rows too.

| Old | Write now | Change |
|---|---|---|
| `MessageHandler` | `type MessageHandler = (message: number, wParam: bigint, lParam: bigint) => void` | declare the type in your own code |
| `MessageWindow` | `type MessageWindow = { readonly hwnd: bigint; readonly destroy: () => void }` | declare the type in your own code |
| `createMessageWindow` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)`; `Window#dispose()` | a hidden `new Window()` is the owner a menu or dialog needs (`Menu.popup`, `pickFolder`), and `dispose()` is `destroy()`; the other uses each have a public call: a second instance's arguments (`WM_COPYDATA`) arrive at `singleInstance`'s `onSecondInstance`, work handed to the UI thread is a `deferredUiMethods` handler, the tray's `TaskbarCreated` is Sweetview's own, and the clipboard, notifications and the tray need no window of yours. Two uses have no public call in 1.0: a global hotkey of the application's own (`RegisterHotKey`, `WM_HOTKEY`), and the system broadcasts (`WM_POWERBROADCAST`, `WM_DEVICECHANGE`, `WM_QUERYENDSESSION`) |
| `createMessageWindowRaw` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)`; `Window#dispose()` | Sweetview's own message windows are internal; a hidden `new Window()` is the owner a menu or dialog needs (`Menu.popup`, `pickFolder`), and `dispose()` is `destroy()`; the other uses each have a public call: a second instance's arguments (`WM_COPYDATA`) arrive at `singleInstance`'s `onSecondInstance`, work handed to the UI thread is a `deferredUiMethods` handler, the tray's `TaskbarCreated` is Sweetview's own, and the clipboard, notifications and the tray need no window of yours. Two uses have no public call in 1.0: a global hotkey of the application's own (`RegisterHotKey`, `WM_HOTKEY`), and the system broadcasts (`WM_POWERBROADCAST`, `WM_DEVICECHANGE`, `WM_QUERYENDSESSION`) |

### `@n1h/sweetview-native/darwin/objc`

| Old | Write now | Change |
|---|---|---|
| `ID` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `Id` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `NIL` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `TargetMethod` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `alloc` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `allocRaw` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `asId` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `class_addMethod` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `cls` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `cstr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `dataSymbolAddress` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `defineYesClass` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `invokeBlock` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `jsString` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `makeBlock` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `makeTarget` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `nsString` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `objc_allocateClassPair` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `objc_getClass` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `objc_registerClassPair` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `release` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `retain` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `retainCallback` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sel` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `send` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendBytesLen` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendCStr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendF64` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendF64PtrSelPtrBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendF64Void` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendInt` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendIntArg` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendIntRetBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPoint` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrArg` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrIntVoid` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrPointPtrRetBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrPtrPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrPtrPtrVoid` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrPtrRetBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrSelPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrSelPtrPtrVoid` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrSelPtrVoid` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendPtrSelU32U32Void` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendRectBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendRectUIntUIntBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendRetBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendRetF64` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendSelPtrF64` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendSize` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendSuperPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendU32RetPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendUInt` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendUIntArg` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendUIntPtrPtrBool` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendUIntPtrVoid` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sendUIntRetPtr` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |
| `sharedApp` | no public call in 1.0 | Sweetview's own call into the Objective-C runtime on macOS (`objc_msgSend` and its kin): no public call in 1.0; what Sweetview does with AppKit is the public `Window`, `Screen`, `Menu` and `Tray` |

### `@n1h/sweetview-native/darwin/screen`

| Old | Write now | Change |
|---|---|---|
| `CocoaRect` | no public call in 1.0 | a rectangle in AppKit's coordinates on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |
| `all` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.all()` | the public call, the same on macOS and Windows |
| `at` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.at(point)` | the public call, the same on macOS and Windows |
| `bounds` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.bounds()` | the public call, the same on macOS and Windows |
| `cursor` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.cursor()` | the public call, the same on macOS and Windows |
| `cursorPoint` | no public call in 1.0 | the cursor in AppKit's coordinates on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |
| `fromCocoa` | no public call in 1.0 | converting an AppKit rectangle on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |
| `of` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.of(window)` | the public call, the same on macOS and Windows |
| `primary` | `import { Screen } from "@n1h/sweetview-native"`; `Screen.primary()` | the public call, the same on macOS and Windows |
| `primaryHeight` | no public call in 1.0 | the primary screen's height, for that conversion on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |
| `primaryScreen` | no public call in 1.0 | the primary `NSScreen` on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |
| `rectOf` | no public call in 1.0 | a rectangle read from an AppKit object on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |
| `toCocoa` | no public call in 1.0 | converting to an AppKit rectangle on macOS: no public call in 1.0; `Screen.primary()`, `Screen.at(point)` and `Screen.cursor()` answer in Sweetview's own coordinates |

### `@n1h/sweetview-native/darwin/tabs`

| Old | Write now | Change |
|---|---|---|
| `WindowTabs` | no public call in 1.0 | a window's tab group, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `WindowTabsOptions` | no public call in 1.0 | the options of a window's tab group, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `createWindowTabs` | no public call in 1.0 | making a window's tab group, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `installTabMenus` | no public call in 1.0 | the tab items of the application menu, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `pooled` | no public call in 1.0 | a pool of tab windows, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |

### `@n1h/sweetview-native/darwin/window`

| Old | Write now | Change |
|---|---|---|
| `DarwinTabGroupController` | no public call in 1.0 | the hold the tabs library keeps on a window's tab group, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `asNSWindow` | `import { Window } from "@n1h/sweetview-native"`; `Window#handle` | a window's handle is `Window#handle` (the `HWND` on Windows, the `NSWindow` pointer on macOS); converting a raw handle to the native layer's form, as this did (throwing for NULL), has no public call in 1.0 |
| `bindDarwinTabGroup` | no public call in 1.0 | binding a window to its tab group, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `createWindow` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | the public window, the same on macOS and Windows |
| `darwinTabWindowClass` | no public call in 1.0 | the window class of a tab, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `fromHandle` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)` | the public wrapper of a window by its handle, the same on macOS and Windows |
| `getDarwinTabActiveHandle` | no public call in 1.0 | the handle of a group's selected tab, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `setDarwinTabCloseRequest` | no public call in 1.0 | a tab's close request, as the tabs library drives AppKit's window tabbing on macOS: no public call in 1.0; `WebView.openTab(window, options)` opens a tab in a `tabs: true` window |
| `startDarwinWindowDrag` | `import { Window } from "@n1h/sweetview-native"`; `Window#startDrag()` | a page-drawn title bar's drag, the same on macOS and Windows |
| `startDarwinWindowResize` | `import { Window } from "@n1h/sweetview-native"`; `Window#startResize(edge)` | a page-drawn edge's resize, the same on macOS and Windows |
| `stopDarwinWindowResize` | no public call in 1.0 | ending a resize gesture on macOS: no public call in 1.0; the gesture `Window#startResize(edge)` starts ends with the mouse button |
| `subscribeDarwinFileDrop` | `import { Window } from "@n1h/sweetview-native"`; `Window#onFileDrop(handler)` | files dropped on a window, the same on macOS and Windows |

### `@n1h/sweetview-settings`

| Old | Write now | Change |
|---|---|---|
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview-settings"` | unchanged |
| `AppIdentityIcon` | `import type { AppIdentityIcon } from "@n1h/sweetview-settings"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview-settings"` | unchanged |
| `SettingsStore` | `import { SettingsStore } from "@n1h/sweetview-settings"`; `new SettingsStore(options)` | unchanged |
| `SettingsStoreOptions` | `import type { SettingsStoreOptions } from "@n1h/sweetview-settings"` | unchanged |
| `appDataDir` | `import { appDataDir } from "@n1h/sweetview-settings"`; `appDataDir(app)` | unchanged |
| `createSettingsStore` | `import { createSettingsStore } from "@n1h/sweetview-settings"`; `createSettingsStore(options)` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview-settings"`; `defineAppIdentity(input)` | unchanged |
| `validateUrlScheme` | `import { validateUrlScheme } from "@n1h/sweetview-settings"`; `validateUrlScheme(scheme)` | unchanged |

### `@n1h/sweetview-settings/settings-store`

| Old | Write now | Change |
|---|---|---|
| `SettingsStore` | `import { SettingsStore } from "@n1h/sweetview-settings/settings-store"`; `new SettingsStore(options)` | unchanged |
| `SettingsStoreOptions` | `import type { SettingsStoreOptions } from "@n1h/sweetview-settings/settings-store"` | unchanged |
| `appDataDir` | `import { appDataDir } from "@n1h/sweetview-settings/settings-store"`; `appDataDir(app)` | unchanged |
| `createSettingsStore` | `import { createSettingsStore } from "@n1h/sweetview-settings/settings-store"`; `createSettingsStore(options)` | unchanged |

### `@n1h/sweetview-settings/app-identity`

| Old | Write now | Change |
|---|---|---|
| `AppIdentity` | `import type { AppIdentity } from "@n1h/sweetview-settings/app-identity"` | unchanged |
| `AppIdentityIcon` | `import type { AppIdentityIcon } from "@n1h/sweetview-settings/app-identity"` | unchanged |
| `AppIdentityInput` | `import type { AppIdentityInput } from "@n1h/sweetview-settings/app-identity"` | unchanged |
| `defineAppIdentity` | `import { defineAppIdentity } from "@n1h/sweetview-settings/app-identity"`; `defineAppIdentity(input)` | unchanged |
| `validateUrlScheme` | `import { validateUrlScheme } from "@n1h/sweetview-settings/app-identity"`; `validateUrlScheme(scheme)` | unchanged |

Entry points with no exports, unchanged: `@n1h/sweetview/file-imports`, `@n1h/sweetview-build/make-app`, `@n1h/sweetview-build/refresh-icons`.

### Internal modules imported by file path

#### `packages/sweetview/src/webview-lib.ts`

The `dlopen` helpers opened the webview library. On Windows there is no library to open: use the `RawWebview` methods (`app.webview.raw`, or `new RawWebview(...)`). On macOS, until the macOS goal, Sweetview opens the library itself; those helpers are its own, with no public call in 1.0.

| Old | Write now | Change |
|---|---|---|
| `webviewLibPath` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | no library path on Windows; `SWEETVIEW_NATIVE_PATH` names a binding you built yourself |
| `openWebviewCore` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | the class has every call the symbol table had |
| `WebviewCoreSymbols` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | the class has every call the symbol table had |
| `backgroundColorCall` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setBackgroundColor(r, g, b, a)` | a method |
| `SetBackgroundColor` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setBackgroundColor(r, g, b, a)` | a method |
| `setAssetCall` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setAsset(path, mime, data)` | a method |
| `SetAsset` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setAsset(path, mime, data)` | a method |
| `requestHandlerCalls` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setRequestHandler(handler)` | a method; answer later with `completeRequest` |
| `streamingResponseCalls` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#beginResponse(id, head)` | with `writeResponseChunk` and `endResponse` |
| `fileDropHandlerCall` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setFileDropHandler(handler)` | a method |
| `allowExternalDropCall` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#setAllowExternalDrop(allow)` | a method |
| `ASSET_ORIGIN` | `import { ASSET_ORIGIN } from "@n1h/sweetview"` | public: `http://webview.localhost` on Windows, `webview://localhost` on macOS |
| `FRAMES_ORIGIN` | `import { FRAMES_ORIGIN } from "@n1h/sweetview"` | public: `http://frames.webview.localhost` on Windows, `webview-frames://localhost` on macOS |

#### `packages/sweetview/src/messages.ts`

What crosses `postMessage` between the UI thread and the worker. `hostService` and `hostRequestHandler` read it; an application does not build it.

| Old | Write now | Change |
|---|---|---|
| `InitMessage` | `import { hostService } from "@n1h/sweetview/worker"`; `hostService(service, options)` | internal; it carries `wake` now, instead of `webviewHandle`, `drainCallbackPtr`, `drainToken` and `libPath` |
| `WorkerMessage` | `import { hostService } from "@n1h/sweetview/worker"`; `hostService(service, options)` | internal |
| `WEBVIEW_SESSION` | `import type { Session } from "@n1h/sweetview/ipc"` | a handler's `ctx.session` is `{ id: "webview", kind: "webview" }` |
| `NativeRequest` | `import type { NativeRequest } from "@n1h/sweetview"` | public |
| `NativeResponse` | `import type { NativeResponse } from "@n1h/sweetview"` | public |
| `WorkerCrashFrame` | `import { writeWorkerCrash } from "@n1h/sweetview/worker"`; `writeWorkerCrash(ring, message, wake, encoder)` | internal; the public writer |
| `HttpRequestMessage` | `import { hostRequestHandler } from "@n1h/sweetview/worker"`; `hostRequestHandler(handler)` | internal; the worker answers requests with `hostRequestHandler` |

#### `packages/sweetview-native/src/win32/winrt-toast.ts`

Windows toasts are made by the binding; `Notifier` is the public form.

| Old | Write now | Change |
|---|---|---|
| `WinRtToastNotifier` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the public notifier |
| `toastXml` | `import { Notifier } from "@n1h/sweetview/native"`; `Notifier#notify(notification)` | the toast is built from `NotificationOptions` |
| `WM_TOAST_EVENT` | `import { createNotifier } from "@n1h/sweetview/native"`; `createNotifier(options)` | a click arrives at `onClick` |
| `ToastEvent` | `import { createNotifier } from "@n1h/sweetview/native"`; `createNotifier(options)` | a click arrives at `onClick` with `{ id, data }` |

#### `packages/sweetview-native/src/win32/notifier.ts`

| Old | Write now | Change |
|---|---|---|
| `hiddenBalloonData` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the public notifier |
| `createNotifier` | `import { createNotifier } from "@n1h/sweetview/native"`; `createNotifier(options)` | the public function, from the package entry |

#### `packages/sweetview-native/src/win32/tray.ts`

The balloon a tray icon showed is a notification: `Notifier` shows a WinRT toast, which needs no tray. Only when the toast cannot be shown does it fall back to a balloon of a hidden icon of its own, with the active tray's icon when there is one. The tray itself is the public `Tray`, made with `createTray(options)` from `@n1h/sweetview/native`: its icon, tooltip and menu, each settable while it lives (`setIcon`, `setTooltip`, `setMenu`), and its click handler, given when it is made (`onClick`).

| Old | Write now | Change |
|---|---|---|
| `notifyIconData` | `import { Notifier } from "@n1h/sweetview/native"`; `Notifier#notify(notification)` | the notifier shows a toast, and builds its fallback balloon itself |
| `Balloon` | `import type { NotificationOptions } from "@n1h/sweetview/native"` | `{ title, body, silent }` of a notification |
| `Win32Tray.balloon` | `import { Notifier } from "@n1h/sweetview/native"`; `Notifier#notify(notification)` | the notifier shows a WinRT toast, with no tray needed |
| `currentTrayIconBytes` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | a fallback balloon uses the active tray's icon itself |
| `NID_SIZE` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_HWND` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_UID` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_FLAGS` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_CALLBACK` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_HICON` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_TIP` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_INFO` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_INFO_TITLE` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_INFO_FLAGS` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |
| `NID_BALLOON_ICON` | `import { Notifier } from "@n1h/sweetview/native"`; `new Notifier(options)` | the `NOTIFYICONDATAW` layout is internal; a notification is a toast |

#### `packages/sweetview-native/src/win32/icon.ts`

The file is not in the package now: window icons are set by the binding,
which makes and frees the `HICON`s itself.

| Old | Write now | Change |
|---|---|---|
| `iconBitmap` | `import { Menu } from "@n1h/sweetview/native"`; `Menu.popup(owner, menu, at)` | a menu item's picture is its `icon` field |
| `LoadedIcon` | `import type { Icon } from "@n1h/sweetview-native"` | an icon is the `.ico` bytes, `{ windows: { ico } }`; no `HICON` is handed out |
| `loadIcon` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | for a window's icons; Sweetview picks the small and the 32 px size from the `.ico`; a notification's fallback balloon uses the active tray's icon itself |
| `releaseIcon` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | nothing to free: the binding frees the icons it made when the next ones are set or the window goes |
| `setWindowIcon` | `import { Window } from "@n1h/sweetview-native"`; `Window.fromHandle(handle)`; `Window#setIcon(icon)` | `Window.fromHandle(hwnd).setIcon({ windows: { ico } })` sets the caption and taskbar icons of any window; `undefined` is the stock icon |
| `clearWindowIcon` | `import { Window } from "@n1h/sweetview-native"`; `Window#setIcon(icon)` | `setIcon(undefined)` goes back to the stock icon; the binding frees the icons it made |

#### `packages/sweetview-native/src/win32/init.ts`

The file is not in the package now: the binding sets up the UI thread when
it loads.

| Old | Write now | Change |
|---|---|---|
| `ensureDpiAware` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | nothing to call: the process is per-monitor DPI aware (v2) and the UI thread is a COM STA once the binding has loaded, before any window of Sweetview's exists |
| `ensureWin32Init` | `import { Window } from "@n1h/sweetview-native"`; `new Window(options)` | nothing to call: DPI awareness and the STA are the binding's own set-up, and `topmost: true` or `setTopmost(true)` makes any `Window` topmost |

## Part C: the bindings package

Every export of `@n1h/sweetview-webview-bun` (2.x, up to 2.8.0) and what an
application imports instead. The webview and its companions are exported by
`@n1h/sweetview`, so that an application of `@n1h/sweetview-native` alone takes
no webview (D50); the input hooks, `permissions` and `unload` by
`@n1h/sweetview-native`, and by `@n1h/sweetview/native` for an application that
depends on `@n1h/sweetview`. An application that uses both imports
`@n1h/sweetview` before its first native call: a process whose first call
loaded the native package's binding has no webview, and `@n1h/sweetview` then
throws saying so.

### `@n1h/sweetview-webview-bun`

| Old | Write now | Change |
|---|---|---|
| `Feature` | `import { Feature } from "@n1h/sweetview-native"`; `Feature.MouseHook === 0`; `Feature.KeyboardHook === 1` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `FileDropHandler` | `import type { FileDropHandler } from "@n1h/sweetview"` | unchanged |
| `KeyEvent` | `import { KeyEvent } from "@n1h/sweetview-native"`; `KeyEvent.Down === 0`; `KeyEvent.Up === 1`; `KeyEvent.Repeat === 2` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `KeyHandler` | `import type { KeyHandler } from "@n1h/sweetview-native"` | unchanged |
| `KeyMessage` | `import type { KeyMessage } from "@n1h/sweetview-native"` | unchanged |
| `KeyboardHook` | `import type { KeyboardHook } from "@n1h/sweetview-native"` | unchanged |
| `Modifier` | `import { Modifier } from "@n1h/sweetview-native"`; `Modifier.Shift === 1`; `Modifier.Control === 2`; `Modifier.Alt === 4`; `Modifier.Meta === 8` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `Modifiers` | `import type { Modifiers } from "@n1h/sweetview-native"` | unchanged |
| `MouseEvent` | `import { MouseEvent } from "@n1h/sweetview-native"`; `MouseEvent.Move === 0`; `MouseEvent.LeftDown === 1`; `MouseEvent.LeftUp === 2`; `MouseEvent.RightDown === 3`; `MouseEvent.RightUp === 4`; `MouseEvent.MiddleDown === 5`; `MouseEvent.MiddleUp === 6`; `MouseEvent.Wheel === 7` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `MouseHandler` | `import type { MouseHandler } from "@n1h/sweetview-native"` | unchanged |
| `MouseHook` | `import type { MouseHook } from "@n1h/sweetview-native"` | unchanged |
| `MouseMessage` | `import type { MouseMessage } from "@n1h/sweetview-native"` | unchanged |
| `Permission` | `import { Permission } from "@n1h/sweetview-native"`; `Permission.DeviceControl === 1`; `Permission.InputMonitoring === 2` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `PermissionStatus` | `import type { PermissionStatus } from "@n1h/sweetview-native"` | unchanged |
| `RequestHandler` | `import type { RequestHandler } from "@n1h/sweetview"` | unchanged |
| `Size` | `import type { Size } from "@n1h/sweetview"` | unchanged |
| `SizeHint` | `import { SizeHint } from "@n1h/sweetview"`; `SizeHint.NONE === 0`; `SizeHint.MIN === 1`; `SizeHint.MAX === 2`; `SizeHint.FIXED === 3` | an ordinary `enum` now (it was a `const enum`): its members are values at run time |
| `WEBVIEW_VERSION` | `import { WEBVIEW_VERSION } from "@n1h/sweetview"`; `WEBVIEW_VERSION === "0.12.0"` | unchanged: the C API version whose calls and error codes the class keeps |
| `Webview` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | the same class, as `RawWebview` of `@n1h/sweetview`, which has the webview (the native package has none: D50); the members that changed are in the next table |
| `WebviewError` | `import { WebviewError } from "@n1h/sweetview"`; `new WebviewError(fn, code)` | unchanged |
| `WebviewHandle` | `import type { WebviewHandle } from "@n1h/sweetview"` | the type of `RawWebview#unsafeHandle`: an opaque number that names the webview to the worker functions, not a pointer; from `@n1h/sweetview` with the class (D50) |
| `WebviewRequest` | `import type { WebviewRequest } from "@n1h/sweetview"` | unchanged |
| `WebviewResponse` | `import type { WebviewResponse } from "@n1h/sweetview"` | unchanged |
| `WebviewResponseHead` | `import type { WebviewResponseHead } from "@n1h/sweetview"` | unchanged |
| `beginWebviewResponse` | `import { beginWebviewResponse } from "@n1h/sweetview"`; `beginWebviewResponse(handle, id, head)` | `handle` is the opaque number of `Webview.unsafeHandle`, not a pointer; still callable from any thread |
| `completeWebviewRequest` | `import { completeWebviewRequest } from "@n1h/sweetview"`; `completeWebviewRequest(handle, id, response)` | `handle` is the opaque number of `Webview.unsafeHandle`, not a pointer; still callable from any thread |
| `endWebviewResponse` | `import { endWebviewResponse } from "@n1h/sweetview"`; `endWebviewResponse(handle, id)` | `handle` is the opaque number of `Webview.unsafeHandle`, not a pointer; still callable from any thread |
| `installKeyboardHook` | `import { installKeyboardHook } from "@n1h/sweetview-native"`; `installKeyboardHook(handler)` | unchanged; installed and disposed of on the UI thread |
| `installMouseHook` | `import { installMouseHook } from "@n1h/sweetview-native"`; `installMouseHook(handler)` | unchanged; installed and disposed of on the UI thread |
| `modifiersFrom` | `import { modifiersFrom } from "@n1h/sweetview-native"`; `modifiersFrom(bits)` | unchanged |
| `permissions` | `import { permissions } from "@n1h/sweetview-native"` | unchanged |
| `unload` | `import { unload } from "@n1h/sweetview-native"`; `unload()` | On macOS, until the macOS goal, keep the call: it still closes the webview library there. On Windows delete it: the end of the application destroys every live webview itself, and `app.dispose()` (or `Webview#destroy()`) destroys one the application is done with earlier; there is no library to unload |
| `writeWebviewResponseChunk` | `import { writeWebviewResponseChunk } from "@n1h/sweetview"`; `writeWebviewResponseChunk(handle, id, chunk)` | `handle` is the opaque number of `Webview.unsafeHandle`, not a pointer; still callable from any thread |

### `Webview` members that changed

Every other member keeps its name, signature and behaviour.

| Old | Write now | Change |
|---|---|---|
| `unsafeHandle` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#unsafeHandle` | an opaque number that names the webview to the worker functions; not a pointer, do not pass it to `bun:ffi` |
| `unsafeWindowHandle` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#unsafeWindowHandle` | still the real `HWND` (the `NSWindow` pointer on macOS), as a number; `null` once the webview is destroyed |
| `constructor(handle)` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(handle)` | takes the number `unsafeHandle` gave and wraps that live webview; it no longer sets the default 1024x768 size on its window; a number that names no live webview throws `WebviewError` with `fn` `webview_create` and `code` -1 |
| `destroy()` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#destroy` | still the one teardown (the class has no `terminate`); it ends a `run()` only while this webview's own `run()` is in progress; afterwards `unsafeHandle` is `null`, and `completeRequest`, `setRequestHandler` and the worker functions given its old handle throw `WebviewError` code -3 (`WEBVIEW_ERROR_INVALID_STATE`); a second `destroy()` does nothing |
| `constructor(debug, size, window)` | `import { RawWebview } from "@n1h/sweetview"`; `new RawWebview(debug, size, window)` | `window` is a `WindowHandle` (number, bigint or `bun:ffi` pointer) |
| `bindRaw(name, callback, arg)` | `import { RawWebview } from "@n1h/sweetview"`; `RawWebview#bindRaw(name, callback, arg)` | `arg` is any value, handed back to the callback as it is; it was a pointer |

## Added since `v1-drafting`

These are new, so nothing upgrades to them: `@n1h/sweetview-ipc-electron`
and `@n1h/sweetview-ipc-tauri` (also as `@n1h/sweetview/ipc-electron` and
`@n1h/sweetview/ipc-tauri` with their `/client`, `/preload` and `/server`
subpaths), and `refreshWindowsIcons()` of `@n1h/sweetview/build` (and
`@n1h/sweetview-build`), which tells the Windows shell that a rebuilt program's
icon changed. It does nothing off Windows and never throws: an error of the
native binding is swallowed, since the icon is in the file either way. See the
[reference](README.md).
