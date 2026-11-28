// The binding of `@n1h/sweetview`: every call of `@n1h/sweetview-native`'s binding and the
// webview's (D50). It is handed to the native package when this module loads, so one binding is
// loaded in the process, this one; an application that imports only the native package loads that
// package's own, which has no webview. On Windows the main thread loads it, and claims the process
// for it, when this module loads (review round 1 of the split, Z10).

import { adopt, connectWebview, type NativeBinding } from "@n1h/sweetview-native/internal";
import type * as Binding from "../prebuilt/binding";

export type WebviewBinding = typeof Binding;

/** The one override of both packages' loaders: a binding built with the webview (D50). */
const customPath = process.env.SWEETVIEW_NATIVE_PATH || undefined;

const NOT_BUILT =
  "The file is not there. In a checkout of the sweetview repository it is built from the Rust source: " +
  "run `just native build`, which builds it with the native package's binding. In an application that " +
  "installed @n1h/sweetview the file ships with the package, so its absence means a broken install: install the package again.";

// The literal `require` of the prebuilt file, outside any `try` and inside the `if`, as the native
// package's loader has it: so `bun build --compile` for Windows without the file fails at build time,
// and a build for another OS drops the `require` and does not embed the Windows file.
function requireWebviewBinding(): WebviewBinding {
  if (process.platform === "win32") return require("../prebuilt/sweetview-webview.win32-x64-msvc.node") as WebviewBinding;
  throw new Error(`the Windows binding does not load on ${process.platform}`);
}

function load(): WebviewBinding {
  let own: WebviewBinding;
  const from = customPath === undefined ? "@n1h/sweetview/prebuilt/sweetview-webview.win32-x64-msvc.node" : `${customPath} (SWEETVIEW_NATIVE_PATH)`;
  try {
    own = customPath === undefined ? requireWebviewBinding() : (require(customPath) as WebviewBinding);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const missing = (err as { code?: unknown } | null)?.code === "MODULE_NOT_FOUND";
    throw new Error(`sweetview: the binding of @n1h/sweetview could not be loaded from ${from}: ${reason}${missing && customPath === undefined ? `\n${NOT_BUILT}` : ""}`);
  }
  const chosen = adopt(own, "@n1h/sweetview");
  if (typeof (chosen as { Engine?: unknown }).Engine !== "function") {
    throw new Error(
      chosen === own
        ? `sweetview: the binding ${from} has no webview: SWEETVIEW_NATIVE_PATH must name a binding built with the webview (the one @n1h/sweetview ships, which just native build builds)`
        : "sweetview: @n1h/sweetview-native's binding, which has no webview, was loaded first in this process; import @n1h/sweetview before the first native call",
    );
  }
  return chosen;
}

let loaded: WebviewBinding | undefined;

/** The binding, loaded on first use by this package or the native package, once. */
export const binding = (): WebviewBinding => (loaded ??= load());

// Windows only hands the binding over: on macOS, until its goal, the webview is the library of
// @n1h/sweetview-webview-bun.
const onWindows = process.platform === "win32";
const connection = connectWebview(onWindows ? (binding as unknown as () => NativeBinding) : undefined);

/** Reports an exception of the webview's callbacks as the native package reports its own. */
export const reportCallbackError = connection.reportCallbackError;

// The main thread claims the process now, before a Worker it starts can make the first call with
// the native package's binding (Z10).
if (onWindows && Bun.isMainThread) binding();
