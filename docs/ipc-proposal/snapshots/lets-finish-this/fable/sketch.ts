// The whole proposal as one runnable file. No dependencies.
//
//   bun docs/ipc-proposal/snapshots/lets-finish-this/fable/sketch.ts
//
// Sections 1 to 5 are the library: Web APIs only, so the same code runs in a page, in Bun,
// in Node and in an Electron main process. Section 6 is the demo: ONE frontend function,
// run unchanged against nine ways of reaching ONE backend, over real sockets on a loopback
// port the OS picks. It prints a table and exits non-zero if any expectation fails.
//
// It is a sketch: no reconnect loop, no input validation, no iframe DOM glue. README.md and
// the other pages say what a real implementation adds. "sweetipc" is a working name.

// ═══════════════════════════ 1. Contract ═══════════════════════════

export type Kind = "call" | "stream" | "event";

/** One member of a service. `_i` and `_o` exist only for the type checker. */
export interface Member<K extends Kind = Kind, I = unknown, O = unknown> {
  readonly kind: K;
  readonly id: string; // "todos.add": stamped by service()
  readonly _i: I;
  readonly _o: O;
}

// NoInfer: inside service({...}) the surrounding type must not turn a bare call() into call<unknown, unknown>().
const member = (kind: Kind) => ({ kind, id: "" }) as never;
/** page -> backend -> page, one answer. */
export const call = <I = void, O = void>(): Member<"call", NoInfer<I>, NoInfer<O>> => member("call");
/** page -> backend, then many items back to that caller. */
export const stream = <I = void, T = unknown>(): Member<"stream", NoInfer<I>, NoInfer<T>> => member("stream");
/** backend -> pages, nobody asked. A Qt signal. */
export const event = <T = void>(): Member<"event", void, NoInfer<T>> => member("event");

export type Members = Record<string, Member>;
const NAME = Symbol("sweetipc.service");
export type Service<M extends Members = Members> = M & { readonly [NAME]: string };

export function service<M extends Members>(name: string, members: M): Service<M> {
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
const inScope = (scope: Scope | undefined, id: string) =>
  !scope || scope.some((x) => (isMember(x) ? x.id === id : id.startsWith(`${x[NAME]}.`)));

// ═══════════════════════════ 2. Errors and wire shapes ═══════════════════════════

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
  e instanceof IpcError
    ? { code: e.code, message: e.message, ...(e.data !== undefined && { data: e.data }) }
    : { code: "INTERNAL", message: e instanceof Error ? e.message : String(e) };
const fromWire = (w: WireError) => new IpcError(w.code, w.message, w.data);
const aborted = (signal: AbortSignal) => new IpcError((signal.reason as { name?: string } | undefined)?.name === "TimeoutError" ? "TIMEOUT" : "CANCELLED");

/** What a backend serves: { todos: { add: "call", changed: "event" } }. */
export type Services = Record<string, Record<string, Kind>>;
export type Client = { id: string; transport: string; window?: string; frame?: string };

/** Layer 0. Anything that carries ordered text both ways: a WebSocket, a webview bridge, Electron IPC, a MessagePort. */
export interface Pipe {
  send(text: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose?(cb: () => void): void;
  close?(): void;
}

const randomId = () => crypto.randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
    if (buffer) yield buffer;
  } finally {
    reader.cancel().catch(() => {});
  }
}

function queue<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: unknown;
  return {
    push(v: T) {
      items.push(v);
      wake?.();
    },
    end(e?: unknown) {
      ended = true;
      failure = e;
      wake?.();
    },
    async *drain(): AsyncGenerator<T> {
      for (;;) {
        if (items.length) yield items.shift() as T;
        else if (ended) {
          if (failure) throw failure;
          return;
        } else {
          await new Promise<void>((r) => (wake = r));
          wake = undefined;
        }
      }
    },
  };
}

// ═══════════════════════════ 3. Backend ═══════════════════════════

export type Ctx = { client: Client; signal: AbortSignal; request?: Request };
export type Target = string | ((client: Client) => boolean);

type CallKeys<M> = { [K in keyof M]: M[K] extends Member<"call" | "stream"> ? K : never }[keyof M];
type EventKeys<M> = { [K in keyof M]: M[K] extends Member<"event"> ? K : never }[keyof M];

export type Handlers<M> = {
  [K in CallKeys<M>]: M[K] extends Member<"call", infer I, infer O>
    ? (input: I, ctx: Ctx) => O | Promise<O>
    : M[K] extends Member<"stream", infer I, infer T>
      ? (input: I, ctx: Ctx) => AsyncIterable<T>
      : never;
};
export type Emitters<M> = {
  [K in EventKeys<M>]: M[K] extends Member<"event", void, infer T> ? (payload: T, options?: { to?: Target }) => void : never;
};

type RawEmit = (id: string, payload: unknown, to?: Target) => void;
type AnyFn = (input: unknown, ctx: Ctx) => unknown;
export type Implementation = { service: string; bind(emit: RawEmit): { kinds: Record<string, Kind>; fns: Record<string, AnyFn> } };

function build(svc: Service, setup: (tools: { emit: Record<string, unknown> }) => Record<string, unknown>, partial: boolean): Implementation {
  return {
    service: svc[NAME],
    bind(rawEmit) {
      const entries = Object.entries(svc as Members);
      const emit: Record<string, unknown> = {};
      for (const [key, m] of entries) if (m.kind === "event") emit[key] = (payload: unknown, o?: { to?: Target }) => rawEmit(m.id, payload, o?.to);
      const handlers = setup({ emit });
      const kinds: Record<string, Kind> = {};
      const fns: Record<string, AnyFn> = {};
      for (const [key, m] of entries) {
        const h = handlers[key];
        if (m.kind === "event") {
          if (!partial || h === true) kinds[key] = "event";
        } else if (typeof h === "function") {
          kinds[key] = m.kind;
          fns[m.id] = h as AnyFn;
        } else if (!partial) throw new Error(`${m.id} is not implemented`);
      }
      return { kinds, fns };
    },
  };
}

/** Every call and stream of the service; every event is served. */
export function implement<M extends Members>(svc: Service<M>, setup: (tools: { emit: Emitters<M> }) => Handlers<M>): Implementation {
  return build(svc, setup as never, false);
}
/** Some of the service. An event is served only when listed as `true`. Pages find out with `ipc.has()`. */
implement.partial = <M extends Members>(
  svc: Service<M>,
  setup: (tools: { emit: Emitters<M> }) => Partial<Handlers<M>> & { [K in EventKeys<M>]?: true },
): Implementation => build(svc, setup as never, true);

export type Backend = ReturnType<typeof createBackend>;

export function createBackend(impls: Implementation[], hooks: { onConnect?(client: Client): void; onDisconnect?(client: Client): void } = {}) {
  const services: Services = {};
  const fns = new Map<string, { kind: Kind; fn: AnyFn }>();
  /** Clients that have a push channel right now. */
  const connected = new Map<string, { client: Client; push(id: string, payload: unknown): void; scope?: Scope }>();

  const emitRaw: RawEmit = (id, payload, to) => {
    for (const c of connected.values()) {
      if (!inScope(c.scope, id)) continue;
      if (to !== undefined && !(typeof to === "string" ? c.client.id === to : to(c.client))) continue;
      c.push(id, payload);
    }
  };

  for (const impl of impls) {
    const { kinds, fns: bound } = impl.bind(emitRaw);
    services[impl.service] = kinds;
    for (const [id, fn] of Object.entries(bound)) fns.set(id, { kind: kinds[id.slice(impl.service.length + 1)] as Kind, fn });
  }

  const visible = (scope?: Scope): Services => {
    const out: Services = {};
    for (const [svc, members] of Object.entries(services)) {
      const kept = Object.entries(members).filter(([m]) => inScope(scope, `${svc}.${m}`));
      if (kept.length) out[svc] = Object.fromEntries(kept);
    }
    return out;
  };

  const find = (id: string, kind: Kind, scope?: Scope) => {
    const entry = fns.get(id);
    if (!entry || entry.kind !== kind || !inScope(scope, id)) throw new IpcError("UNSUPPORTED", `no ${kind} named ${id}`);
    return entry.fn;
  };
  const runCall = async (id: string, input: unknown, ctx: Ctx, scope?: Scope) => await find(id, "call", scope)(input, ctx);
  const runStream = (id: string, input: unknown, ctx: Ctx, scope?: Scope) => find(id, "stream", scope)(input, ctx) as AsyncIterable<unknown>;

  function join(client: Client, push: (id: string, payload: unknown) => void, scope?: Scope) {
    const entry = { client, push, scope };
    connected.set(client.id, entry);
    hooks.onConnect?.(client);
    return () => {
      if (connected.get(client.id) !== entry) return;
      connected.delete(client.id);
      hooks.onDisconnect?.(client);
    };
  }

  /** The frame protocol on a pipe: WebSocket, webview bridge, Electron, Tauri, memory. */
  function attach(pipe: Pipe, info: { transport: string; window?: string; only?: Scope }) {
    let client: Client | undefined;
    let leave: (() => void) | undefined;
    let epoch = 0; // a new document on the same pipe restarts its ids at 1: never answer the old one
    const running = new Map<unknown, AbortController>();
    const post = (frame: object) => pipe.send(JSON.stringify(frame));
    const drop = () => {
      epoch++;
      for (const ac of running.values()) ac.abort();
      running.clear();
      leave?.();
      leave = undefined;
    };

    pipe.onMessage(async (text) => {
      let f: { t?: string; id?: unknown; m?: string; i?: unknown; f?: string; client?: string };
      try {
        f = JSON.parse(text);
      } catch {
        return;
      }
      if (f.t === "hello") {
        drop();
        const me: Client = { id: f.client ?? randomId(), transport: info.transport, ...(info.window && { window: info.window }) };
        client = me;
        leave = join(me, (e, p) => post({ t: "event", e, p }), info.only);
        post({ t: "hello", ipc: 1, client: me, services: visible(info.only) });
        return;
      }
      if (!client) return;
      if (f.t === "cancel") return void running.get(f.id)?.abort();
      if ((f.t !== "call" && f.t !== "stream") || typeof f.m !== "string") return;

      const mine = epoch;
      const ac = new AbortController();
      running.set(f.id, ac);
      const reply = (frame: object) => {
        if (mine === epoch) post({ ...frame, id: f.id });
      };
      const ctx: Ctx = { client: f.f ? { ...client, frame: f.f } : client, signal: ac.signal };
      try {
        if (f.t === "call") reply({ t: "ok", v: await runCall(f.m, f.i, ctx, info.only) });
        else {
          for await (const v of runStream(f.m, f.i, ctx, info.only)) {
            if (ac.signal.aborted) break; // leaving the loop runs the generator's `finally`
            reply({ t: "item", v });
          }
          reply({ t: "end" });
        }
      } catch (e) {
        reply({ t: "err", e: toWire(e) });
      } finally {
        if (mine === epoch) running.delete(f.id);
      }
    });
    pipe.onClose?.(drop);
    return drop;
  }

  /** The same operations as plain HTTP, plus SSE for events and a WebSocket for the frame protocol. */
  function web(options: { base?: string; sse?: boolean; ws?: boolean; only?: Scope } = {}) {
    const base = options.base ?? "/ipc";
    const scope = options.only;
    const manifest = () => ({
      ipc: 1,
      services: visible(scope),
      ...(options.sse !== false && { sse: `${base}/events` }),
      ...(options.ws !== false && { ws: `${base}/ws` }),
    });
    const STATUS: Record<string, number> = { BAD_INPUT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, UNSUPPORTED: 404, NOT_FOUND: 404, CONFLICT: 409, INTERNAL: 500 };
    const failure = (e: unknown) => {
      const error = toWire(e);
      return Response.json({ error }, { status: STATUS[error.code] ?? 400 });
    };
    const encoder = new TextEncoder();
    const ndjson = (frame: object) => encoder.encode(`${JSON.stringify(frame)}\n`);
    type Upgrader = { upgrade(req: Request, options?: { data?: unknown }): boolean };
    type Socket = { send(text: string): unknown; close(): void; data: { deliver?(text: string): void; closed?(): void } };

    return {
      match: (req: Request) => {
        const { pathname } = new URL(req.url);
        return pathname === base || pathname.startsWith(`${base}/`);
      },

      async fetch(req: Request, server?: Upgrader): Promise<Response | undefined> {
        const url = new URL(req.url);
        const path = url.pathname.slice(base.length);
        const frame = req.headers.get("x-sweetipc-frame");
        const client: Client = {
          id: req.headers.get("x-sweetipc-client") ?? url.searchParams.get("client") ?? randomId(),
          transport: "http",
          ...(frame && { frame }),
        };

        if (path === "" && req.method === "GET") return Response.json(manifest());

        if (path === "/ws" && options.ws !== false && server) {
          return server.upgrade(req, { data: {} }) ? undefined : new Response("expected a websocket upgrade", { status: 400 });
        }

        if (path === "/events" && options.sse !== false && req.method === "GET") {
          let leave = () => {};
          const body = new ReadableStream<Uint8Array>({
            start(ctrl) {
              const write = (f: object) => ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(f)}\n\n`));
              write({ t: "hello", ipc: 1, client, services: visible(scope) }); // an SSE-only page learns which events exist
              leave = join(client, (e, p) => write({ t: "event", e, p }), scope);
            },
            cancel: () => leave(),
          });
          return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
        }

        if (path.startsWith("/call/") && req.method === "POST") {
          const id = decodeURIComponent(path.slice("/call/".length));
          const ac = new AbortController();
          req.signal.addEventListener("abort", () => ac.abort(), { once: true });
          const ctx: Ctx = { client, signal: ac.signal, request: req };
          try {
            const text = await req.text();
            const input: unknown = text ? JSON.parse(text) : undefined;
            if (fns.get(id)?.kind !== "stream") {
              const value = await runCall(id, input, ctx, scope);
              return value === undefined ? new Response(null, { status: 204 }) : Response.json(value);
            }
            // A stream is the same POST answered with NDJSON. `pull` runs only when the socket wants more.
            const iterator = runStream(id, input, ctx, scope)[Symbol.asyncIterator]();
            const body = new ReadableStream<Uint8Array>({
              async pull(ctrl) {
                try {
                  const { value, done } = await iterator.next();
                  if (!done) return ctrl.enqueue(ndjson({ t: "item", v: value }));
                  ctrl.enqueue(ndjson({ t: "end" }));
                } catch (e) {
                  ctrl.enqueue(ndjson({ t: "err", e: toWire(e) }));
                }
                ctrl.close();
              },
              async cancel() {
                ac.abort();
                await iterator.return?.();
              },
            });
            return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-cache" } });
          } catch (e) {
            return failure(e);
          }
        }
        return failure(new IpcError("UNSUPPORTED", `nothing at ${req.method} ${url.pathname}`));
      },

      /** Bun.serve's `websocket` option. Each socket becomes a Pipe. */
      websocket: {
        open(ws: Socket) {
          let deliver: (text: string) => void = () => {};
          const closers: (() => void)[] = [];
          ws.data.deliver = (text) => deliver(text);
          ws.data.closed = () => closers.forEach((cb) => cb());
          attach({ send: (t) => void ws.send(t), onMessage: (cb) => void (deliver = cb), onClose: (cb) => void closers.push(cb), close: () => ws.close() }, { transport: "ws", only: scope });
        },
        message: (ws: Socket, message: string | Uint8Array) => ws.data.deliver?.(String(message)),
        close: (ws: Socket) => ws.data.closed?.(),
      },
    };
  }

  return {
    attach,
    web,
    /** Emit from outside a handler: a tray click, a file watcher, a second launch of the app. */
    emit: <T>(m: Member<"event", void, T>, payload: T, options?: { to?: Target }) => emitRaw(m.id, payload, options?.to),
    get clients(): Client[] {
      return [...connected.values()].map((c) => c.client);
    },
  };
}

// ═══════════════════════════ 4. Client transports ═══════════════════════════

export type State = "connecting" | "open" | "reconnecting" | "closed";
type Carry = { signal?: AbortSignal; frame?: string };

/** Layer 1. A transport carries whichever of the three operations it has. */
export interface Transport {
  readonly label: string;
  /** True when it delivers events. */
  readonly events?: boolean;
  connect(io: { clientId: string; onEvent(id: string, payload: unknown): void; onState(state: State): void }): Promise<{ services?: Services; client?: Client }>;
  call?(id: string, input: unknown, carry: Carry): Promise<unknown>;
  stream?(id: string, input: unknown, carry: Carry): AsyncIterable<unknown>;
  close(): void;
}

/** Calls, streams and events as frames on a Pipe. */
export function pipe(label: string, open: () => Pipe | Promise<Pipe>): Transport {
  let wire: Pipe | undefined;
  let nextId = 1;
  const calls = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  const feeds = new Map<number, ReturnType<typeof queue<unknown>>>();
  const post = (frame: object) => wire?.send(JSON.stringify(frame));

  return {
    label,
    events: true,
    async connect(io) {
      const opened = await open();
      wire = opened;
      const hello = new Promise<{ services?: Services; client?: Client }>((resolve, reject) => {
        opened.onMessage((text) => {
          const f = JSON.parse(text) as { t: string; id: number; v?: unknown; e?: unknown; p?: unknown; client?: Client; services?: Services };
          if (f.t === "hello") resolve({ services: f.services, client: f.client });
          else if (f.t === "event") io.onEvent(f.e as string, f.p);
          else if (f.t === "ok") calls.get(f.id)?.resolve(f.v);
          else if (f.t === "item") feeds.get(f.id)?.push(f.v);
          else if (f.t === "end") feeds.get(f.id)?.end();
          else if (f.t === "err") {
            const error = fromWire(f.e as WireError);
            calls.get(f.id)?.reject(error);
            feeds.get(f.id)?.end(error);
          }
          if (f.t === "ok" || f.t === "err") calls.delete(f.id);
          if (f.t === "end" || f.t === "err") feeds.delete(f.id);
        });
        opened.onClose?.(() => {
          const gone = new IpcError("DISCONNECTED", `${label} closed`);
          reject(gone);
          for (const c of calls.values()) c.reject(gone);
          for (const q of feeds.values()) q.end(gone);
          calls.clear();
          feeds.clear();
          io.onState("closed");
        });
      });
      post({ t: "hello", ipc: 1, client: io.clientId });
      return hello;
    },
    call(m, i, carry) {
      return new Promise((resolve, reject) => {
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
      const id = nextId++;
      const feed = queue<unknown>();
      feeds.set(id, feed);
      post({ t: "stream", id, m, i, ...(carry.frame && { f: carry.frame }) });
      const onAbort = () => feed.end(aborted(carry.signal as AbortSignal));
      carry.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        yield* feed.drain();
      } finally {
        carry.signal?.removeEventListener("abort", onAbort);
        if (feeds.delete(id)) post({ t: "cancel", id }); // the consumer left before `end`
      }
    },
    close: () => wire?.close?.(),
  };
}

/** A WebSocket as a Pipe. */
export const ws = (url: string): Transport =>
  pipe(
    "ws",
    () =>
      new Promise<Pipe>((resolve, reject) => {
        const socket = new WebSocket(url);
        socket.onerror = () => reject(new IpcError("DISCONNECTED", `cannot reach ${url}`));
        socket.onopen = () =>
          resolve({
            send: (text) => socket.send(text),
            onMessage: (cb) => void (socket.onmessage = (e) => cb(String(e.data))),
            onClose: (cb) => void (socket.onclose = () => cb()),
            close: () => socket.close(),
          });
      }),
  );

/** Calls as `POST <base>/call/<id>`, streams as the same POST answered with NDJSON. No events. */
export function http(base: string): Transport {
  let clientId = "";
  const post = async (id: string, input: unknown, carry: Carry) => {
    try {
      return await fetch(`${base}/call/${id}`, {
        method: "POST",
        signal: carry.signal,
        headers: { "content-type": "application/json", "x-sweetipc-client": clientId, ...(carry.frame && { "x-sweetipc-frame": carry.frame }) },
        body: input === undefined ? undefined : JSON.stringify(input),
      });
    } catch (e) {
      throw carry.signal?.aborted ? aborted(carry.signal) : new IpcError("DISCONNECTED", String(e));
    }
  };
  const refused = async (res: Response) => {
    const body = (await res.json().catch(() => undefined)) as { error?: WireError } | undefined;
    return body?.error ? fromWire(body.error) : new IpcError("INTERNAL", `HTTP ${res.status}`);
  };

  return {
    label: "http",
    async connect(io) {
      clientId = io.clientId;
      const res = await fetch(base);
      if (!res.ok) throw new IpcError("DISCONNECTED", `no manifest at ${base} (HTTP ${res.status})`);
      return { services: ((await res.json()) as { services: Services }).services };
    },
    async call(id, input, carry) {
      const res = await post(id, input, carry);
      if (!res.ok) throw await refused(res);
      return res.status === 204 ? undefined : await res.json();
    },
    async *stream(id, input, carry) {
      const mine = new AbortController();
      const signal = carry.signal ? AbortSignal.any([carry.signal, mine.signal]) : mine.signal;
      try {
        const res = await post(id, input, { ...carry, signal });
        if (!res.ok) throw await refused(res);
        for await (const line of lines(res.body as ReadableStream<Uint8Array>)) {
          if (!line) continue;
          const f = JSON.parse(line) as { t: string; v?: unknown; e?: WireError };
          if (f.t === "item") yield f.v;
          else if (f.t === "err") throw fromWire(f.e as WireError);
          else if (f.t === "end") return;
        }
        throw new IpcError("DISCONNECTED", `${id} was cut off`);
      } catch (e) {
        throw carry.signal?.aborted && !isIpcError(e) ? aborted(carry.signal) : e;
      } finally {
        mine.abort(); // leaving the loop early closes the request, which cancels the handler
      }
    },
    close() {},
  };
}

/** Events only, as Server-Sent Events. */
export function sse(base: string): Transport {
  const stop = new AbortController();
  return {
    label: "sse",
    events: true,
    async connect(io) {
      const res = await fetch(`${base}/events?client=${io.clientId}`, { signal: stop.signal, headers: { accept: "text/event-stream" } });
      if (!res.ok || !res.body) throw new IpcError("DISCONNECTED", `no event stream at ${base}/events (HTTP ${res.status})`);
      const frames = (async function* () {
        for await (const line of lines(res.body as ReadableStream<Uint8Array>)) if (line.startsWith("data: ")) yield JSON.parse(line.slice(6)) as { t: string; e?: string; p?: unknown; client?: Client; services?: Services };
      })();
      const hello = await frames.next();
      void (async () => {
        try {
          for await (const f of frames) if (f.t === "event") io.onEvent(f.e as string, f.p);
        } catch {}
        io.onState("closed"); // a real client reconnects with backoff here
      })();
      return { client: hello.value?.client, services: hello.value?.services };
    },
    close: () => stop.abort(),
  };
}

/** What `createIpc({ url })` does in a browser: ask the backend what it offers and take the best. */
export async function discover(base: string): Promise<Transport[]> {
  const manifest = (await (await fetch(base)).json()) as { sse?: string; ws?: string };
  if (manifest.ws) return [ws(new URL(manifest.ws, base).href.replace(/^http/, "ws"))];
  return manifest.sse ? [http(base), sse(base)] : [http(base)];
}

/** Two Pipe ends joined in memory: tests, and the stand-in for a native webview bridge below. */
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

// ═══════════════════════════ 5. Client ═══════════════════════════

export type CallOptions = { signal?: AbortSignal; timeout?: number };
type Args<I> = [I] extends [void] ? [input?: undefined, options?: CallOptions] : [input: I, options?: CallOptions];

export type Bound<M> = {
  [K in CallKeys<M>]: M[K] extends Member<"call", infer I, infer O>
    ? (...args: Args<I>) => Promise<O>
    : M[K] extends Member<"stream", infer I, infer T>
      ? (...args: Args<I>) => AsyncIterable<T>
      : never;
} & {
  on: { [K in EventKeys<M>]: M[K] extends Member<"event", void, infer T> ? (listener: (payload: T) => void) => () => void : never };
};

type TransportSource = Transport | Transport[] | (() => Promise<Transport | Transport[]>);
export type Ipc = ReturnType<typeof createIpc>;

export function createIpc(options: { transport: TransportSource }) {
  const clientId = randomId();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const watchers = new Set<(state: State) => void>();
  let state: State = "connecting";
  const servedBy = new Map<Transport, Services>(); // what each transport said its end serves
  let me: Client | undefined;
  let all: Transport[] = [];
  let carrier: { call?: Transport; stream?: Transport; event?: Transport } = {};

  const setState = (next: State) => {
    if (next === state) return;
    state = next;
    for (const cb of watchers) cb(next);
  };
  const io = { clientId, onEvent: (id: string, payload: unknown) => listeners.get(id)?.forEach((cb) => cb(payload)), onState: setState };

  const ready = (async () => {
    const source = typeof options.transport === "function" ? await options.transport() : options.transport;
    all = [source].flat();
    const hellos = await Promise.all(all.map((t) => t.connect(io)));
    hellos.forEach((hello, i) => {
      servedBy.set(all[i] as Transport, hello.services ?? {});
      me ??= hello.client;
    });
    // The whole composition rule: the first transport that can carry a kind carries it.
    carrier = { call: all.find((t) => t.call), stream: all.find((t) => t.stream), event: all.find((t) => t.events) };
    setState("open");
  })();
  ready.catch(() => setState("closed"));

  const transportName = () => all.map((t) => t.label).join("+") || "nothing";
  const usable = (id: string, kind: Kind) => {
    const dot = id.indexOf(".");
    const via = carrier[kind]; // a member is usable when the transport that would carry it says it is served
    return !!via && servedBy.get(via)?.[id.slice(0, dot)]?.[id.slice(dot + 1)] === kind;
  };
  const refuse = (id: string) => new IpcError("UNSUPPORTED", `${id} is not available over ${transportName()}`);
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
  function on(id: string, listener: (payload: unknown) => void): () => void {
    let set = listeners.get(id);
    if (!set) listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => void set.delete(listener);
  }

  return {
    /** Resolves once the transport is chosen and the backend has said what it serves. */
    ready,
    get state() {
      return state;
    },
    onState: (cb: (state: State) => void) => (watchers.add(cb), () => void watchers.delete(cb)),
    /** What this connection can carry at all. */
    get caps() {
      return { calls: !!carrier.call, streams: !!carrier.stream, events: !!carrier.event, transport: transportName() };
    },
    /** How the backend sees this page. */
    get client() {
      return me;
    },
    /** Can I use this? A member: served by the backend AND carried by the transport. A service: any member is. */
    has: (x: Service | Member): boolean => (isMember(x) ? usable(x.id, x.kind) : Object.values(x as Members).some((m) => usable(m.id, m.kind))),

    /** The typed surface feature code uses. */
    use<M extends Members>(svc: Service<M>): Bound<M> {
      const bound: Record<string, unknown> = {};
      const events: Record<string, unknown> = {};
      for (const [key, m] of Object.entries(svc as Members)) {
        if (m.kind === "call") bound[key] = (input?: unknown, o?: CallOptions) => call(m.id, input, o);
        else if (m.kind === "stream") bound[key] = (input?: unknown, o?: CallOptions) => stream(m.id, input, o);
        else events[key] = (listener: (payload: unknown) => void) => on(m.id, listener);
      }
      return { ...bound, on: events } as Bound<M>;
    },

    /** The same three operations by name: command palettes, devtools, adapters. */
    call,
    stream,
    on,

    /**
     * Serve an iframe through this page. The child speaks the frame protocol on `child` (a MessagePort
     * in a browser); every operation is re-issued through this client, so it works over any transport
     * and the backend needs no iframe support. `only` limits what the child may reach.
     */
    relay(child: Pipe, o: { name?: string; only?: Scope } = {}) {
      const running = new Map<unknown, AbortController>();
      const offs: (() => void)[] = [];
      let epoch = 0;
      const post = (frame: object) => child.send(JSON.stringify(frame));
      const stop = () => {
        epoch++;
        for (const ac of running.values()) ac.abort();
        running.clear();
        for (const off of offs.splice(0)) off();
      };
      child.onMessage(async (text) => {
        const f = JSON.parse(text) as { t: string; id?: unknown; m?: string; i?: unknown };
        if (f.t === "hello") {
          stop();
          await ready;
          const shown: Services = {};
          for (const [svc, members] of [...servedBy.values()].flatMap((s) => Object.entries(s))) {
            for (const [name, kind] of Object.entries(members)) {
              const id = `${svc}.${name}`;
              if (!inScope(o.only, id) || !usable(id, kind) || shown[svc]?.[name]) continue;
              (shown[svc] ??= {})[name] = kind;
              if (kind === "event") offs.push(on(id, (p) => post({ t: "event", e: id, p })));
            }
          }
          return post({ t: "hello", ipc: 1, client: { ...me, ...(o.name && { frame: o.name }) }, services: shown });
        }
        if (f.t === "cancel") return void running.get(f.id)?.abort();
        if ((f.t !== "call" && f.t !== "stream") || typeof f.m !== "string") return;
        const mine = epoch;
        const ac = new AbortController();
        running.set(f.id, ac);
        const reply = (frame: object) => {
          if (mine === epoch) post({ ...frame, id: f.id });
        };
        try {
          if (!inScope(o.only, f.m)) throw refuse(f.m);
          if (f.t === "call") reply({ t: "ok", v: await call(f.m, f.i, { signal: ac.signal, frame: o.name }) });
          else {
            for await (const v of stream(f.m, f.i, { signal: ac.signal, frame: o.name })) reply({ t: "item", v });
            reply({ t: "end" });
          }
        } catch (e) {
          reply({ t: "err", e: toWire(e) });
        } finally {
          if (mine === epoch) running.delete(f.id);
        }
      });
      child.onClose?.(stop);
      return stop;
    },

    close() {
      for (const t of all) t.close();
      setState("closed");
    },
  };
}

// ═══════════════════════════ 6. Demo ═══════════════════════════

type Todo = { id: number; text: string };
type Change = { kind: "added"; item: Todo; by: string };

// Shared by frontend and backend. This is the whole contract: no codegen, no schema library.
const Todos = service("todos", {
  list: call<void, Todo[]>(),
  add: call<{ text: string }, Todo>(),
  whoami: call<void, Client>(),
  nudge: call(), // answered with a `nudged` event sent to the caller only
  changed: event<Change>(),
  nudged: event<{ for: string }>(),
  export: stream<{ steps: number }, { pct: number }>(),
});

// Desktop-only extras. A web deployment simply does not serve it.
const Shell = service("shell", {
  windows: call<void, string[]>(),
  pickFile: call<{ title?: string }, string | null>(),
  launched: event<{ argv: string[]; cwd: string }>(),
});

let cancelledStreams = 0;

const backend: Backend = createBackend([
  implement(Todos, ({ emit }) => {
    const items: Todo[] = [];
    return {
      list: () => items,
      add({ text }, ctx) {
        if (!text.trim()) throw new IpcError("EMPTY_TEXT", "a todo needs text", { field: "text" });
        const item = { id: items.length + 1, text };
        items.push(item);
        emit.changed({ kind: "added", item, by: ctx.client.id }); // every connected client, every transport
        return item;
      },
      whoami: (_, ctx) => ctx.client,
      nudge: (_, ctx) => emit.nudged({ for: ctx.client.id }, { to: ctx.client.id }),
      async *export({ steps }, ctx) {
        let finished = false;
        try {
          for (let i = 0; i <= steps; i++) {
            await sleep(2);
            if (ctx.signal.aborted) return;
            yield { pct: Math.round((100 * i) / steps) };
          }
          finished = true;
        } finally {
          if (!finished) cancelledStreams++;
        }
      },
    };
  }),
  // The shell implements what this host has: no file picker here, so pages see has(Shell.pickFile) === false.
  implement.partial(Shell, () => ({
    windows: () => [...new Set(backend.clients.flatMap((c) => (c.window ? [c.window] : [])))],
    launched: true,
  })),
]);

// One Bun server, three mounts of the same backend, to show the ladder. The web never gets `shell`.
const mounts = {
  "/plain": backend.web({ base: "/plain", sse: false, ws: false, only: [Todos] }),
  "/sse": backend.web({ base: "/sse", ws: false, only: [Todos] }),
  "/full": backend.web({ base: "/full", only: [Todos] }),
};
const legacyTodos: Todo[] = [{ id: 1, text: "from the old REST API" }];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, srv) {
    for (const mount of Object.values(mounts)) if (mount.match(req)) return mount.fetch(req, srv);
    // An API that predates all of this and is not changing:
    if (new URL(req.url).pathname === "/api/todos") {
      if (req.method === "POST") legacyTodos.push({ id: legacyTodos.length + 1, text: ((await req.json()) as { title: string }).title });
      return Response.json({ todos: legacyTodos });
    }
    return new Response("not found", { status: 404 });
  },
  websocket: mounts["/full"].websocket as never,
});
const origin = `http://127.0.0.1:${server.port}`;

/** A desktop window: in the real shell this pipe is the webview bridge of that window. */
function nativeWindow(windowId: string) {
  const [page, host] = pipePair();
  backend.attach(host, { transport: "native", window: windowId });
  return createIpc({ transport: pipe("native", () => page) });
}

/** An existing REST API wrapped by hand: the server does not change at all. */
const legacy: Transport = {
  label: "legacy-rest",
  connect: async () => ({ services: { todos: { list: "call", add: "call" } } }),
  async call(id, input) {
    if (id === "todos.list") return ((await (await fetch(`${origin}/api/todos`)).json()) as { todos: Todo[] }).todos;
    if (id === "todos.add") {
      const res = await fetch(`${origin}/api/todos`, { method: "POST", body: JSON.stringify({ title: (input as { text: string }).text }) });
      return ((await res.json()) as { todos: Todo[] }).todos.at(-1);
    }
    throw new IpcError("UNSUPPORTED", id);
  },
  close() {},
};

// ── THE FRONTEND. It never names a transport. It runs unchanged in every row of the table. ──
async function frontend(ipc: Ipc, anotherWindowAdds: () => Promise<unknown>) {
  await ipc.ready;
  const todos = ipc.use(Todos);
  const shell = ipc.use(Shell);

  const seen: Change[] = [];
  let nudges = 0;
  const offs = [todos.on.changed((c) => seen.push(c)), todos.on.nudged(() => nudges++)];

  const me = ipc.has(Todos.whoami) ? await todos.whoami() : ipc.client;
  if (ipc.has(Todos.add)) await todos.add({ text: "milk" });
  await anotherWindowAdds();
  if (ipc.has(Todos.nudge)) await todos.nudge();

  const pcts: number[] = [];
  if (ipc.has(Todos.export)) for await (const p of todos.export({ steps: 2 })) pcts.push(p.pct);

  const errorCode = ipc.has(Todos.add) ? await todos.add({ text: " " }).then(() => "none", (e) => (isIpcError(e) ? e.code : String(e))) : "-";

  const before = cancelledStreams;
  if (ipc.has(Todos.export)) for await (const p of todos.export({ steps: 10_000 })) if (p.pct >= 0) break; // walk away early
  const expectEvents = ipc.caps.events ? (ipc.has(Todos.add) ? 2 : 1) : 0;
  for (let i = 0; i < 100 && (seen.length < expectEvents || (ipc.has(Todos.export) && cancelledStreams === before)); i++) await sleep(5);

  const windows = ipc.has(Shell.windows) ? (await shell.windows()).join(",") : "-";
  const picker = await shell.pickFile({}).then(() => "ok", (e) => (isIpcError(e) ? e.code : String(e)));
  for (const off of offs) off();

  return {
    transport: ipc.caps.transport,
    "calls/streams/events": [ipc.caps.calls, ipc.caps.streams, ipc.caps.events].map((b) => (b ? "yes" : "no")).join("/"),
    "has(add)": ipc.has(Todos.add),
    "has(changed)": ipc.has(Todos.changed),
    export: pcts.join(",") || "-",
    "events seen": seen.length,
    "nudged (to me only)": nudges,
    "stream cancelled": ipc.has(Todos.export) ? cancelledStreams > before : "-",
    error: errorCode,
    "seen as": me ? [me.transport, me.window, me.frame].filter(Boolean).join(":") : "-",
    "shell.windows": windows,
    pickFile: picker,
  };
}

const other = nativeWindow("second"); // the "other window" that adds a todo during every run
const main = nativeWindow("main");
const [framePort, parentPort] = pipePair(); // stands in for the MessagePort between an iframe and its parent
main.relay(parentPort, { name: "sidebar", only: [Todos] });

const rows: Record<string, TransportSource | Ipc> = {
  "1 plain HTTP": () => discover(`${origin}/plain`),
  "2 SSE only": sse(`${origin}/sse`),
  "3 HTTP + SSE": () => discover(`${origin}/sse`),
  "4 WebSocket": () => discover(`${origin}/full`),
  "5 HTTP calls, WS events": [http(`${origin}/full`), ws(`ws://127.0.0.1:${server.port}/full/ws`)],
  "6 native window": main,
  "7 iframe in that window": pipe("frame", () => framePort),
  "8 existing REST API": legacy,
  "9 existing REST + SSE": [legacy, sse(`${origin}/sse`)],
};

const table: Record<string, Awaited<ReturnType<typeof frontend>>> = {};
const opened: Ipc[] = [other];
for (const [name, source] of Object.entries(rows)) {
  const ipc = typeof source === "object" && "use" in source ? source : createIpc({ transport: source });
  opened.push(ipc);
  table[name] = await frontend(ipc, () => other.use(Todos).add({ text: `while ${name} ran` }));
}
console.table(table);

const expect = (row: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    console.error(`FAIL ${row}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
    process.exitCode = 1;
  }
};
const pick = (row: string) => {
  const r = table[row];
  if (!r) throw new Error(`no row ${row}`);
  return [r["has(changed)"], r["calls/streams/events"], r.export, r["events seen"], r["nudged (to me only)"], r["stream cancelled"], r.error, r["seen as"], r["shell.windows"], r.pickFile];
};
const live = [true, "yes/yes/yes", "0,50,100", 2, 1, true, "EMPTY_TEXT"];
expect("1", pick("1 plain HTTP"), [false, "yes/yes/no", "0,50,100", 0, 0, true, "EMPTY_TEXT", "http", "-", "UNSUPPORTED"]);
expect("2", pick("2 SSE only"), [true, "no/no/yes", "-", 1, 0, "-", "-", "http", "-", "UNSUPPORTED"]);
expect("3", pick("3 HTTP + SSE"), [...live, "http", "-", "UNSUPPORTED"]);
expect("4", pick("4 WebSocket"), [...live, "ws", "-", "UNSUPPORTED"]);
expect("5", pick("5 HTTP calls, WS events"), [...live, "http", "-", "UNSUPPORTED"]);
expect("6", pick("6 native window"), [...live, "native:main", "second,main", "UNSUPPORTED"]);
expect("7", pick("7 iframe in that window"), [...live, "native:main:sidebar", "-", "UNSUPPORTED"]);
expect("8", pick("8 existing REST API"), [false, "yes/no/no", "-", 0, 0, "-", "none", "-", "-", "UNSUPPORTED"]);
expect("9", pick("9 existing REST + SSE"), [true, "yes/no/yes", "-", 1, 0, "-", "none", "http", "-", "UNSUPPORTED"]);

for (const ipc of opened) ipc.close();
await server.stop(true);
console.log(process.exitCode ? "sketch: FAILED" : "sketch: all nine transports behaved as the docs say");
