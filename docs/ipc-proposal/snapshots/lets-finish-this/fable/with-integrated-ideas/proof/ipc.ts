// The library, as a sketch: both ends in one file, no dependencies, Web APIs only.
// The same file runs in a page, in Bun, in Node and in an Electron main process.
//
// It is a sketch. It has no logging, no size limits, and it is not published anywhere.
// What it proves is in ./README.md; the three runners beside it (run.ts, browser.ts,
// native.ts) all drive the same demo app (./app.ts) through this file.

// ═══════════════════════════ 1. Contract ═══════════════════════════

export type Kind = "call" | "signal" | "stream";

/** Any Standard Schema (Zod, Valibot, ArkType) fits here. Optional: without one, types are the whole contract. */
export type Check = { readonly "~standard": { validate(value: unknown): unknown } };

/** One member of a service. `_i` and `_o` exist only for the type checker. */
export interface Member<K extends Kind = Kind, I = unknown, O = unknown> {
  readonly kind: K;
  readonly id: string; // "profiles.get": stamped by defineService()
  readonly check?: Check; // checked on the backend: a call's or stream's input, a signal's key
  readonly _i: I;
  readonly _o: O;
}

// NoInfer: inside defineService({...}) the surrounding type must not turn a bare call() into call<unknown, unknown>().
const member = (kind: Kind, check?: Check) => ({ kind, id: "", check }) as never;
/** The page asks, the backend answers once. */
export const call = <I = void, O = void>(o: { input?: Check } = {}): Member<"call", NoInfer<I>, NoInfer<O>> => member("call", o.input);
/** The backend tells the pages that are listening, optionally only those listening with the same key. It goes on after any one page leaves. */
export const signal = <K = void, V = void>(o: { key?: Check } = {}): Member<"signal", NoInfer<K>, NoInfer<V>> => member("signal", o.key);
/** The page asks, the backend answers many times, to that page only, and then it is over. Leaving stops the work. */
export const stream = <I = void, T = unknown>(o: { input?: Check } = {}): Member<"stream", NoInfer<I>, NoInfer<T>> => member("stream", o.input);

export type Members = Record<string, Member>;
const NAME = Symbol("ipc.service");
export type Service<M extends Members = Members> = M & { readonly [NAME]: string };

export function defineService<M extends Members>(name: string, members: M): Service<M> {
  const out: Record<string, Member> = {};
  for (const [key, m] of Object.entries(members)) {
    if (key === "on") throw new Error(`${name}: a member cannot be named "on"`);
    out[key] = { ...m, id: `${name}.${key}` };
  }
  return Object.assign(out, { [NAME]: name }) as Service<M>;
}

const isMember = (x: Service | Member): x is Member => typeof (x as Member).kind === "string";

/** Limits a mount, an attached pipe or a relayed iframe to some services or members. */
export type Scope = readonly (Service | Member)[];
const inScope = (scope: Scope | undefined, id: string) => !scope || scope.some((x) => (isMember(x) ? x.id === id : id.startsWith(`${x[NAME]}.`)));

// ═══════════════════════════ 2. Errors and shared shapes ═══════════════════════════

export class IpcError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "IpcError";
  }
}
export const isIpcError = (e: unknown, code?: string): e is IpcError => e instanceof IpcError && (code === undefined || e.code === code);

type WireError = { code: string; message: string; data?: unknown };
const toWire = (e: unknown): WireError =>
  e instanceof IpcError ? { code: e.code, message: e.message, ...(e.data !== undefined && { data: e.data }) } : { code: "INTERNAL", message: e instanceof Error ? e.message : String(e) };
const fromWire = (w: WireError) => new IpcError(w.code, w.message, w.data);
const aborted = (signal: AbortSignal) => new IpcError((signal.reason as { name?: string } | undefined)?.name === "TimeoutError" ? "TIMEOUT" : "CANCELLED");

/** What a backend serves: { profiles: { get: "call", changed: "signal", scan: "stream" } }. */
export type Services = Record<string, Record<string, Kind>>;
/** How the backend sees a page. `window` and `frame` are set by the host, never by the page. */
export type Client = { id: string; transport: string; window?: string; frame?: string };

/** Layer 0. Anything that moves ordered text both ways: a WebSocket, a webview bridge, Electron IPC, a MessagePort. */
export interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose?(cb: () => void): void;
  close?(): void;
}

type Frame = { t?: string; id?: unknown; m?: string; i?: unknown; f?: string; v?: unknown; n?: number; e?: WireError; client?: unknown; auth?: Record<string, string>; services?: Services; error?: WireError };
type Reply = { t: string; v?: unknown; e?: WireError };

const randomId = () => crypto.randomUUID();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const take = <K, V>(map: Map<K, V>, key: K) => {
  const value = map.get(key);
  map.delete(key);
  return value;
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  promise.catch(() => {}); // ignoring it must never be an unhandled rejection
  return { promise, resolve, reject };
}

/** Two keys are the same key when they are the same JSON, whatever the property order. */
const canon = (value: unknown): string =>
  value === undefined ? "" : JSON.stringify(value, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

async function checked(check: Check | undefined, value: unknown): Promise<unknown> {
  if (!check) return value;
  const result = (await check["~standard"].validate(value)) as { value?: unknown; issues?: unknown };
  if (result.issues) throw new IpcError("BAD_INPUT", "the input was rejected", result.issues);
  return result.value;
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        yield buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * How far a stream may run ahead of its reader on a pipe: the sender stops after this many unread
 * items and goes on when the reader asks for more with `pull`. Over HTTP the socket does this.
 */
export const WINDOW = 64;
function creditGate(signal: AbortSignal) {
  let credit = WINDOW;
  let wake: (() => void) | undefined;
  signal.addEventListener("abort", () => wake?.(), { once: true });
  return {
    grant(n: number) {
      credit += n;
      wake?.();
    },
    /** After sending one item: returns at once while the reader has room, otherwise when it pulls. */
    async spent() {
      credit--;
      while (credit <= 0 && !signal.aborted) await new Promise<void>((r) => (wake = r));
      wake = undefined;
    },
  };
}

// ═══════════════════════════ 3. Backend ═══════════════════════════

export interface Ctx {
  client: Client;
  /** Aborts when the page cancels, stops listening, times out or goes away. */
  signal: AbortSignal;
  /** The HTTP request, when there is one. */
  request?: Request;
  /** A URL this page can load, with Range, for a file too big to be a message. */
  fileUrl(path: string, options?: { type?: string; name?: string }): string;
  /** Whatever the backend's `context()` hook returned. */
  [extra: string]: unknown;
}
/** Who an emit is for: a client id (that page and its iframes), a client (`ctx.client`: exactly that page or iframe), or a test. */
export type Target = string | Client | ((client: Client, extra: Record<string, unknown>) => boolean);

type CallKeys<M> = { [K in keyof M]: M[K] extends Member<"call"> ? K : never }[keyof M];
type SignalKeys<M> = { [K in keyof M]: M[K] extends Member<"signal"> ? K : never }[keyof M];
type StreamKeys<M> = { [K in keyof M]: M[K] extends Member<"stream"> ? K : never }[keyof M];

/**
 * A signal's values come from `emit`. Listing it with `first` also gives each new listener a first
 * value (the current state); throwing from `first` refuses the listener.
 */
export type Feed<K, V> = true | { first(key: K, ctx: Ctx): V | undefined | Promise<V | undefined> };

export type Handlers<M> = {
  [K in CallKeys<M>]: M[K] extends Member<"call", infer I, infer O> ? (input: I, ctx: Ctx) => O | Promise<O> : never;
} & {
  /** A stream is an async generator: one run per caller. When the page leaves, it is closed and its `finally` runs. */
  [K in StreamKeys<M>]: M[K] extends Member<"stream", infer I, infer T> ? (input: I, ctx: Ctx) => AsyncIterable<T> : never;
} & {
  [K in SignalKeys<M>]?: M[K] extends Member<"signal", infer Key, infer V> ? Feed<Key, V> : never;
};
/** `emit.changed(key, value)` for a keyed signal, `emit.launched(value)` for one without a key. */
export type Emitters<M> = {
  [K in SignalKeys<M>]: M[K] extends Member<"signal", infer Key, infer V> ? ([Key] extends [void] ? (value: V) => void : (key: Key, value: V) => void) : never;
};
/** What `implement` hands the service: `emit` reaches every listener, `emitTo(target)` only those the target picks. */
export type Tools<M> = { emit: Emitters<M>; emitTo(target: Target): Emitters<M> };

type RawEmit = (id: string, key: unknown, value: unknown, to?: Target) => void;
type CallFn = (input: unknown, ctx: Ctx) => unknown;
type StreamFn = (input: unknown, ctx: Ctx) => AsyncIterable<unknown>;
type AnyFeed = Feed<unknown, unknown>;
type Served = {
  kinds: Record<string, Kind>;
  calls: Record<string, { fn: CallFn; check?: Check }>;
  streams: Record<string, { fn: StreamFn; check?: Check }>;
  feeds: Record<string, { feed: AnyFeed; check?: Check }>;
};
export type Implementation = { service: string; bind(emit: RawEmit): Served };

function build(svc: Service, setup: (tools: { emit: Record<string, unknown>; emitTo(target: Target): Record<string, unknown> }) => Record<string, unknown>, partial: boolean): Implementation {
  return {
    service: svc[NAME],
    bind(rawEmit) {
      const entries = Object.entries(svc as Members);
      // Two arguments are (key, value); one is (value) of a signal that has no key.
      const emitters = (to?: Target) => {
        const out: Record<string, unknown> = {};
        for (const [name, m] of entries) if (m.kind === "signal") out[name] = (...args: unknown[]) => (args.length > 1 ? rawEmit(m.id, args[0], args[1], to) : rawEmit(m.id, undefined, args[0], to));
        return out;
      };
      const handlers = setup({ emit: emitters(), emitTo: emitters });
      const served: Served = { kinds: {}, calls: {}, streams: {}, feeds: {} };
      for (const [name, m] of entries) {
        const h = handlers[name];
        if (m.kind === "signal") {
          if (h === undefined && partial) continue;
          served.kinds[name] = "signal";
          served.feeds[m.id] = { feed: (h ?? true) as AnyFeed, check: m.check };
        } else if (typeof h === "function") {
          served.kinds[name] = m.kind;
          if (m.kind === "call") served.calls[m.id] = { fn: h as CallFn, check: m.check };
          else served.streams[m.id] = { fn: h as StreamFn, check: m.check };
        } else if (!partial) throw new Error(`${m.id} is not implemented`);
      }
      return served;
    },
  };
}

/** Every call and stream of the service. Every signal is served; one without an entry is fed by `emit` alone. */
// NoInfer: M comes from the contract alone, so each handler's parameters get their types from it.
export function implement<M extends Members>(svc: Service<M>, setup: (tools: Tools<M>) => NoInfer<Handlers<M>>): Implementation {
  return build(svc, setup as never, false);
}
/** Some of the service: what this host has. A signal is served only when listed. Pages find out with `ipc.has()`. */
implement.partial = <M extends Members>(svc: Service<M>, setup: (tools: Tools<M>) => NoInfer<Partial<Handlers<M>>>): Implementation => build(svc, setup as never, true);

export type BackendOptions = {
  /** Who is this? Runs once per connection on a pipe and once per HTTP request. What it returns lands on `ctx`. Throw to refuse. */
  context?(info: { client: Client; auth: Record<string, string>; request?: Request }): Record<string, unknown> | Promise<Record<string, unknown>>;
  onConnect?(client: Client): void;
  onDisconnect?(client: Client): void;
  /** Opens a file for `ctx.fileUrl`. Default: `Bun.file`. */
  openFile?(path: string): Blob | Promise<Blob>;
};
export type Backend = ReturnType<typeof createBackend>;

export function createBackend(impls: Implementation[], options: BackendOptions = {}) {
  type Listener = { client: Client; extra: Record<string, unknown>; key: string; live: boolean; backlog: unknown[]; push(value: unknown): void };
  const services: Services = {};
  const calls = new Map<string, { fn: CallFn; check?: Check }>();
  const streams = new Map<string, { fn: StreamFn; check?: Check }>();
  const feeds = new Map<string, { feed: AnyFeed; check?: Check }>();
  const listeners = new Map<string, Set<Listener>>();
  const connected = new Map<object, Client>();
  const files = new Map<string, { path: string; type?: string }>();

  const emitRaw: RawEmit = (id, key, value, to) => {
    const k = canon(key);
    for (const s of listeners.get(id) ?? []) {
      if (s.key !== k) continue;
      if (to !== undefined && !(typeof to === "string" ? s.client.id === to : typeof to === "function" ? to(s.client, s.extra) : s.client.id === to.id && s.client.frame === to.frame)) continue;
      if (s.live) s.push(value);
      else s.backlog.push(value); // it is listening and its first value is still being read: nothing is lost
    }
  };

  for (const impl of impls) {
    const served = impl.bind(emitRaw);
    services[impl.service] = served.kinds;
    for (const [id, c] of Object.entries(served.calls)) calls.set(id, c);
    for (const [id, s] of Object.entries(served.streams)) streams.set(id, s);
    for (const [id, f] of Object.entries(served.feeds)) feeds.set(id, f);
  }

  const visible = (scope?: Scope): Services => {
    const out: Services = {};
    for (const [svc, members] of Object.entries(services)) {
      const kept = Object.entries(members).filter(([m]) => inScope(scope, `${svc}.${m}`));
      if (kept.length) out[svc] = Object.fromEntries(kept);
    }
    return out;
  };

  type Info = { client: Client; extra: Record<string, unknown>; scope?: Scope; files?: string; request?: Request };
  const ctxFor = (info: Info, frame: string | undefined, signal: AbortSignal): Ctx => ({
    ...info.extra,
    client: frame ? { ...info.client, frame } : info.client,
    signal,
    request: info.request,
    fileUrl(path, o = {}) {
      if (!info.files) throw new IpcError("UNSUPPORTED", "this host serves no files");
      const token = randomId();
      files.set(token, { path, type: o.type });
      return `${info.files}/${token}/${encodeURIComponent(o.name ?? path.split(/[\\/]/).pop() ?? "file")}`;
    },
  });

  async function runCall(id: string, input: unknown, ctx: Ctx, scope?: Scope): Promise<unknown> {
    const entry = calls.get(id);
    if (!entry || !inScope(scope, id)) throw new IpcError("UNSUPPORTED", `no call named ${id}`);
    return await entry.fn(await checked(entry.check, input), ctx);
  }

  /** One run of a stream. Leaving the loop that reads it closes the handler's generator. */
  async function* runStream(id: string, input: unknown, ctx: Ctx, scope?: Scope): AsyncGenerator<unknown> {
    const entry = streams.get(id);
    if (!entry || !inScope(scope, id)) throw new IpcError("UNSUPPORTED", `no stream named ${id}`);
    yield* entry.fn(await checked(entry.check, input), ctx);
  }

  /** One listener of a signal, until `ac` aborts. `say` sends `ready` and `item` for it, or `err` if it is refused. */
  async function listen(id: string, rawKey: unknown, info: Info, frame: string | undefined, ac: AbortController, say: (frame: Reply) => void) {
    let me: Listener | undefined;
    const leave = () => me && listeners.get(id)?.delete(me);
    try {
      const entry = feeds.get(id);
      if (!entry || !inScope(info.scope, id)) throw new IpcError("UNSUPPORTED", `no signal named ${id}`);
      const key = await checked(entry.check, rawKey);
      const ctx = ctxFor(info, frame, ac.signal);
      // Listen first, then read the current state: a change in between waits in the backlog.
      me = { client: ctx.client, extra: info.extra, key: canon(key), live: false, backlog: [], push: (v) => say({ t: "item", v }) };
      let set = listeners.get(id);
      if (!set) listeners.set(id, (set = new Set()));
      set.add(me);
      ac.signal.addEventListener("abort", leave, { once: true });
      const first = entry.feed === true ? undefined : await entry.feed.first(key, ctx);
      if (ac.signal.aborted) return;
      say({ t: "ready" });
      if (first !== undefined) me.push(first);
      for (const v of me.backlog.splice(0)) me.push(v);
      me.live = true;
    } catch (e) {
      leave();
      if (!ac.signal.aborted) say({ t: "err", e: toWire(e) });
    }
  }

  /** One page's operations: the same code behind a pipe and behind the event stream. `calls` is false on the event stream. */
  function session(post: (frame: object) => void, info: Info, o: { calls: boolean }) {
    let open = true;
    const running = new Map<unknown, AbortController>();
    const gates = new Map<unknown, ReturnType<typeof creditGate>>();
    const handle = {};
    connected.set(handle, info.client);
    options.onConnect?.(info.client);
    return {
      receive(f: Frame) {
        if (!open) return;
        if (f.t === "cancel") return void (gates.delete(f.id), take(running, f.id)?.abort());
        if (f.t === "pull") return void gates.get(f.id)?.grant(f.n ?? 0);
        if (typeof f.m !== "string" || (f.t !== "sub" && !((f.t === "call" || f.t === "stream") && o.calls))) return;
        const id = f.id;
        const m = f.m;
        const ac = new AbortController();
        running.set(id, ac);
        const say = (frame: Reply) => {
          if (!open || running.get(id) !== ac) return; // cancelled, or the page is gone
          post({ ...frame, id });
          if (frame.t === "ok" || frame.t === "end" || frame.t === "err") (running.delete(id), gates.delete(id)); // each operation ends once
        };
        if (f.t === "sub") return void listen(m, f.i, info, f.f, ac, say);
        const ctx = ctxFor(info, f.f, ac.signal);
        if (f.t === "call") return void runCall(m, f.i, ctx, info.scope).then((v) => say({ t: "ok", v }), (e) => say({ t: "err", e: toWire(e) }));
        const gate = creditGate(ac.signal);
        gates.set(id, gate);
        void (async () => {
          try {
            for await (const v of runStream(m, f.i, ctx, info.scope)) {
              if (ac.signal.aborted) return; // leaving the loop runs the generator's `finally`
              say({ t: "item", v });
              await gate.spent(); // the generator is not asked for the next item until the reader has room
              if (ac.signal.aborted) return;
            }
            say({ t: "end" });
          } catch (e) {
            say({ t: "err", e: toWire(e) });
          }
        })();
      },
      close() {
        if (!open) return;
        open = false;
        for (const ac of running.values()) ac.abort();
        running.clear();
        gates.clear();
        connected.delete(handle);
        options.onDisconnect?.(info.client);
      },
    };
  }

  /** The frame protocol on a pipe: WebSocket, webview bridge, Electron, Tauri, memory. */
  function attach(pipe: Pipe, host: { transport: string; window?: string; only?: Scope; files?: string }) {
    let current: ReturnType<typeof session> | undefined;
    const post = (frame: object) => pipe.send(JSON.stringify(frame));
    pipe.onMessage(async (text) => {
      let f: Frame;
      try {
        f = JSON.parse(text) as Frame;
      } catch {
        return;
      }
      if (f.t !== "hello") return current?.receive(f);
      // A hello on a pipe that already has a page is a new document (a reload): the old one is dropped whole.
      current?.close();
      current = undefined;
      const client: Client = { id: typeof f.client === "string" ? f.client : randomId(), transport: host.transport, ...(host.window && { window: host.window }) };
      try {
        const extra = (await options.context?.({ client, auth: f.auth ?? {} })) ?? {};
        current = session(post, { client, extra, scope: host.only, files: host.files }, { calls: true });
        post({ t: "hello", ipc: 1, client, services: visible(host.only) });
      } catch (e) {
        post({ t: "hello", ipc: 1, error: toWire(e) });
      }
    });
    pipe.onClose?.(() => current?.close());
    return () => current?.close();
  }

  /** `GET <files>/<token>/<name>` with Range. A web mount serves it itself; a desktop shell serves it from wherever it likes. */
  async function fileResponse(req: Request): Promise<Response> {
    // A page on another origin (a desktop window reading from the shell's file server) sends a preflight for Range.
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "range", "access-control-max-age": "600" } });
    const token = new URL(req.url).pathname.split("/").at(-2) ?? "";
    const entry = files.get(token);
    if (!entry) return new Response(null, { status: 404 });
    const open = options.openFile ?? ((path: string) => (globalThis as unknown as { Bun: { file(path: string): Blob } }).Bun.file(path));
    const blob = await open(entry.path);
    const headers = { "content-type": entry.type ?? (blob.type || "application/octet-stream"), "accept-ranges": "bytes", "access-control-allow-origin": "*" };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
    if (!range) return new Response(blob, { headers });
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) + 1 : blob.size, blob.size);
    return new Response(blob.slice(start, end), { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end - 1}/${blob.size}` } });
  }

  /** The same operations as plain HTTP: calls and streams as POSTs, signals over one event stream per page, a WebSocket for the frame protocol. */
  function web(o: { base?: string; events?: boolean; ws?: boolean; only?: Scope } = {}) {
    const base = o.base ?? "/ipc";
    const scope = o.only;
    const pages = new Map<string, ReturnType<typeof session>>();
    const STATUS: Record<string, number> = { BAD_INPUT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, UNSUPPORTED: 404, NOT_FOUND: 404, CONFLICT: 409, OFFLINE: 409, INTERNAL: 500 };
    const failure = (e: unknown) => {
      const error = toWire(e);
      return Response.json({ error }, { status: STATUS[error.code] ?? 400 });
    };
    const encoder = new TextEncoder();
    type Upgrader = { upgrade(req: Request, options?: { data?: unknown }): boolean; timeout?(req: Request, seconds: number): void };
    type Socket = { send(text: string): unknown; close(): void; data: { deliver?(text: string): void; closed?(): void } };

    return {
      match: (req: Request) => {
        const { pathname } = new URL(req.url);
        return pathname === base || pathname.startsWith(`${base}/`);
      },

      async fetch(req: Request, server?: Upgrader): Promise<Response | undefined> {
        const url = new URL(req.url);
        const path = url.pathname.slice(base.length);
        try {
          if (path === "" && req.method === "GET") {
            return Response.json({ ipc: 1, services: visible(scope), ...(o.events !== false && { events: `${base}/events` }), ...(o.ws !== false && { ws: `${base}/ws` }) });
          }
          if (path.startsWith("/r/")) return await fileResponse(req);
          if (path === "/ws" && o.ws !== false && server) return server.upgrade(req, { data: {} }) ? undefined : new Response("expected a websocket upgrade", { status: 400 });

          const frame = req.headers.get("x-ipc-frame");
          const client: Client = { id: req.headers.get("x-ipc-client") ?? url.searchParams.get("client") ?? randomId(), transport: "http", ...(frame && { frame }) };
          const info = async (): Promise<Info> => ({ client, extra: (await options.context?.({ client, auth: Object.fromEntries(req.headers), request: req })) ?? {}, scope, files: `${base}/r`, request: req });
          const ac = new AbortController();
          req.signal.addEventListener("abort", () => ac.abort(), { once: true });
          const input = async () => {
            const text = await req.text();
            return text ? (JSON.parse(text) as unknown) : undefined;
          };

          if (path.startsWith("/call/") && req.method === "POST") {
            const value = await runCall(decodeURIComponent(path.slice(6)), await input(), ctxFor(await info(), frame ?? undefined, ac.signal), scope);
            return value === undefined ? new Response(null, { status: 204 }) : Response.json(value);
          }

          if (path.startsWith("/stream/") && req.method === "POST") {
            // A stream over HTTP is the response body, one frame per line. `pull` runs only when the socket wants more,
            // so the socket paces it; closing the request stops it.
            server?.timeout?.(req, 0);
            const iterator = runStream(decodeURIComponent(path.slice(8)), await input(), ctxFor(await info(), frame ?? undefined, ac.signal), scope);
            const line = (f: Reply) => encoder.encode(`${JSON.stringify(f)}\n`);
            const body = new ReadableStream<Uint8Array>({
              async pull(ctrl) {
                try {
                  const { value, done } = await iterator.next();
                  if (!done) return ctrl.enqueue(line({ t: "item", v: value }));
                  ctrl.enqueue(line({ t: "end" }));
                } catch (e) {
                  ctrl.enqueue(line({ t: "err", e: toWire(e) }));
                }
                ctrl.close();
              },
              async cancel() {
                ac.abort();
                await iterator.return(undefined);
              },
            });
            return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-cache", "x-accel-buffering": "no" } });
          }

          if (path === "/events" && o.events !== false && req.method === "GET") {
            // One event stream per page carries every signal that page listens to.
            server?.timeout?.(req, 0); // Bun closes a silent request after 10 s; an event stream is allowed to be silent
            const mine = await info();
            let s: ReturnType<typeof session> | undefined;
            let ping: ReturnType<typeof setInterval> | undefined;
            const body = new ReadableStream<Uint8Array>({
              start(ctrl) {
                const write = (text: string) => ctrl.enqueue(encoder.encode(text));
                pages.get(client.id)?.close();
                s = session((f) => write(`data: ${JSON.stringify(f)}\n\n`), mine, { calls: false });
                pages.set(client.id, s);
                write(`data: ${JSON.stringify({ t: "hello", ipc: 1, client, services: visible(scope) })}\n\n`);
                ping = setInterval(() => write(": ping\n\n"), 15_000);
              },
              cancel() {
                clearInterval(ping);
                s?.close();
                if (pages.get(client.id) === s) pages.delete(client.id);
              },
            });
            return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" } });
          }

          if (path === "/events" && o.events !== false && req.method === "POST") {
            // The upstream half of that stream: `sub` and `cancel` frames.
            const s = pages.get(client.id);
            if (!s) throw new IpcError("OFFLINE", "open the event stream first");
            s.receive((await req.json()) as Frame);
            return new Response(null, { status: 204 });
          }
          throw new IpcError("UNSUPPORTED", `nothing at ${req.method} ${url.pathname}`);
        } catch (e) {
          return failure(e);
        }
      },

      /** Bun.serve's `websocket` option. Each socket becomes a Pipe. */
      websocket: {
        open(ws: Socket) {
          let deliver: (text: string) => void = () => {};
          const closers: (() => void)[] = [];
          ws.data.deliver = (text) => deliver(text);
          ws.data.closed = () => closers.forEach((cb) => cb());
          attach({ send: (t) => void ws.send(t), onMessage: (cb) => void (deliver = cb), onClose: (cb) => void closers.push(cb), close: () => ws.close() }, { transport: "ws", only: scope, files: `${base}/r` });
        },
        message: (ws: Socket, message: string | Uint8Array) => ws.data.deliver?.(String(message)),
        close: (ws: Socket) => ws.data.closed?.(),
      },
    };
  }

  return {
    attach,
    web,
    fileResponse,
    /** Emit from outside a handler: a tray click, a file watcher, a second launch of the app. */
    emit: <K, V>(m: Member<"signal", K, V>, key: K, value: V, o?: { to?: Target }) => emitRaw(m.id, key, value, o?.to),
    /** Every page that is connected right now, over any transport that can push. */
    get clients(): Client[] {
      return [...connected.values()];
    },
  };
}

// ═══════════════════════════ 4. Client transports ═══════════════════════════

export type State = "connecting" | "open" | "reconnecting" | "closed";
type Carry = { signal?: AbortSignal; frame?: string };
/** Where one listener's frames go. */
export type Sink = { ready(): void; item(value: unknown): void; end(error?: IpcError): void };
type Io = { clientId: string; auth?: () => Record<string, string> | Promise<Record<string, string>>; up(isUp: boolean): void };

/** Layer 1. A transport carries whichever of the three operations it has. Plain HTTP is a complete transport. */
export interface Transport {
  readonly label: string;
  /** Resolves when first connected, with what its end serves. Later drops and returns are reported through `io.up`. */
  connect(io: Io): Promise<{ services?: Services; client?: Client }>;
  call?(id: string, input: unknown, carry: Carry): Promise<unknown>;
  /** One run. Leaving the loop that reads it stops the backend's side. */
  stream?(id: string, input: unknown, carry: Carry): AsyncIterable<unknown>;
  /** Starts listening to a signal; returns the function that stops. */
  subscribe?(id: string, key: unknown, sink: Sink, carry: Carry): () => void;
  close(): void;
}

const offline = (label: string) => new IpcError("OFFLINE", `${label} is not connected: nothing was sent`);
const dropped = (label: string) => new IpcError("DISCONNECTED", `${label} dropped: whatever was in flight may or may not have run`);

/** Calls, streams and signals as frames on a Pipe. */
export function pipe(label: string, open: () => Pipe | Promise<Pipe>, o: { reconnect?: boolean; helloWithin?: number } = {}): Transport {
  let wire: Pipe | undefined;
  let io: Io | undefined;
  let stopped = false;
  let nextId = 1;
  const calls = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  const subs = new Map<number, Sink>();
  const runs = new Map<number, { item(v: unknown): void; end(error?: IpcError): void }>();
  const post = (frame: object) => wire?.send(JSON.stringify(frame));

  async function link(): Promise<{ services?: Services; client?: Client }> {
    const opened = await open();
    const hello = deferred<{ services?: Services; client?: Client }>();
    opened.onMessage((text) => {
      const f = JSON.parse(text) as Frame & { id: number };
      if (f.t === "hello") {
        if (f.error) return hello.reject(fromWire(f.error));
        wire = opened;
        io?.up(true);
        return hello.resolve({ services: f.services, client: f.client as Client });
      }
      if (f.t === "ok") take(calls, f.id)?.resolve(f.v);
      else if (f.t === "ready") subs.get(f.id)?.ready();
      else if (f.t === "item") (subs.get(f.id) ?? runs.get(f.id))?.item(f.v);
      else if (f.t === "end") (take(subs, f.id) ?? take(runs, f.id))?.end();
      else if (f.t === "err") {
        const error = fromWire(f.e as WireError);
        take(calls, f.id)?.reject(error);
        (take(subs, f.id) ?? take(runs, f.id))?.end(error);
      }
    });
    opened.onClose?.(() => {
      hello.reject(dropped(label));
      if (wire !== opened) return;
      wire = undefined;
      for (const c of calls.values()) c.reject(dropped(label));
      for (const s of [...subs.values(), ...runs.values()]) s.end(dropped(label));
      calls.clear();
      subs.clear();
      runs.clear();
      io?.up(false);
      if (o.reconnect && !stopped) void relink();
    });
    opened.send(JSON.stringify({ t: "hello", ipc: 1, client: io?.clientId, auth: await io?.auth?.() }));
    if (o.helloWithin) setTimeout(() => hello.reject(offline(label)), o.helloWithin);
    return hello.promise;
  }
  async function relink() {
    for (let wait = 50; !stopped; wait = Math.min(wait * 2, 5_000)) {
      await sleep(wait);
      if (await link().then(() => true, () => false)) return;
    }
  }

  return {
    label,
    connect(theIo) {
      io = theIo;
      return link();
    },
    call(m, i, carry) {
      return new Promise((resolve, reject) => {
        if (!wire) return reject(offline(label));
        const id = nextId++;
        calls.set(id, { resolve, reject });
        post({ t: "call", id, m, i, ...(carry.frame && { f: carry.frame }) });
        carry.signal?.addEventListener(
          "abort",
          () => {
            if (!calls.delete(id)) return;
            post({ t: "cancel", id });
            reject(aborted(carry.signal as AbortSignal));
          },
          { once: true },
        );
      });
    },
    async *stream(m, i, carry) {
      if (!wire) throw offline(label);
      const id = nextId++;
      const waiting: unknown[] = [];
      let wake: (() => void) | undefined;
      let over = false;
      let failure: IpcError | undefined;
      const end = (error?: IpcError) => ((over = true), (failure = error), wake?.());
      runs.set(id, { item: (v) => (waiting.push(v), wake?.()), end });
      post({ t: "stream", id, m, i, ...(carry.frame && { f: carry.frame }) });
      const onAbort = () => end(aborted(carry.signal as AbortSignal));
      carry.signal?.addEventListener("abort", onAbort, { once: true });
      let read = 0;
      try {
        for (;;) {
          if (failure) throw failure;
          if (waiting.length) {
            yield waiting.shift();
            // The reader came back for more. Every half window, tell the backend it may send that many again.
            if (++read === WINDOW / 2) (read = 0), post({ t: "pull", id, n: WINDOW / 2 });
          } else if (over) return;
          else {
            await new Promise<void>((r) => (wake = r));
            wake = undefined;
          }
        }
      } finally {
        carry.signal?.removeEventListener("abort", onAbort);
        if (runs.delete(id)) post({ t: "cancel", id }); // still registered: the backend has not ended it, so stop it
      }
    },
    subscribe(m, i, sink, carry) {
      if (!wire) {
        queueMicrotask(() => sink.end(offline(label)));
        return () => {};
      }
      const id = nextId++;
      subs.set(id, sink);
      post({ t: "sub", id, m, i, ...(carry.frame && { f: carry.frame }) });
      return () => {
        if (subs.delete(id)) post({ t: "cancel", id });
      };
    },
    close() {
      stopped = true;
      wire?.close?.();
    },
  };
}

/** A WebSocket as a Pipe. Reconnects by itself. */
export const ws = (url: string): Transport =>
  pipe(
    "ws",
    () =>
      new Promise<Pipe>((resolve, reject) => {
        const socket = new WebSocket(url);
        socket.onerror = () => reject(offline("ws"));
        socket.onopen = () =>
          resolve({
            send: (text) => socket.send(text),
            onMessage: (cb) => void (socket.onmessage = (e) => cb(String(e.data))),
            onClose: (cb) => void (socket.onclose = () => cb()),
            close: () => socket.close(),
          });
      }),
    { reconnect: true },
  );

/** Calls as `POST <base>/call/<id>`, streams as `POST <base>/stream/<id>` answered line by line. A complete transport for a backend that only speaks HTTP. */
export function http(base: string): Transport {
  let io: Io | undefined;
  const send = async (kind: "call" | "stream", id: string, input: unknown, carry: Carry) => {
    try {
      return await fetch(`${base}/${kind}/${id}`, {
        method: "POST",
        signal: carry.signal,
        headers: { ...(await io?.auth?.()), "content-type": "application/json", "x-ipc-client": io?.clientId ?? "", ...(carry.frame && { "x-ipc-frame": carry.frame }) },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
    } catch {
      throw carry.signal?.aborted ? aborted(carry.signal) : dropped("http");
    }
  };
  const refused = async (res: Response) => {
    const body = (await res.json().catch(() => undefined)) as { error?: WireError } | undefined;
    return body?.error ? fromWire(body.error) : new IpcError("INTERNAL", `HTTP ${res.status}`);
  };
  return {
    label: "http",
    async connect(theIo) {
      io = theIo;
      const res = await fetch(base, { headers: await io.auth?.() });
      if (!res.ok) throw new IpcError(res.status === 401 ? "UNAUTHENTICATED" : "OFFLINE", `no manifest at ${base} (HTTP ${res.status})`);
      io.up(true);
      return { services: ((await res.json()) as { services: Services }).services };
    },
    async call(id, input, carry) {
      const res = await send("call", id, input, carry);
      if (!res.ok) throw await refused(res);
      return res.status === 204 ? undefined : await res.json();
    },
    async *stream(id, input, carry) {
      const mine = new AbortController();
      const signal = carry.signal ? AbortSignal.any([carry.signal, mine.signal]) : mine.signal;
      try {
        const res = await send("stream", id, input, { ...carry, signal });
        if (!res.ok) throw await refused(res);
        for await (const line of lines(res.body as ReadableStream<Uint8Array>)) {
          if (!line) continue;
          const f = JSON.parse(line) as Reply;
          if (f.t === "item") yield f.v;
          else if (f.t === "err") throw fromWire(f.e as WireError);
          else if (f.t === "end") return;
        }
        throw dropped("http");
      } catch (e) {
        throw isIpcError(e) ? e : carry.signal?.aborted ? aborted(carry.signal) : dropped("http");
      } finally {
        mine.abort(); // leaving the loop early closes the request, which stops the backend's side
      }
    },
    close() {},
  };
}

/** Signals over Server-Sent Events: one stream per page for everything it listens to, and a POST to start or stop listening. */
export function sse(base: string): Transport {
  const url = () => `${base}/events?client=${io?.clientId}`;
  const subs = new Map<number, Sink>();
  let io: Io | undefined;
  let nextId = 1;
  let up = false;
  let stop = new AbortController();
  let stopped = false;

  const send = async (frame: object) => {
    const res = await fetch(url(), { method: "POST", headers: { ...(await io?.auth?.()), "content-type": "application/json" }, body: JSON.stringify(frame) });
    if (!res.ok) throw dropped("sse");
  };
  async function link(): Promise<{ services?: Services; client?: Client }> {
    stop = new AbortController();
    const res = await fetch(url(), { signal: stop.signal, headers: { ...(await io?.auth?.()), accept: "text/event-stream" } });
    if (!res.ok || !res.body) throw new IpcError(res.status === 401 ? "UNAUTHENTICATED" : "OFFLINE", `no event stream at ${base}/events (HTTP ${res.status})`);
    const frames = (async function* () {
      for await (const line of lines(res.body as ReadableStream<Uint8Array>)) if (line.startsWith("data: ")) yield JSON.parse(line.slice(6)) as Frame & { id: number };
    })();
    const hello = (await frames.next()).value;
    up = true;
    io?.up(true);
    void (async () => {
      try {
        for await (const f of frames) {
          if (f.t === "ready") subs.get(f.id)?.ready();
          else if (f.t === "item") subs.get(f.id)?.item(f.v);
          else if (f.t === "end") take(subs, f.id)?.end();
          else if (f.t === "err") take(subs, f.id)?.end(fromWire(f.e as WireError));
        }
      } catch {}
      up = false;
      for (const s of subs.values()) s.end(dropped("sse"));
      subs.clear();
      io?.up(false);
      for (let wait = 50; !stopped; wait = Math.min(wait * 2, 5_000)) {
        await sleep(wait);
        if (await link().then(() => true, () => false)) return;
      }
    })();
    return { services: hello?.services, client: hello?.client as Client | undefined };
  }

  return {
    label: "sse",
    connect(theIo) {
      io = theIo;
      return link();
    },
    subscribe(m, i, sink, carry) {
      if (!up) {
        queueMicrotask(() => sink.end(offline("sse")));
        return () => {};
      }
      const id = nextId++;
      subs.set(id, sink);
      send({ t: "sub", id, m, i, ...(carry.frame && { f: carry.frame }) }).catch((e) => take(subs, id)?.end(e as IpcError));
      return () => {
        if (subs.delete(id)) send({ t: "cancel", id }).catch(() => {});
      };
    },
    close() {
      stopped = true;
      stop.abort();
    },
  };
}

/** What `createIpc({ url })` does in a browser: ask the backend what it has mounted and take the best of it. */
export async function discover(base: string, auth?: Io["auth"]): Promise<Transport[]> {
  const res = await fetch(base, { headers: await auth?.() });
  if (!res.ok) throw new IpcError(res.status === 401 ? "UNAUTHENTICATED" : "OFFLINE", `no manifest at ${base} (HTTP ${res.status})`);
  const manifest = (await res.json()) as { events?: string; ws?: string };
  const here = typeof location === "undefined" ? undefined : location.href;
  if (manifest.ws) return [ws(new URL(manifest.ws, new URL(base, here)).href.replace(/^http/, "ws"))];
  return manifest.events ? [http(base), sse(base)] : [http(base)];
}

/** Two Pipe ends joined in memory. */
export function pipePair(): [Pipe, Pipe] {
  type End = { cb?: (text: string) => void; backlog: string[]; closers: (() => void)[] };
  const a: End = { backlog: [], closers: [] };
  const b: End = { backlog: [], closers: [] };
  let closed = false;
  const end = (self: End, peer: End): Pipe => ({
    send: (text) => queueMicrotask(() => (closed ? undefined : peer.cb ? peer.cb(text) : void peer.backlog.push(text))),
    onMessage(cb) {
      self.cb = cb;
      for (const text of self.backlog.splice(0)) cb(text);
    },
    onClose: (cb) => void self.closers.push(cb),
    close() {
      if (closed) return;
      closed = true;
      for (const cb of [...a.closers, ...b.closers]) cb();
    },
  });
  return [end(a, b), end(b, a)];
}

/** The real backend with no sockets, for tests. `{ signals: false }` shows the page what plain HTTP would. */
export function memory(backend: Backend, o: { signals?: boolean; window?: string } = {}): Transport {
  const [page, host] = pipePair();
  backend.attach(host, { transport: "memory", window: o.window });
  const t = pipe("memory", () => page);
  return o.signals === false ? { label: t.label, connect: t.connect, call: t.call, stream: t.stream, close: t.close } : t;
}

const portPipe = (port: MessagePort): Pipe => ({
  send: (text) => port.postMessage(text),
  onMessage: (cb) => {
    port.onmessage = (e) => cb(String(e.data));
  },
  close: () => port.close(),
});

// ═══════════════════════════ 5. Client ═══════════════════════════

export type CallOptions = { signal?: AbortSignal; timeout?: number };
/** What `on` returns. It keeps you listening: after a dropped connection it starts listening again by itself. */
export type Subscription = {
  /** Resolves once the backend has the listener; rejects if it was refused. Safe to ignore. */
  readonly ready: Promise<void>;
  /** Resolves when it is over for good: `undefined` after `unsubscribe()`, the error otherwise. Never rejects. */
  readonly closed: Promise<IpcError | undefined>;
  unsubscribe(): void;
};

type Args<I> = [I] extends [void] ? [input?: undefined, options?: CallOptions] : [input: I, options?: CallOptions];
type OnArgs<K, V> = [K] extends [void] ? [listener: (value: V) => void, options?: { signal?: AbortSignal }] : [key: K, listener: (value: V) => void, options?: { signal?: AbortSignal }];

export type Bound<M> = {
  [K in CallKeys<M>]: M[K] extends Member<"call", infer I, infer O> ? (...args: Args<I>) => Promise<O> : never;
} & {
  /** One run, read with `for await`. It ends when the backend ends it, and throws if the connection drops. */
  [K in StreamKeys<M>]: M[K] extends Member<"stream", infer I, infer T> ? (...args: Args<I>) => AsyncIterable<T> : never;
} & {
  /** Qt-style: a listener that stays connected until you disconnect it. */
  on: { [K in SignalKeys<M>]: M[K] extends Member<"signal", infer Key, infer V> ? (...args: OnArgs<Key, V>) => Subscription : never };
};

type TransportSource = Transport | Transport[] | (() => Promise<Transport | Transport[]>);
export type IpcOptions = {
  /** Where the backend is when the page runs in a plain browser. Leave it out for a desktop-only app. */
  url?: string;
  /** Skip detection and use exactly this. */
  transport?: TransportSource;
  /** Sent as headers over HTTP and SSE, and in `hello` on a pipe. */
  auth?: Io["auth"];
};
export type Ipc = ReturnType<typeof createIpc>;

export function createIpc(options: IpcOptions = {}) {
  const clientId = randomId();
  const watchers = new Set<(state: State) => void>();
  const servedBy = new Map<Transport, Services>(); // what each transport said its end serves
  const down = new Set<Transport>();
  const listening = new Set<() => void>(); // every live `on`, so close() can end them
  let all: Transport[] = [];
  let carrier: Partial<Record<Kind, Transport>> = {};
  let me: Client | undefined;
  let phase: "connecting" | "ready" | "closed" = "connecting";
  let last: State = "connecting";

  const state = (): State => (phase === "closed" ? "closed" : phase === "connecting" ? "connecting" : down.size ? "reconnecting" : "open");
  const announce = () => {
    const now = state();
    if (now === last) return;
    last = now;
    for (const cb of watchers) cb(now);
  };
  const ioFor = (t: Transport): Io => ({ clientId, auth: options.auth, up: (isUp) => ((isUp ? down.delete(t) : down.add(t)), announce()) });
  const list = (x: Transport | Transport[]) => [x].flat();

  // In order: what you passed; the pipe a desktop shell put on the page; the page that embeds this iframe; the URL.
  const candidates: (() => Promise<Transport[] | undefined>)[] = options.transport
    ? [async () => list(typeof options.transport === "function" ? await options.transport() : (options.transport as Transport | Transport[]))]
    : [
        async () => {
          const bridge = (globalThis as { __ipc__?: Pipe | Promise<Pipe> }).__ipc__;
          return bridge ? [pipe("native", () => bridge)] : undefined;
        },
        async () => {
          if (typeof window === "undefined" || window.parent === window) return undefined;
          const { port1, port2 } = new MessageChannel();
          window.parent.postMessage({ ipc: "connect" }, "*", [port2]);
          return [pipe("frame", () => portPipe(port1), { helloWithin: 300 })]; // no relay there: give up and try the URL
        },
        async () => (options.url ? discover(options.url, options.auth) : undefined),
      ];

  const ready = (async () => {
    let failure: unknown = new IpcError("UNSUPPORTED", "no backend: not in a desktop shell, no page relaying for this iframe, and no url");
    for (const candidate of candidates) {
      const found = await candidate();
      if (!found) continue;
      try {
        const hellos = await Promise.all(found.map((t) => t.connect(ioFor(t))));
        all = found;
        hellos.forEach((hello, i) => {
          servedBy.set(found[i] as Transport, hello.services ?? {});
          me ??= hello.client;
        });
        // The whole composition rule: the first transport that can carry a kind carries it.
        carrier = { call: all.find((t) => t.call), stream: all.find((t) => t.stream), signal: all.find((t) => t.subscribe) };
        phase = "ready";
        return announce();
      } catch (e) {
        failure = e;
        for (const t of found) t.close();
      }
    }
    throw failure;
  })();
  ready.catch(() => ((phase = "closed"), announce()));

  const transportName = () => all.map((t) => t.label).join("+") || "nothing";
  const usable = (id: string, kind: Kind) => {
    const dot = id.indexOf(".");
    const via = carrier[kind]; // usable when the transport that would carry it says its end serves it
    return !!via && servedBy.get(via)?.[id.slice(0, dot)]?.[id.slice(dot + 1)] === kind;
  };
  const refuse = (id: string) => new IpcError("UNSUPPORTED", `${id} is not available over ${transportName()}`);
  const asIpcError = (e: unknown) => (e instanceof IpcError ? e : new IpcError("INTERNAL", String(e)));
  const bounded = (o: CallOptions) => (o.timeout ? AbortSignal.any([...(o.signal ? [o.signal] : []), AbortSignal.timeout(o.timeout)]) : o.signal);

  async function call(id: string, input?: unknown, o: CallOptions & { frame?: string } = {}): Promise<unknown> {
    await ready;
    if (!usable(id, "call")) throw refuse(id);
    return (carrier.call as Required<Transport>).call(id, input, { signal: bounded(o), frame: o.frame });
  }

  async function* stream(id: string, input?: unknown, o: CallOptions & { frame?: string } = {}): AsyncGenerator<unknown> {
    await ready;
    if (!usable(id, "stream")) throw refuse(id);
    yield* (carrier.stream as Required<Transport>).stream(id, input, { signal: bounded(o), frame: o.frame });
  }

  /** One attempt at listening, on whatever carries signals. */
  function listenOnce(id: string, key: unknown, sink: Sink, frame?: string): () => void {
    if (!usable(id, "signal")) {
      queueMicrotask(() => sink.end(refuse(id)));
      return () => {};
    }
    return (carrier.signal as Required<Transport>).subscribe(id, key, sink, { frame });
  }

  function on(id: string, key: unknown, listener: (value: unknown) => void, o: { signal?: AbortSignal; frame?: string } = {}): Subscription {
    const isReady = deferred<void>();
    const closed = deferred<IpcError | undefined>();
    let cancel = () => {};
    let over = false;
    const finish = (error?: IpcError) => {
      if (over) return;
      over = true;
      listening.delete(unsubscribe);
      isReady.reject(error ?? new IpcError("CANCELLED"));
      closed.resolve(error);
    };
    const unsubscribe = () => {
      cancel();
      finish();
    };
    listening.add(unsubscribe);
    void (async () => {
      try {
        await ready;
      } catch (e) {
        return finish(asIpcError(e));
      }
      for (let wait = 50; !over && phase !== "closed"; wait = Math.min(wait * 2, 5_000)) {
        const ended = deferred<IpcError | undefined>();
        cancel = listenOnce(id, key, { ready: () => (isReady.resolve(), (wait = 50)), item: (v) => void (over || listener(v)), end: (e) => ended.resolve(e) }, o.frame);
        const error = await ended.promise;
        if (over) return;
        // Refused: that is final. Dropped: `on` means stay connected, so listen again.
        if (!error || (error.code !== "DISCONNECTED" && error.code !== "OFFLINE")) return finish(error);
        await sleep(wait);
      }
    })();
    o.signal?.addEventListener("abort", unsubscribe, { once: true });
    return { ready: isReady.promise, closed: closed.promise, unsubscribe };
  }

  /**
   * Serve an iframe through this page. The child speaks the frame protocol on a MessagePort; every operation is
   * re-issued through this client, so it works over any transport and the backend, the wire and the host need no
   * iframe support. `only` limits what the child can reach. Call it before the iframe loads.
   */
  function relay(target: Pipe | HTMLIFrameElement, o: { name?: string; only?: Scope } = {}): () => void {
    if (!("send" in target)) {
      let stopChild = () => {};
      const onMessage = (event: MessageEvent) => {
        const port = event.ports[0];
        if (event.source !== target.contentWindow || (event.data as { ipc?: string } | null)?.ipc !== "connect" || !port) return;
        stopChild(); // the iframe reloaded: its old document is gone
        stopChild = relay(portPipe(port), o);
      };
      window.addEventListener("message", onMessage);
      return () => (window.removeEventListener("message", onMessage), stopChild());
    }
    const child = target;
    let running = new Map<unknown, () => void>();
    let gates = new Map<unknown, ReturnType<typeof creditGate>>();
    const post = (frame: object) => child.send(JSON.stringify(frame));
    const stop = () => {
      for (const cancel of running.values()) cancel();
      running = new Map();
      gates = new Map();
    };
    child.onMessage(async (text) => {
      const f = JSON.parse(text) as Frame;
      if (f.t === "hello") {
        stop();
        await ready.catch(() => {});
        const shown: Services = {};
        for (const [svc, members] of [...servedBy.values()].flatMap((s) => Object.entries(s))) {
          for (const [name, kind] of Object.entries(members)) if (inScope(o.only, `${svc}.${name}`) && usable(`${svc}.${name}`, kind)) (shown[svc] ??= {})[name] = kind;
        }
        return post({ t: "hello", ipc: 1, client: { ...me, ...(o.name && { frame: o.name }) }, services: shown });
      }
      if (f.t === "cancel") return void (gates.delete(f.id), take(running, f.id)?.());
      if (f.t === "pull") return void gates.get(f.id)?.grant(f.n ?? 0);
      if (typeof f.m !== "string" || (f.t !== "call" && f.t !== "sub" && f.t !== "stream")) return;
      const id = f.id;
      const m = f.m;
      const mine = running;
      const say = (frame: Reply) => void (mine === running && mine.has(id) && post({ ...frame, id }));
      const done = (frame: Reply) => (say(frame), void mine.delete(id), void gates.delete(id));
      if (!inScope(o.only, m)) return post({ t: "err", id, e: toWire(refuse(m)) });
      const ac = new AbortController();
      mine.set(id, () => ac.abort());
      if (f.t === "call") {
        call(m, f.i, { signal: ac.signal, frame: o.name }).then((v) => done({ t: "ok", v }), (e) => done({ t: "err", e: toWire(e) }));
      } else if (f.t === "sub") {
        const cancel = listenOnce(m, f.i, { ready: () => say({ t: "ready" }), item: (v) => say({ t: "item", v }), end: (e) => done(e ? { t: "err", e: toWire(e) } : { t: "end" }) }, o.name);
        ac.signal.addEventListener("abort", cancel, { once: true });
      } else {
        // The child's stream is this page's stream, read only as fast as the child has room: the pacing holds end to end.
        const gate = creditGate(ac.signal);
        gates.set(id, gate);
        void (async () => {
          try {
            for await (const v of stream(m, f.i, { signal: ac.signal, frame: o.name })) {
              say({ t: "item", v });
              await gate.spent();
              if (ac.signal.aborted) return;
            }
            done({ t: "end" });
          } catch (e) {
            done({ t: "err", e: toWire(e) });
          }
        })();
      }
    });
    child.onClose?.(stop);
    return stop;
  }

  return {
    /** Resolves once a transport is connected and the backend has said what it serves. */
    ready,
    get state() {
      return state();
    },
    onState: (cb: (state: State) => void) => (watchers.add(cb), () => void watchers.delete(cb)),
    /** What this connection can carry at all. For a debug panel; features ask `has`. */
    get caps() {
      return { calls: !!carrier.call, streams: !!carrier.stream, signals: !!carrier.signal, transport: transportName() };
    },
    /** How the backend sees this page. */
    get client() {
      return me;
    },
    /** Can I use this? A member: a connected transport can carry it and says its end serves it. A service: any member. */
    has: (x: Service | Member): boolean => (isMember(x) ? usable(x.id, x.kind) : Object.values(x as Members).some((m) => usable(m.id, m.kind))),

    /** The typed surface feature code uses. */
    use<M extends Members>(svc: Service<M>): Bound<M> {
      const bound: Record<string, unknown> = {};
      const ons: Record<string, unknown> = {};
      for (const [name, m] of Object.entries(svc as Members)) {
        if (m.kind === "call") bound[name] = (input?: unknown, o?: CallOptions) => call(m.id, input, o);
        else if (m.kind === "stream") bound[name] = (input?: unknown, o?: CallOptions) => stream(m.id, input, o);
        // on.changed(key, listener) for a keyed signal, on.launched(listener) for one without a key
        else ons[name] = (...args: unknown[]) => (typeof args[0] === "function" ? on(m.id, undefined, args[0] as (v: unknown) => void, args[1] as never) : on(m.id, args[0], args[1] as (v: unknown) => void, args[2] as never));
      }
      return { ...bound, on: ons } as Bound<M>;
    },

    /** The same operations by name, untyped: command palettes, devtools, adapters. */
    call,
    stream,
    on,
    relay,

    close() {
      phase = "closed";
      for (const unsubscribe of [...listening]) unsubscribe();
      for (const t of all) t.close();
      announce();
    },
  };
}
