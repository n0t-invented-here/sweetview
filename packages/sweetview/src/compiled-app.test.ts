// A whole application compiled to one executable, as an application ships it: the web-app demo
// built by its own recipe (`just demos web-app compile-win`, from the repository root), the executable
// copied alone into a new empty folder under the system temp directory, started from there, and
// the result of its bundled page and worker read back from the running executable: with
// WEB_APP_PROBE_FILE set, the page calls `info.get`, which the worker answers, and adds a note the
// worker announces with `notes.changed`, and the application writes what the page then shows. A
// start-up error page (the ready watchdog's, in a window with the same title) writes nothing. `rust-rewrite/PORT-STATUS.md` section 3 row "A
// whole application compiled to one executable".

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const onWindows = process.platform === "win32";
const repo = fileURLToPath(new URL("../../..", import.meta.url));

describe.if(onWindows)("a compiled application (win32, live)", () => {
  test("the web-app demo's compile recipe gives one executable that, copied alone into an empty folder and started there, runs its bundled page and worker", async () => {
    const built = spawnSync("just", ["demos", "web-app", "compile-win"], { cwd: repo, encoding: "utf8", timeout: 600_000 });
    expect({ status: built.status, error: built.error?.message }).toEqual({ status: 0, error: undefined });
    const folder = mkdtempSync(join(tmpdir(), "sweetview-compiled-"));
    const exe = join(folder, "web-app-windows-x64.exe");
    copyFileSync(join(repo, "demos/web-app/dist/web-app-windows-x64.exe"), exe);
    expect(readdirSync(folder)).toEqual(["web-app-windows-x64.exe"]);
    // Nothing of this checkout reaches it: no binding path, and the folder is its working directory.
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.SWEETVIEW_NATIVE_PATH;
    const reportFile = join(tmpdir(), `sweetview-compiled-probe-${process.pid}.json`);
    rmSync(reportFile, { force: true });
    env.WEB_APP_PROBE_FILE = reportFile;
    const started = performance.now();
    const app = Bun.spawn([exe], { cwd: folder, env, stdout: "ignore", stderr: "pipe" });
    try {
      // The page's own result, from its bundle and its worker, reached before the ready watchdog
      // (`readyTimeoutMs: 15_000` in demos/web-app/app.ts) could show its start-up error page.
      const WATCHDOG_MS = 15_000;
      for (; performance.now() - started < WATCHDOG_MS && !existsSync(reportFile); await Bun.sleep(100));
      const reportedAfterMs = Math.round(performance.now() - started);
      const report = existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : { error: "no report before the watchdog: the page never ran the probe" };
      const exitCode = await Promise.race([app.exited, Bun.sleep(10_000).then(() => "still running")]);
      const stderr = await new Response(app.stderr).text();
      expect({ error: report.error, before: reportedAfterMs < WATCHDOG_MS, exitCode, stderr }).toEqual({ error: undefined, before: true, exitCode: 0, stderr: "" });
      // Its own page, at the asset origin.
      expect(report.location).toBe("http://webview.localhost/index.html");
      // The worker's `info.get` reply, shown by the page.
      expect(report.infoGet?.host).toBe("sweetview window, service in a worker");
      // A note added through the page, shown only from the worker's `notes.changed` event.
      expect(Number(report.notesChangedEvent?.notesAfter)).toBe(Number(report.notesBefore) + 1);
    } finally {
      rmSync(reportFile, { force: true });
      app.kill();
      try {
        rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      } catch {}
    }
  }, 700_000);
});
