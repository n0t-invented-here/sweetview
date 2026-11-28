// D50: the webview is not in the native package. An application that imports only the native
// package (here `demos/menubar-only`, through `@n1h/sweetview/native`, which is the native package)
// bundles no webview module and no reference to the webview binding; the binding the native package
// ships holds no WebView2 code; and the running demo loads that binding and no other. Each proof has
// its control: the same check on an application of `@n1h/sweetview` finds the webview.

import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const onWindows = process.platform === "win32";
const NATIVE_BINDING = join(root, "packages/sweetview-native/prebuilt/sweetview.win32-x64-msvc.node");
const WEBVIEW_BINDING = join(root, "packages/sweetview/prebuilt/sweetview-webview.win32-x64-msvc.node");

/** What a bundle of `entry` holds of the webview: its modules, and the files it emits beside the code. */
async function bundleOf(entry: string): Promise<{ webviewModules: string[]; bindings: string[] }> {
  const outdir = mkdtempSync(join(tmpdir(), "sweetview-split-"));
  try {
    const built = await Bun.build({ entrypoints: [join(root, entry)], target: "bun", outdir });
    if (!built.success) throw new Error(built.logs.map(String).join("\n"));
    const code = built.outputs.filter((o) => o.kind === "entry-point" || o.kind === "chunk");
    const text = (await Promise.all(code.map((o) => o.text()))).join("\n");
    const webviewModules = ["raw-webview.ts", "webview-host.ts", "darwin/webview.ts"].filter((m) => text.includes(m));
    const bindings = built.outputs.filter((o) => o.path.endsWith(".node")).map((o) => (o.path.includes("sweetview-webview") ? "webview" : "native"));
    if (text.includes("sweetview-webview.win32-x64-msvc.node")) bindings.push("webview (named in the code)");
    return { webviewModules, bindings: [...new Set(bindings)].sort() };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

/** Which of the WebView2 names occur in a binary, as bytes. */
function webview2NamesIn(file: string): string[] {
  const bytes = readFileSync(file).toString("latin1");
  // The interface and loader names, and two lines only the WebView2 loader and the engine print.
  return ["CoreWebView2", "WebView2Loader", "wry", "WebView2 client dll", "WebView2 environment"].filter((name) => bytes.includes(name));
}

/** Every occurrence of `WebView2`, in any case, as one-byte or two-byte (UTF-16) text, with what surrounds it. */
function anyWebView2In(file: string): string[] {
  const bytes = readFileSync(file);
  const found: string[] = [];
  for (const [text, step] of [[bytes.toString("latin1"), 1], [bytes.toString("utf16le"), 2]] as const) {
    for (const m of text.matchAll(/.{0,24}webview2.{0,24}/gis)) found.push(`${step === 1 ? "bytes" : "utf-16"}: ${m[0].replace(/[^\x20-\x7e]/g, ".")}`);
  }
  return found;
}

/** The Sweetview bindings a process has loaded, by file name. */
function loadedBindings(pid: number): string[] {
  const listed = Bun.spawnSync(["powershell", "-NoProfile", "-Command", `(Get-Process -Id ${pid}).Modules | ForEach-Object { $_.FileName }`], { stdout: "pipe" });
  return listed.stdout
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim().split(/[\\/]/).pop() ?? "")
    .filter((name) => name.startsWith("sweetview") && name.endsWith(".node"))
    .sort();
}

/** Starts `args`, waits until it has loaded a Sweetview binding (or 15 s), and returns what it loaded. */
async function bindingsLoadedBy(args: string[], cwd: string): Promise<string[]> {
  const child = Bun.spawn(args, { cwd, stdout: "ignore", stderr: "pipe", env: { ...process.env, SWEETVIEW_NATIVE_PATH: "" } });
  try {
    const until = Date.now() + 15_000;
    let seen: string[] = [];
    while (Date.now() < until && seen.length === 0) {
      await Bun.sleep(500);
      seen = loadedBindings(child.pid);
    }
    // A little longer, so a second binding loaded later would be seen too.
    await Bun.sleep(1_000);
    return loadedBindings(child.pid);
  } finally {
    child.kill();
    await child.exited;
  }
}

describe("the webview is not in the native package (D50)", () => {
  test("the pages say where the webview ships and state the import-first rule, and the demos import @n1h/sweetview before the native entry", () => {
    const flat = (file: string) => readFileSync(join(root, file), "utf8").replace(/\s+/g, " ");
    const RULE = "imports `@n1h/sweetview` before its first native call";
    const pages = ["README.md", "docs/app.md", "docs/native.md", "docs/webview-library.md"];
    const firstImport = (file: string, spec: RegExp) => readFileSync(join(root, file), "utf8").split(/\r?\n/).findIndex((line) => /^import /.test(line) && spec.test(line));
    expect({
      withoutRule: pages.filter((p) => !flat(p).includes(RULE)),
      engineInNative: [...pages, "docs/README.md"].filter((p) => /(webview|Webview)[^.]{0,120}(ships inside|re-exported from) `@n1h\/sweetview-native`/.test(flat(p))),
      nativeFirst: ["demos/desktop-pet/app.ts", "demos/menubar-notify/app.ts", "demos/web-app/app.ts"].filter((d) => firstImport(d, /from "@n1h\/sweetview"/) > firstImport(d, /from "@n1h\/sweetview\/native"/)),
    }).toEqual({ withoutRule: [], engineInNative: [], nativeFirst: [] });
  });

  test("the bundle of demos/menubar-only holds no webview module and no reference to the webview binding; an application of @n1h/sweetview holds both", async () => {
    expect({ menubarOnly: await bundleOf("demos/menubar-only/app.ts"), facade: await bundleOf("rust-rewrite/compat/fixtures/facade-binding.ts") }).toEqual({
      menubarOnly: { webviewModules: [], bindings: ["native"] },
      facade: { webviewModules: ["raw-webview.ts", "webview-host.ts", "darwin/webview.ts"], bindings: ["native", "webview", "webview (named in the code)"] },
    });
  }, 60_000);

  test.skipIf(!onWindows)("the binding the native package ships holds no CoreWebView2, WebView2Loader, wry or WebView2 loader line; the facade's holds the loader's lines", () => {
    expect({ native: webview2NamesIn(NATIVE_BINDING), webview: webview2NamesIn(WEBVIEW_BINDING) }).toEqual({ native: [], webview: ["WebView2 client dll", "WebView2 environment"] });
    // Not only the chosen names: no `WebView2` at all, in any case (review round 1, Z3).
    expect({ native: anyWebView2In(NATIVE_BINDING), webviewHasSome: anyWebView2In(WEBVIEW_BINDING).length > 0 }).toEqual({ native: [], webviewHasSome: true });
  });

  test.skipIf(!onWindows)("demos/menubar-only running loads the native binding only", async () => {
    expect(await bindingsLoadedBy(["bun", "app.ts"], join(root, "demos/menubar-only"))).toEqual(["sweetview.win32-x64-msvc.node"]);
  }, 30_000);

  test.skipIf(!onWindows)("an application of @n1h/sweetview loads the facade's binding only, which has the native calls too", async () => {
    expect(await bindingsLoadedBy(["bun", join(import.meta.dir, "fixtures/facade-binding.ts")], root)).toEqual(["sweetview-webview.win32-x64-msvc.node"]);
  }, 30_000);

  test.skipIf(!onWindows)("demos/web-app shows its window from source and as a compiled executable copied alone into an empty folder, loading one binding", async () => {
    const built = Bun.spawnSync(["just", "demos::web-app::compile-win"], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(built.stdout.toString() + built.stderr.toString());
    const alone = mkdtempSync(join(tmpdir(), "sweetview-alone-"));
    try {
      copyFileSync(join(root, "demos/web-app/dist/web-app-windows-x64.exe"), join(alone, "web-app-windows-x64.exe"));
      const fromSource = await windowAndModules(["bun", "app.ts"], join(root, "demos/web-app"));
      const compiled = await windowAndModules([join(alone, "web-app-windows-x64.exe")], alone);
      expect({ fromSource, compiled: { ...compiled, nodeModules: compiled.nodeModules.length }, folder: readdirSync(alone) }).toEqual({
        fromSource: { window: "Web App", nodeModules: ["sweetview-webview.win32-x64-msvc.node"] },
        compiled: { window: "Web App", nodeModules: 1 },
        folder: ["web-app-windows-x64.exe"],
      });
    } finally {
      rmSync(alone, { recursive: true, force: true });
    }
  }, 180_000);

  test.skipIf(!onWindows)("a Worker of an application of @n1h/sweetview that imports only the native package calls the one runtime, from source and in the single-file executable copied alone", () => {
    const fixture = join(import.meta.dir, "fixtures/compiled-worker");
    const run = (cmd: string[], cwd: string) => {
      const p = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout: 60_000, env: { ...process.env, SWEETVIEW_NATIVE_PATH: "" } });
      const line = p.stdout.toString().split(/\r?\n/).find((l) => l.startsWith("RESULT "));
      return line === undefined ? p.stdout.toString() + p.stderr.toString() : JSON.parse(line.slice(7));
    };
    const alone = mkdtempSync(join(tmpdir(), "sweetview-worker-alone-"));
    try {
      const exe = join(alone, "compiled-worker.exe");
      const built = Bun.spawnSync([process.execPath, "build", "--compile", "app.ts", "worker.ts", "--outfile", exe], { cwd: fixture, stdout: "pipe", stderr: "pipe" });
      if (built.exitCode !== 0) throw new Error(built.stdout.toString() + built.stderr.toString());
      expect({ fromSource: run([process.execPath, "app.ts"], fixture), compiled: run([exe], alone), folder: readdirSync(alone) }).toEqual({
        fromSource: { refused: "sweetview: this call must be made on the UI thread", sameBinding: true, mainHasWebview: true },
        compiled: { refused: "sweetview: this call must be made on the UI thread", sameBinding: true, mainHasWebview: true },
        folder: ["compiled-worker.exe"],
      });
    } finally {
      rmSync(alone, { recursive: true, force: true });
    }
  }, 120_000);
});

/** Starts `args`, waits up to 40 s for its main window, and returns the window's title and the `.node` files it loaded. */
async function windowAndModules(args: string[], cwd: string): Promise<{ window: string; nodeModules: string[] }> {
  const child = Bun.spawn(args, { cwd, stdout: "ignore", stderr: "ignore", env: { ...process.env, SWEETVIEW_NATIVE_PATH: "" } });
  const ask = (script: string) => Bun.spawnSync(["powershell", "-NoProfile", "-Command", script], { stdout: "pipe" }).stdout.toString().trim();
  try {
    const until = Date.now() + 40_000;
    let window = "";
    while (Date.now() < until && window === "") {
      await Bun.sleep(500);
      window = ask(`(Get-Process -Id ${child.pid}).MainWindowTitle`);
    }
    await Bun.sleep(1_000);
    const nodeModules = ask(`(Get-Process -Id ${child.pid}).Modules | ForEach-Object { $_.FileName }`)
      .split(/\r?\n/)
      .map((line) => line.trim().split(/[\\/]/).pop() ?? "")
      .filter((name) => name.endsWith(".node"))
      .sort();
    return { window, nodeModules };
  } finally {
    child.kill();
    await child.exited;
  }
}
