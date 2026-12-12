// Proof 1 of 3: every transport, in Bun, over real sockets on a loopback port the OS picks.
//
//   bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/run.ts
//
// One backend. One frontend function (`frontend` in ./app.ts). Nine ways to connect them, then
// four behaviours checked on their own: a dropped connection, the auth hook, a capability
// switched off, and a slow reader holding a fast stream back.
// Prints a table; exits non-zero if anything is not what the pages in this folder say.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { Profiles, editFromAnotherWindow, frontend, makeApp } from "./app.ts";
import type { Profile, Row } from "./app.ts";
import { IpcError, WINDOW, createIpc, http, isIpcError, memory, pipe, pipePair, sse, ws } from "./ipc.ts";
import type { Ipc, Transport } from "./ipc.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const failures: string[] = [];
const expect = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

// A file whose byte i is i % 251, so a range read can be checked without reading all of it.
const bigPath = join(tmpdir(), `ipc-proof-${crypto.randomUUID()}.bin`);
const bigSize = 1 << 20;
await Bun.write(bigPath, Uint8Array.from({ length: bigSize }, (_, i) => i % 251));

const app = makeApp({ bigFile: { path: bigPath, size: bigSize } });
const secured = makeApp({
  // The whole auth story: one hook. Headers over HTTP and SSE, the hello frame on a pipe; it reads the same.
  context({ auth }) {
    if (auth.authorization !== "Bearer good") throw new IpcError("UNAUTHENTICATED", "who are you?");
    return { user: "purr" };
  },
});

// One server, the same backend mounted three ways, to show that the mount decides what pages get.
const mounts = {
  plain: app.backend.web({ base: "/plain", events: false, ws: false, only: [Profiles] }),
  events: app.backend.web({ base: "/events", ws: false, only: [Profiles] }),
  full: app.backend.web({ base: "/full", only: [Profiles] }),
  secure: secured.backend.web({ base: "/secure", only: [Profiles] }),
};
type Socket = Parameters<typeof mounts.full.websocket.open>[0] & { data: { mount?: keyof typeof mounts } };
const sockets = new Set<Socket>();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, srv) {
    const url = new URL(req.url);
    for (const [name, mount] of Object.entries(mounts)) {
      if (!mount.match(req)) continue;
      if (url.pathname.endsWith("/ws")) return srv.upgrade(req, { data: { mount: name as keyof typeof mounts } }) ? undefined : new Response(null, { status: 400 });
      return mount.fetch(req, srv);
    }
    // Where a desktop shell would serve `ctx.fileUrl` from: any route that hands the request to the backend.
    if (url.pathname.startsWith("/files/")) return app.backend.fileResponse(req);
    // An API that predates all of this and is not changing: its own URLs, its own field names.
    const old = /^\/api\/profiles\/([^/]+)(?:\/mods\/([^/]+))?$/.exec(url.pathname);
    if (old) {
      const dto = (p: Profile) => ({ version: p.rev, active: p.enabled });
      if (req.method === "GET") return Response.json(dto(app.read(old[1] as string)));
      const body = (await req.json()) as { active: boolean; version: number };
      try {
        return Response.json(dto(app.setEnabled({ profileId: old[1] as string, modId: old[2] as string, enabled: body.active, ifRev: body.version })));
      } catch {
        return new Response("stale", { status: 409 });
      }
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    data: {} as { mount?: keyof typeof mounts },
    open(socket) {
      sockets.add(socket as unknown as Socket);
      mounts[socket.data.mount ?? "full"].websocket.open(socket as never);
    },
    message: (socket, message) => mounts.full.websocket.message(socket as never, message as string),
    close(socket) {
      sockets.delete(socket as unknown as Socket);
      mounts.full.websocket.close(socket as never);
    },
  },
});
const origin = `http://127.0.0.1:${server.port}`;
const wsUrl = (base: string) => `ws://127.0.0.1:${server.port}${base}/ws`;

/** A desktop window. In the real shell this pipe is that window's webview bridge (see ./native.ts for the real thing). */
function nativeWindow(windowId: string) {
  const [page, host] = pipePair();
  app.backend.attach(host, { transport: "native", window: windowId, files: `${origin}/files` });
  return createIpc({ transport: pipe("native", () => page) });
}

/** An existing REST API wrapped by hand, as a transport that can only do calls. The server does not change. */
const legacy: Transport = {
  label: "old-rest",
  connect: async () => ({ services: { profiles: { get: "call", setEnabled: "call" } } }),
  async call(id, input) {
    const { profileId, modId, enabled, ifRev } = input as { profileId: string; modId?: string; enabled?: boolean; ifRev?: number };
    const res =
      id === "profiles.get"
        ? await fetch(`${origin}/api/profiles/${profileId}`)
        : await fetch(`${origin}/api/profiles/${profileId}/mods/${modId}`, { method: "PATCH", body: JSON.stringify({ active: enabled, version: ifRev }) });
    if (res.status === 409) throw new IpcError("CONFLICT", "the profile changed");
    const dto = (await res.json()) as { version: number; active: string[] };
    return { profileId, rev: dto.version, enabled: dto.active };
  },
  close() {},
};

const other = nativeWindow("second"); // the "other window" that edits the same profile during every run
const main = nativeWindow("main");
const [framePort, parentPort] = pipePair(); // stands in for the MessagePort between an iframe and its parent page
main.relay(parentPort, { name: "sidebar", only: [Profiles] });

const rows: Record<string, Ipc> = {
  "1 plain HTTP": createIpc({ url: `${origin}/plain` }),
  "2 SSE only": createIpc({ transport: sse(`${origin}/events`) }),
  "3 HTTP + SSE": createIpc({ url: `${origin}/events` }),
  "4 WebSocket": createIpc({ url: `${origin}/full` }),
  "5 HTTP calls + WS signals": createIpc({ transport: [http(`${origin}/full`), ws(wsUrl("/full"))] }),
  "6 native window": main,
  "7 iframe in that window": createIpc({ transport: pipe("frame", () => framePort) }),
  "8 old REST API": createIpc({ transport: legacy }),
  "9 old REST + SSE": createIpc({ transport: [legacy, sse(`${origin}/events`)] }),
};

const table: Record<string, Row> = {};
for (const [name, ipc] of Object.entries(rows)) {
  const profileId = `row-${name[0]}`;
  table[name] = await frontend(ipc, { profileId, origin, anotherWindowEdits: () => editFromAnotherWindow(other, profileId) });
}
console.table(table);

const pick = (row: string) => {
  const r = table[row] as Row;
  return [r["call/stream/signal"], r.followed, r["other key"], r.write, r.stale, r.invalid, r["nudged (me only)"], r.progress, r["stops early"], r["seen as"], r.windows, r.pickFile, r.range];
};
const file = `206, 10 of ${bigSize} bytes, first is 2`;
const live = ["yes/yes/yes", "1,2,3", "1", "rev 2", "CONFLICT", "BAD_INPUT", 1, "0,50,100", true];
// Plain HTTP: calls and streams, no signals. It reads once and reads again; everything else is the same code.
expect("1", pick("1 plain HTTP"), ["yes/yes/no", "1,3", "-", "rev 2", "CONFLICT", "BAD_INPUT", 0, "0,50,100", true, "http", "-", "UNSUPPORTED", file]);
// SSE only: no calls at all, and it still shows the profile, because the first value of the signal is the current state.
expect("2", pick("2 SSE only"), ["no/no/yes", "1,2", "1", "-", "-", "-", 0, "-", "-", "http", "-", "UNSUPPORTED", "-"]);
expect("3", pick("3 HTTP + SSE"), [...live, "http", "-", "UNSUPPORTED", file]);
expect("4", pick("4 WebSocket"), [...live, "ws", "-", "UNSUPPORTED", file]);
expect("5", pick("5 HTTP calls + WS signals"), [...live, "http", "-", "UNSUPPORTED", file]);
expect("6", pick("6 native window"), [...live, "native:main", "main,second", "UNSUPPORTED", file]);
expect("7", pick("7 iframe in that window"), [...live, "native:main:sidebar", "-", "UNSUPPORTED", file]);
// The old API: only what was mapped. It has no schema, so the half revision is just "not the current one": a CONFLICT.
expect("8", pick("8 old REST API"), ["yes/no/no", "1,3", "-", "rev 2", "CONFLICT", "CONFLICT", 0, "-", "-", "-", "-", "UNSUPPORTED", "-"]);
expect("9", pick("9 old REST + SSE"), ["yes/no/yes", "1,2,3", "1", "rev 2", "CONFLICT", "CONFLICT", 0, "-", "-", "http", "-", "UNSUPPORTED", "-"]);

// ── A dropped connection: `on` stays connected, a stream is one run, and nothing is sent twice. ──
{
  const ipc = createIpc({ url: `${origin}/full` });
  await ipc.ready;
  const profiles = ipc.use(Profiles);
  const key = { profileId: "drop" };
  const followed: number[] = [];
  const states: string[] = [];
  let duringOutage = "not asked";
  const sub = profiles.on.changed(key, (p) => followed.push(p.rev));
  await sub.ready;
  const oneRun = (async () => {
    try {
      for await (const _ of profiles.progress({ steps: 100_000 })) void _;
      return "ended";
    } catch (e) {
      return isIpcError(e) ? e.code : String(e);
    }
  })();
  ipc.onState((s) => {
    states.push(s);
    // A call made while the socket is down never leaves the page, so it is safe to try again.
    if (s === "reconnecting") void profiles.get(key).then(() => (duringOutage = "sent"), (e) => (duringOutage = isIpcError(e) ? e.code : String(e)));
  });
  await sleep(20);
  for (const socket of [...sockets]) if (socket.data.mount === "full") socket.close(); // the server drops every socket
  const run = await oneRun;
  for (let i = 0; i < 300 && ipc.state !== "open"; i++) await sleep(10);
  for (let i = 0; i < 300 && followed.length < 2; i++) await sleep(10);
  await editFromAnotherWindow(other, "drop");
  for (let i = 0; i < 300 && followed.length < 3; i++) await sleep(10);
  const dropped = { "the stream in flight": run, "a call during the outage": duringOutage, states: states.join(" → "), "`on` followed": followed.join(",") };
  console.table({ "10 WebSocket dropped mid-run": dropped });
  // 1, then 1 again: the first value after listening again is the current state, which is the resync.
  expect("10", dropped, { "the stream in flight": "DISCONNECTED", "a call during the outage": "OFFLINE", states: "reconnecting → open", "`on` followed": "1,1,2" });
  ipc.close();
}

// ── Who is calling: one hook, the same over a pipe and over HTTP. ──
{
  const token = { authorization: "Bearer good" };
  const tryUser = async (ipc: Ipc) => {
    try {
      await ipc.ready;
      return await ipc.use(Profiles).user();
    } catch (e) {
      return isIpcError(e) ? e.code : String(e);
    } finally {
      ipc.close();
    }
  };
  const auth = {
    "WebSocket, with the token": await tryUser(createIpc({ url: `${origin}/secure`, auth: () => token })),
    "WebSocket, without": await tryUser(createIpc({ url: `${origin}/secure` })),
    "HTTP, with the token": await tryUser(createIpc({ transport: http(`${origin}/secure`), auth: () => token })),
    "HTTP, without": await tryUser(createIpc({ transport: http(`${origin}/secure`) })),
    "the same backend in memory": await tryUser(createIpc({ transport: memory(secured.backend), auth: () => token })),
  };
  console.table({ "11 ctx.user, from the context() hook": auth });
  expect("11", auth, { "WebSocket, with the token": "purr", "WebSocket, without": "UNAUTHENTICATED", "HTTP, with the token": "purr", "HTTP, without": "UNAUTHENTICATED", "the same backend in memory": "purr" });
}

// ── The same page with a capability switched off, for testing a degrade path without a server. ──
{
  const offline = createIpc({ transport: memory(app.backend, { signals: false }) });
  await offline.ready;
  expect("12", [offline.has(Profiles.get), offline.has(Profiles.progress), offline.has(Profiles.changed)], [true, true, false]);
  offline.close();
}

// ── A slow reader holds the backend back: on a pipe a stream never runs more than a window ahead. ──
{
  const paced = async (ipc: Ipc, hops: number) => {
    await ipc.ready;
    const profiles = ipc.use(Profiles);
    let read = 0;
    let ahead = 0;
    for await (const n of profiles.flood({ items: 1_000_000 })) {
      read = n;
      if (n % 20 === 0) {
        await sleep(15); // the backend could make a million numbers in this time; see how many it was allowed to
        ahead = Math.max(ahead, (await profiles.flooded()) - read);
      }
      if (n === 300) break;
    }
    return { read, "furthest the backend got ahead": ahead, "the most it may": WINDOW * hops, held: ahead > 0 && ahead <= WINDOW * hops };
  };
  const socket = createIpc({ url: `${origin}/full` });
  const pacing = {
    "over a WebSocket": await paced(socket, 1),
    "in the desktop window": await paced(main, 1),
    "in its relayed iframe (two hops)": await paced(rows["7 iframe in that window"] as Ipc, 2),
  };
  console.table({ "13 a million-item stream, read slowly": Object.fromEntries(Object.entries(pacing).map(([k, v]) => [k, `read ${v.read}, backend at most ${v["furthest the backend got ahead"]} ahead (limit ${v["the most it may"]})`])) });
  expect("13", Object.values(pacing).map((p) => p.held), [true, true, true]);
  socket.close();
}

for (const ipc of [...Object.values(rows), other]) ipc.close();
await server.stop(true);
await unlink(bigPath);
for (const f of failures) console.error(`FAIL ${f}`);
console.log(failures.length ? "run.ts: FAILED" : "run.ts: nine transports, a dropped connection, the auth hook, a file by URL and a paced stream all behaved as documented");
process.exit(failures.length ? 1 : 0);
