// Executable Bun verification suite for @n1h/sweetipc (11 end-to-end scenarios)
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
    slowAbortedCount: 0,
    lastExportProduced: 0,
  };

  const markDirty = (id: string) => {
    for (const fn of dirtyListeners.get(id) ?? []) fn();
  };

  const notesImpl = implement(Notes, ({ emit }) => ({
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
      emit.privatePing({ msg }, { to: ctx.client.id });
      return { ok: true as const };
    },
    async slowCall({ ms }, ctx) {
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
// Run All 11 Verification Scenarios
// ============================================================================

async function main() {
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
    backend.emit(Notes.notice, { text: "only-win1-iframe2" }, { to: (c) => c.window === "win-1" && c.frame === "iframe-2" });
    backend.emit(Notes.notice, { text: "only-win2-all" }, { to: (c) => c.window === "win-2" });
    backend.emit(Notes.notice, { text: "main-frames-only" }, { to: (c) => !c.frame });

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

  console.log("\nALL 11 VERIFICATION SCENARIOS PASSED! 🔥");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
