// Executable Bun verification suite for @n1h/sweetipc (15 end-to-end scenarios)
// Run: bun docs/ipc-proposal/snapshots/lets-finish-this/neon/with-integrated-ideas/verify.ts

import {
  IpcError,
  Shell,
  acquireSingleInstance,
  call,
  createBackend,
  createIpc,
  createMemoryPipePair,
  current,
  customRoutes,
  defineService,
  httpTransport,
  implement,
  isIpcError,
  memoryTransport,
  onCall,
  pipeTransport,
  signal,
  sseTransport,
  stream,
  via,
  wsTransport,
  type ClientInfo,
  type IpcClient,
  type ParseSchema,
  type StandardSchemaV1,
} from "./sweetipc";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ============================================================================
// Shared Contracts (the exact code a real app shares across web & desktop)
// ============================================================================

interface Note {
  id: string;
  title: string;
  rev: number;
}

// Tiny zero-dep Standard Schema v1 validator (same protocol as Zod v3.24+/v4, Valibot, ArkType)
const RenameInputSchema: StandardSchemaV1<{ id: string; title: string; ifRev?: number }> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate(value) {
      if (!value || typeof value !== "object") return { issues: [{ message: "expected object" }] };
      const v = value as Record<string, unknown>;
      if (typeof v.id !== "string" || v.id.length === 0) return { issues: [{ message: "id required" }] };
      if (typeof v.title !== "string" || v.title.trim().length === 0) return { issues: [{ message: "title non-empty" }] };
      if (v.ifRev !== undefined && (typeof v.ifRev !== "number" || !Number.isInteger(v.ifRev))) {
        return { issues: [{ message: "ifRev must be integer" }] };
      }
      return { value: { id: v.id, title: v.title.trim(), ifRev: v.ifRev as number | undefined } };
    },
  },
};

// Tiny { parse } validator (works with older Zod or custom parsers)
const GetInputSchema: ParseSchema<{ id: string }> = {
  parse(value) {
    if (!value || typeof value !== "object" || typeof (value as { id?: unknown }).id !== "string") {
      throw new Error("expected { id: string }");
    }
    return { id: (value as { id: string }).id };
  },
};

const Notes = defineService("notes", {
  get: call(GetInputSchema),
  rename: call(RenameInputSchema),
  whoami: call<void, ClientInfo>(),
  pingCaller: call<{ msg: string }, { ok: true }>(),
  slowCall: call<{ ms: number }, { done: true }>(),
  crash: call<void, void>(),
  openFile: call<{ path: string }, { url: string }>(),

  // Topic-keyed snapshot-first signal
  changed: signal<{ noteId: string }, Note>(),
  // Zero-topic Qt-style signals
  notice: signal<{ text: string }>(),
  privatePing: signal<{ msg: string }>(),

  // Ordered typed JSON stream (works over HTTP NDJSON + Pipe with credit flow control)
  exportSteps: stream<{ count: number; delayMs?: number }, { step: number; pct: number }>(),
});

// ============================================================================
// Shared Backend Factory
// ============================================================================

function makeStoreAndBackend(opts: { requireToken?: string } = {}) {
  const store = new Map<string, Note>([
    ["n1", { id: "n1", title: "Initial One", rev: 1 }],
    ["n2", { id: "n2", title: "Initial Two", rev: 1 }],
  ]);
  const dirtyListeners = new Map<string, Set<() => void>>();
  const stats = {
    exportCancelledCount: 0,
    exportStartCount: 0,
    slowCallStartCount: 0,
    slowAbortedCount: 0,
    lastExportProduced: 0,
  };

  const markDirty = (id: string) => {
    for (const fn of dirtyListeners.get(id) ?? []) fn();
  };

  const notesImpl = implement(Notes, ({ emitTo }) => ({
    get({ id }) {
      const n = store.get(id);
      if (!n) throw new IpcError("NOT_FOUND", `No note ${id}`);
      return { ...n };
    },
    rename({ id, title, ifRev }) {
      const prev = store.get(id);
      if (!prev) throw new IpcError("NOT_FOUND", `No note ${id}`);
      if (ifRev !== undefined && prev.rev !== ifRev) {
        throw new IpcError("CONFLICT", `Stale rev ${ifRev}, current is ${prev.rev}`, {
          outcome: "rejected",
          data: { currentRev: prev.rev },
        });
      }
      const next: Note = { id, title, rev: prev.rev + 1 };
      store.set(id, next);
      markDirty(id);
      return { ...next };
    },
    whoami(_input, ctx) {
      return ctx.client;
    },
    pingCaller({ msg }, ctx) {
      emitTo(ctx.client.id).privatePing({ msg });
      return { ok: true as const };
    },
    async slowCall({ ms }, ctx) {
      stats.slowCallStartCount++;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        ctx.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            stats.slowAbortedCount++;
            reject(new IpcError("CANCELLED", "Aborted"));
          },
          { once: true },
        );
      });
      return { done: true as const };
    },
    crash() {
      throw new Error("boom-unhandled");
    },
    openFile({ path }, ctx) {
      return { url: ctx.fileUrl(path, { type: "application/octet-stream" }) };
    },
    // Race-free snapshot-first subscription using current()
    changed({ noteId }, ctx, out) {
      if (!store.has(noteId)) throw new IpcError("NOT_FOUND", `No note ${noteId}`);
      return current<Note>({
        listen: (dirty) => {
          let set = dirtyListeners.get(noteId);
          if (!set) {
            set = new Set();
            dirtyListeners.set(noteId, set);
          }
          set.add(dirty);
          return () => set!.delete(dirty);
        },
        read: async () => {
          const n = store.get(noteId);
          if (!n) throw new IpcError("NOT_FOUND", `No note ${noteId}`);
          return { ...n };
        },
        out,
        signal: ctx.signal,
      });
    },
    async *exportSteps({ count, delayMs = 0 }, ctx) {
      stats.exportStartCount++;
      stats.lastExportProduced = 0;
      try {
        for (let i = 1; i <= count; i++) {
          if (ctx.signal.aborted) break;
          if (delayMs > 0) {
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, delayMs);
              ctx.signal.addEventListener("abort", () => {
                clearTimeout(t);
                resolve();
              }, { once: true });
            });
          }
          if (ctx.signal.aborted) break;
          stats.lastExportProduced = i;
          yield { step: i, pct: Math.round((i / count) * 100) };
        }
      } finally {
        if (ctx.signal.aborted || stats.lastExportProduced < count) stats.exportCancelledCount++;
      }
    },
  }));

  const backend = createBackend([notesImpl], {
    context({ auth }) {
      if (opts.requireToken && auth.authorization !== `Bearer ${opts.requireToken}`) {
        throw new IpcError("UNAUTHENTICATED", "Missing or invalid bearer token");
      }
      return { user: opts.requireToken ? "purr" : "local" };
    },
  });

  return {
    backend,
    store,
    markDirty,
    stats,
  };
}

// ============================================================================
// ONE Shared Feature Function (zero transport imports, runs across all topologies)
// ============================================================================

async function runFeatureFlow(ipc: IpcClient, noteId: string) {
  await ipc.ready;
  const notes = ipc.use(Notes);
  const canWrite = ipc.has(Notes.rename);
  const canLive = ipc.has(Notes.changed);
  const canStream = ipc.has(Notes.exportSteps);

  const seen: Note[] = [];
  let stopLive: (() => void) | null = null;
  if (canLive) {
    stopLive = notes.on.changed({ noteId }, (n) => seen.push(n));
  }

  let initial: Note | null = null;
  if (ipc.has(Notes.get)) {
    initial = (await notes.get({ id: noteId })) as Note;
  }

  let saved: Note | null = null;
  if (canWrite && initial) {
    saved = (await notes.rename({ id: noteId, title: `${initial.title}!`, ifRev: initial.rev })) as Note;
  }

  const streamSteps: number[] = [];
  if (canStream) {
    for await (const item of notes.exportSteps({ count: 40, delayMs: 15 })) {
      streamSteps.push(item.step);
      if (item.step === 2) break; // early cancel test!
    }
  }

  return { canWrite, canLive, canStream, initial, saved, seen, streamSteps, stop: () => stopLive?.() };
}

// ============================================================================
// Test Helpers
// ============================================================================

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function waitFor(pred: () => boolean, timeoutMs = 2000, msg = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for: ${msg}`);
}

// ============================================================================
// Run All 15 Verification Scenarios
// ============================================================================

async function main() {
  const unhandledRejections: unknown[] = [];
  process.on("unhandledRejection", (reason) => {
    unhandledRejections.push(reason);
  });

  // 1. Plain HTTP JSON only (calls + NDJSON streams + honest signal=false)
  {
    const { backend, stats } = makeStoreAndBackend();
    const web = backend.web({ ws: false, sse: false });
    const server = Bun.serve({ port: 0, fetch: (req, s) => web.fetch(req, s) });
    const ipc = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
    try {
      const res = await runFeatureFlow(ipc, "n1");
      assert(res.canWrite && res.canStream && !res.canLive, "HTTP-only caps mismatch");
      assert(res.saved?.rev === 2 && res.saved.title === "Initial One!", "HTTP-only rename failed");
      assert(res.streamSteps.join(",") === "1,2", "HTTP NDJSON early break failed");
      await waitFor(() => stats.exportCancelledCount === 1, 1000, "HTTP NDJSON finally ran");

      // Honest UNSUPPORTED on signal & Shell
      const notes = ipc.use(Notes);
      const sub = notes.on.changed({ noteId: "n1" }, () => {});
      const subErr = await sub.closed;
      assert(isIpcError(subErr, "UNSUPPORTED") && subErr.outcome === "not-sent", "HTTP-only signal should close with UNSUPPORTED/not-sent");

      assert(!ipc.has(Shell.pickFiles), "Shell.pickFiles should be false on web");
      let shellErr: unknown;
      try {
        await ipc.use(Shell).pickFiles({});
      } catch (e) {
        shellErr = e;
      }
      assert(isIpcError(shellErr, "UNSUPPORTED") && shellErr.outcome === "not-sent", "Shell call should fail locally");

      // Stale rev -> CONFLICT with outcome: "rejected"
      let conflictErr: unknown;
      try {
        await notes.rename({ id: "n1", title: "Stale", ifRev: 1 });
      } catch (e) {
        conflictErr = e;
      }
      assert(isIpcError(conflictErr, "CONFLICT") && conflictErr.outcome === "rejected", "Expected CONFLICT/rejected");
    } finally {
      ipc.close();
      server.stop(true);
    }
    console.log("✓ 1. Plain HTTP JSON only (calls + NDJSON stream cancel + honest signal=false + CONFLICT)");
  }

  // 2. SSE only (pure GET, zero POST routes, snapshot-first + live push)
  {
    const { backend, store, markDirty } = makeStoreAndBackend();
    const web = backend.web({ http: false, ws: false, sse: true });
    const server = Bun.serve({ port: 0, fetch: (req, s) => web.fetch(req, s) });
    const ipc = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
    try {
      await ipc.ready;
      assert(!ipc.has(Notes.get) && !ipc.has(Notes.rename) && !ipc.has(Notes.exportSteps), "SSE-only should have no calls/streams");
      assert(ipc.has(Notes.changed) && ipc.has(Notes.notice), "SSE-only should support signals");

      const seen: Note[] = [];
      const off = ipc.use(Notes).on.changed({ noteId: "n1" }, (n) => seen.push(n));
      await waitFor(() => seen.length === 1, 1500, "SSE-only initial snapshot");
      assert(seen[0]!.rev === 1, "Initial snapshot rev should be 1");

      store.set("n1", { id: "n1", title: "Server Push", rev: 2 });
      markDirty("n1");
      await waitFor(() => seen.length === 2, 1500, "SSE-only live update");
      assert(seen[1]!.title === "Server Push" && seen[1]!.rev === 2, "SSE-only live payload mismatch");

      // Call fails locally without network
      let callErr: unknown;
      try {
        await ipc.use(Notes).get({ id: "n1" });
      } catch (e) {
        callErr = e;
      }
      assert(isIpcError(callErr, "UNSUPPORTED") && callErr.outcome === "not-sent", "SSE-only call should fail locally");
      off();
    } finally {
      ipc.close();
      server.stop(true);
    }
    console.log("✓ 2. SSE only (pure GET snapshot-first + live updates, calls cleanly UNSUPPORTED)");
  }

  // 3. HTTP JSON + 1-connection multiplexed SSE + x-ipc-client caller correlation
  {
    const { backend } = makeStoreAndBackend();
    const web = backend.web({ ws: false, http: true, sse: true });
    let sseOpenCount = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req, s) {
        if (new URL(req.url).pathname === "/ipc/events") sseOpenCount++;
        return web.fetch(req, s);
      },
    });
    const ipcA = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
    const ipcB = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
    try {
      await Promise.all([ipcA.ready, ipcB.ready]);
      assert(sseOpenCount === 2, `Expected 1 SSE per client (2 total), got ${sseOpenCount}`);

      const aN1: Note[] = [];
      const aN2: Note[] = [];
      const aPrivate: string[] = [];
      const bPrivate: string[] = [];
      const off1 = ipcA.use(Notes).on.changed({ noteId: "n1" }, (n) => aN1.push(n));
      const off2 = ipcA.use(Notes).on.changed({ noteId: "n2" }, (n) => aN2.push(n));
      const off3 = ipcA.use(Notes).on.privatePing((p) => aPrivate.push(p.msg));
      const off4 = ipcB.use(Notes).on.privatePing((p) => bPrivate.push(p.msg));

      await waitFor(() => aN1.length === 1 && aN2.length === 1, 1500, "both topic snapshots on 1 SSE stream");
      assert(sseOpenCount === 2, "Multiple topics must reuse the single multiplexed SSE stream!");

      // Rename n1 over HTTP -> updates n1 subscriber ONLY
      await ipcA.use(Notes).rename({ id: "n1", title: "Updated via HTTP", ifRev: 1 });
      await waitFor(() => aN1.length === 2, 1500, "HTTP write delivered over multiplexed SSE");
      assert(aN2.length === 1, "Unrelated topic n2 must not receive n1 updates");

      // Caller-only emit across HTTP POST -> SSE via x-ipc-client!
      await ipcA.use(Notes).pingCaller({ msg: "secret-for-A" });
      await waitFor(() => aPrivate.length === 1, 1500, "x-ipc-client correlated privatePing to A");
      await Bun.sleep(40);
      assert(aPrivate[0] === "secret-for-A" && bPrivate.length === 0, "Caller-only HTTP+SSE emit leaked or missed");

      off1();
      off2();
      off3();
      off4();
    } finally {
      ipcA.close();
      ipcB.close();
      server.stop(true);
    }
    console.log("✓ 3. HTTP + 1-connection multiplexed SSE + x-ipc-client caller targeting");
  }

  // 4. WebSocket only (zero HTTP routes + credit backpressure > 32 items + early cancel)
  {
    const { backend, stats } = makeStoreAndBackend();
    const web = backend.web({ http: false, sse: false, ws: true });
    const server = Bun.serve({
      port: 0,
      fetch: (req, s) => web.fetch(req, s),
      websocket: web.websocket as any,
    });
    const ipc = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
    try {
      const res = await runFeatureFlow(ipc, "n1");
      assert(res.canWrite && res.canLive && res.canStream, "WS-only should support all 3 kinds");
      await waitFor(() => res.seen.some((n) => n.rev === 2), 1500, "WS signal update");
      await waitFor(() => stats.exportCancelledCount === 1, 1000, "WS stream early-break finally");

      // Verify stream credit refill works cleanly past the 32-item initial window (80 items)
      let count = 0;
      for await (const item of ipc.use(Notes).exportSteps({ count: 80 })) {
        count++;
        assert(item.step === count, `Out-of-order stream item ${item.step}`);
      }
      assert(count === 80, `Expected 80 credit-paced items, got ${count}`);
      res.stop();
    } finally {
      ipc.close();
      server.stop(true);
    }
    console.log("✓ 4. WebSocket only (calls, topic signals, 80-item credit-paced stream + early cancel)");
  }

  // 5. Mixed explicit composition: HTTP calls + WebSocket signals
  {
    const { backend } = makeStoreAndBackend();
    const web = backend.web({ http: true, sse: false, ws: true });
    let httpCallHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req, s) {
        if (new URL(req.url).pathname.startsWith("/ipc/call/")) httpCallHits++;
        return web.fetch(req, s);
      },
      websocket: web.websocket as any,
    });
    const ipc = createIpc({
      transports: [
        httpTransport({ baseUrl: `http://127.0.0.1:${server.port}/ipc` }),
        wsTransport(`ws://127.0.0.1:${server.port}/ipc/ws`, { capabilities: { calls: false, streams: false, signals: true } }),
      ],
    });
    try {
      await ipc.ready;
      const seen: Note[] = [];
      const off = ipc.use(Notes).on.changed({ noteId: "n1" }, (n) => seen.push(n));
      await waitFor(() => seen.length === 1, 1500, "WS signal snapshot");
      await ipc.use(Notes).rename({ id: "n1", title: "Mixed Transport", ifRev: 1 });
      await waitFor(() => seen.length === 2, 1500, "WS signal received HTTP rename");
      assert(httpCallHits === 1, `Expected 1 HTTP call, got ${httpCallHits}`);
      off();
    } finally {
      ipc.close();
      server.stop(true);
    }
    console.log("✓ 5. Mixed explicit composition (HTTP calls + WebSocket signals)");
  }

  // 6. Legacy REST API wrapped via typed onCall + composed with SSE
  {
    const { backend, store, markDirty } = makeStoreAndBackend();
    const web = backend.web({ http: false, ws: false, sse: true });
    const server = Bun.serve({
      port: 0,
      async fetch(req, s) {
        const u = new URL(req.url);
        if (u.pathname.startsWith("/legacy/notes/")) {
          const id = u.pathname.slice("/legacy/notes/".length);
          const n = store.get(id);
          if (!n) return Response.json({ err: "missing" }, { status: 404 });
          if (req.method === "GET") return Response.json({ heading: n.title, ver: n.rev });
          if (req.method === "PATCH") {
            const body = (await req.json()) as { heading: string };
            const updated: Note = { id, title: body.heading, rev: n.rev + 1 };
            store.set(id, updated);
            markDirty(id);
            return Response.json({ heading: updated.title, ver: updated.rev });
          }
        }
        return web.fetch(req, s);
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const legacy = customRoutes("legacy-rest", [
      onCall(Notes.get, async ({ id }, { signal: sig }) => {
        const dto = (await (await fetch(`${base}/legacy/notes/${id}`, { signal: sig })).json()) as { heading: string; ver: number };
        return { id, title: dto.heading, rev: dto.ver };
      }),
      onCall(Notes.rename, async ({ id, title }, { signal: sig }) => {
        const dto = (await (
          await fetch(`${base}/legacy/notes/${id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ heading: title }),
            signal: sig,
          })
        ).json()) as { heading: string; ver: number };
        return { id, title: dto.heading, rev: dto.ver };
      }),
    ]);
    const ipc = createIpc({
      transports: [legacy, sseTransport({ baseUrl: `${base}/ipc`, multiplex: false })],
    });
    try {
      const res = await runFeatureFlow(ipc, "n1");
      assert(res.saved?.title === "Initial One!" && res.saved.rev === 2, "Legacy REST rename failed");
      await waitFor(() => res.seen.some((n) => n.rev === 2), 1500, "SSE saw legacy REST write");
      res.stop();
    } finally {
      ipc.close();
      server.stop(true);
    }
    console.log("✓ 6. Existing legacy REST wrapped with typed onCall + composed with SSE");
  }

  // 7. Auto-discovery adapts across all 4 server mount combinations with zero frontend edits
  {
    const modes = [
      { label: "ws", opts: { http: true, sse: true, ws: true }, expect: { calls: true, streams: true, signals: true, t: "ws" } },
      { label: "http+sse", opts: { http: true, sse: true, ws: false }, expect: { calls: true, streams: true, signals: true, t: "http" } },
      { label: "http-only", opts: { http: true, sse: false, ws: false }, expect: { calls: true, streams: true, signals: false, t: "http" } },
      { label: "sse-only", opts: { http: false, sse: true, ws: false }, expect: { calls: false, streams: false, signals: true, t: "sse" } },
    ] as const;

    for (const m of modes) {
      const { backend } = makeStoreAndBackend();
      const web = backend.web(m.opts);
      const server = Bun.serve({ port: 0, fetch: (req, s) => web.fetch(req, s), websocket: web.websocket as any });
      const ipc = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
      try {
        await ipc.ready;
        assert(
          ipc.caps.calls === m.expect.calls &&
            ipc.caps.streams === m.expect.streams &&
            ipc.caps.signals === m.expect.signals &&
            ipc.caps.transports.includes(m.expect.t),
          `Auto-discovery mismatch for ${m.label}: ${JSON.stringify(ipc.caps)}`,
        );
      } finally {
        ipc.close();
        server.stop(true);
      }
    }
    console.log("✓ 7. Auto-discovery (createIpc({ url })) adapts across ws / http+sse / http-only / sse-only");
  }

  // 8. 3 windows x 3 iframes (12 live views) on 1 shared backend + frame-level targeting + allowlist + frame_close + HTTP+SSE iframes
  {
    const { backend, stats } = makeStoreAndBackend();
    const windows: Array<{
      id: string;
      ipc: IpcClient;
      notices: string[];
      iframes: Array<{ name: string; ipc: IpcClient; notices: string[]; detach: () => void }>;
    }> = [];

    for (const winId of ["win-1", "win-2", "win-3"]) {
      const [cPipe, sPipe] = createMemoryPipePair();
      backend.attach(sPipe, { transport: "native", window: winId });
      const winIpc = createIpc({ transports: pipeTransport(cPipe, { label: "native" }) });
      await winIpc.ready;
      const notices: string[] = [];
      winIpc.use(Notes).on.notice((p) => notices.push(p.text));

      const iframes: Array<{ name: string; ipc: IpcClient; notices: string[]; detach: () => void }> = [];
      for (const frameName of ["iframe-1", "iframe-2", "iframe-3"]) {
        const [fClient, fParent] = createMemoryPipePair();
        // Restrict win-2:iframe-3 via explicit allowlist
        const only = winId === "win-2" && frameName === "iframe-3" ? [Notes.get, Notes.changed, Notes.notice] : undefined;
        const detach = winIpc.relayPipe(fParent, { name: frameName, only });
        const fIpc = createIpc({ transports: pipeTransport(fClient, { label: "iframe" }) });
        await fIpc.ready;
        const fNotices: string[] = [];
        fIpc.use(Notes).on.notice((p) => fNotices.push(p.text));
        iframes.push({ name: frameName, ipc: fIpc, notices: fNotices, detach });
      }
      windows.push({ id: winId, ipc: winIpc, notices, iframes });
    }

    await waitFor(() => backend.clients().length === 12, 1500, "all 12 views registered");

    // Verify host-assigned (window, frame) identity & colliding local request IDs
    const idChecks = await Promise.all(
      windows.flatMap((w) => [
        w.ipc.use(Notes).whoami().then((c) => ({ expectedWin: w.id, expectedFrame: undefined, got: c })),
        ...w.iframes
          .filter((f) => !(w.id === "win-2" && f.name === "iframe-3"))
          .map((f) => f.ipc.use(Notes).whoami().then((c) => ({ expectedWin: w.id, expectedFrame: f.name, got: c }))),
      ]),
    );
    for (const chk of idChecks) {
      assert(chk.got.window === chk.expectedWin && chk.got.frame === chk.expectedFrame, `Identity mismatch: ${JSON.stringify(chk)}`);
    }

    // Verify allowlist on win-2:iframe-3
    const restricted = windows[1]!.iframes[2]!.ipc;
    assert(restricted.has(Notes.get) && restricted.has(Notes.changed) && !restricted.has(Notes.rename), "Restricted iframe has() mismatch");
    let forbidErr: unknown;
    try {
      // Bypass client has() check via raw pipe frame? Even raw ipc.call rejects locally with UNSUPPORTED;
      // verify calling allowed op works:
      const n = (await restricted.use(Notes).get({ id: "n1" })) as Note;
      assert(n.id === "n1", "Allowed op on restricted iframe failed");
      await restricted.call("notes.rename", { id: "n1", title: "Hack" });
    } catch (e) {
      forbidErr = e;
    }
    assert(isIpcError(forbidErr, "UNSUPPORTED"), "Disallowed op on restricted iframe must fail");

    // Frame-level targeting tests!
    backend.emitTo((c) => c.window === "win-1" && c.frame === "iframe-2", Notes.notice, { text: "only-win1-iframe2" });
    backend.emitTo((c) => c.window === "win-2", Notes.notice, { text: "only-win2-all" });
    backend.emitTo((c) => !c.frame, Notes.notice, { text: "main-frames-only" });

    await waitFor(
      () =>
        windows[0]!.iframes[1]!.notices.includes("only-win1-iframe2") &&
        windows[1]!.notices.includes("only-win2-all") &&
        windows[2]!.notices.includes("main-frames-only"),
      1500,
      "targeted emits",
    );
    await Bun.sleep(20);

    assert(windows[0]!.notices.join(",") === "main-frames-only", `win-1 main notices wrong: ${windows[0]!.notices}`);
    assert(windows[0]!.iframes[0]!.notices.length === 0, "win-1:iframe-1 should get nothing");
    assert(windows[0]!.iframes[1]!.notices.join(",") === "only-win1-iframe2", "win-1:iframe-2 should get exact frame target");
    assert(windows[1]!.notices.join(",") === "only-win2-all,main-frames-only", "win-2 main notices wrong");
    assert(windows[1]!.iframes[0]!.notices.join(",") === "only-win2-all", "win-2:iframe-1 notices wrong");
    assert(windows[2]!.iframes[0]!.notices.length === 0, "win-3:iframe-1 should not receive main-frames-only");

    // Single-iframe teardown isolation: start in-flight call on win-1:iframe-2, then detach ONLY win-1:iframe-2
    const doomedCall = windows[0]!.iframes[1]!.ipc.use(Notes).slowCall({ ms: 5000 }).catch((e) => e);
    await Bun.sleep(20);
    windows[0]!.iframes[1]!.detach();
    await waitFor(() => backend.clients().length === 11, 1500, "frame_close dropped only win-1:iframe-2");
    await waitFor(() => stats.slowAbortedCount === 1, 1500, "aborted win-1:iframe-2 in-flight call");
    await doomedCall;

    // Sibling iframe & parent still work cleanly!
    const sibWho = await windows[0]!.iframes[0]!.ipc.use(Notes).whoami();
    assert(sibWho.window === "win-1" && sibWho.frame === "iframe-1", "Sibling iframe broken after frame_close");

    // Also verify HTTP+SSE parent relaying an iframe shares 1 SSE connection + frame caller correlation!
    const web = backend.web({ ws: false, http: true, sse: true });
    let sseCount = 0;
    const srv = Bun.serve({
      port: 0,
      fetch(req, s) {
        if (new URL(req.url).pathname === "/ipc/events") sseCount++;
        return web.fetch(req, s);
      },
    });
    const parentHttpIpc = createIpc({ url: `http://127.0.0.1:${srv.port}/ipc` });
    await parentHttpIpc.ready;
    const [httpIframeClient, httpIframeParent] = createMemoryPipePair();
    const detachHttpIframe = parentHttpIpc.relayPipe(httpIframeParent, { name: "http-child" });
    const childHttpIpc = createIpc({ transports: pipeTransport(httpIframeClient, { label: "iframe" }) });
    await childHttpIpc.ready;
    const parentPings: string[] = [];
    const childPings: string[] = [];
    parentHttpIpc.use(Notes).on.privatePing((p) => parentPings.push(p.msg));
    childHttpIpc.use(Notes).on.privatePing((p) => childPings.push(p.msg));
    await Bun.sleep(30);
    await childHttpIpc.use(Notes).pingCaller({ msg: "http-sse-frame-only" });
    await waitFor(() => childPings.length === 1, 1500, "HTTP+SSE iframe caller targeting");
    assert(sseCount === 1 && parentPings.length === 0, "HTTP+SSE iframe must share parent's 1 SSE stream and isolate caller target");

    detachHttpIframe();
    childHttpIpc.close();
    parentHttpIpc.close();
    srv.stop(true);
    for (const w of windows) {
      for (const f of w.iframes) f.ipc.close();
      w.ipc.close();
    }
    console.log("✓ 8. 3 windows × 3 iframes (12 views): targeting, allowlist, frame_close isolation & HTTP+SSE frame sharing");
  }

  // 9. Giant-file Range serving (ctx.fileUrl -> 200, 206 slice, 206 suffix tail, 416, revoke -> 404)
  {
    const tmpFile = join(tmpdir(), `sweetipc-range-${crypto.randomUUID()}.bin`);
    const content = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!@#";
    writeFileSync(tmpFile, content, "utf8");
    const { backend } = makeStoreAndBackend();
    const web = backend.web({ ws: false, sse: false });
    const server = Bun.serve({ port: 0, fetch: (req, s) => web.fetch(req, s) });
    const ipc = createIpc({ url: `http://127.0.0.1:${server.port}/ipc` });
    try {
      const { url } = await ipc.use(Notes).openFile({ path: tmpFile });
      const fullUrl = `http://127.0.0.1:${server.port}${url}`;

      const rFull = await fetch(fullUrl);
      assert(rFull.status === 200 && (await rFull.text()) === content, "Full file fetch mismatch");

      const rSlice = await fetch(fullUrl, { headers: { range: "bytes=10-19" } });
      assert(rSlice.status === 206 && rSlice.headers.get("content-range") === `bytes 10-19/${content.length}`, "206 slice header mismatch");
      assert((await rSlice.text()) === "ABCDEFGHIJ", "206 slice bytes mismatch");

      const rTail = await fetch(fullUrl, { headers: { range: "bytes=-8" } });
      assert(rTail.status === 206 && (await rTail.text()) === content.slice(-8), "206 suffix tail mismatch");

      const rOob = await fetch(fullUrl, { headers: { range: "bytes=9999-10000" } });
      assert(rOob.status === 416, "Out-of-range should return 416");

      backend.revokeFileUrl(url);
      const rRevoked = await fetch(fullUrl);
      assert(rRevoked.status === 404, "Revoked fileUrl should return 404");
    } finally {
      ipc.close();
      server.stop(true);
      try { unlinkSync(tmpFile); } catch {}
    }
    console.log("✓ 9. Giant-file Range URLs (200, 206 slice, 206 tail, 416, revoke -> 404)");
  }

  // 10. Standard Schema + { parse }, Auth context(), Error outcomes, and memoryTransport degrade testing
  {
    const { backend } = makeStoreAndBackend({ requireToken: "top-secret" });
    const web = backend.web({ ws: true, http: true, sse: true });
    const server = Bun.serve({ port: 0, fetch: (req, s) => web.fetch(req, s), websocket: web.websocket as any });

    // Unauthenticated WebSocket rejected on hello
    const badWs = createIpc({ transports: wsTransport(`ws://127.0.0.1:${server.port}/ipc/ws`) });
    let authErr: unknown;
    try {
      await badWs.ready;
    } catch (e) {
      authErr = e;
    }
    assert(isIpcError(authErr, "UNAUTHENTICATED"), "Expected UNAUTHENTICATED on bad WS");

    // Authenticated WS works
    const authed = createIpc({
      url: `http://127.0.0.1:${server.port}/ipc`,
      auth: () => ({ authorization: "Bearer top-secret" }),
    });
    await authed.ready;

    // Client-side Standard Schema rejection -> BAD_INPUT + outcome: "not-sent"
    let badInErr: unknown;
    try {
      await authed.use(Notes).rename({ id: "n1", title: "   " });
    } catch (e) {
      badInErr = e;
    }
    assert(isIpcError(badInErr, "BAD_INPUT") && badInErr.outcome === "not-sent", "Standard Schema client rejection mismatch");

    // Pre-aborted call -> CANCELLED + outcome: "not-sent"
    const preAc = new AbortController();
    preAc.abort();
    let preErr: unknown;
    try {
      await authed.use(Notes).get({ id: "n1" }, { signal: preAc.signal });
    } catch (e) {
      preErr = e;
    }
    assert(isIpcError(preErr, "CANCELLED") && preErr.outcome === "not-sent", "Pre-aborted outcome should be not-sent");

    // Mid-flight abort -> CANCELLED + outcome: "unknown"
    const midAc = new AbortController();
    setTimeout(() => midAc.abort(), 25);
    let midErr: unknown;
    try {
      await authed.use(Notes).slowCall({ ms: 5000 }, { signal: midAc.signal });
    } catch (e) {
      midErr = e;
    }
    assert(isIpcError(midErr, "CANCELLED") && midErr.outcome === "unknown", "Mid-flight abort outcome should be unknown");

    // Unhandled server throw -> INTERNAL + outcome: "unknown"
    let crashErr: unknown;
    try {
      await authed.use(Notes).crash();
    } catch (e) {
      crashErr = e;
    }
    assert(isIpcError(crashErr, "INTERNAL") && crashErr.outcome === "unknown", "Unhandled throw should be INTERNAL/unknown");

    // memoryTransport with signals disabled cleanly exercises degrade paths with zero sockets
    const { backend: localBackend } = makeStoreAndBackend();
    const memDegraded = createIpc({ transports: memoryTransport(localBackend, { signals: false }) });
    await memDegraded.ready;
    assert(memDegraded.has(Notes.get) && !memDegraded.has(Notes.changed), "memoryTransport capability toggle failed");

    memDegraded.close();
    authed.close();
    server.stop(true);
    console.log("✓ 10. Standard Schema + { parse }, auth context(), Error outcomes & memoryTransport degrade testing");
  }

  // 11. Pure-Bun single-instance + { argv, cwd } forwarding over Windows named pipe / Unix socket
  {
    const appId = `sweetipc-test-${crypto.randomUUID().slice(0, 8)}`;
    const received: Array<{ argv: string[]; cwd: string }> = [];

    const primary = await acquireSingleInstance({
      appId,
      argv: ["app.exe"],
      cwd: "C:\\Initial",
      onSecondLaunch: (launch) => received.push(launch),
    });
    assert(primary.isPrimary === true, "First instance must be primary");

    const second = await acquireSingleInstance({
      appId,
      argv: ["app.exe", "--open", "skyrim.esp"],
      cwd: "R:\\Mods\\Skyrim",
      onSecondLaunch: () => {},
    });
    assert(second.isPrimary === false, "Second instance must forward and return isPrimary=false");

    await waitFor(() => received.length === 1, 1500, "primary received forwarded launch");
    assert(
      received[0]!.argv.join("|") === "app.exe|--open|skyrim.esp" && received[0]!.cwd === "R:\\Mods\\Skyrim",
      `Forwarded launch mismatch: ${JSON.stringify(received[0])}`,
    );

    second.close();
    primary.close();
    console.log("✓ 11. Pure-Bun single-instance + { argv, cwd } forwarding over native pipe/socket");
  }

  // 12. Amendment 1: Explicit per-member transport ownership (via().only / fallback, order-independence, conflict rejection)
  {
    const { backend } = makeStoreAndBackend();
    const web = backend.web({ http: true, sse: true, ws: true });
    const hits = { httpGet: 0, sseSub: 0 };
    const server = Bun.serve({
      port: 0,
      fetch(req, s) {
        const p = new URL(req.url).pathname;
        if (p === "/ipc/call/notes.get") hits.httpGet++;
        if (p === "/ipc/sub") hits.sseSub++;
        return web.fetch(req, s);
      },
      websocket: web.websocket as any,
    });
    const base = `http://127.0.0.1:${server.port}/ipc`;
    const wsUrl = `ws://127.0.0.1:${server.port}/ipc/ws`;

    try {
      // A. Split ONE service across HTTP + WS + SSE, in BOTH orders (reordering cannot change routing!)
      for (const reverse of [false, true]) {
        const http = httpTransport({ baseUrl: base });
        const ws = wsTransport(wsUrl, { reconnect: false });
        const sse = sseTransport({ baseUrl: base, multiplex: true, reconnect: false });
        const plan = [
          via(http).only(Notes.get),
          via(ws).only(Notes.rename, Notes.exportSteps),
          via(sse).only(Notes.changed, Notes.notice),
        ];
        if (reverse) plan.reverse();

        const beforeHttp = hits.httpGet;
        const beforeSse = hits.sseSub;
        const ipc = createIpc({ transports: plan });
        await ipc.ready;
        assert(ipc.has(Notes.get) && ipc.has(Notes.rename) && ipc.has(Notes.changed) && ipc.has(Notes.exportSteps), "Split service has() mismatch");
        assert(!ipc.has(Notes.whoami), "Unassigned member with no fallback must be unsupported");

        const seen: Note[] = [];
        const off = ipc.use(Notes).on.changed({ noteId: "n1" }, (n) => seen.push(n));
        await waitFor(() => seen.length === 1, 1500, "split SSE snapshot");
        const got = (await ipc.use(Notes).get({ id: "n1" })) as Note;
        const saved = (await ipc.use(Notes).rename({ id: "n1", title: reverse ? "RevOrder" : "FwdOrder", ifRev: got.rev })) as Note;
        await waitFor(() => seen.some((n) => n.rev === saved.rev), 1500, "split SSE received WS write");

        const steps: number[] = [];
        for await (const s of ipc.use(Notes).exportSteps({ count: 3 })) steps.push(s.step);
        assert(steps.join(",") === "1,2,3", "WS stream in split plan failed");
        assert(hits.httpGet === beforeHttp + 1, "Notes.get must execute on HTTP regardless of array order");
        assert(hits.sseSub === beforeSse + 1, "Notes.changed must execute on SSE regardless of array order");
        off();
        ipc.close();
      }

      // B. Explicit owner + wildcard fallback in BOTH orders (explicit ALWAYS wins over fallback!)
      for (const fallbackFirst of [false, true]) {
        const http = httpTransport({ baseUrl: base });
        const ws = wsTransport(wsUrl, { reconnect: false });
        const plan = fallbackFirst
          ? [via(ws).fallback(), via(http).only(Notes.get)]
          : [via(http).only(Notes.get), via(ws).fallback()];
        const beforeHttp = hits.httpGet;
        const ipc = createIpc({ transports: plan });
        await ipc.ready;
        const n = (await ipc.use(Notes).get({ id: "n1" })) as Note;
        assert(hits.httpGet === beforeHttp + 1, "Explicit HTTP owner must beat WS fallback in any order");
        const who = await ipc.use(Notes).whoami();
        assert(who.transport === "ws" && n.id === "n1", "Unassigned op must use WS fallback");
        ipc.close();
      }

      // C. Synchronous conflict & capability mismatch rejection at createIpc(...)
      const tHttp = httpTransport({ baseUrl: base });
      const tWs = wsTransport(wsUrl, { reconnect: false });

      const expectConfigError = (fn: () => unknown, label: string) => {
        let caught: unknown;
        try {
          fn();
        } catch (e) {
          caught = e;
        }
        assert(isIpcError(caught, "CONFIG_ERROR"), `${label}: expected synchronous CONFIG_ERROR, got ${String(caught)}`);
      };

      expectConfigError(
        () => createIpc({ transports: [via(tHttp).only(Notes.get), via(tWs).only(Notes.get)] }),
        "duplicate explicit owner",
      );
      expectConfigError(
        () =>
          createIpc({
            transports: [
              customRoutes("legacy", [onCall(Notes.get, async ({ id }) => ({ id, title: "x", rev: 1 }))]),
              via(tHttp).only(Notes.get),
            ],
          }),
        "customRoutes vs explicit conflict",
      );
      expectConfigError(
        () => createIpc({ transports: [via(tHttp).only(Notes.changed)] }),
        "capability mismatch (signal on HTTP)",
      );
      expectConfigError(
        () => createIpc({ transports: [tHttp, tWs] }),
        "ambiguous fallback for unassigned calls",
      );
    } finally {
      server.stop(true);
    }
    console.log("✓ 12. Amendment 1: explicit per-member ownership, order-independence, wildcard fallback & conflict rejection");
  }

  // 13. Amendment 2: Automatic signal restoration on reconnect (WS + relayed iframe + SSE); never replay calls or restart streams
  {
    // A. WebSocket forced disconnect + auto-reconnect + relayed iframe recovery
    const { backend, store, markDirty, stats } = makeStoreAndBackend();
    const web = backend.web({ http: false, sse: false, ws: true });
    const openSockets = new Set<{ close(): void }>();
    let allowConnections = true;
    const server = Bun.serve({
      port: 0,
      fetch(req, s) {
        if (!allowConnections && new URL(req.url).pathname === "/ipc/ws") {
          return new Response("temporarily down", { status: 503 });
        }
        return web.fetch(req, s);
      },
      websocket: {
        ...web.websocket,
        open(ws: any) {
          openSockets.add(ws);
          web.websocket.open(ws);
        },
        close(ws: any) {
          openSockets.delete(ws);
          web.websocket.close(ws);
        },
      } as any,
    });

    const ipc = createIpc({
      url: `http://127.0.0.1:${server.port}/ipc`,
      reconnect: { initialMs: 30, maxMs: 80 },
    });
    const stateHistory: string[] = [];
    ipc.onState((s) => stateHistory.push(s));
    await ipc.ready;

    // Attach a relayed iframe subscribed to the same signal
    const [childPipe, parentPipe] = createMemoryPipePair();
    const detachIframe = ipc.relayPipe(parentPipe, { name: "recovery-frame" });
    const iframeIpc = createIpc({ transports: pipeTransport(childPipe, { label: "iframe" }) });
    await iframeIpc.ready;

    const parentRevs: number[] = [];
    const iframeRevs: number[] = [];
    const offParent = ipc.use(Notes).on.changed({ noteId: "n1" }, (n) => parentRevs.push(n.rev));
    const offIframe = iframeIpc.use(Notes).on.changed({ noteId: "n1" }, (n) => iframeRevs.push(n.rev));

    // Permanent rejection subscription (NOT_FOUND) must NOT be restored on reconnect
    let permanentSubCount = 0;
    const missingSub = ipc.use(Notes).on.changed({ noteId: "does-not-exist" }, () => permanentSubCount++);
    const missingErr = await missingSub.closed;
    assert(isIpcError(missingErr, "NOT_FOUND"), "Expected NOT_FOUND on missing note subscription");

    await waitFor(() => parentRevs.length === 1 && iframeRevs.length === 1, 1500, "initial WS snapshots");

    // Start an in-flight call AND an in-flight stream before kicking the socket!
    const inflightCall = ipc.use(Notes).slowCall({ ms: 5000 }).catch((e) => e);
    const streamErrors: unknown[] = [];
    const streamTask = (async () => {
      try {
        for await (const _item of ipc.use(Notes).exportSteps({ count: 50, delayMs: 25 })) {
          // keep running until socket drops
        }
      } catch (e) {
        streamErrors.push(e);
      }
    })();

    await waitFor(() => stats.slowCallStartCount === 1 && stats.exportStartCount === 1, 1500, "in-flight call & stream started");

    // Hold server offline briefly so we can assert OFFLINE while reconnecting
    allowConnections = false;
    for (const ws of [...openSockets]) ws.close();

    // 1. In-flight call & stream must fail with DISCONNECTED (outcome: unknown) and NEVER replay/restart!
    const callErr = await inflightCall;
    await streamTask;
    assert(isIpcError(callErr, "DISCONNECTED") && callErr.outcome === "unknown", "In-flight call should fail DISCONNECTED/unknown");
    assert(
      isIpcError(streamErrors[0], "DISCONNECTED") && (streamErrors[0] as IpcError).outcome === "unknown",
      "In-flight stream should fail DISCONNECTED/unknown",
    );

    // 2. Client must be reconnecting; calls while reconnecting fail fast with OFFLINE (outcome: not-sent)
    await waitFor(() => ipc.state === "reconnecting", 1500, "state entered reconnecting");
    let offlineErr: unknown;
    try {
      await ipc.use(Notes).get({ id: "n1" });
    } catch (e) {
      offlineErr = e;
    }
    assert(isIpcError(offlineErr, "OFFLINE") && offlineErr.outcome === "not-sent", "Call during reconnect must fail OFFLINE/not-sent");

    // 3. Edit state while disconnected, then bring server back -> signals recover automatically!
    store.set("n1", { id: "n1", title: "Edited Offline", rev: 2 });
    allowConnections = true;

    await waitFor(() => ipc.state === "open", 2000, "WS reconnected to open");
    await waitFor(() => parentRevs.includes(2) && iframeRevs.includes(2), 2000, "parent + iframe auto-restored snapshot rev 2");

    // 4. Subsequent live edit delivers to both restored subscriptions
    store.set("n1", { id: "n1", title: "Live After Reconnect", rev: 3 });
    markDirty("n1");
    await waitFor(() => parentRevs.includes(3) && iframeRevs.includes(3), 2000, "live rev 3 after reconnect");

    // 5. Confirm call was NEVER replayed and stream was NEVER restarted!
    assert(stats.slowCallStartCount === 1, `Call must never replay on reconnect (starts=${stats.slowCallStartCount})`);
    assert(stats.exportStartCount === 1, `Stream must never restart on reconnect (starts=${stats.exportStartCount})`);
    assert(permanentSubCount === 0, "Permanently rejected sub must not restore");
    assert(stateHistory.includes("reconnecting"), "State history should include reconnecting");

    offParent();
    offIframe();
    detachIframe();
    iframeIpc.close();
    ipc.close();
    server.stop(true);

    // B. Multiplexed SSE forced disconnect + auto-recovery
    const sseApp = makeStoreAndBackend();
    const sseWeb = sseApp.backend.web({ http: true, sse: true, ws: false });
    let sseStreamOpens = 0;
    let dropFirstSse: (() => void) | null = null;
    const sseServer = Bun.serve({
      port: 0,
      async fetch(req, s) {
        if (new URL(req.url).pathname === "/ipc/events" && req.method === "GET") {
          sseStreamOpens++;
          const res = await sseWeb.fetch(req, s);
          if (sseStreamOpens === 1 && res.body) {
            // Wrap first SSE body so test can forcibly terminate it mid-stream!
            const reader = res.body.getReader();
            const wrapped = new ReadableStream<Uint8Array>({
              start(controller) {
                dropFirstSse = () => {
                  try { controller.close(); } catch {}
                  void reader.cancel().catch(() => {});
                };
                void (async () => {
                  try {
                    while (true) {
                      const { done, value } = await reader.read();
                      if (done) break;
                      controller.enqueue(value);
                    }
                    try { controller.close(); } catch {}
                  } catch {
                    try { controller.close(); } catch {}
                  }
                })();
              },
            });
            return new Response(wrapped, { status: res.status, headers: res.headers });
          }
          return res;
        }
        return sseWeb.fetch(req, s);
      },
    });

    const sseIpc = createIpc({
      url: `http://127.0.0.1:${sseServer.port}/ipc`,
      reconnect: { initialMs: 30, maxMs: 80 },
    });
    await sseIpc.ready;
    const sseRevs: number[] = [];
    const offSse = sseIpc.use(Notes).on.changed({ noteId: "n1" }, (n) => sseRevs.push(n.rev));
    await waitFor(() => sseRevs.includes(1), 1500, "initial SSE snapshot");

    // Forcibly drop SSE stream, mutate state, verify auto-recovery!
    sseApp.store.set("n1", { id: "n1", title: "After SSE Drop", rev: 2 });
    dropFirstSse!();
    await waitFor(() => sseStreamOpens >= 2 && sseRevs.includes(2), 2500, "SSE reconnected & restored rev 2");

    sseApp.store.set("n1", { id: "n1", title: "Live SSE Rev 3", rev: 3 });
    sseApp.markDirty("n1");
    await waitFor(() => sseRevs.includes(3), 1500, "SSE live rev 3 after reconnect");

    offSse();
    sseIpc.close();
    sseServer.stop(true);
    console.log("✓ 13. Amendment 2: auto-restoring signals across WS + iframe + SSE reconnects (never replays calls or restarts streams)");
  }

  // 14. Amendment 3: Strict positional invocation signatures (zero payload inspection)
  {
    const Settings = defineService("settings", {
      save: call<{ timeoutMs: number; signal?: string }, { savedTimeoutMs: number; savedSignal?: string }>(),
      refresh: call<void, { ok: true }>(),
      routed: signal<{ id: string }, { to: string }>(),
    });

    const settingsImpl = implement(Settings, ({ emit, emitTo }) => ({
      save({ timeoutMs, signal }) {
        // Payload containing { to: "alice" } emitted on a keyed signal must NEVER be mistaken for EmitOpts!
        emit.routed({ id: "r1" }, { to: "alice" });
        return { savedTimeoutMs: timeoutMs, savedSignal: signal };
      },
      refresh(_input, ctx) {
        emitTo(ctx.client.id).routed({ id: "r2" }, { to: "self-only" });
        return { ok: true as const };
      },
    }));

    const backend = createBackend([settingsImpl]);
    const ipc = createIpc({ transports: memoryTransport(backend) });
    await ipc.ready;
    const settings = ipc.use(Settings);

    const r1: Array<{ to: string }> = [];
    const r2: Array<{ to: string }> = [];
    const off1 = settings.on.routed({ id: "r1" }, (p) => r1.push(p));
    const off2 = settings.on.routed({ id: "r2" }, (p) => r2.push(p));
    await Promise.all([off1.ready, off2.ready]);

    // Application payload `{ timeoutMs: 5000, signal: "SIGTERM" }` in arg 0 must NEVER be treated as IPC CallOpts!
    const s1 = await settings.save({ timeoutMs: 5000, signal: "SIGTERM" });
    assert(s1.savedTimeoutMs === 5000 && s1.savedSignal === "SIGTERM", "Payload { timeoutMs, signal } mangled!");

    // Arg 0 = app timeoutMs (5000), Arg 1 = IPC timeoutMs (10000)
    const s2 = await settings.save({ timeoutMs: 5000 }, { timeoutMs: 10_000 });
    assert(s2.savedTimeoutMs === 5000, "Positional (input, opts) failed");

    // Zero-input calls: refresh() OR refresh(undefined, { signal, timeoutMs })
    const ac = new AbortController();
    assert((await settings.refresh()).ok === true, "refresh() failed");
    assert((await settings.refresh(undefined, { signal: ac.signal, timeoutMs: 5000 })).ok === true, "refresh(undefined, opts) failed");

    await waitFor(() => r1.length === 2 && r2.length === 2, 1500, "routed { to } payloads delivered");
    assert(r1[0]!.to === "alice" && r2[0]!.to === "self-only", "Signal payload { to } misinterpreted!");

    // Compile-time guarantee: passing CallOpts in arg 0 of a void-input call MUST be a TypeScript error!
    const _compileChecks = () => {
      // @ts-expect-error — options belong in arg 1: settings.refresh(undefined, { timeoutMs: 5000 })
      void settings.refresh({ timeoutMs: 5000 });
    };
    void _compileChecks;

    off1();
    off2();
    ipc.close();
    console.log("✓ 14. Amendment 3: strict positional invocation signatures (zero payload inspection + compile-time check)");
  }

  // 15. Amendment 4: Subscription readiness (`sub.ready`) across Pipe, WS, Multiplexed SSE, Pure-GET SSE & Iframe Relay
  {
    const ReadySvc = defineService("readySvc", {
      // Ordinary event signal: NO onSubscribe, NO snapshot, might never emit
      plain: signal<{ seq: number }>(),
      // Gated async onSubscribe: resolves only when test releases gate (proves sending is insufficient!)
      gated: signal<{ key: string }, { val: string }>(),
      // One-shot signal that ends cleanly during onSubscribe
      oneshot: signal<{ done: true }>(),
      // Call to trigger an emission immediately after `await sub.ready`
      fire: call<{ seq: number }, { ok: true }>(),
    });

    interface GateControl {
      allowNext: () => void;
      rejectNext: (err: IpcError) => void;
      attempts: number;
      onAttempt?: (attempt: number) => void;
    }

    const makeReadyBackend = () => {
      let pendingGate: { resolve: () => void; reject: (e: IpcError) => void } | null = null;
      let autoReject: IpcError | null = null;
      let autoPass = false;
      const gate: GateControl = {
        attempts: 0,
        allowNext: () => {
          const g = pendingGate;
          pendingGate = null;
          if (g) g.resolve();
          else autoPass = true;
        },
        rejectNext: (err: IpcError) => {
          const g = pendingGate;
          pendingGate = null;
          if (g) g.reject(err);
          else autoReject = err;
        },
      };

      const impl = implement(ReadySvc, ({ emit }) => ({
        fire({ seq }) {
          emit.plain({ seq });
          return { ok: true as const };
        },
        async gated({ key }, ctx) {
          gate.attempts++;
          gate.onAttempt?.(gate.attempts);
          if (key === "deny") throw new IpcError("FORBIDDEN", "Access denied to gated key");
          if (autoReject) {
            const err = autoReject;
            autoReject = null;
            throw err;
          }
          if (autoPass) {
            autoPass = false;
            return;
          }
          await new Promise<void>((resolve, reject) => {
            pendingGate = { resolve, reject };
            ctx.signal.addEventListener("abort", () => {
              if (pendingGate?.resolve === resolve) pendingGate = null;
              reject(new IpcError("CANCELLED", "Subscription aborted during setup"));
            }, { once: true });
          });
        },
        oneshot(_topic, _ctx, out) {
          out.next({ done: true });
          out.end();
        },
      }));

      const backend = createBackend([impl]);
      return { backend, gate };
    };

    const isSettled = async (p: Promise<unknown>, waitMs = 45): Promise<boolean> => {
      let settled = false;
      void p.then(
        () => { settled = true; },
        () => { settled = true; },
      );
      await Bun.sleep(waitMs);
      return settled;
    };

    // 15A. Desktop Pipe: ordinary event signal, gated readiness, registration failure, early cancel, oneshot, ignored rejection
    {
      const { backend, gate } = makeReadyBackend();
      const ipc = createIpc({ transports: memoryTransport(backend) });
      await ipc.ready;
      const svc = ipc.use(ReadySvc);

      // Ordinary event signal with NO snapshot & NO emissions yet resolves `sub.ready`
      const seen: number[] = [];
      const plainSub = svc.on.plain((p) => seen.push(p.seq));
      await plainSub.ready;
      assert(seen.length === 0, "Plain signal should be ready before any event is emitted");
      await svc.fire({ seq: 42 });
      await waitFor(() => seen.includes(42), 1000, "Event after await sub.ready delivered");
      plainSub();
      assert((await plainSub.closed) === undefined, "Unsubscribed closed cleanly");

      // Sending is insufficient: gated sub stays pending until backend releases gate
      const gatedSub = svc.on.gated({ key: "ok" }, () => {});
      assert(!(await isSettled(gatedSub.ready)), "Pipe sub.ready must NOT resolve before backend confirms");
      gate.allowNext();
      await gatedSub.ready;
      gatedSub();

      // Registration failure rejects ready AND resolves closed with exact error
      const failSub = svc.on.gated({ key: "deny" }, () => {});
      let readyErr: unknown;
      try {
        await failSub.ready;
      } catch (e) {
        readyErr = e;
      }
      const closedErr = await failSub.closed;
      assert(isIpcError(readyErr, "FORBIDDEN"), "Registration failure must reject sub.ready with FORBIDDEN");
      assert(isIpcError(closedErr, "FORBIDDEN"), "Registration failure must resolve sub.closed with FORBIDDEN");

      // Unsubscribing before registration completes rejects ready with CANCELLED & resolves closed(undefined)
      const earlySub = svc.on.gated({ key: "early-unsub" }, () => {});
      await waitFor(() => gate.attempts >= 3, 1000, "gated attempt reached backend");
      earlySub();
      let cancelReadyErr: unknown;
      try {
        await earlySub.ready;
      } catch (e) {
        cancelReadyErr = e;
      }
      assert(isIpcError(cancelReadyErr, "CANCELLED"), "Early unsubscribe must reject sub.ready with CANCELLED");
      assert((await earlySub.closed) === undefined, "Early unsubscribe must resolve sub.closed normally");

      // AbortSignal before registration completes -> same CANCELLED on ready, undefined on closed
      const ac = new AbortController();
      const abortSub = svc.on.gated({ key: "early-abort" }, () => {}, { signal: ac.signal });
      await waitFor(() => gate.attempts >= 4, 1000, "gated abort attempt reached backend");
      ac.abort();
      let abortReadyErr: unknown;
      try {
        await abortSub.ready;
      } catch (e) {
        abortReadyErr = e;
      }
      assert(isIpcError(abortReadyErr, "CANCELLED"), "Early AbortSignal must reject sub.ready with CANCELLED");
      assert((await abortSub.closed) === undefined, "Early AbortSignal must resolve sub.closed normally");

      // Clean one-shot signal calling out.end() inside onSubscribe confirms ready THEN ends cleanly
      const oneItems: boolean[] = [];
      const oneSub = svc.on.oneshot((p) => oneItems.push(p.done));
      await oneSub.ready;
      assert((await oneSub.closed) === undefined, "One-shot closed cleanly");
      assert(oneItems.length === 1 && oneItems[0] === true, "One-shot delivered its item");

      // Ignoring `sub.ready` on BOTH failing & early-cancelled subs MUST NEVER trigger unhandledRejection!
      const ignoredFail = svc.on.gated({ key: "deny" }, () => {});
      assert(isIpcError(await ignoredFail.closed, "FORBIDDEN"), "Ignored failing sub closed with FORBIDDEN");
      const ignoredCancel = svc.on.gated({ key: "ignored-cancel" }, () => {});
      ignoredCancel();
      assert((await ignoredCancel.closed) === undefined, "Ignored early-cancelled sub closed normally");

      ipc.close();
    }

    // 15B. WebSocket + Iframe Relay: transient disconnect BEFORE initial registration + independent re-confirmation AFTER ready
    {
      const { backend, gate } = makeReadyBackend();
      const web = backend.web({ http: true, sse: false, ws: true });
      const activeWs = new Set<{ close(): void }>();
      let wsConnections = 0;
      const server = Bun.serve({
        port: 0,
        fetch: (req, s) => web.fetch(req, s),
        websocket: {
          open(ws) {
            wsConnections++;
            activeWs.add(ws);
            web.websocket.open(ws as never);
          },
          message(ws, msg) {
            web.websocket.message(ws as never, msg as string | Uint8Array);
          },
          close(ws) {
            activeWs.delete(ws);
            web.websocket.close(ws as never);
          },
          drain(ws) {
            web.websocket.drain?.(ws as never);
          },
        },
      });

      const parentIpc = createIpc({
        url: `http://127.0.0.1:${server.port}/ipc`,
        reconnect: { initialMs: 30, maxMs: 80 },
      });
      await parentIpc.ready;

      // Attach an iframe relay to verify end-to-end readiness through MessagePort relay too!
      const [iframePipe, relayEnd] = createMemoryPipePair();
      const stopRelay = parentIpc.relayPipe(relayEnd, {
        name: "panel",
        only: [ReadySvc.plain, ReadySvc.gated, ReadySvc.oneshot],
      });
      const iframeIpc = createIpc({ transports: pipeTransport(iframePipe, { label: "iframe" }) });
      await iframeIpc.ready;

      const parentSvc = parentIpc.use(ReadySvc);
      const iframeSvc = iframeIpc.use(ReadySvc);

      // 1) Ordinary event signal over WS + Iframe Relay
      const iframePlainSeen: number[] = [];
      const iframePlain = iframeSvc.on.plain((p) => iframePlainSeen.push(p.seq));
      await iframePlain.ready;
      await parentSvc.fire({ seq: 7 });
      await waitFor(() => iframePlainSeen.includes(7), 1000, "Iframe plain signal received seq 7 after sub.ready");

      // 2) Transient disconnect BEFORE initial registration completes leaves `ready` pending until recovery confirms `ok`!
      let droppedOnce = false;
      gate.onAttempt = (n) => {
        if (n === 1 && !droppedOnce) {
          droppedOnce = true;
          // Drop WS BEFORE backend confirms `ok`!
          for (const ws of [...activeWs]) ws.close();
        }
      };
      const recoverySub = parentSvc.on.gated({ key: "drop-before-ok" }, () => {});
      await waitFor(() => wsConnections >= 2 && gate.attempts >= 2, 2500, "WS reconnected & resent gated sub");
      // Still MUST be pending until attempt #2 is confirmed by backend!
      assert(!(await isSettled(recoverySub.ready)), "WS sub.ready must stay pending across disconnect until attempt #2 confirms");
      gate.allowNext();
      await recoverySub.ready;

      // 3) Once resolved, `ready` stays resolved, AND subsequent reconnect independently confirms (or rejects!) registration
      gate.onAttempt = undefined;
      // Drop WS again AFTER `recoverySub.ready` already resolved!
      for (const ws of [...activeWs]) ws.close();
      await waitFor(() => wsConnections >= 3 && gate.attempts >= 3, 2500, "WS reconnected for attempt #3");
      // `ready` MUST remain resolved immediately while attempt #3 is still awaiting confirmation
      await recoverySub.ready;
      // Now backend REJECTS attempt #3 (permission revoked on reconnect) -> `closed` resolves with FORBIDDEN!
      gate.rejectNext(new IpcError("FORBIDDEN", "Permission revoked on reconnect"));
      const postReconnectErr = await recoverySub.closed;
      assert(isIpcError(postReconnectErr, "FORBIDDEN"), "Reconnect rejection must terminate sub with FORBIDDEN");

      // 4) Iframe relay: gated registration waits for actual backend confirmation (never fake-confirmed by parent!)
      const iframeGated = iframeSvc.on.gated({ key: "iframe-gated" }, () => {});
      assert(!(await isSettled(iframeGated.ready)), "Iframe sub.ready must NOT resolve until backend confirms");
      gate.allowNext();
      await iframeGated.ready;
      iframeGated();

      // Iframe allowlist filters manifest -> subscribing to disallowed op rejects ready with UNSUPPORTED (not-sent)
      const disallowedIframeSub = iframeIpc.subscribe("notes.notice", undefined, () => {});
      let iframeDisallowedErr: unknown;
      try {
        await disallowedIframeSub.ready;
      } catch (e) {
        iframeDisallowedErr = e;
      }
      assert(
        isIpcError(iframeDisallowedErr, "UNSUPPORTED") && iframeDisallowedErr.outcome === "not-sent",
        "Disallowed iframe op must reject ready with UNSUPPORTED/not-sent",
      );
      assert(isIpcError(await disallowedIframeSub.closed, "UNSUPPORTED"), "Disallowed iframe op must resolve closed with UNSUPPORTED");

      // Backend registration rejection through iframe relay rejects child `ready` & resolves child `closed` with FORBIDDEN
      const iframeDeniedSub = iframeSvc.on.gated({ key: "deny" }, () => {});
      let iframeDenyErr: unknown;
      try {
        await iframeDeniedSub.ready;
      } catch (e) {
        iframeDenyErr = e;
      }
      assert(isIpcError(iframeDenyErr, "FORBIDDEN"), "Backend denial through iframe relay must reject ready with FORBIDDEN");
      assert(isIpcError(await iframeDeniedSub.closed, "FORBIDDEN"), "Backend denial through iframe relay must resolve closed with FORBIDDEN");

      // Iframe one-shot clean end preserves `ok` before `end`
      const iframeOneItems: boolean[] = [];
      const iframeOne = iframeSvc.on.oneshot((p) => iframeOneItems.push(p.done));
      await iframeOne.ready;
      assert((await iframeOne.closed) === undefined && iframeOneItems[0] === true, "Iframe one-shot ready + closed");

      iframePlain();
      stopRelay();
      iframeIpc.close();
      parentIpc.close();
      server.stop(true);
    }

    // 15C. Multiplexed SSE + Pure-GET SSE: plain ready, gated ready, failure, early cancel & drop-before-ok recovery
    {
      const { backend, gate } = makeReadyBackend();
      const sseWeb = backend.web({ http: true, sse: true, ws: false });
      let muxOpens = 0;
      let dropFirstMux: (() => void) | null = null;
      let pureOpens = 0;
      let dropFirstPure: (() => void) | null = null;

      const wrapDrop = (res: Response, setDrop: (fn: () => void) => void): Response => {
        if (!res.body) return res;
        const reader = res.body.getReader();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            setDrop(() => {
              try { controller.close(); } catch {}
              void reader.cancel().catch(() => {});
            });
            void (async () => {
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  controller.enqueue(value);
                }
                try { controller.close(); } catch {}
              } catch {
                try { controller.close(); } catch {}
              }
            })();
          },
        });
        return new Response(stream, { status: res.status, headers: res.headers });
      };

      const server = Bun.serve({
        port: 0,
        async fetch(req, s) {
          const path = new URL(req.url).pathname;
          const res = await sseWeb.fetch(req, s);
          if (req.method === "GET" && path === "/ipc/events") {
            muxOpens++;
            if (muxOpens === 1) return wrapDrop(res, (fn) => { dropFirstMux = fn; });
          }
          if (req.method === "GET" && path === "/ipc/events/readySvc.gated") {
            pureOpens++;
            if (pureOpens === 1) return wrapDrop(res, (fn) => { dropFirstPure = fn; });
          }
          return res;
        },
      });

      // Multiplexed SSE
      const muxIpc = createIpc({
        url: `http://127.0.0.1:${server.port}/ipc`,
        reconnect: { initialMs: 30, maxMs: 80 },
      });
      // Subscribe BEFORE awaiting muxIpc.ready to also verify deferred readiness!
      const muxPlainSeen: number[] = [];
      const muxPlain = muxIpc.use(ReadySvc).on.plain((p) => muxPlainSeen.push(p.seq));
      await muxPlain.ready;
      await muxIpc.use(ReadySvc).fire({ seq: 99 });
      await waitFor(() => muxPlainSeen.includes(99), 1000, "Multiplexed SSE event after sub.ready");

      // Transient SSE drop BEFORE initial `ok` -> ready stays pending until reconnected SSE confirms `ok`
      let droppedMuxOnce = false;
      gate.onAttempt = (n) => {
        if (n === 1 && !droppedMuxOnce) {
          droppedMuxOnce = true;
          dropFirstMux?.();
        }
      };
      const muxGated = muxIpc.use(ReadySvc).on.gated({ key: "mux-drop" }, () => {});
      await waitFor(() => muxOpens >= 2 && gate.attempts >= 2, 2500, "Multiplexed SSE reconnected & resent sub");
      assert(!(await isSettled(muxGated.ready)), "Multiplexed SSE sub.ready must wait for ok on new stream");
      gate.allowNext();
      await muxGated.ready;

      // Multiplexed SSE registration failure rejects ready & resolves closed
      const muxFail = muxIpc.use(ReadySvc).on.gated({ key: "deny" }, () => {});
      let muxFailErr: unknown;
      try {
        await muxFail.ready;
      } catch (e) {
        muxFailErr = e;
      }
      assert(isIpcError(muxFailErr, "FORBIDDEN"), "Multiplexed SSE failure rejects ready");
      assert(isIpcError(await muxFail.closed, "FORBIDDEN"), "Multiplexed SSE failure resolves closed");

      muxGated();
      muxPlain();
      muxIpc.close();

      // Pure-GET SSE (multiplex: false)
      gate.attempts = 0;
      gate.onAttempt = undefined;
      const pureIpc = createIpc({
        transports: sseTransport({
          baseUrl: `http://127.0.0.1:${server.port}/ipc`,
          multiplex: false,
          reconnect: { initialMs: 30, maxMs: 80 },
        }),
      });
      await pureIpc.ready;

      // Plain event signal over Pure-GET SSE resolves ready with zero emissions
      const purePlainSeen: number[] = [];
      const purePlain = pureIpc.use(ReadySvc).on.plain((p) => purePlainSeen.push(p.seq));
      await purePlain.ready;
      backend.emit(ReadySvc.plain, { seq: 123 });
      await waitFor(() => purePlainSeen.includes(123), 1000, "Pure-GET SSE event after sub.ready");
      purePlain();

      // Pure-GET SSE transient drop BEFORE `ok` -> ready stays pending across reconnect until attempt #2 confirms `ok`
      const pureGated = pureIpc.use(ReadySvc).on.gated({ key: "pure-drop" }, () => {});
      await waitFor(() => pureOpens === 1 && dropFirstPure !== null && gate.attempts === 1, 1500, "Pure-GET SSE attempt #1 reached backend");
      assert(!(await isSettled(pureGated.ready)), "Pure-GET SSE sub.ready must NOT resolve on HTTP 200 or hello alone");
      // Drop the first Pure-GET SSE stream BEFORE backend sends `ok`!
      dropFirstPure!();
      await waitFor(() => pureOpens >= 2 && gate.attempts >= 2, 2500, "Pure-GET SSE reconnected");
      assert(!(await isSettled(pureGated.ready)), "Pure-GET SSE sub.ready must stay pending until attempt #2 confirms ok");
      gate.allowNext();
      await pureGated.ready;
      pureGated();

      // Pure-GET SSE registration failure rejects ready & resolves closed
      const pureFail = pureIpc.use(ReadySvc).on.gated({ key: "deny" }, () => {});
      let pureFailErr: unknown;
      try {
        await pureFail.ready;
      } catch (e) {
        pureFailErr = e;
      }
      assert(isIpcError(pureFailErr, "FORBIDDEN"), "Pure-GET SSE failure rejects ready");
      assert(isIpcError(await pureFail.closed, "FORBIDDEN"), "Pure-GET SSE failure resolves closed");

      pureIpc.close();
      server.stop(true);
    }

    // Give microtasks/event loop a tick to verify zero unhandled promise rejections anywhere!
    await Bun.sleep(30);
    assert(
      unhandledRejections.length === 0,
      `Expected 0 unhandled promise rejections, got ${unhandledRejections.length}: ${String(unhandledRejections[0])}`,
    );

    console.log("✓ 15. Amendment 4: sub.ready across Pipe, WS, Multiplexed SSE, Pure-GET SSE & Iframe Relay (0 unhandled rejections)");
  }

  console.log("\nALL 15 VERIFICATION SCENARIOS PASSED! 🔥");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
