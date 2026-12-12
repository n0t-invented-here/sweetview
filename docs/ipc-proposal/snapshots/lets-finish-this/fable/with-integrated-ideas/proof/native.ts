// Proof 3 of 3: real desktop windows. Bun, the C++ webview library this repository ships, and
// nothing added to it: the bridge is `webview_bind` + `webview_eval` + `webview_init`.
//
//   bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/native.ts
//
// Opens two real windows (WebView2 on Windows, WKWebView on macOS) for a few seconds. Each
// loads the same page as the browser proof and embeds three real iframes. All eight documents
// talk to one backend in this process, with no listening port for the IPC. Then:
//
//   a window is navigated to a new document   the backend must drop the old one whole;
//   a window is closed                        the other must keep working.
//
// The one loopback port in this file serves `ctx.fileUrl` (big files, by URL with Range).

import { SizeHint, Webview } from "@n1h/sweetview-webview-bun";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discardQuit, quitEventLoop, runEventLoop } from "../../../../../../../src/native/event-loop.ts";
import { Harness, makeApp } from "./app.ts";
import type { Row } from "./app.ts";
import { implement } from "./ipc.ts";
import type { Client } from "./ipc.ts";

const here = dirname(Bun.fileURLToPath(import.meta.url));
const failures: string[] = [];
const expect = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const bigPath = join(tmpdir(), `ipc-proof-${crypto.randomUUID()}.bin`);
const bigSize = 1 << 20;
await Bun.write(bigPath, Uint8Array.from({ length: bigSize }, (_, i) => i % 251));

// ── what the pages tell this runner, over the IPC itself ──
type Report = { who: string; row?: Row; shared?: string; error?: string };
const reports = new Map<string, Report>();
const joined = new Set<string>();
const gone: string[] = [];
let waiting: { who: string[]; done(): void } | undefined;
let everyone: string[] = [];

const edit = (profileId: string) => app.setEnabled({ profileId, modId: "from-another-window", enabled: true, ifRev: app.read(profileId).rev });
function onTell(kind: string, payload: unknown) {
  const p = payload as Report & { profileId: string };
  if (kind === "edit") edit(p.profileId);
  if (kind === "joined") {
    joined.add(p.who);
    if (everyone.length && everyone.every((w) => joined.has(w))) {
      everyone = [];
      edit("shared"); // one edit, once every document of every window is following
    }
  }
  if (kind === "report") {
    reports.set(p.who, p);
    if (waiting?.who.every((w) => reports.has(w))) waiting.done();
  }
  return null;
}
const app = makeApp({
  bigFile: { path: bigPath, size: bigSize },
  more: [implement(Harness, () => ({ tell: ({ kind, payload }) => onTell(kind, payload) }))],
  onDisconnect: (client: Client) => void gone.push(client.id),
});

/** Resolves when every named document has reported, or after 45 s. */
function reported(who: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 45_000);
    waiting = { who, done: () => (clearTimeout(timer), resolve(true)) };
    if (who.every((w) => reports.has(w))) waiting.done();
  });
}

// ── big files on day one: a loopback server that serves exactly what a handler registered ──
const fileServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => app.backend.fileResponse(req) });
const files = `http://127.0.0.1:${fileServer.port}/files`;

// ── the page: the same files the browser proof serves, as assets of the webview's own origin ──
const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
const assets: [string, string, string][] = [["index.html", "text/html", `<!doctype html><meta charset="utf-8"><title>ipc proof</title><body><script type="module" src="./page.ts"></script>`]];
for (const name of ["page.ts", "app.ts", "ipc.ts"]) assets.push([name, "text/javascript", transpiler.transformSync(await Bun.file(join(here, name)).text())]);

// ── the bridge: everything the shell adds to a page. Top document only; iframes go through their parent. ──
const BRIDGE = `
if (window === window.top) {
  let deliver = () => {};
  window.__ipc_recv = (text) => deliver(text);
  window.__ipc__ = { send: (text) => void window.__ipc_post(text), onMessage: (cb) => { deliver = cb; } };
}`;
const asJsLiteral = (json: string) => json.replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

function openWindow(id: string, query: string) {
  const webview = new Webview(false, { width: 900, height: 600, hint: SizeHint.NONE });
  webview.title = `ipc proof: window ${id}`;
  let deliver = (_text: string) => {};
  const closers: (() => void)[] = [];
  // page -> backend: one bound function per window, so the window id comes from here and never from the page
  webview.bindRaw("__ipc_post", (seq, req) => {
    webview.return(seq, 0, "null");
    deliver((JSON.parse(req) as [string])[0]);
  });
  webview.init(BRIDGE);
  // backend -> page
  app.backend.attach({ send: (text) => webview.eval(`__ipc_recv(${asJsLiteral(JSON.stringify(text))})`), onMessage: (cb) => void (deliver = cb), onClose: (cb) => void closers.push(cb) }, { transport: "native", window: id, files });
  for (const [path, mime, text] of assets) webview.setAsset(path, mime, text);
  const go = (q: string) => webview.navigate(`${webview.assetOrigin}/index.html?${q}`);
  go(query);
  return {
    go,
    close() {
      for (const cb of closers) cb();
      webview.destroy();
      discardQuit(); // destroying a webview asks the OS loop to end; the other windows still need it
    },
  };
}

const loop = runEventLoop(); // the OS loop on a Bun timer: Bun's own loop stays alive on this thread, so the backend can live here
const names = (w: string, panels: string[]) => [w, ...panels.map((p) => `${w}-${p}`)];
const pick = (r: Row | undefined) => (r ? [r.transport, r["call/stream/signal"], r.followed, r["other key"], r.write, r.stale, r.invalid, r["nudged (me only)"], r.progress, r["stops early"], r["seen as"], r.pickFile, r.range] : "no row");
const file = `206, 10 of ${bigSize} bytes, first is 2`;
const live = ["yes/yes/yes", "1,2,3", "1", "rev 2", "CONFLICT", "BAD_INPUT", 1, "0,50,100", true];
const check = (who: string[]) => {
  for (const w of who) {
    const [win, frame] = w.split("-") as [string, string | undefined];
    const window = win.replace(/r$/, "");
    const r = reports.get(w);
    if (r?.error) failures.push(`${w}: the page failed: ${r.error}`);
    // the top document owns the bridge and sees the shell's own service; an iframe is relayed and sees what it was allowed
    expect(w, pick(r?.row), [frame ? "frame" : "native", ...live, ["native", window, frame].filter(Boolean).join(":"), "UNSUPPORTED", file]);
    if (!frame) expect(`${w} can list windows and is among them`, r?.row?.windows.split(",").includes(window), true);
  }
};
const show = (title: string, who: string[]) => {
  console.log(`\n${title}`);
  console.table(Object.fromEntries(who.map((w) => [w, { ...(reports.get(w)?.row ?? { error: reports.get(w)?.error ?? "no report" }), "shared profile": reports.get(w)?.shared }])));
};

// ── 1. two windows, three iframes each, one backend ──
const first = [...names("w1", ["a", "b", "c"]), ...names("w2", ["a", "b", "c"])];
everyone = first;
const w1 = openWindow("w1", "mode=window&who=w1&panels=3");
const w2 = openWindow("w2", "mode=window&who=w2&panels=3");
if (!(await reported(first))) failures.push(`no report within 45 s from: ${first.filter((w) => !reports.has(w)).join(", ")}`);
show("Two real windows, three real iframes each, one backend in this process:", first);
check(first);
for (const w of first) expect(`${w} follows the shared profile`, reports.get(w)?.shared, "1,2");
expect("connected clients: one per window, whatever the number of iframes", app.backend.clients.map((c) => c.window).sort(), ["w1", "w2"]);

// ── 2. a new document in the same window: no native "navigated" hook is used; the page's hello is enough ──
const before = app.backend.clients.find((c) => c.window === "w1")?.id;
w1.go("mode=window&who=w1r&panels=1");
const second = names("w1r", ["a"]);
if (!(await reported(second))) failures.push(`after navigating w1, no report from: ${second.filter((w) => !reports.has(w)).join(", ")}`);
show("Window w1 navigated to a new document:", second);
check(second);
expect("the old document of w1 was dropped", gone.includes(before ?? "?"), true);
expect("w1 is one client again", app.backend.clients.filter((c) => c.window === "w1").length, 1);

// ── 3. close a window: the loop, the other window's bridge and its relay keep working ──
w1.close();
w2.go("mode=window&who=w2r&panels=1");
const third = names("w2r", ["a"]);
if (!(await reported(third))) failures.push(`after closing w1, no report from: ${third.filter((w) => !reports.has(w)).join(", ")}`);
show("Window w1 closed; window w2 navigated and ran again:", third);
check(third);
expect("only w2 is connected", app.backend.clients.map((c) => c.window), ["w2"]);

w2.close();
quitEventLoop();
await loop;
await fileServer.stop(true);
await unlink(bigPath);
for (const f of failures) console.error(`FAIL ${f}`);
console.log(failures.length ? "native.ts: FAILED" : "native.ts: two real windows with three real iframes each, a navigation and a closed window all behaved as documented, with no change to the C++ library");
process.exit(failures.length ? 1 : 0);
