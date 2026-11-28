// The boundary between Bun and the Rust binding (rust-rewrite/CHECKLIST-windows.md, group W1).

import { describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ring } from "../../sweetview/src/ring";
import { binding, loadBindingFrom } from "./binding";
import { pureAnswers } from "../test/pure-answers";

const onWindows = process.platform === "win32";
const UI_THREAD_ERROR = "sweetview: this call must be made on the UI thread";

// A real PE file built for another architecture: the 32-bit x86 kernel32.dll of WOW64. An x64
// process cannot load it (ERROR_BAD_EXE_FORMAT).
const x86Pe = join(process.env.SystemRoot ?? "C:\\Windows", "SysWOW64", "kernel32.dll");
const haveX86Pe = onWindows && existsSync(x86Pe);
// An ELF header, what a Linux binding starts with: the binary for another platform on a Windows
// without WOW64, so the tests below always run (the second review's G8).
const ELF_STUB = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
/** A binary built for another platform: the i386 PE file where Windows has one, the ELF stub otherwise. */
function otherPlatformBinary(): Uint8Array {
  if (!haveX86Pe) return ELF_STUB;
  const bytes = new Uint8Array(readFileSync(x86Pe));
  expect(peMachine(bytes)).toBe(0x14c);
  return bytes;
}
/** The machine field of a PE file's COFF header: 0x14c is i386, 0x8664 is x64. */
function peMachine(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = view.getUint32(0x3c, true);
  if (view.getUint16(0, true) !== 0x5a4d || view.getUint32(pe, true) !== 0x4550) throw new Error("not a PE file");
  return view.getUint16(pe + 4, true);
}

/**
 * Runs the package's real loader (`src/binding.ts`, copied unchanged) in a process of its own, from
 * a folder whose `prebuilt/` holds `prebuilt` as `sweetview.win32-x64-msvc.node`, or nothing. So the
 * literal `require("../prebuilt/sweetview.win32-x64-msvc.node")` and its failure branch run as an
 * installed package runs them. Returns what `binding()` threw (the whole message, every line), or "LOADED".
 */
function loadInFolderOfItsOwn(prebuilt: Uint8Array | null): { outcome: string; exitCode: number | null } {
  const dir = mkdtempSync(join(tmpdir(), "sweetview-loader-"));
  try {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "prebuilt"));
    copyFileSync(fileURLToPath(new URL("./binding.ts", import.meta.url)), join(dir, "src", "binding.ts"));
    if (prebuilt) writeFileSync(join(dir, "prebuilt", "sweetview.win32-x64-msvc.node"), prebuilt);
    writeFileSync(
      join(dir, "run.ts"),
      `import { binding } from "./src/binding";\ntry { binding(); console.log("OUTCOME LOADED"); } catch (err) { console.log("OUTCOME " + (err as Error).message); }\n`,
    );
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.SWEETVIEW_NATIVE_PATH;
    const run = Bun.spawnSync([process.execPath, join(dir, "run.ts")], { cwd: dir, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const stdout = run.stdout.toString();
    const at = stdout.search(/^OUTCOME /m);
    if (at < 0) throw new Error(`the loader gave no outcome (exit ${run.exitCode})\n${run.stdout}\n${run.stderr}`);
    return { outcome: stdout.slice(at + "OUTCOME ".length).trimEnd(), exitCode: run.exitCode };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Captures what the binding writes to stderr through console.error's sibling, process.stderr. */
function withTimeout<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms)),
  ]);
}

describe.if(onWindows)("native binding: loading (W1.1)", () => {
  test("the binding loads with a literal require and reports the UI thread", () => {
    const native = binding();
    expect(typeof native.pumpEvents).toBe("function");
    expect(native.isUiThread()).toBe(true);
  });

  test("a missing binary fails with a message that names the file looked for", () => {
    const missing = join(tmpdir(), "sweetview-no-such-binding.node");
    expect(() => loadBindingFrom(missing)).toThrow(`sweetview: the native binding could not be loaded from ${missing}`);
  });

  test("a binary for another platform fails with a message that names the file looked for", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweetview-binding-"));
    const wrong = join(dir, haveX86Pe ? "sweetview.win32-ia32-msvc.node" : "sweetview.linux-x64-gnu.node");
    // A real PE file for another architecture (i386) where there is one, the ELF stub otherwise.
    writeFileSync(wrong, otherPlatformBinary());
    expect(() => loadBindingFrom(wrong)).toThrow(`sweetview: the native binding could not be loaded from ${wrong}: `);
  });

  // The loader's literal require and its failure branch, as an installed package runs them.
  const LOOKED_FOR = "sweetview: the native binding could not be loaded from @n1h/sweetview-native/prebuilt/sweetview.win32-x64-msvc.node: ";
  // What follows when the file is not there: how to build it in a checkout, and what it means in an install.
  const NOT_BUILT = ["The file is not there.", "run `just native build`", "rustup", "SWEETVIEW_NATIVE_PATH", "broken install"];

  test("the literal require: with prebuilt/ empty, binding() fails with a message that names the file looked for", () => {
    const { outcome, exitCode } = loadInFolderOfItsOwn(null);
    expect(exitCode).toBe(0);
    expect(outcome.startsWith(LOOKED_FOR)).toBe(true);
    expect(outcome.length).toBeGreaterThan(LOOKED_FOR.length); // the OS's or Bun's reason follows
    // then, on a line of its own, what to run
    const hint = outcome.slice(outcome.lastIndexOf("\n") + 1);
    for (const part of NOT_BUILT) expect(hint).toContain(part);
  });

  // Without WOW64 the binary in its place is the ELF stub, so the test still runs.
  test("the literal require: with an i386 PE file in its place, binding() fails with a message that names the file looked for", () => {
    const { outcome, exitCode } = loadInFolderOfItsOwn(otherPlatformBinary());
    expect(exitCode).toBe(0);
    expect(outcome.startsWith(LOOKED_FOR)).toBe(true);
    expect(outcome.length).toBeGreaterThan(LOOKED_FOR.length);
    expect(outcome).not.toContain(NOT_BUILT[0]); // the file is there, so building it is not the answer
  });

  test("the literal require: with the real binding in its place, the same copied loader loads it (the control)", () => {
    const real = new Uint8Array(readFileSync(fileURLToPath(new URL("../prebuilt/sweetview.win32-x64-msvc.node", import.meta.url))));
    expect(peMachine(real)).toBe(0x8664);
    expect(loadInFolderOfItsOwn(real)).toEqual({ outcome: "LOADED", exitCode: 0 });
  });

  // `bun build --compile` of the same copied loader, from a folder whose `prebuilt/` holds the real
  // binding or nothing. Returns the build's exit code and output, and the executable's path.
  function compileInFolderOfItsOwn(prebuilt: Uint8Array | null, target: string, dir: string) {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "prebuilt"));
    copyFileSync(fileURLToPath(new URL("./binding.ts", import.meta.url)), join(dir, "src", "binding.ts"));
    if (prebuilt) writeFileSync(join(dir, "prebuilt", "sweetview.win32-x64-msvc.node"), prebuilt);
    writeFileSync(
      join(dir, "run.ts"),
      `import { binding } from "./src/binding";\ntry { binding(); console.log("OUTCOME LOADED"); } catch (err) { console.log("OUTCOME " + (err as Error).message); }\n`,
    );
    const exe = join(dir, target.includes("windows") ? "run.exe" : "run");
    const build = Bun.spawnSync([process.execPath, "build", "--compile", `--target=${target}`, "run.ts", "--outfile", exe], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    });
    return { exitCode: build.exitCode, output: `${build.stdout}${build.stderr}`, exe };
  }

  test("bun build --compile for Windows without the binary fails at build time, naming the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweetview-compile-"));
    try {
      const { exitCode, output, exe } = compileInFolderOfItsOwn(null, "bun-windows-x64", dir);
      expect(exitCode).not.toBe(0);
      expect(output).toContain('Could not resolve: "../prebuilt/sweetview.win32-x64-msvc.node"');
      expect(existsSync(exe)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("bun build --compile for macOS does not need the Windows binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweetview-compile-"));
    try {
      const { exitCode, output, exe } = compileInFolderOfItsOwn(null, "bun-darwin-arm64", dir);
      expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
      expect(existsSync(exe)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("bun build --compile with the binary in place embeds it: the executable, alone in an empty folder, loads it", () => {
    const dir = mkdtempSync(join(tmpdir(), "sweetview-compile-"));
    const alone = mkdtempSync(join(tmpdir(), "sweetview-alone-"));
    try {
      const real = new Uint8Array(readFileSync(fileURLToPath(new URL("../prebuilt/sweetview.win32-x64-msvc.node", import.meta.url))));
      const { exitCode, output, exe } = compileInFolderOfItsOwn(real, "bun-windows-x64", dir);
      expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
      const moved = join(alone, "run.exe");
      copyFileSync(exe, moved);
      rmSync(dir, { recursive: true, force: true }); // the source folder and its prebuilt/ are gone
      const run = Bun.spawnSync([moved], { cwd: alone, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      const line = run.stdout.toString().split(/\r?\n/).find((l) => l.startsWith("OUTCOME "));
      expect(line).toBe("OUTCOME LOADED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(alone, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.if(onWindows)("native binding: callbacks from inside the loop (W1.2, W1.4)", () => {
  test("a JavaScript function is called from inside the blocking loop and its return value comes back", () => {
    const native = binding();
    let insideLoop = false;
    let calledInside: boolean | undefined;
    let received: string | null | undefined;
    native.probeRoundTrip(
      5,
      "ping",
      (input) => {
        calledInside = insideLoop && native.isLoopBlocking();
        return `pong<${input}>`;
      },
      (output) => {
        received = output;
        native.quitLoop();
      },
    );
    insideLoop = true;
    native.runLoop();
    insideLoop = false;
    expect(calledInside).toBe(true);
    expect(received).toBe("pong<ping>");
    expect(native.isLoopBlocking()).toBe(false);
  });

  test("each call opens its own handle scope: ten thousand callbacks inside one blocking run", () => {
    const native = binding();
    let calls = 0;
    const interval = native.scheduleInterval(1, () => {
      // Many callbacks per timer tick, each allocating: without a scope per call these handles
      // would all live until runLoop returns.
      for (let i = 0; i < 1000; i++) native.defer(() => void (calls += [i, { i }, `${i}`].length / 3));
      if (calls >= 10_000) native.quitLoop();
    });
    native.runLoop();
    native.cancelTimeout(interval);
    expect(calls).toBeGreaterThanOrEqual(10_000);
  });

  // What a handle scope per call changes, measured. Under Bun's N-API every value handed to native
  // code (a callback's arguments, and what it returns, which napi_call_function hands back) is held
  // by the handle scope open at that moment. Without a scope per call, the scope open during a
  // callback is the one of the outer native call, runLoop(), so everything every callback returned
  // stays reachable until runLoop() returns, exactly as if it were kept in an array. The test
  // counts ArrayBuffers on the JS heap after a full collection, from inside the same blocking run:
  // returned and dropped, they are gone; kept deliberately (the control), they are all there.
  test("each call opens its own handle scope: what 400 callbacks return is collected before the blocking run returns; kept deliberately, it is not", () => {
    const native = binding();
    const N = 400;
    const buffers = () => heapStats().objectTypeCounts.ArrayBuffer ?? 0;
    const measure = (keep: boolean) => {
      const kept: ArrayBuffer[] = [];
      Bun.gc(true);
      const before = buffers();
      let inside = -1;
      let blocking = false;
      for (let i = 0; i < N; i++) {
        native.defer(() => {
          const fresh = new ArrayBuffer(64 * 1024);
          if (keep) kept.push(fresh);
          // Returned to the binding, which receives it as napi_call_function's result.
          return fresh as unknown as void;
        });
      }
      native.scheduleTimeout(30, () => {
        blocking = native.isLoopBlocking();
        Bun.gc(true);
        inside = buffers();
        native.quitLoop();
      });
      native.runLoop();
      return { grew: inside - before, blocking, kept: kept.length };
    };
    const dropped = measure(false);
    const retained = measure(true);
    // Measured inside the blocking run.
    expect(dropped.blocking).toBe(true);
    expect(retained.blocking).toBe(true);
    // The control: N buffers kept alive are all counted, so the measurement sees retention.
    expect(retained.kept).toBe(N);
    expect(retained.grew).toBeGreaterThanOrEqual(N);
    // With a scope per call, none of the N returned buffers outlives its call (a few may sit on
    // the native stack, which the collector scans conservatively).
    expect(dropped.grew).toBeLessThan(N / 20);
  });
});

describe.if(onWindows)("native binding: both loop modes (W4.1 mechanism)", () => {
  test("the pumped loop delivers native timeouts while Bun timers and promises keep running", async () => {
    const native = binding();
    let nativeFired = 0;
    let bunTicks = 0;
    let promises = 0;
    const id = native.scheduleInterval(5, () => void nativeFired++);
    const side = setInterval(() => {
      bunTicks++;
      void Promise.resolve().then(() => promises++);
    }, 5);
    await new Promise<void>((resolve) => {
      const pump = setInterval(() => {
        native.pumpEvents();
        if (nativeFired >= 5 && bunTicks >= 5) {
          clearInterval(pump);
          resolve();
        }
      }, 4);
    });
    clearInterval(side);
    native.cancelTimeout(id);
    expect(nativeFired).toBeGreaterThanOrEqual(5);
    expect(bunTicks).toBeGreaterThanOrEqual(5);
    expect(promises).toBeGreaterThanOrEqual(4);
  });
});

describe.if(onWindows)("native binding: threads (W1.5, W1.7)", () => {
  type Reply =
    | { kind: "probed"; isUiThread: boolean; refused: Record<string, string> }
    | { kind: "written"; woke: boolean }
    | { kind: "pure"; isUiThread: boolean; answers: unknown };

  function openWorker() {
    const worker = new Worker(new URL("./binding.test.worker.ts", import.meta.url).href);
    const next = () =>
      withTimeout(
        new Promise<Reply>((resolve, reject) => {
          worker.onmessage = (event) => resolve(event.data as Reply);
          worker.onerror = (event) => reject(new Error(event.message));
        }),
        "the worker",
      );
    return { worker, next };
  }

  test("a Worker that loads the binding before the main thread is refused, and the main thread, loading after it, is the UI thread and runs the loop", () => {
    const run = Bun.spawnSync([process.execPath, fileURLToPath(new URL("../test/fixtures/worker-first.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    const line = run.stdout.toString().split(/\r?\n/).find((l) => l.startsWith("RESULT "));
    expect(line === undefined ? run.stdout.toString() + run.stderr.toString() : JSON.parse(line.slice(7))).toEqual({
      worker: { isUiThread: false, refused: UI_THREAD_ERROR },
      mainIsUiThread: true,
      loopRan: true,
    });
  }, 40_000);

  test("a UI-thread function called from a Worker throws, and the worker is not the UI thread", async () => {
    const { worker, next } = openWorker();
    try {
      const reply = next();
      worker.postMessage({ kind: "probe" });
      const probed = await reply;
      if (probed.kind !== "probed") throw new Error("unexpected reply");
      expect(probed.isUiThread).toBe(false);
      expect(Object.keys(probed.refused).sort()).toEqual(
        ["cancelTimeout", "defer", "isLoopBlocking", "pumpEvents", "quitLoop", "runLoop", "scheduleInterval", "scheduleTimeout", "setDrain"],
      );
      for (const message of Object.values(probed.refused)) expect(message).toBe(UI_THREAD_ERROR);
      expect(binding().isUiThread()).toBe(true);
    } finally {
      worker.terminate();
    }
  });

  // Section 3 row "UI-thread calls throwing from a Worker for windows, screens, tray and menus".
  test("the public window, screen, tray and menu calls made from a Worker throw that they must be made on the UI thread", async () => {
    const { worker, next } = openWorker();
    try {
      const reply = next();
      worker.postMessage({ kind: "public" });
      const probed = await reply;
      if (probed.kind !== "probed") throw new Error("unexpected reply");
      expect(probed.isUiThread).toBe(false);
      const names = ["Menu.popup", "Screen.all", "Screen.at", "Screen.cursor", "Screen.primary", "Window.fromHandle", "createTray", "new Window"];
      expect(Object.keys(probed.refused).sort()).toEqual([...names].sort());
      expect(probed.refused).toEqual(Object.fromEntries(names.map((name) => [name, UI_THREAD_ERROR])));
    } finally {
      worker.terminate();
    }
  });

  // docs/native.md: menu templates (resolveMenu), hit-region geometry, the icon encoders and the
  // PNG decoder, and the regular-file helpers are pure TypeScript, callable on any thread.
  test("the pure-TypeScript functions docs/ calls any-thread (resolveMenu, packRegions/hitRegions, dotPng/decodePng/icoFromPng, readTextFile) give the UI thread's answers in a Worker", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "sweetview-pure-")), "note.txt");
    writeFileSync(file, "read in a worker");
    const onUi = await pureAnswers(file);
    const { worker, next } = openWorker();
    try {
      const reply = next();
      worker.postMessage({ kind: "pure", file });
      const inWorker = await reply;
      if (inWorker.kind !== "pure") throw new Error(`unexpected reply ${JSON.stringify(inWorker)}`);
      expect(inWorker.isUiThread).toBe(false);
      expect(inWorker.answers).toEqual(onUi);
      expect(onUi).toMatchObject({ menu: ["Open", "separator"], hits: [true, false], png: { width: 24, height: 24 }, icoHeader: [0, 0, 1, 0, 2, 0], text: "read in a worker" });
    } finally {
      worker.terminate();
    }
  });

  // The modal-loop part that is TypeScript's: a Bun Worker writing a frame to the Ring and waking the
  // UI thread while it is inside a real modal loop (a popup menu's). That native timers, wakes and a
  // page's calls are served inside modal loops, in each loop mode, is proven in Rust
  // (crates/sweetview-runtime/src/loop_tests.rs).
  test("from a Worker, a frame written to the ring then wake() runs the drain on the UI thread inside a popup menu's modal loop", async () => {
    const native = binding();
    const { Menu } = await import("./menu");
    const { Window } = await import("./window");
    const { endMenu, openPopupMenu } = await import("../test/win32-os");
    const { worker, next } = openWorker();
    const owner = new Window({ title: "binding.test modal owner", noActivate: true, bounds: { x: 60, y: 60, width: 200, height: 120 } });
    try {
      // The worker loads the binding before the UI thread enters the menu.
      const probed = next();
      worker.postMessage({ kind: "probe" });
      await probed;
      const sab = Ring.create(1024);
      const ring = new Ring(sab);
      const frames: string[] = [];
      let drainedInsideMenu = false;
      native.setDrain(7103, () => {
        ring.acknowledgeWakeup();
        drainedInsideMenu = openPopupMenu() !== 0n && native.isUiThread();
        for (const bytes of ring.drain()) frames.push(new TextDecoder().decode(bytes));
        endMenu();
      });
      // From inside the menu's loop: ask the worker to write and wake; a limit closes the menu regardless.
      native.scheduleTimeout(150, () => worker.postMessage({ kind: "write", ring: sab, token: 7103, text: "from the worker, inside a menu" }));
      const limit = native.scheduleTimeout(8000, () => endMenu());
      Menu.popup(owner.handle, [{ label: "One" }], { x: 80, y: 80 });
      native.cancelTimeout(limit);
      native.setDrain(7103, null);
      expect(frames).toEqual(["from the worker, inside a menu"]);
      expect(drainedInsideMenu).toBe(true);
    } finally {
      owner.dispose();
      worker.terminate();
    }
  });

  test("from a Worker, a frame written to the ring then wake() runs the drain on the UI thread inside the blocking loop", async () => {
    const native = binding();
    const { worker, next } = openWorker();
    try {
      // Let the worker load the binding before the UI thread blocks.
      const probed = next();
      worker.postMessage({ kind: "probe" });
      await probed;

      const sab = Ring.create(1024);
      const ring = new Ring(sab);
      const frames: string[] = [];
      let drainedInsideBlockingLoop = false;
      native.setDrain(7101, () => {
        ring.acknowledgeWakeup();
        drainedInsideBlockingLoop = native.isLoopBlocking() && native.isUiThread();
        for (const bytes of ring.drain()) frames.push(new TextDecoder().decode(bytes));
        native.quitLoop();
      });
      worker.postMessage({ kind: "write", ring: sab, token: 7101, text: "from the worker, blocking" });
      // Safety net: the test fails on the expectation below rather than hanging.
      const watchdog = native.scheduleTimeout(8000, () => native.quitLoop());
      native.runLoop();
      native.cancelTimeout(watchdog);
      native.setDrain(7101, null);
      expect(frames).toEqual(["from the worker, blocking"]);
      expect(drainedInsideBlockingLoop).toBe(true);
    } finally {
      worker.terminate();
    }
  });

  test("from a Worker, a frame written to the ring then wake() runs the drain on the UI thread under the timer-pumped loop", async () => {
    const native = binding();
    const { worker, next } = openWorker();
    const pump = setInterval(() => native.pumpEvents(), 4);
    try {
      const sab = Ring.create(1024);
      const ring = new Ring(sab);
      const drained = withTimeout(
        new Promise<{ frames: string[]; blocking: boolean; ui: boolean }>((resolve) => {
          native.setDrain(7102, () => {
            ring.acknowledgeWakeup();
            const frames = [...ring.drain()].map((bytes) => new TextDecoder().decode(bytes));
            resolve({ frames, blocking: native.isLoopBlocking(), ui: native.isUiThread() });
          });
        }),
        "the drain",
      );
      const written = next();
      worker.postMessage({ kind: "write", ring: sab, token: 7102, text: "from the worker, pumped" });
      expect(await written).toEqual({ kind: "written", woke: true });
      expect(await drained).toEqual({ frames: ["from the worker, pumped"], blocking: false, ui: true });
      native.setDrain(7102, null);
    } finally {
      clearInterval(pump);
      worker.terminate();
    }
  });
});
