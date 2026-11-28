// The Worker of app.ts: the native package alone, a UI-thread call, and the file of the binding
// the native package's loader settled on.

import { Clipboard } from "@n1h/sweetview-native";
import { binding } from "../../../../packages/sweetview-native/src/binding";

let refused = "no error";
try {
  Clipboard.readText();
} catch (err) {
  refused = err instanceof Error ? err.message : String(err);
}
postMessage({ refused, file: binding().bindingFile() });
