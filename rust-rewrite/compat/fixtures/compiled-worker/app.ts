// An application of @n1h/sweetview whose Worker imports only the native package (review round 1 of
// the split, Z2): run from source and as a single-file executable copied alone into an empty folder,
// the Worker calls the process's one runtime: the binding it calls is the main thread's file, and
// its UI-thread call is refused there.

import "@n1h/sweetview";
import { binding } from "../../../../packages/sweetview/src/binding";

const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
const answer = (await new Promise((resolve) => (worker.onmessage = (event) => resolve(event.data)))) as { refused: string; file: string };
worker.terminate();
const mainFile = binding().bindingFile();
console.log("RESULT " + JSON.stringify({ refused: answer.refused, sameBinding: answer.file === mainFile, mainHasWebview: typeof (binding() as { Engine?: unknown }).Engine === "function" }));
process.exit(0);
