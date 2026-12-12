// Real Headless Browser Verification Suite (Bun + Real Chrome/Edge DOM)
// Bundles sweetipc.ts for the browser and proves:
//   1. Real browser fetch/SSE/WebSocket across HTTP-only, SSE-only, HTTP+SSE, and WS-only
//   2. 2 real browser windows × 3 real DOM <iframe> elements (8 live views, 2 sockets total)
//      using real MessageChannel + window.parent.postMessage, frame-level targeting,
//      allowlist enforcement, and single-iframe detach isolation.
//
// Run: bun docs/ipc-proposal/snapshots/lets-finish-this/neon/with-integrated-ideas/browser-verify.ts

import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IpcError,
  call,
  createBackend,
  current,
  defineService,
  implement,
  signal,
  stream,
  type ClientInfo,
} from "./sweetipc";

interface Note {
  id: string;
  title: string;
  rev: number;
}

const Notes = defineService("notes", {
  get: call<{ id: string }, Note>(),
  rename: call<{ id: string; title: string; ifRev: number }, Note>(),
  whoami: call<void, ClientInfo>(),
  pingCaller: call<{ msg: string }, { ok: true }>(),
  changed: signal<{ noteId: string }, Note>(),
  notice: signal<{ text: string }>(),
  privatePing: signal<{ msg: string }>(),
  countdown: stream<{ n: number }, { step: number }>(),
});

function findBrowser(): string | null {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function main() {
  const browserBin = findBrowser();
  if (!browserBin) {
    throw new Error("No Chrome or Edge binary found on this machine");
  }

  // Bundle the ACTUAL sweetipc.ts library for the browser (proves zero Node/Bun runtime leakage in browser client)
  const entryTmp = join(tmpdir(), `sweetipc-browser-entry-${crypto.randomUUID()}.ts`);
  const sweetipcPath = join(import.meta.dir, "sweetipc.ts").replaceAll("\\", "/");
  await Bun.write(
    entryTmp,
    `export {
      defineService, call, signal, stream, createIpc, IpcError, isIpcError,
      httpTransport, sseTransport, wsTransport, customRoutes, onCall, via, Shell
    } from "${sweetipcPath}";\n`,
  );
  const built = await Bun.build({
    entrypoints: [entryTmp],
    target: "browser",
    format: "esm",
    minify: true,
  });
  try { rmSync(entryTmp); } catch {}
  if (!built.success || !built.outputs[0]) {
    throw new Error(`Browser bundle failed: ${built.logs.map((l) => l.message).join("\n")}`);
  }
  const clientBundleJs = await built.outputs[0].text();
  const gzipBytes = Bun.gzipSync(new TextEncoder().encode(clientBundleJs)).byteLength;
  console.log(`Browser client bundle: ${clientBundleJs.length} bytes minified (${gzipBytes} bytes gzipped)`);

  // Shared backend state
  const store = new Map<string, Note>([
    ["skyrim", { id: "skyrim", title: "Load Order", rev: 1 }],
  ]);
  const dirty = new Map<string, Set<() => void>>();
  const markDirty = (id: string) => {
    for (const fn of dirty.get(id) ?? []) fn();
  };

  const notesImpl = implement(Notes, ({ emitTo }) => ({
    get({ id }) {
      const n = store.get(id);
      if (!n) throw new IpcError("NOT_FOUND", id);
      return { ...n };
    },
    rename({ id, title, ifRev }) {
      const prev = store.get(id);
      if (!prev) throw new IpcError("NOT_FOUND", id);
      if (prev.rev !== ifRev) throw new IpcError("CONFLICT", "stale");
      const next: Note = { id, title, rev: prev.rev + 1 };
      store.set(id, next);
      markDirty(id);
      return { ...next };
    },
    whoami(_in, ctx) {
      return ctx.client;
    },
    pingCaller({ msg }, ctx) {
      emitTo(ctx.client.id).privatePing({ msg });
      return { ok: true as const };
    },
    changed({ noteId }, ctx, out) {
      return current<Note>({
        listen: (cb) => {
          let s = dirty.get(noteId);
          if (!s) {
            s = new Set();
            dirty.set(noteId, s);
          }
          s.add(cb);
          return () => s!.delete(cb);
        },
        read: async () => ({ ...store.get(noteId)! }),
        out,
        signal: ctx.signal,
      });
    },
    async *countdown({ n }) {
      for (let i = 1; i <= n; i++) yield { step: i };
    },
  }));

  const backend = createBackend([notesImpl]);
  const webHttp = backend.web({ base: "/ipc-http", http: true, sse: false, ws: false });
  const webSse = backend.web({ base: "/ipc-sse", http: false, sse: true, ws: false });
  const webHttpSse = backend.web({ base: "/ipc-http-sse", http: true, sse: true, ws: false });
  const webWs = backend.web({ base: "/ipc-ws", http: false, sse: false, ws: true });

  type Report = { ok: boolean; details?: unknown; error?: string };
  let wsUpgradesForPanels = 0;
  let resolveTransports!: (r: Report) => void;
  const transportsDone = new Promise<Report>((r) => (resolveTransports = r));

  const windowReports = new Map<string, Report>();
  let resolveWinA!: () => void;
  let resolveWinB!: () => void;
  const winAReady = new Promise<void>((r) => (resolveWinA = r));
  const winBReady = new Promise<void>((r) => (resolveWinB = r));
  let resolvePanelsDone!: () => void;
  const panelsDone = new Promise<void>((r) => (resolvePanelsDone = r));

  const transportsHtml = `<!doctype html><html><body><script type="module">
    import { defineService, call, signal, stream, createIpc, isIpcError } from "/sweetipc.js";
    const Notes = defineService("notes", {
      get: call(), rename: call(), whoami: call(), pingCaller: call(),
      changed: signal(), notice: signal(), privatePing: signal(), countdown: stream(),
    });
    const assert = (c, m) => { if (!c) throw new Error("ASSERT: " + m); };
    const unhandled = [];
    window.addEventListener("unhandledrejection", (ev) => unhandled.push(String(ev.reason)));
    const waitFor = async (fn, ms = 3000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (fn()) return; await new Promise(r => setTimeout(r, 15)); }
      throw new Error("Timeout waiting for condition");
    };

    (async () => {
      // 1. HTTP-only in real browser fetch (plus ignored failing sub.ready -> 0 unhandledrejection!)
      const httpIpc = createIpc({ url: "/ipc-http" });
      await httpIpc.ready;
      assert(httpIpc.has(Notes.get) && httpIpc.has(Notes.countdown) && !httpIpc.has(Notes.changed), "http-only caps");
      const unsupportedSub = httpIpc.use(Notes).on.changed({ noteId: "skyrim" }, () => {});
      assert(isIpcError(await unsupportedSub.closed, "UNSUPPORTED"), "http-only sub closes UNSUPPORTED");
      const n1 = await httpIpc.use(Notes).get({ id: "skyrim" });
      assert(n1.rev === 1, "http get rev 1");
      const steps = [];
      for await (const s of httpIpc.use(Notes).countdown({ n: 3 })) steps.push(s.step);
      assert(steps.join(",") === "1,2,3", "http NDJSON stream");
      httpIpc.close();

      // 2. SSE-only in real browser fetch stream (with await sub.ready!)
      const sseIpc = createIpc({ url: "/ipc-sse" });
      await sseIpc.ready;
      assert(!sseIpc.has(Notes.get) && sseIpc.has(Notes.changed), "sse-only caps");
      const sseSeen = [];
      const offSse = sseIpc.use(Notes).on.changed({ noteId: "skyrim" }, (v) => sseSeen.push(v));
      await offSse.ready;
      await waitFor(() => sseSeen.length === 1);
      offSse();
      sseIpc.close();

      // 3. HTTP + multiplexed SSE + x-ipc-client caller targeting in real browser (with await sub.ready!)
      const hsIpc = createIpc({ url: "/ipc-http-sse" });
      await hsIpc.ready;
      const hsSeen = [];
      const priv = [];
      const offHs = hsIpc.use(Notes).on.changed({ noteId: "skyrim" }, (v) => hsSeen.push(v));
      const offPriv = hsIpc.use(Notes).on.privatePing((p) => priv.push(p.msg));
      await Promise.all([offHs.ready, offPriv.ready]);
      await waitFor(() => hsSeen.length === 1);
      await hsIpc.use(Notes).rename({ id: "skyrim", title: "Browser HTTP+SSE", ifRev: 1 });
      await waitFor(() => hsSeen.some(x => x.rev === 2));
      await hsIpc.use(Notes).pingCaller({ msg: "browser-caller-ok" });
      await waitFor(() => priv[0] === "browser-caller-ok");
      offHs(); offPriv();
      hsIpc.close();

      // 4. WebSocket-only in real browser WebSocket (with await sub.ready!)
      const wsIpc = createIpc({ url: "/ipc-ws" });
      await wsIpc.ready;
      const wsSeen = [];
      const offWs = wsIpc.use(Notes).on.changed({ noteId: "skyrim" }, (v) => wsSeen.push(v));
      await offWs.ready;
      await waitFor(() => wsSeen.length === 1);
      await wsIpc.use(Notes).rename({ id: "skyrim", title: "Browser WS", ifRev: 2 });
      await waitFor(() => wsSeen.some(x => x.rev === 3));
      offWs();
      wsIpc.close();

      await new Promise((r) => setTimeout(r, 30));
      assert(unhandled.length === 0, "Browser had unhandled rejections: " + unhandled.join("; "));

      await fetch("/report/transports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true, details: { httpSteps: steps, finalRev: 3 } }),
      });
    })().catch(async (e) => {
      await fetch("/report/transports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: false, error: String(e && e.stack || e) }),
      });
    });
  </script></body></html>`;

  const iframeHtml = `<!doctype html><html><body><script type="module">
    import { defineService, call, signal, stream, createIpc, isIpcError } from "/sweetipc.js";
    const Notes = defineService("notes", {
      get: call(), rename: call(), whoami: call(),
      changed: signal(), notice: signal(),
    });
    const frameParam = new URLSearchParams(location.search).get("name");
    const ipc = createIpc({ url: "/ipc-ws" }); // attaches to parent MessagePort automatically!
    await ipc.ready;
    const notes = ipc.use(Notes);
    const seenRevs = [];
    const notices = [];
    const subChanged = notes.on.changed({ noteId: "skyrim" }, (n) => seenRevs.push(n.rev));
    const subNotice = notes.on.notice((p) => notices.push(p.text));
    await Promise.all([subChanged.ready, subNotice.ready]);

    let allowedGet = false;
    let deniedRename = false;
    let who = null;
    try {
      const g = await notes.get({ id: "skyrim" });
      allowedGet = g && g.id === "skyrim";
    } catch {}
    if (ipc.has(Notes.whoami)) {
      who = await notes.whoami();
    }
    if (!ipc.has(Notes.rename)) {
      try {
        await ipc.call("notes.rename", { id: "skyrim", title: "nope", ifRev: 1 });
      } catch (e) {
        deniedRename = isIpcError(e, "UNSUPPORTED");
      }
    }
    window.__iframeState = () => ({ frameParam, allowedGet, deniedRename, who, seenRevs, notices, hasRename: ipc.has(Notes.rename) });
    window.parent.postMessage({ childReady: frameParam }, location.origin);
  </script></body></html>`;

  const parentWindowHtml = (winName: string) => `<!doctype html><html><body><script type="module">
    import { defineService, call, signal, stream, createIpc } from "/sweetipc.js";
    const Notes = defineService("notes", {
      get: call(), rename: call(), whoami: call(),
      changed: signal(), notice: signal(),
    });
    const winName = ${JSON.stringify(winName)};
    const ipc = createIpc({ url: "/ipc-ws" });
    await ipc.ready;

    const myNotices = [];
    const myRevs = [];
    ipc.use(Notes).on.notice((p) => myNotices.push(p.text));
    ipc.use(Notes).on.changed({ noteId: "skyrim" }, (n) => myRevs.push(n.rev));

    const readyChildren = new Set();
    window.addEventListener("message", (ev) => {
      if (ev.data && ev.data.childReady) readyChildren.add(ev.data.childReady);
    });

    const frames = {};
    const detaches = {};
    for (const idx of [1, 2, 3]) {
      const fName = winName + "-iframe-" + idx;
      const el = document.createElement("iframe");
      el.dataset.ipcFrame = fName;
      const only = (winName === "B" && idx === 3) ? [Notes.get, Notes.changed, Notes.notice] : undefined;
      detaches[fName] = ipc.relayIframe(el, { name: fName, only });
      el.src = "/iframe?name=" + encodeURIComponent(fName);
      document.body.appendChild(el);
      frames[fName] = el;
    }

    const waitFor = async (fn, ms = 5000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (fn()) return; await new Promise(r => setTimeout(r, 20)); }
      throw new Error(winName + ": timeout");
    };

    try {
      await waitFor(() => readyChildren.size === 3);
      // Wait for all 3 iframes to receive initial snapshot rev 3
      await waitFor(() => Object.values(frames).every(el => el.contentWindow.__iframeState().seenRevs.includes(3)));
      await fetch("/panel-ready/" + winName, { method: "POST" });

      // Wait for server-triggered rev 4 + targeted notices
      await waitFor(() => myRevs.includes(4) && Object.values(frames).every(el => el.contentWindow.__iframeState().seenRevs.includes(4)));
      await waitFor(() => myNotices.includes("main-only"));

      const snapBeforeDetach = {};
      for (const [k, el] of Object.entries(frames)) snapBeforeDetach[k] = el.contentWindow.__iframeState();

      // Window A detaches ONLY A-iframe-2 and removes it from DOM
      if (winName === "A") {
        detaches["A-iframe-2"]();
        frames["A-iframe-2"].remove();
        await fetch("/panel-detached/A-iframe-2", { method: "POST" });
      }

      // Wait for rev 5 after detach
      await waitFor(() => myRevs.includes(5));
      if (winName === "A") {
        await waitFor(() => frames["A-iframe-1"].contentWindow.__iframeState().seenRevs.includes(5));
      } else {
        await waitFor(() => Object.values(frames).every(el => el.contentWindow.__iframeState().seenRevs.includes(5)));
      }

      await fetch("/report/win/" + winName, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ok: true,
          details: {
            myNotices,
            myRevs,
            snapBeforeDetach,
            a1FinalRevs: winName === "A" ? frames["A-iframe-1"].contentWindow.__iframeState().seenRevs : undefined,
          },
        }),
      });
    } catch (e) {
      await fetch("/report/win/" + winName, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: false, error: String(e && e.stack || e) }),
      });
    }
  </script></body></html>`;

  let resolveDetached!: () => void;
  const detachedSignal = new Promise<void>((r) => (resolveDetached = r));
  let panelPhase = false;

  const server = Bun.serve({
    port: 0,
    async fetch(req, s) {
      const u = new URL(req.url);
      if (u.pathname === "/sweetipc.js") {
        return new Response(clientBundleJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
      }
      if (u.pathname === "/test-transports") {
        return new Response(transportsHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (u.pathname === "/iframe") {
        return new Response(iframeHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (u.pathname === "/test-window") {
        const w = u.searchParams.get("win") || "A";
        return new Response(parentWindowHtml(w), { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (u.pathname === "/report/transports" && req.method === "POST") {
        resolveTransports((await req.json()) as Report);
        return new Response("ok");
      }
      if (u.pathname === "/panel-ready/A" && req.method === "POST") {
        resolveWinA();
        return new Response("ok");
      }
      if (u.pathname === "/panel-ready/B" && req.method === "POST") {
        resolveWinB();
        return new Response("ok");
      }
      if (u.pathname === "/panel-detached/A-iframe-2" && req.method === "POST") {
        resolveDetached();
        return new Response("ok");
      }
      if (u.pathname.startsWith("/report/win/") && req.method === "POST") {
        const w = u.pathname.slice("/report/win/".length);
        windowReports.set(w, (await req.json()) as any);
        if (windowReports.size === 2) resolvePanelsDone();
        return new Response("ok");
      }
      if (webHttp.match(req)) return webHttp.fetch(req, s);
      if (webSse.match(req)) return webSse.fetch(req, s);
      if (webHttpSse.match(req)) return webHttpSse.fetch(req, s);
      if (webWs.match(req)) {
        if (panelPhase && u.pathname === "/ipc-ws/ws") wsUpgradesForPanels++;
        return webWs.fetch(req, s);
      }
      return new Response("not found", { status: 404 });
    },
    websocket: webWs.websocket as any,
  });

  const base = `http://127.0.0.1:${server.port}`;
  const procs: Array<{ proc: ReturnType<typeof Bun.spawn>; profileDir: string }> = [];

  const launchHeadless = (url: string) => {
    const profileDir = join(tmpdir(), `sweetipc-chrome-${crypto.randomUUID().slice(0, 8)}`);
    const proc = Bun.spawn(
      [
        browserBin,
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${profileDir}`,
        url,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    procs.push({ proc, profileDir });
    return proc;
  };

  const killAllBrowsers = async () => {
    for (const item of procs.splice(0)) {
      try { item.proc.kill(); } catch {}
      await item.proc.exited.catch(() => {});
      try { rmSync(item.profileDir, { recursive: true, force: true }); } catch {}
    }
  };

  try {
    // Phase 1: Real browser transport matrix (HTTP-only, SSE-only, HTTP+SSE, WS-only)
    launchHeadless(`${base}/test-transports`);
    const transportReport = await Promise.race([
      transportsDone,
      Bun.sleep(15_000).then((): never => { throw new Error("Timed out waiting for Chrome transport tests"); }),
    ]);
    await killAllBrowsers();
    if (!transportReport.ok) {
      throw new Error(`Browser transport test failed: ${transportReport.error}`);
    }
    console.log("✓ Browser Phase 1 (real Chrome): HTTP-only, SSE-only, HTTP+SSE + x-ipc-client, WS-only all passed!");

    // Phase 2: 2 isolated real Chrome windows × 3 real DOM <iframe>s (8 live views, 2 WS connections total!)
    panelPhase = true;
    launchHeadless(`${base}/test-window?win=A`);
    launchHeadless(`${base}/test-window?win=B`);
    await Promise.race([
      Promise.all([winAReady, winBReady]),
      Bun.sleep(15_000).then(() => { throw new Error("Timed out waiting for both Chrome windows + 6 iframes"); }),
    ]);

    // Server verifies 8 live endpoints over just 2 WebSocket upgrades!
    const clientsBefore = backend.clients();
    if (wsUpgradesForPanels !== 2) {
      throw new Error(`Expected exactly 2 WebSocket upgrades for 8 views (2 windows × 3 iframes), got ${wsUpgradesForPanels}`);
    }
    if (clientsBefore.length !== 8) {
      throw new Error(`Expected 8 registered backend clients (2 windows + 6 iframes), got ${clientsBefore.length}`);
    }

    // Trigger rev 4 + targeted single-iframe emit + main-frames-only emit!
    store.set("skyrim", { id: "skyrim", title: "Rev 4 Broadcast", rev: 4 });
    markDirty("skyrim");
    backend.emitTo((c) => c.frame === "A-iframe-2", Notes.notice, { text: "only-A-iframe-2" });
    backend.emitTo((c) => !c.frame, Notes.notice, { text: "main-only" });

    await Promise.race([
      detachedSignal,
      Bun.sleep(10_000).then(() => { throw new Error("Timed out waiting for A-iframe-2 detach"); }),
    ]);
    // Wait briefly for frame_close to drop A-iframe-2 from backend.clients()
    const t0 = Date.now();
    while (backend.clients().length !== 7 && Date.now() - t0 < 2000) await Bun.sleep(15);
    if (backend.clients().length !== 7) {
      throw new Error(`Expected 7 clients after A-iframe-2 frame_close, got ${backend.clients().length}`);
    }

    // Trigger rev 5 -> remaining 7 views receive it!
    store.set("skyrim", { id: "skyrim", title: "Rev 5 Post-Detach", rev: 5 });
    markDirty("skyrim");

    await Promise.race([
      panelsDone,
      Bun.sleep(15_000).then(() => { throw new Error("Timed out waiting for Chrome panel reports"); }),
    ]);

    const repA = windowReports.get("A") as any;
    const repB = windowReports.get("B") as any;
    if (!repA?.ok || !repB?.ok) {
      throw new Error(`Chrome panel failure: A=${JSON.stringify(repA)} B=${JSON.stringify(repB)}`);
    }

    // Verify exact targeting and allowlist from real Chrome DOM state!
    const a2 = repA.details.snapBeforeDetach["A-iframe-2"];
    const a1 = repA.details.snapBeforeDetach["A-iframe-1"];
    const b3 = repB.details.snapBeforeDetach["B-iframe-3"];
    if (a2.notices.join(",") !== "only-A-iframe-2") {
      throw new Error(`A-iframe-2 expected only-A-iframe-2, got ${JSON.stringify(a2.notices)}`);
    }
    if (a1.notices.length !== 0) {
      throw new Error(`A-iframe-1 should have 0 notices, got ${JSON.stringify(a1.notices)}`);
    }
    if (repA.details.myNotices.join(",") !== "main-only" || repB.details.myNotices.join(",") !== "main-only") {
      throw new Error(`Main windows should get only main-only notice`);
    }
    if (!b3.allowedGet || b3.hasRename || !b3.deniedRename) {
      throw new Error(`B-iframe-3 allowlist enforcement failed: ${JSON.stringify(b3)}`);
    }
    if (!repA.details.a1FinalRevs.includes(5)) {
      throw new Error(`Sibling A-iframe-1 missed rev 5 after A-iframe-2 detached`);
    }

    console.log("✓ Browser Phase 2 (real Chrome): 2 windows × 3 real DOM <iframe>s (8 views, 2 sockets), frame targeting, allowlist & frame_close isolation passed! 🔥");
  } finally {
    await killAllBrowsers();
    server.stop(true);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
