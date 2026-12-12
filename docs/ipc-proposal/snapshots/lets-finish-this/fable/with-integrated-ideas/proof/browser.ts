// Proof 2 of 3: a real browser. Real fetch, real event streams, real WebSockets, real iframes.
//
//   bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/browser.ts
//
// Starts a Bun server on a loopback port the OS picks, starts headless Edge or Chrome three
// times with throwaway profiles, and waits for the pages to report:
//
//   one page     tries plain HTTP, SSE only, HTTP + SSE, WebSocket, and HTTP calls + WS signals;
//   window A     connects over HTTP + SSE and relays for three iframes;
//   window B     connects over a WebSocket and relays for three iframes.
//
// All eight documents of the two windows follow one shared profile on one backend. The browsers
// are ended by the process id this script started, and their profile folders are removed.
// BROWSER=<path> picks another Chromium-based browser.

import { existsSync } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Profiles, makeApp } from "./app.ts";
import type { Row } from "./app.ts";

const here = dirname(Bun.fileURLToPath(import.meta.url));
const failures: string[] = [];
const expect = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const browser = [process.env.BROWSER, "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(
  (p) => p && existsSync(p),
);
if (!browser) {
  console.error("browser.ts: no Chromium-based browser found; set BROWSER to one");
  process.exit(2);
}

const bigPath = join(tmpdir(), `ipc-proof-${crypto.randomUUID()}.bin`);
const bigSize = 1 << 20;
await Bun.write(bigPath, Uint8Array.from({ length: bigSize }, (_, i) => i % 251));

const app = makeApp({ bigFile: { path: bigPath, size: bigSize } });
const mounts = {
  plain: app.backend.web({ base: "/plain", events: false, ws: false, only: [Profiles] }),
  events: app.backend.web({ base: "/events", ws: false, only: [Profiles] }),
  full: app.backend.web({ base: "/full", only: [Profiles] }),
};

// The pages load the same TypeScript files this script imports, with the types stripped.
const transpiler = new Bun.Transpiler({ loader: "ts", target: "browser" });
const script = async (name: string) => new Response(transpiler.transformSync(await Bun.file(join(here, name)).text()), { headers: { "content-type": "text/javascript" } });
const html = new Response(`<!doctype html><meta charset="utf-8"><title>ipc proof</title><body><script type="module" src="/page.ts"></script>`, { headers: { "content-type": "text/html" } });

const windows = ["A", "B"];
const everyone = windows.flatMap((w) => [w, `${w}-a`, `${w}-b`, `${w}-c`]);
const joined = new Set<string>();
type Report = { row?: Row; rows?: Record<string, Row>; shared?: string; error?: string };
const reports = new Map<string, Report>();
let done!: () => void;
const allReported = new Promise<void>((r) => (done = r));

function edit(profileId: string) {
  const current = app.read(profileId);
  return app.setEnabled({ profileId, modId: "from-another-window", enabled: true, ifRev: current.rev });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (process.env.VERBOSE) console.error(req.method, url.pathname + url.search);
    for (const mount of Object.values(mounts)) if (mount.match(req)) return mount.fetch(req, srv);
    if (url.pathname === "/page.ts" || url.pathname === "/app.ts" || url.pathname === "/ipc.ts") return script(url.pathname.slice(1));
    if (url.pathname === "/" || url.pathname === "/index.html") return html.clone();
    if (url.pathname.startsWith("/harness/")) {
      const payload = (await req.json()) as { who: string; profileId: string } & Report;
      const kind = url.pathname.slice("/harness/".length);
      if (kind === "log" && process.env.VERBOSE) console.error("[page]", payload);
      if (kind === "edit") edit(payload.profileId);
      if (kind === "joined") {
        joined.add(payload.who);
        if (everyone.every((w) => joined.has(w))) edit("shared"); // one edit, after all eight documents are following
      }
      if (kind === "report") {
        reports.set(payload.who, payload);
        if (["matrix", ...everyone].every((w) => reports.has(w))) done();
      }
      return Response.json(null);
    }
    return new Response("not found", { status: 404 });
  },
  websocket: mounts.full.websocket as never,
});
const origin = `http://127.0.0.1:${server.port}`;

const pages = [`${origin}/?mode=matrix&who=matrix&url=/full`, `${origin}/?mode=window&who=A&panels=3&url=/events`, `${origin}/?mode=window&who=B&panels=3&url=/full`];
const started: { proc: ReturnType<typeof Bun.spawn>; profile: string }[] = [];
for (const page of pages) {
  const profile = await mkdtemp(join(tmpdir(), "ipc-proof-browser-"));
  const proc = Bun.spawn([browser, "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", `--user-data-dir=${profile}`, page], { stdout: "ignore", stderr: "ignore" });
  started.push({ proc, profile });
}

const timedOut = await Promise.race([allReported.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 60_000))]);

// End only what this script started. The process it spawned hands over to another one and exits, so the browser's
// real processes are found by the throwaway profile folder on their command line, which nothing else can have.
for (const { proc, profile } of started) {
  proc.kill();
  await proc.exited;
  const mark = profile.split(/[\\/]/).pop() as string;
  const sweep =
    process.platform === "win32"
      ? ["powershell.exe", "-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${mark}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`]
      : ["pkill", "-f", mark];
  await Bun.spawn(sweep, { stdout: "ignore", stderr: "ignore" }).exited;
}
await server.stop(true);
await unlink(bigPath);
for (const { profile } of started) {
  console.log(`removing the throwaway browser profile ${profile}`);
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await rm(profile, { recursive: true, force: true }).then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 250)); // the browser's helpers let go of their files a moment after it exits
  }
  if (existsSync(profile)) console.log(`  still there, remove it by hand: ${profile}`);
}

if (timedOut) failures.push(`no report within 60 s from: ${["matrix", ...everyone].filter((w) => !reports.has(w)).join(", ")}`);

const pick = (r: Row | undefined) => (r ? [r.transport, r["call/stream/signal"], r.followed, r["other key"], r.write, r.stale, r.invalid, r["nudged (me only)"], r.progress, r["stops early"], r["seen as"], r.pickFile, r.range] : "no row");
const file = `206, 10 of ${bigSize} bytes, first is 2`;
const live = ["yes/yes/yes", "1,2,3", "1", "rev 2", "CONFLICT", "BAD_INPUT", 1, "0,50,100", true];

const matrix = reports.get("matrix")?.rows ?? {};
console.log(`\nIn ${browser}\n\nOne page, each web transport in turn:`);
console.table(matrix);
expect("1", pick(matrix["1 plain HTTP"]), ["http", "yes/yes/no", "1,3", "-", "rev 2", "CONFLICT", "BAD_INPUT", 0, "0,50,100", true, "http", "UNSUPPORTED", file]);
expect("2", pick(matrix["2 SSE only"]), ["sse", "no/no/yes", "1,2", "1", "-", "-", "-", 0, "-", "-", "http", "UNSUPPORTED", "-"]);
expect("3", pick(matrix["3 HTTP + SSE"]), ["http+sse", ...live, "http", "UNSUPPORTED", file]);
expect("4", pick(matrix["4 WebSocket"]), ["ws", ...live, "ws", "UNSUPPORTED", file]);
expect("5", pick(matrix["5 HTTP calls + WS signals"]), ["http+ws", ...live, "http", "UNSUPPORTED", file]);

console.log("\nTwo windows, three iframes each, one backend:");
console.table(Object.fromEntries(everyone.map((w) => [w, { ...(reports.get(w)?.row ?? { error: reports.get(w)?.error ?? "no report" }), "shared profile": reports.get(w)?.shared }])));
for (const w of everyone) {
  const [win, frame] = w.split("-");
  const top = win === "A" ? "http+sse" : "ws"; // window A's three iframes ride its one event stream; window B's ride its one socket
  const seenAs = [win === "A" ? "http" : "ws", frame].filter(Boolean).join(":");
  expect(w, pick(reports.get(w)?.row), [frame ? "frame" : top, ...live, seenAs, "UNSUPPORTED", file]);
  expect(`${w} follows the shared profile`, reports.get(w)?.shared, "1,2");
}

for (const f of failures) console.error(`FAIL ${f}`);
console.log(failures.length ? "browser.ts: FAILED" : "browser.ts: five web transports, and two windows with three real iframes each on one backend, behaved as documented");
process.exit(failures.length ? 1 : 0);
