// Runnable zero-dependency Bun prototype proving the proposed two-layer IPC design:
//   - Layer 1: Composable TransportAdapter (HTTP JSON, SSE, WebSocket, Duplex Mux, Legacy Routes)
//   - Layer 2: Composable Qt-style Services (calls, signals [on + watch], streams, reverse calls, channels)
//   - Multi-window + N×3 iframes talking to ONE shared backend router
//
// Run: bun docs/ipc-proposal/snapshots/lets-finish-this/neon/prototype.ts

// ============================================================================
// 1. Errors & Optional Schema Support (Standard Schema OR { parse } OR pure TS)
// ============================================================================

export type StandardErrorCode =
  | "INVALID_INPUT"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNSUPPORTED"
  | "NO_HANDLER"
  | "CANCELLED"
  | "TIMEOUT"
  | "DISCONNECTED"
  | "OUTCOME_UNKNOWN"
  | "INTERNAL";

export class IpcError extends Error {
  readonly __ipcError = true;
  readonly code: string;
  readonly details?: unknown;
  readonly retryable: boolean;

  constructor(code: string, message: string, opts?: { details?: unknown; retryable?: boolean }) {
    super(message);
    this.name = "IpcError";
    this.code = code;
    this.details = opts?.details;
    this.retryable =
      opts?.retryable ?? (code === "DISCONNECTED" || code === "TIMEOUT");
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
      ...(this.retryable ? { retryable: true } : {}),
    };
  }
}

export function isIpcError(err: unknown, code?: string): err is IpcError {
  if (!err || typeof err !== "object" || !(err as { __ipcError?: unknown }).__ipcError) {
    return false;
  }
  return code === undefined || (err as IpcError).code === code;
}

function reviveError(raw: unknown): IpcError {
  if (isIpcError(raw)) return raw;
  if (raw && typeof raw === "object" && typeof (raw as { code?: unknown }).code === "string") {
    const r = raw as { code: string; message?: string; details?: unknown; retryable?: boolean };
    return new IpcError(r.code, r.message ?? r.code, {
      details: r.details,
      retryable: r.retryable,
    });
  }
  return new IpcError("INTERNAL", raw instanceof Error ? raw.message : String(raw));
}

// Accepts Zod (v3/v4), Valibot, ArkType (all implement Standard Schema `~standard`),
// OR any simple `{ parse(v: unknown): T }` object — ZERO forced schema library!
export type Schema<T> =
  | {
      readonly "~standard": {
        readonly validate: (value: unknown) => { readonly value: T } | { readonly issues: readonly { readonly message?: string }[] };
      };
    }
  | { parse(value: unknown): T };

function validateSchema<T>(schema: Schema<T> | undefined, value: unknown, label: string): T {
  if (!schema) return value as T;
  if ("~standard" in schema) {
    const res = schema["~standard"].validate(value);
    if ("issues" in res) {
      const msg = res.issues.map((i) => i.message ?? "invalid").join("; ");
      throw new IpcError("INVALID_INPUT", `${label}: ${msg}`);
    }
    return res.value;
  }
  try {
    return schema.parse(value);
  } catch (err) {
    throw new IpcError("INVALID_INPUT", `${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ============================================================================
// 2. Layer 2: Composable Service Contract DSL
// ============================================================================

export type CallSpec<I = void, O = void> = {
  readonly kind: "call";
  readonly input?: Schema<I>;
  readonly output?: Schema<O>;
  readonly _types?: { i: I; o: O };
};

export type SignalSpec<T = void, P = void> = {
  readonly kind: "signal";
  readonly topic?: Schema<T>;
  readonly payload?: Schema<P>;
  readonly _types?: { t: T; p: P };
};

export type StreamOutSpec<I = void> = {
  readonly kind: "streamOut";
  readonly input?: Schema<I>;
  readonly _types?: { i: I };
};

export type StreamInSpec<I = void, O = void> = {
  readonly kind: "streamIn";
  readonly input?: Schema<I>;
  readonly output?: Schema<O>;
  readonly _types?: { i: I; o: O };
};

export type ClientCallSpec<I = void, O = void> = {
  readonly kind: "clientCall";
  readonly mode: "single" | "all";
  readonly input?: Schema<I>;
  readonly output?: Schema<O>;
  readonly _types?: { i: I; o: O };
};

export type ChannelSpec<Open = void, Up = unknown, Down = unknown> = {
  readonly kind: "channel";
  readonly open?: Schema<Open>;
  readonly up?: Schema<Up>;
  readonly down?: Schema<Down>;
  readonly _types?: { open: Open; up: Up; down: Down };
};

export const call = <I = void, O = void>(input?: Schema<I>, output?: Schema<O>): CallSpec<I, O> => ({
  kind: "call",
  input,
  output,
});

export const signal = <T = void, P = void>(topic?: Schema<T>, payload?: Schema<P>): SignalSpec<T, P> => ({
  kind: "signal",
  topic,
  payload,
});

export const streamOut = <I = void>(input?: Schema<I>): StreamOutSpec<I> => ({
  kind: "streamOut",
  input,
});

export const streamIn = <I = void, O = void>(input?: Schema<I>, output?: Schema<O>): StreamInSpec<I, O> => ({
  kind: "streamIn",
  input,
  output,
});

export const clientCall = <I = void, O = void>(opts?: {
  mode?: "single" | "all";
  input?: Schema<I>;
  output?: Schema<O>;
}): ClientCallSpec<I, O> => ({
  kind: "clientCall",
  mode: opts?.mode ?? "single",
  input: opts?.input,
  output: opts?.output,
});

export const channel = <Open = void, Up = unknown, Down = unknown>(opts?: {
  open?: Schema<Open>;
  up?: Schema<Up>;
  down?: Schema<Down>;
}): ChannelSpec<Open, Up, Down> => ({
  kind: "channel",
  open: opts?.open,
  up: opts?.up,
  down: opts?.down,
});

export interface ServiceDef {
  readonly calls?: Record<string, CallSpec<any, any>>;
  readonly signals?: Record<string, SignalSpec<any, any>>;
  readonly streamsOut?: Record<string, StreamOutSpec<any>>;
  readonly streamsIn?: Record<string, StreamInSpec<any, any>>;
  readonly clientCalls?: Record<string, ClientCallSpec<any, any>>;
  readonly channels?: Record<string, ChannelSpec<any, any, any>>;
}

export type ServiceContract<Name extends string = string, Def extends ServiceDef = ServiceDef> = {
  readonly name: Name;
  readonly def: Def;
  readonly op: (member: string) => string;
};

export function defineService<const Name extends string, const Def extends ServiceDef>(
  name: Name,
  def: Def,
): ServiceContract<Name, Def> {
  return {
    name,
    def,
    op: (member: string) => `${name}.${member}`,
  };
}

type ServiceMemberName<S extends ServiceContract> =
  | (keyof NonNullable<S["def"]["calls"]> & string)
  | (keyof NonNullable<S["def"]["signals"]> & string)
  | (keyof NonNullable<S["def"]["streamsOut"]> & string)
  | (keyof NonNullable<S["def"]["streamsIn"]> & string)
  | (keyof NonNullable<S["def"]["clientCalls"]> & string)
  | (keyof NonNullable<S["def"]["channels"]> & string);

// ============================================================================
// 3. Layer 1: Operation Transport Adapter & Raw Primitives
// ============================================================================

export interface CallOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface Subscription {
  readonly ready: Promise<void>;
  readonly closed: Promise<IpcError | undefined>;
  unsubscribe(): void;
  [Symbol.dispose]?(): void;
}

export interface RawChannel<Up = unknown, Down = unknown> {
  send(data: Up): void;
  onMessage(cb: (data: Down) => void): () => void;
  readonly incoming: AsyncIterable<Down>;
  readonly closed: Promise<IpcError | undefined>;
  close(): void;
}

export interface TransportCapabilities {
  readonly calls: boolean;
  readonly signals: boolean;
  readonly streamsOut: boolean;
  readonly streamsIn: boolean;
  readonly reverseCalls: boolean;
  readonly channels: boolean;
}

export interface TransportAdapter {
  readonly name: string;
  readonly capabilities: TransportCapabilities;
  readonly advertised?: ReadonlySet<string> | null;
  readonly state: "idle" | "connecting" | "open" | "reconnecting" | "closed";
  onCapabilitiesChange?(cb: () => void): () => void;
  call?(op: string, input: unknown, opts: CallOpts): Promise<unknown>;
  subscribe?(op: string, topic: unknown, onEvent: (payload: unknown) => void, onError?: (err: IpcError) => void): Subscription;
  streamOut?(op: string, input: unknown, opts: CallOpts): AsyncIterable<Uint8Array>;
  streamIn?(op: string, input: unknown, chunks: AsyncIterable<Uint8Array>, opts: CallOpts): Promise<unknown>;
  onReverseCall?(op: string, handler: (input: unknown, ctx: { signal: AbortSignal }) => unknown | Promise<unknown>): () => void;
  openChannel?(op: string, input: unknown, opts: CallOpts): Promise<RawChannel>;
  // Optional raw pipe hook used by enableIframeBridge to multiplex iframes natively
  attachIframePort?(frameId: string, port: DuplexPipe, allow?: ReadonlySet<string>): () => void;
  close?(): void;
}

// ============================================================================
// 4. Tiny Duplex Pipe & Frame Mux (WebSocket, Webview, Electron, Tauri, Qt, Iframe, Memory)
// ============================================================================

export interface DuplexPipe {
  readonly supportsBinary?: boolean;
  send(msg: string | Uint8Array): void;
  onMessage(cb: (msg: string | Uint8Array) => void): () => void;
  onClose(cb: (reason?: string) => void): () => void;
  close(reason?: string): void;
}

type Frame =
  | { t: "hello"; proto: 1; meta?: Record<string, unknown> }
  | { t: "welcome"; proto: 1; clientId: string; windowId: string; frameId: string; ops: string[] }
  | { t: "call"; id: number; op: string; input?: unknown; frameId?: string }
  | { t: "ok"; id: number; output?: unknown; frameId?: string }
  | { t: "err"; id: number; error: { code: string; message: string; details?: unknown; retryable?: boolean }; frameId?: string }
  | { t: "cancel"; id: number; frameId?: string }
  | { t: "sub"; id: number; op: string; topic?: unknown; frameId?: string }
  | { t: "sub_ok"; id: number; frameId?: string }
  | { t: "event"; id: number; data: unknown; frameId?: string }
  | { t: "sub_end"; id: number; error?: { code: string; message: string; details?: unknown }; frameId?: string }
  | { t: "unsub"; id: number; frameId?: string }
  | { t: "stream"; id: number; op: string; dir: "out" | "in"; input?: unknown; frameId?: string }
  | { t: "chunk"; id: number; b64: string; frameId?: string }
  | { t: "credit"; id: number; chunks: number; frameId?: string }
  | { t: "stream_end"; id: number; output?: unknown; error?: { code: string; message: string }; frameId?: string }
  | { t: "ch_open"; id: number; op: string; input?: unknown; frameId?: string }
  | { t: "ch_ok"; id: number; frameId?: string }
  | { t: "ch_msg"; id: number; data: unknown; frameId?: string }
  | { t: "ch_close"; id: number; error?: { code: string; message: string }; frameId?: string }
  | { t: "frame_close"; frameId: string };

const CHUNK_SIZE = 64 * 1024;
const STREAM_WINDOW_CHUNKS = 16; // 16 × 64 KiB = 1 MiB in-flight window

function packBinaryChunk(id: number, chunk: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + chunk.byteLength);
  out[0] = 0x01;
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(1, id, true);
  out.set(chunk, 5);
  return out;
}

function unpackBinaryChunk(frame: Uint8Array): { id: number; chunk: Uint8Array } | null {
  if (frame.byteLength < 5 || frame[0] !== 0x01) return null;
  const id = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, true);
  return { id, chunk: frame.subarray(5) };
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function createAsyncQueue<T>() {
  const items: T[] = [];
  const waiters: Array<{ resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void }> = [];
  let done = false;
  let failure: unknown = undefined;

  return {
    push(item: T) {
      if (done) return;
      const w = waiters.shift();
      if (w) w.resolve({ value: item, done: false });
      else items.push(item);
    },
    end() {
      if (done) return;
      done = true;
      while (waiters.length) waiters.shift()!.resolve({ value: undefined as any, done: true });
    },
    fail(err: unknown) {
      if (done) return;
      done = true;
      failure = err;
      while (waiters.length) waiters.shift()!.reject(err);
    },
    iterable(onReturn?: () => void): AsyncIterable<T> {
      return {
        [Symbol.asyncIterator]() {
          return {
            next(): Promise<IteratorResult<T>> {
              if (items.length) return Promise.resolve({ value: items.shift()!, done: false });
              if (failure !== undefined) return Promise.reject(failure);
              if (done) return Promise.resolve({ value: undefined as any, done: true });
              return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
            },
            return(): Promise<IteratorResult<T>> {
              done = true;
              onReturn?.();
              return Promise.resolve({ value: undefined as any, done: true });
            },
          };
        },
      };
    },
  };
}

export function createMemoryPipePair(opts?: { supportsBinary?: boolean }): [DuplexPipe, DuplexPipe] {
  const supportsBinary = opts?.supportsBinary ?? true;
  type PipeSide = {
    pipe: DuplexPipe;
    deliver: (msg: string | Uint8Array) => void;
    closeLocal: (reason?: string) => void;
    setPeer: (p: PipeSide) => void;
  };
  const makeSide = (): PipeSide => {
    const msgListeners = new Set<(msg: string | Uint8Array) => void>();
    const closeListeners = new Set<(reason?: string) => void>();
    const buffer: Array<string | Uint8Array> = [];
    let closed = false;
    let peer!: PipeSide;

    const deliver = (msg: string | Uint8Array) => {
      if (closed) return;
      const copy = typeof msg === "string" ? msg : msg.slice();
      if (msgListeners.size === 0) buffer.push(copy);
      else for (const fn of msgListeners) fn(copy);
    };

    const closeLocal = (reason?: string) => {
      if (closed) return;
      closed = true;
      for (const fn of closeListeners) fn(reason);
    };

    const pipe: DuplexPipe = {
      supportsBinary,
      send(msg) {
        if (closed) return;
        queueMicrotask(() => peer.deliver(msg));
      },
      onMessage(cb) {
        msgListeners.add(cb);
        if (buffer.length) {
          const drained = buffer.splice(0);
          queueMicrotask(() => {
            for (const m of drained) if (!closed) cb(m);
          });
        }
        return () => msgListeners.delete(cb);
      },
      onClose(cb) {
        closeListeners.add(cb);
        if (closed) queueMicrotask(() => cb());
        return () => closeListeners.delete(cb);
      },
      close(reason) {
        if (closed) return;
        closeLocal(reason);
        queueMicrotask(() => peer.closeLocal(reason));
      },
    };

    return { pipe, deliver, closeLocal, setPeer: (p: ReturnType<typeof makeSide>) => { peer = p; } };
  };

  const a = makeSide();
  const b = makeSide();
  a.setPeer(b);
  b.setPeer(a);
  return [a.pipe, b.pipe];
}

// ============================================================================
// 5. Layer 1B: Duplex Mux Transport (Client Side)
// ============================================================================

export function createMuxTransport(
  pipe: DuplexPipe,
  opts?: { name?: string; meta?: Record<string, unknown>; frameId?: string },
): TransportAdapter & { readonly ready: Promise<void>; readonly callerInfo: { clientId: string; windowId: string; frameId: string } | null } {
  let nextId = 1;
  let state: TransportAdapter["state"] = "connecting";
  let advertised: Set<string> | null = null;
  let callerInfo: { clientId: string; windowId: string; frameId: string } | null = null;
  const capListeners = new Set<() => void>();
  const pendingCalls = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  const activeSubs = new Map<number, {
    onEvent: (p: unknown) => void;
    onError?: (e: IpcError) => void;
    resolveReady: () => void;
    rejectReady: (e: IpcError) => void;
    resolveClosed: (e: IpcError | undefined) => void;
    readySettled: boolean;
    closedSettled: boolean;
  }>();
  const streamsOut = new Map<number, {
    queue: ReturnType<typeof createAsyncQueue<Uint8Array>>;
    consumedSinceGrant: number;
  }>();
  const streamsIn = new Map<number, {
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
    credit: number;
    wakeCredit: Array<() => void>;
  }>();
  const channels = new Map<number, {
    resolveOpen?: (ch: RawChannel) => void;
    rejectOpen?: (e: unknown) => void;
    listeners: Set<(d: unknown) => void>;
    queue: ReturnType<typeof createAsyncQueue<unknown>>;
    resolveClosed: (e: IpcError | undefined) => void;
    closed: boolean;
  }>();
  const reverseHandlers = new Map<string, Set<(input: unknown, ctx: { signal: AbortSignal }) => unknown | Promise<unknown>>>();
  const reverseAborts = new Map<number, AbortController>();

  // Parent-side iframe relay table: frameId -> { port, allow? }
  const iframePorts = new Map<string, { port: DuplexPipe; allow?: ReadonlySet<string> }>();
  // Binary stream IDs forwarded for iframes: streamId -> frameId
  const iframeBinaryStreams = new Map<number, string>();

  let resolveReady!: () => void;
  let rejectReady!: (e: unknown) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  ready.catch(() => {});

  const sendFrame = (frame: Frame) => {
    pipe.send(JSON.stringify(frame));
  };

  const sendChunk = (id: number, chunk: Uint8Array, frameId?: string) => {
    if (pipe.supportsBinary && !frameId) {
      pipe.send(packBinaryChunk(id, chunk));
    } else {
      sendFrame({ t: "chunk", id, b64: toBase64(chunk), ...(frameId ? { frameId } : {}) });
    }
  };

  pipe.onMessage((raw) => {
    if (raw instanceof Uint8Array) {
      const unpacked = unpackBinaryChunk(raw);
      if (!unpacked) return;
      const fwdFrame = iframeBinaryStreams.get(unpacked.id);
      if (fwdFrame) {
        iframePorts.get(fwdFrame)?.port.send(raw);
        return;
      }
      const st = streamsOut.get(unpacked.id);
      if (st) st.queue.push(unpacked.chunk);
      return;
    }

    const msg = JSON.parse(raw) as Frame;

    // Route frames tagged for a child iframe straight to that iframe's MessagePort!
    if ("frameId" in msg && msg.frameId && msg.frameId !== "main" && iframePorts.has(msg.frameId)) {
      const entry = iframePorts.get(msg.frameId)!;
      if (msg.t === "stream_end") iframeBinaryStreams.delete(msg.id);
      const stripped = { ...msg };
      delete (stripped as { frameId?: string }).frameId;
      // If this iframe has an allowlist, advertise only its permitted ops in `welcome`
      if (stripped.t === "welcome" && entry.allow) {
        stripped.ops = stripped.ops.filter((op) => entry.allow!.has(op));
      }
      entry.port.send(JSON.stringify(stripped));
      return;
    }

    switch (msg.t) {
      case "welcome": {
        callerInfo = { clientId: msg.clientId, windowId: msg.windowId, frameId: msg.frameId };
        advertised = new Set(msg.ops);
        state = "open";
        for (const cb of capListeners) cb();
        resolveReady();
        break;
      }
      case "ok": {
        const p = pendingCalls.get(msg.id);
        if (p) {
          pendingCalls.delete(msg.id);
          p.resolve(msg.output);
        }
        break;
      }
      case "err": {
        const err = reviveError(msg.error);
        const p = pendingCalls.get(msg.id);
        if (p) {
          pendingCalls.delete(msg.id);
          p.reject(err);
          break;
        }
        const si = streamsIn.get(msg.id);
        if (si) {
          streamsIn.delete(msg.id);
          si.reject(err);
          break;
        }
        const so = streamsOut.get(msg.id);
        if (so) {
          streamsOut.delete(msg.id);
          so.queue.fail(err);
          break;
        }
        const ch = channels.get(msg.id);
        if (ch) {
          channels.delete(msg.id);
          ch.rejectOpen?.(err);
          ch.queue.fail(err);
          ch.resolveClosed(err);
        }
        break;
      }
      case "sub_ok": {
        const s = activeSubs.get(msg.id);
        if (s && !s.readySettled) {
          s.readySettled = true;
          s.resolveReady();
        }
        break;
      }
      case "event": {
        activeSubs.get(msg.id)?.onEvent(msg.data);
        break;
      }
      case "sub_end": {
        const s = activeSubs.get(msg.id);
        if (s) {
          activeSubs.delete(msg.id);
          const err = msg.error ? reviveError(msg.error) : undefined;
          if (!s.readySettled) {
            s.readySettled = true;
            if (err) s.rejectReady(err);
            else s.resolveReady();
          }
          if (!s.closedSettled) {
            s.closedSettled = true;
            if (err) s.onError?.(err);
            s.resolveClosed(err);
          }
        }
        break;
      }
      case "chunk": {
        const st = streamsOut.get(msg.id);
        if (st) st.queue.push(fromBase64(msg.b64));
        break;
      }
      case "credit": {
        const si = streamsIn.get(msg.id);
        if (si) {
          si.credit += msg.chunks;
          while (si.credit > 0 && si.wakeCredit.length) si.wakeCredit.shift()!();
        }
        break;
      }
      case "stream_end": {
        const so = streamsOut.get(msg.id);
        if (so) {
          streamsOut.delete(msg.id);
          if (msg.error) so.queue.fail(reviveError(msg.error));
          else so.queue.end();
        }
        const si = streamsIn.get(msg.id);
        if (si) {
          streamsIn.delete(msg.id);
          if (msg.error) si.reject(reviveError(msg.error));
          else si.resolve(msg.output);
        }
        break;
      }
      case "ch_ok": {
        const ch = channels.get(msg.id);
        if (ch && ch.resolveOpen) {
          const resolveOpen = ch.resolveOpen;
          ch.resolveOpen = undefined;
          const handle: RawChannel = {
            send(data) {
              if (ch.closed) throw new IpcError("DISCONNECTED", "Channel closed");
              sendFrame({ t: "ch_msg", id: msg.id, data });
            },
            onMessage(cb) {
              ch.listeners.add(cb);
              return () => ch.listeners.delete(cb);
            },
            incoming: ch.queue.iterable(() => handle.close()),
            closed: new Promise((res) => {
              const prev = ch.resolveClosed;
              ch.resolveClosed = (e) => { prev(e); res(e); };
            }),
            close() {
              if (ch.closed) return;
              ch.closed = true;
              channels.delete(msg.id);
              ch.queue.end();
              ch.resolveClosed(undefined);
              sendFrame({ t: "ch_close", id: msg.id });
            },
          };
          resolveOpen(handle);
        }
        break;
      }
      case "ch_msg": {
        const ch = channels.get(msg.id);
        if (ch && !ch.closed) {
          for (const fn of ch.listeners) fn(msg.data);
          ch.queue.push(msg.data);
        }
        break;
      }
      case "ch_close": {
        const ch = channels.get(msg.id);
        if (ch && !ch.closed) {
          ch.closed = true;
          channels.delete(msg.id);
          const err = msg.error ? reviveError(msg.error) : undefined;
          if (err) ch.queue.fail(err);
          else ch.queue.end();
          ch.resolveClosed(err);
        }
        break;
      }
      // Server → Client Reverse Call!
      case "call": {
        const set = reverseHandlers.get(msg.op);
        if (!set || set.size === 0) {
          sendFrame({ t: "err", id: msg.id, error: new IpcError("NO_HANDLER", `No handler for ${msg.op}`).toJSON() });
          break;
        }
        const ac = new AbortController();
        reverseAborts.set(msg.id, ac);
        const list = [...set];
        void Promise.all(list.map((fn) => fn(msg.input, { signal: ac.signal })))
          .then((results) => {
            reverseAborts.delete(msg.id);
            sendFrame({ t: "ok", id: msg.id, output: results.length === 1 ? results[0] : results });
          })
          .catch((e) => {
            reverseAborts.delete(msg.id);
            const err = isIpcError(e) ? e : new IpcError("INTERNAL", e instanceof Error ? e.message : String(e));
            sendFrame({ t: "err", id: msg.id, error: err.toJSON() });
          });
        break;
      }
      case "cancel": {
        reverseAborts.get(msg.id)?.abort();
        reverseAborts.delete(msg.id);
        break;
      }
    }
  });

  pipe.onClose(() => {
    state = "closed";
    const disc = new IpcError("DISCONNECTED", "Connection closed");
    rejectReady(disc);
    for (const [, p] of pendingCalls) p.reject(disc);
    pendingCalls.clear();
    for (const [, s] of activeSubs) {
      if (!s.readySettled) s.rejectReady(disc);
      if (!s.closedSettled) s.resolveClosed(disc);
    }
    activeSubs.clear();
    for (const [, so] of streamsOut) so.queue.fail(disc);
    streamsOut.clear();
    for (const [, si] of streamsIn) si.reject(disc);
    streamsIn.clear();
    for (const [, ch] of channels) {
      ch.rejectOpen?.(disc);
      ch.queue.fail(disc);
      ch.resolveClosed(disc);
    }
    channels.clear();
    for (const [, ip] of iframePorts) ip.port.close("parent closed");
    iframePorts.clear();
  });

  // Send initial hello
  sendFrame({ t: "hello", proto: 1, meta: opts?.meta });

  return {
    name: opts?.name ?? "mux",
    ready,
    get callerInfo() { return callerInfo; },
    get state() { return state; },
    get advertised() { return advertised; },
    capabilities: {
      calls: true,
      signals: true,
      streamsOut: true,
      streamsIn: true,
      reverseCalls: true,
      channels: true,
    },
    onCapabilitiesChange(cb) {
      capListeners.add(cb);
      return () => capListeners.delete(cb);
    },
    async call(op, input, callOpts) {
      callOpts.signal?.throwIfAborted();
      await ready;
      if (state === "closed") throw new IpcError("DISCONNECTED", "Transport closed");
      const id = nextId++;
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = () => {
          if (pendingCalls.delete(id)) {
            if (timer) clearTimeout(timer);
            sendFrame({ t: "cancel", id });
            reject(new IpcError("CANCELLED", "Call cancelled"));
          }
        };
        callOpts.signal?.addEventListener("abort", onAbort, { once: true });
        if (callOpts.timeoutMs) {
          timer = setTimeout(() => {
            if (pendingCalls.delete(id)) {
              sendFrame({ t: "cancel", id });
              reject(new IpcError("TIMEOUT", `Call ${op} timed out`));
            }
          }, callOpts.timeoutMs);
        }
        pendingCalls.set(id, {
          resolve: (v) => {
            if (timer) clearTimeout(timer);
            callOpts.signal?.removeEventListener("abort", onAbort);
            resolve(v);
          },
          reject: (e) => {
            if (timer) clearTimeout(timer);
            callOpts.signal?.removeEventListener("abort", onAbort);
            reject(e);
          },
        });
        sendFrame({ t: "call", id, op, input });
      });
    },
    subscribe(op, topic, onEvent, onError) {
      const id = nextId++;
      let resolveSubReady!: () => void;
      let rejectSubReady!: (e: IpcError) => void;
      let resolveSubClosed!: (e: IpcError | undefined) => void;
      const subReady = new Promise<void>((res, rej) => {
        resolveSubReady = res;
        rejectSubReady = rej;
      });
      const subClosed = new Promise<IpcError | undefined>((res) => {
        resolveSubClosed = res;
      });
      subReady.catch(() => {});

      const entry = {
        onEvent,
        onError,
        resolveReady: resolveSubReady,
        rejectReady: rejectSubReady,
        resolveClosed: resolveSubClosed,
        readySettled: false,
        closedSettled: false,
      };
      activeSubs.set(id, entry);

      void ready.then(
        () => {
          if (activeSubs.has(id)) sendFrame({ t: "sub", id, op, topic });
        },
        (e) => {
          if (activeSubs.delete(id)) {
            const err = reviveError(e);
            if (!entry.readySettled) { entry.readySettled = true; rejectSubReady(err); }
            if (!entry.closedSettled) { entry.closedSettled = true; resolveSubClosed(err); }
          }
        },
      );

      const unsubscribe = () => {
        if (!activeSubs.delete(id)) return;
        sendFrame({ t: "unsub", id });
        if (!entry.readySettled) {
          entry.readySettled = true;
          rejectSubReady(new IpcError("CANCELLED", "Unsubscribed"));
        }
        if (!entry.closedSettled) {
          entry.closedSettled = true;
          resolveSubClosed(undefined);
        }
      };

      return { ready: subReady, closed: subClosed, unsubscribe, [Symbol.dispose]: unsubscribe };
    },
    streamOut(op, input, callOpts) {
      return {
        [Symbol.asyncIterator]() {
          let inner: AsyncIterator<Uint8Array> | null = null;
          let streamId = 0;
          const start = async () => {
            callOpts.signal?.throwIfAborted();
            await ready;
            streamId = nextId++;
            const queue = createAsyncQueue<Uint8Array>();
            const st = { queue, consumedSinceGrant: 0 };
            streamsOut.set(streamId, st);
            const onAbort = () => {
              if (streamsOut.delete(streamId)) {
                sendFrame({ t: "cancel", id: streamId });
                queue.fail(new IpcError("CANCELLED", "Stream cancelled"));
              }
            };
            callOpts.signal?.addEventListener("abort", onAbort, { once: true });
            sendFrame({ t: "stream", id: streamId, op, dir: "out", input });
            const rawIter = queue.iterable(() => {
              callOpts.signal?.removeEventListener("abort", onAbort);
              if (streamsOut.delete(streamId)) sendFrame({ t: "cancel", id: streamId });
            })[Symbol.asyncIterator]();
            inner = {
              async next() {
                const res = await rawIter.next();
                if (!res.done && streamsOut.has(streamId)) {
                  st.consumedSinceGrant++;
                  if (st.consumedSinceGrant >= STREAM_WINDOW_CHUNKS / 2) {
                    const grant = st.consumedSinceGrant;
                    st.consumedSinceGrant = 0;
                    sendFrame({ t: "credit", id: streamId, chunks: grant });
                  }
                }
                return res;
              },
              return() {
                return rawIter.return ? rawIter.return() : Promise.resolve({ value: undefined, done: true });
              },
            };
          };
          let initPromise: Promise<void> | null = null;
          return {
            async next() {
              if (!initPromise) initPromise = start();
              await initPromise;
              return inner!.next();
            },
            async return() {
              if (inner?.return) return inner.return();
              return { value: undefined, done: true };
            },
          };
        },
      };
    },
    async streamIn(op, input, chunks, callOpts) {
      callOpts.signal?.throwIfAborted();
      await ready;
      const id = nextId++;
      const entry = {
        resolve: (_v: unknown) => {},
        reject: (_e: unknown) => {},
        credit: STREAM_WINDOW_CHUNKS,
        wakeCredit: [] as Array<() => void>,
      };
      const result = new Promise((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = reject;
      });
      streamsIn.set(id, entry);
      const onAbort = () => {
        if (streamsIn.delete(id)) {
          sendFrame({ t: "cancel", id });
          entry.reject(new IpcError("CANCELLED", "Upload cancelled"));
        }
      };
      callOpts.signal?.addEventListener("abort", onAbort, { once: true });
      sendFrame({ t: "stream", id, op, dir: "in", input });

      try {
        for await (const raw of chunks) {
          if (!streamsIn.has(id)) break;
          for (let off = 0; off < raw.byteLength; off += CHUNK_SIZE) {
            if (!streamsIn.has(id)) break;
            while (entry.credit <= 0 && streamsIn.has(id)) {
              await new Promise<void>((r) => entry.wakeCredit.push(r));
            }
            if (!streamsIn.has(id)) break;
            entry.credit--;
            sendChunk(id, raw.subarray(off, off + CHUNK_SIZE));
          }
        }
        if (streamsIn.has(id)) sendFrame({ t: "stream_end", id });
        return await result;
      } finally {
        callOpts.signal?.removeEventListener("abort", onAbort);
      }
    },
    onReverseCall(op, handler) {
      let set = reverseHandlers.get(op);
      if (!set) { set = new Set(); reverseHandlers.set(op, set); }
      set.add(handler);
      return () => { set!.delete(handler); };
    },
    async openChannel(op, input, callOpts) {
      callOpts.signal?.throwIfAborted();
      await ready;
      const id = nextId++;
      return new Promise((resolve, reject) => {
        channels.set(id, {
          resolveOpen: resolve,
          rejectOpen: reject,
          listeners: new Set(),
          queue: createAsyncQueue<unknown>(),
          resolveClosed: () => {},
          closed: false,
        });
        sendFrame({ t: "ch_open", id, op, input });
      });
    },
    // Parent-side iframe relay: stamps `frameId` onto every child frame and enforces optional `allow` list!
    attachIframePort(frameId, port, allow) {
      iframePorts.set(frameId, { port, allow });
      const offMsg = port.onMessage((raw) => {
        if (raw instanceof Uint8Array) {
          pipe.send(raw);
          return;
        }
        const msg = JSON.parse(raw) as Frame;
        // Optional allowlist check for semi-trusted / plugin iframes
        if (allow && (msg.t === "call" || msg.t === "sub" || msg.t === "stream" || msg.t === "ch_open")) {
          if (!allow.has(msg.op)) {
            const err = new IpcError("FORBIDDEN", `Iframe '${frameId}' is not allowed to use '${msg.op}'`).toJSON();
            if (msg.t === "sub") port.send(JSON.stringify({ t: "sub_end", id: msg.id, error: err }));
            else port.send(JSON.stringify({ t: "err", id: msg.id, error: err }));
            return;
          }
        }
        if (msg.t === "stream") iframeBinaryStreams.set(msg.id, frameId);
        sendFrame({ ...msg, frameId } as Frame);
      });
      const offClose = port.onClose(() => {
        if (!iframePorts.delete(frameId)) return;
        for (const [sid, fid] of iframeBinaryStreams) {
          if (fid === frameId) iframeBinaryStreams.delete(sid);
        }
        sendFrame({ t: "frame_close", frameId });
      });
      return () => {
        offMsg();
        offClose();
        if (iframePorts.delete(frameId)) {
          sendFrame({ t: "frame_close", frameId });
        }
        port.close("detached");
      };
    },
    close() {
      pipe.close("client closed");
    },
  };
}

// ============================================================================
// 6. Layer 1A: HTTP JSON, SSE, and WebSocket Adapters (Client Side)
// ============================================================================

export function httpTransport(opts: {
  baseUrl: string;
  headers?: () => Record<string, string>;
  streams?: boolean;
}): TransportAdapter {
  const base = opts.baseUrl.replace(/\/$/, "");
  return {
    name: "http",
    state: "open",
    capabilities: {
      calls: true,
      signals: false, // Honest! Plain HTTP JSON does NOT fake bidirectional push!
      streamsOut: opts.streams ?? true,
      streamsIn: opts.streams ?? true,
      reverseCalls: false,
      channels: false,
    },
    async call(op, input, callOpts) {
      const ac = new AbortController();
      const onOuter = () => ac.abort();
      callOpts.signal?.addEventListener("abort", onOuter, { once: true });
      const timer = callOpts.timeoutMs ? setTimeout(() => ac.abort("timeout"), callOpts.timeoutMs) : undefined;
      try {
        const res = await fetch(`${base}/call/${encodeURIComponent(op)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...opts.headers?.() },
          body: JSON.stringify({ input }),
          signal: ac.signal,
        });
        const body = (await res.json()) as { ok: boolean; output?: unknown; error?: unknown };
        if (!body.ok) throw reviveError(body.error);
        return body.output;
      } catch (err) {
        if (isIpcError(err)) throw err;
        if (ac.signal.aborted) {
          throw ac.signal.reason === "timeout"
            ? new IpcError("TIMEOUT", `HTTP call ${op} timed out`)
            : new IpcError("CANCELLED", "HTTP call cancelled");
        }
        throw new IpcError("OUTCOME_UNKNOWN", err instanceof Error ? err.message : String(err));
      } finally {
        if (timer) clearTimeout(timer);
        callOpts.signal?.removeEventListener("abort", onOuter);
      }
    },
    async *streamOut(op, input, callOpts) {
      const res = await fetch(`${base}/stream-out/${encodeURIComponent(op)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...opts.headers?.() },
        body: JSON.stringify({ input }),
        signal: callOpts.signal,
      });
      if (!res.ok) throw reviveError(await res.json().catch(() => ({ code: "INTERNAL", message: res.statusText })));
      const reader = res.body!.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    async streamIn(op, input, chunks, callOpts) {
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const iter = chunks[Symbol.asyncIterator]();
          for await (const chunk of { [Symbol.asyncIterator]: () => iter }) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });
      const qs = input !== undefined ? `?input=${encodeURIComponent(JSON.stringify(input))}` : "";
      const res = await fetch(`${base}/stream-in/${encodeURIComponent(op)}${qs}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", ...opts.headers?.() },
        body,
        signal: callOpts.signal,
      });
      const json = (await res.json()) as { ok: boolean; output?: unknown; error?: unknown };
      if (!json.ok) throw reviveError(json.error);
      return json.output;
    },
  };
}

// Fetch-based SSE parser: supports custom auth headers AND works cleanly in Bun + every browser!
async function readSseStream(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  onEvent: (eventName: string, data: string) => void,
) {
  const res = await fetch(url, {
    headers: { Accept: "text/event-stream", ...headers },
    signal,
  });
  if (!res.ok) throw new IpcError("DISCONNECTED", `SSE HTTP ${res.status}`);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let eventName = "message";
  let dataLines: string[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line === "") {
          if (dataLines.length) {
            onEvent(eventName, dataLines.join("\n"));
            eventName = "message";
            dataLines = [];
          }
        } else if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function sseTransport(opts: {
  baseUrl: string;
  headers?: () => Record<string, string>;
}): TransportAdapter {
  const base = opts.baseUrl.replace(/\/$/, "");
  return {
    name: "sse",
    state: "open",
    capabilities: {
      calls: false,
      signals: true,
      streamsOut: false,
      streamsIn: false,
      reverseCalls: false,
      channels: false,
    },
    subscribe(op, topic, onEvent, onError) {
      const ac = new AbortController();
      let resolveReady!: () => void;
      let rejectReady!: (e: IpcError) => void;
      let resolveClosed!: (e: IpcError | undefined) => void;
      let readySettled = false;
      const ready = new Promise<void>((res, rej) => { resolveReady = res; rejectReady = rej; });
      const closed = new Promise<IpcError | undefined>((res) => { resolveClosed = res; });
      ready.catch(() => {});

      const qs = topic !== undefined ? `?topic=${encodeURIComponent(JSON.stringify(topic))}` : "";
      const url = `${base}/sse/${encodeURIComponent(op)}${qs}`;

      void readSseStream(url, opts.headers?.() ?? {}, ac.signal, (ev, data) => {
        if (ev === "ready") {
          if (!readySettled) { readySettled = true; resolveReady(); }
        } else if (ev === "data") {
          if (!readySettled) { readySettled = true; resolveReady(); }
          onEvent(JSON.parse(data));
        } else if (ev === "error") {
          const err = reviveError(JSON.parse(data));
          if (!readySettled) { readySettled = true; rejectReady(err); }
          onError?.(err);
          ac.abort();
        }
      }).then(
        () => {
          if (!readySettled) { readySettled = true; resolveReady(); }
          resolveClosed(undefined);
        },
        (err) => {
          if (ac.signal.aborted) {
            if (!readySettled) { readySettled = true; rejectReady(new IpcError("CANCELLED", "Unsubscribed")); }
            resolveClosed(undefined);
          } else {
            const ipcErr = reviveError(err);
            if (!readySettled) { readySettled = true; rejectReady(ipcErr); }
            onError?.(ipcErr);
            resolveClosed(ipcErr);
          }
        },
      );

      const unsubscribe = () => ac.abort();
      return { ready, closed, unsubscribe, [Symbol.dispose]: unsubscribe };
    },
  };
}

export function wsTransport(url: string, opts?: { meta?: Record<string, unknown> }) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const msgListeners = new Set<(m: string | Uint8Array) => void>();
  const closeListeners = new Set<(r?: string) => void>();
  const outQueue: Array<string | Uint8Array> = [];
  let opened = false;
  let closed = false;

  ws.addEventListener("open", () => {
    opened = true;
    for (const m of outQueue.splice(0)) ws.send(m);
  });
  ws.addEventListener("message", (ev) => {
    const data = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : String(ev.data);
    for (const fn of msgListeners) fn(data);
  });
  ws.addEventListener("close", () => {
    if (closed) return;
    closed = true;
    for (const fn of closeListeners) fn("ws closed");
  });

  const pipe: DuplexPipe = {
    supportsBinary: true,
    send(msg) {
      if (closed) return;
      if (!opened) outQueue.push(msg);
      else ws.send(msg);
    },
    onMessage(cb) {
      msgListeners.add(cb);
      return () => msgListeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    close() {
      if (closed) return;
      closed = true;
      ws.close();
      for (const fn of closeListeners) fn("client closed");
    },
  };

  return createMuxTransport(pipe, { name: "ws", meta: opts?.meta });
}

// Legacy/custom route adapter: wrap ANY existing REST / SSE / custom endpoint without rewriting the server!
export function customRoutes(
  name: string,
  handlers: {
    calls?: Record<string, (input: any, opts: CallOpts) => Promise<any>>;
    signals?: Record<string, (topic: any, onEvent: (p: any) => void, onError?: (e: IpcError) => void) => Subscription>;
  },
): TransportAdapter {
  const advertised = new Set<string>([
    ...Object.keys(handlers.calls ?? {}),
    ...Object.keys(handlers.signals ?? {}),
  ]);
  return {
    name,
    state: "open",
    advertised,
    capabilities: {
      calls: Boolean(handlers.calls),
      signals: Boolean(handlers.signals),
      streamsOut: false,
      streamsIn: false,
      reverseCalls: false,
      channels: false,
    },
    call(op, input, opts) {
      const fn = handlers.calls?.[op];
      if (!fn) return Promise.reject(new IpcError("UNSUPPORTED", `No custom call route for ${op}`));
      return fn(input, opts);
    },
    subscribe(op, topic, onEvent, onError) {
      const fn = handlers.signals?.[op];
      if (!fn) throw new IpcError("UNSUPPORTED", `No custom signal route for ${op}`);
      return fn(topic, onEvent, onError);
    },
  };
}

// ============================================================================
// 7. Layer 2 Client: `createIpc` + `ipc.use(service)` + `ipc.can(...)`
// ============================================================================

type OpKind = keyof TransportCapabilities;

type InferCallProxy<C extends Record<string, CallSpec<any, any>> | undefined> = {
  [K in keyof NonNullable<C>]: NonNullable<C>[K] extends CallSpec<infer I, infer O>
    ? [I] extends [void]
      ? (input?: void, opts?: CallOpts) => Promise<O>
      : (input: I, opts?: CallOpts) => Promise<O>
    : never;
};

type InferStreamOutProxy<S extends Record<string, StreamOutSpec<any>> | undefined> = {
  [K in keyof NonNullable<S>]: NonNullable<S>[K] extends StreamOutSpec<infer I>
    ? [I] extends [void]
      ? (input?: void, opts?: CallOpts) => AsyncIterable<Uint8Array>
      : (input: I, opts?: CallOpts) => AsyncIterable<Uint8Array>
    : never;
};

type InferStreamInProxy<S extends Record<string, StreamInSpec<any, any>> | undefined> = {
  [K in keyof NonNullable<S>]: NonNullable<S>[K] extends StreamInSpec<infer I, infer O>
    ? (input: I, chunks: AsyncIterable<Uint8Array>, opts?: CallOpts) => Promise<O>
    : never;
};

type InferSignalOn<S extends Record<string, SignalSpec<any, any>> | undefined> = {
  [K in keyof NonNullable<S>]: NonNullable<S>[K] extends SignalSpec<infer T, infer P>
    ? [T] extends [void]
      ? (topic: void | Record<string, never>, cb: (payload: P) => void, onError?: (err: IpcError) => void) => Subscription
      : (topic: T, cb: (payload: P) => void, onError?: (err: IpcError) => void) => Subscription
    : never;
};

type InferSignalWatch<S extends Record<string, SignalSpec<any, any>> | undefined> = {
  [K in keyof NonNullable<S>]: NonNullable<S>[K] extends SignalSpec<infer T, infer P>
    ? [T] extends [void]
      ? (topic?: void | Record<string, never>, opts?: { signal?: AbortSignal }) => AsyncIterable<P>
      : (topic: T, opts?: { signal?: AbortSignal }) => AsyncIterable<P>
    : never;
};

type InferClientCallHandle<C extends Record<string, ClientCallSpec<any, any>> | undefined> = {
  [K in keyof NonNullable<C>]: NonNullable<C>[K] extends ClientCallSpec<infer I, infer O>
    ? (fn: (input: I, ctx: { signal: AbortSignal }) => O | Promise<O>) => () => void
    : never;
};

type InferChannelOpen<C extends Record<string, ChannelSpec<any, any, any>> | undefined> = {
  [K in keyof NonNullable<C>]: NonNullable<C>[K] extends ChannelSpec<infer Open, infer Up, infer Down>
    ? [Open] extends [void]
      ? (input?: void, opts?: CallOpts) => Promise<RawChannel<Up, Down>>
      : (input: Open, opts?: CallOpts) => Promise<RawChannel<Up, Down>>
    : never;
};

export type ServiceProxy<S extends ServiceContract> =
  InferCallProxy<S["def"]["calls"]> &
  InferStreamOutProxy<S["def"]["streamsOut"]> &
  InferStreamInProxy<S["def"]["streamsIn"]> & {
    readonly on: InferSignalOn<S["def"]["signals"]>;
    readonly watch: InferSignalWatch<S["def"]["signals"]>;
    readonly handle: InferClientCallHandle<S["def"]["clientCalls"]>;
    readonly open: InferChannelOpen<S["def"]["channels"]>;
  };

export function createIpc(opts: { transports: TransportAdapter[] }) {
  const transports = opts.transports;
  const proxyCache = new WeakMap<ServiceContract, unknown>();

  function resolveAdapter(op: string, kind: OpKind): TransportAdapter | undefined {
    for (const t of transports) {
      if (!t.capabilities[kind]) continue;
      if (t.advertised && !t.advertised.has(op)) continue;
      return t;
    }
    return undefined;
  }

  function kindOfMember(service: ServiceContract, member: string): OpKind | undefined {
    if (service.def.calls && member in service.def.calls) return "calls";
    if (service.def.signals && member in service.def.signals) return "signals";
    if (service.def.streamsOut && member in service.def.streamsOut) return "streamsOut";
    if (service.def.streamsIn && member in service.def.streamsIn) return "streamsIn";
    if (service.def.clientCalls && member in service.def.clientCalls) return "reverseCalls";
    if (service.def.channels && member in service.def.channels) return "channels";
    return undefined;
  }

  function can<S extends ServiceContract>(service: S, member?: ServiceMemberName<S>): boolean {
    if (member !== undefined) {
      const kind = kindOfMember(service, member);
      if (!kind) return false;
      return Boolean(resolveAdapter(service.op(member), kind));
    }
    const allMembers = [
      ...Object.keys(service.def.calls ?? {}),
      ...Object.keys(service.def.signals ?? {}),
      ...Object.keys(service.def.streamsOut ?? {}),
      ...Object.keys(service.def.streamsIn ?? {}),
      ...Object.keys(service.def.clientCalls ?? {}),
      ...Object.keys(service.def.channels ?? {}),
    ];
    return allMembers.some((m) => can(service, m as ServiceMemberName<S>));
  }

  function use<S extends ServiceContract>(service: S): ServiceProxy<S> {
    if (proxyCache.has(service)) return proxyCache.get(service) as ServiceProxy<S>;

    const target: Record<string, any> = {
      on: {},
      watch: {},
      handle: {},
      open: {},
    };

    for (const [name, spec] of Object.entries(service.def.calls ?? {})) {
      const op = service.op(name);
      target[name] = async (input: unknown, callOpts: CallOpts = {}) => {
        const adapter = resolveAdapter(op, "calls");
        if (!adapter?.call) throw new IpcError("UNSUPPORTED", `No transport supports call '${op}'`);
        const validIn = validateSchema(spec.input, input, `${op} input`);
        const rawOut = await adapter.call(op, validIn, callOpts);
        return validateSchema(spec.output, rawOut, `${op} output`);
      };
    }

    for (const [name, spec] of Object.entries(service.def.signals ?? {})) {
      const op = service.op(name);
      target.on[name] = (topic: unknown, cb: (p: unknown) => void, onError?: (e: IpcError) => void): Subscription => {
        const adapter = resolveAdapter(op, "signals");
        if (!adapter?.subscribe) {
          const err = new IpcError("UNSUPPORTED", `No transport supports signal '${op}'`);
          onError?.(err);
          const rejected = Promise.reject(err);
          rejected.catch(() => {});
          return { ready: rejected, closed: Promise.resolve(err), unsubscribe() {} };
        }
        const validTopic = validateSchema(spec.topic, topic, `${op} topic`);
        return adapter.subscribe(
          op,
          validTopic,
          (rawPayload) => cb(validateSchema(spec.payload, rawPayload, `${op} payload`)),
          onError,
        );
      };
      // AsyncIterable wrapper over the exact same `on` subscription!
      target.watch[name] = (topic: unknown, watchOpts?: { signal?: AbortSignal }): AsyncIterable<unknown> => {
        const queue = createAsyncQueue<unknown>();
        const sub: Subscription = target.on[name](
          topic,
          (item: unknown) => queue.push(item),
          (err: IpcError) => queue.fail(err),
        );
        void sub.closed.then((err) => {
          if (err) queue.fail(err);
          else queue.end();
        });
        const onAbort = () => {
          sub.unsubscribe();
          queue.fail(new IpcError("CANCELLED", `Watch '${op}' aborted`));
        };
        watchOpts?.signal?.addEventListener("abort", onAbort, { once: true });
        return queue.iterable(() => {
          watchOpts?.signal?.removeEventListener("abort", onAbort);
          sub.unsubscribe();
        });
      };
    }

    for (const [name, spec] of Object.entries(service.def.streamsOut ?? {})) {
      const op = service.op(name);
      target[name] = (input: unknown, callOpts: CallOpts = {}) => {
        const adapter = resolveAdapter(op, "streamsOut");
        if (!adapter?.streamOut) throw new IpcError("UNSUPPORTED", `No transport supports streamOut '${op}'`);
        const validIn = validateSchema(spec.input, input, `${op} input`);
        return adapter.streamOut(op, validIn, callOpts);
      };
    }

    for (const [name, spec] of Object.entries(service.def.streamsIn ?? {})) {
      const op = service.op(name);
      target[name] = async (input: unknown, chunks: AsyncIterable<Uint8Array>, callOpts: CallOpts = {}) => {
        const adapter = resolveAdapter(op, "streamsIn");
        if (!adapter?.streamIn) throw new IpcError("UNSUPPORTED", `No transport supports streamIn '${op}'`);
        const validIn = validateSchema(spec.input, input, `${op} input`);
        const rawOut = await adapter.streamIn(op, validIn, chunks, callOpts);
        return validateSchema(spec.output, rawOut, `${op} output`);
      };
    }

    for (const [name, spec] of Object.entries(service.def.clientCalls ?? {})) {
      const op = service.op(name);
      target.handle[name] = (fn: (input: unknown, ctx: { signal: AbortSignal }) => unknown) => {
        const adapter = resolveAdapter(op, "reverseCalls");
        if (!adapter?.onReverseCall) return () => {};
        return adapter.onReverseCall(op, (rawIn, ctx) => fn(validateSchema(spec.input, rawIn, `${op} input`), ctx));
      };
    }

    for (const [name, spec] of Object.entries(service.def.channels ?? {})) {
      const op = service.op(name);
      target.open[name] = async (input: unknown, callOpts: CallOpts = {}) => {
        const adapter = resolveAdapter(op, "channels");
        if (!adapter?.openChannel) throw new IpcError("UNSUPPORTED", `No transport supports channel '${op}'`);
        const validIn = validateSchema(spec.open, input, `${op} open`);
        return adapter.openChannel(op, validIn, callOpts);
      };
    }

    proxyCache.set(service, target);
    return target as ServiceProxy<S>;
  }

  return {
    use,
    can,
    get canPush() { return transports.some((t) => t.capabilities.signals); },
    get canReverseCall() { return transports.some((t) => t.capabilities.reverseCalls); },
    get canStream() { return transports.some((t) => t.capabilities.streamsOut || t.capabilities.streamsIn); },
    attachIframePort(frameId: string, port: DuplexPipe, allow?: ReadonlySet<string>) {
      const mux = transports.find((t) => t.attachIframePort);
      if (!mux?.attachIframePort) throw new IpcError("UNSUPPORTED", "No duplex transport for iframe bridge");
      return mux.attachIframePort(frameId, port, allow);
    },
    close() {
      for (const t of transports) t.close?.();
    },
  };
}

// ============================================================================
// 8. Backend Router (Runs Unchanged on HTTP, SSE, WS, Sweetview, Electron, Memory)
// ============================================================================

export interface Caller {
  readonly clientId: string;
  readonly windowId: string;
  readonly frameId: string; // "main" | "iframe-1" | ...
  readonly kind: "desktop" | "web" | "host";
  readonly auth?: unknown;
}

export type TargetSpec =
  | { readonly kind: "all" }
  | { readonly kind: "caller" }
  | { readonly kind: "window"; readonly windowId: string; readonly includeIframes: boolean }
  | { readonly kind: "client"; readonly clientId: string }
  | { readonly kind: "mainFrames" };

export const Target = {
  all: { kind: "all" } as TargetSpec,
  caller: { kind: "caller" } as TargetSpec,
  window: (windowId: string, opts?: { includeIframes?: boolean }): TargetSpec => ({
    kind: "window",
    windowId,
    includeIframes: opts?.includeIframes ?? true,
  }),
  client: (clientId: string): TargetSpec => ({ kind: "client", clientId }),
  mainFrames: { kind: "mainFrames" } as TargetSpec,
};

export interface HandlerCtx<S extends ServiceContract = ServiceContract> {
  readonly caller: Caller;
  readonly signal: AbortSignal;
  emit<N extends keyof NonNullable<S["def"]["signals"]> & string>(
    signalName: N,
    topic: NonNullable<S["def"]["signals"]>[N] extends SignalSpec<infer T, any> ? T : never,
    payload: NonNullable<S["def"]["signals"]>[N] extends SignalSpec<any, infer P> ? P : never,
  ): void;
  emitTo<N extends keyof NonNullable<S["def"]["signals"]> & string>(
    target: TargetSpec,
    signalName: N,
    topic: NonNullable<S["def"]["signals"]>[N] extends SignalSpec<infer T, any> ? T : never,
    payload: NonNullable<S["def"]["signals"]>[N] extends SignalSpec<any, infer P> ? P : never,
  ): void;
}

export interface ServiceImpl<S extends ServiceContract> {
  calls?: {
    [K in keyof NonNullable<S["def"]["calls"]>]?: NonNullable<S["def"]["calls"]>[K] extends CallSpec<infer I, infer O>
      ? (input: I, ctx: HandlerCtx<S>) => O | Promise<O>
      : never;
  };
  onSubscribe?: {
    [K in keyof NonNullable<S["def"]["signals"]>]?: NonNullable<S["def"]["signals"]>[K] extends SignalSpec<infer T, infer P>
      ? (topic: T, ctx: HandlerCtx<S>, emitInitial: (payload: P) => void) => boolean | void | Promise<boolean | void>
      : never;
  };
  streamsOut?: {
    [K in keyof NonNullable<S["def"]["streamsOut"]>]?: NonNullable<S["def"]["streamsOut"]>[K] extends StreamOutSpec<infer I>
      ? (input: I, ctx: HandlerCtx<S>) => AsyncIterable<Uint8Array>
      : never;
  };
  streamsIn?: {
    [K in keyof NonNullable<S["def"]["streamsIn"]>]?: NonNullable<S["def"]["streamsIn"]>[K] extends StreamInSpec<infer I, infer O>
      ? (input: I, chunks: AsyncIterable<Uint8Array>, ctx: HandlerCtx<S>) => O | Promise<O>
      : never;
  };
  channels?: {
    [K in keyof NonNullable<S["def"]["channels"]>]?: NonNullable<S["def"]["channels"]>[K] extends ChannelSpec<infer Open, infer Up, infer Down>
      ? (input: Open, peer: RawChannel<Down, Up>, ctx: HandlerCtx<S>) => void | Promise<void>
      : never;
  };
}

interface SubRecord {
  op: string;
  topicKey: string;
  caller: Caller;
  send: (payload: unknown) => void;
  close: (error?: IpcError) => void;
}

interface ConnectedEndpoint {
  caller: Caller;
  sendReverseCall?: (op: string, input: unknown, timeoutMs?: number) => Promise<unknown>;
  subs: Set<SubRecord>;
  aborts: Set<AbortController>;
}

function canonicalTopicKey(topic: unknown): string {
  if (topic === undefined || topic === null) return "";
  if (typeof topic !== "object") return JSON.stringify(topic);
  const obj = topic as Record<string, unknown>;
  const sorted = Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]));
  return JSON.stringify(sorted);
}

export function createRouter() {
  const calls = new Map<string, { spec: CallSpec<any, any>; service: ServiceContract; fn: (i: any, ctx: HandlerCtx<any>) => any }>();
  const signals = new Map<string, { spec: SignalSpec<any, any>; service: ServiceContract; onSub?: (t: any, ctx: HandlerCtx<any>, emitInitial: (p: any) => void) => any }>();
  const streamsOut = new Map<string, { spec: StreamOutSpec<any>; service: ServiceContract; fn: (i: any, ctx: HandlerCtx<any>) => AsyncIterable<Uint8Array> }>();
  const streamsIn = new Map<string, { spec: StreamInSpec<any, any>; service: ServiceContract; fn: (i: any, chunks: AsyncIterable<Uint8Array>, ctx: HandlerCtx<any>) => any }>();
  const channels = new Map<string, { spec: ChannelSpec<any, any, any>; service: ServiceContract; fn: (i: any, peer: RawChannel<any, any>, ctx: HandlerCtx<any>) => any }>();
  const clientCalls = new Map<string, ClientCallSpec<any, any>>();

  const endpoints = new Map<string, ConnectedEndpoint>();
  const subsByOp = new Map<string, Set<SubRecord>>();
  let nextClientNum = 1;

  function advertisedOps(): string[] {
    return [
      ...calls.keys(),
      ...signals.keys(),
      ...streamsOut.keys(),
      ...streamsIn.keys(),
      ...channels.keys(),
      ...clientCalls.keys(),
    ];
  }

  function matchesTarget(target: TargetSpec, ep: Caller, origin?: Caller): boolean {
    switch (target.kind) {
      case "all": return true;
      case "caller": return origin !== undefined && ep.clientId === origin.clientId;
      case "window": return ep.windowId === target.windowId && (target.includeIframes || ep.frameId === "main");
      case "client": return ep.clientId === target.clientId;
      case "mainFrames": return ep.frameId === "main";
    }
  }

  function emitRaw(target: TargetSpec, op: string, topic: unknown, payload: unknown, origin?: Caller) {
    const set = subsByOp.get(op);
    if (!set) return;
    const key = canonicalTopicKey(topic);
    for (const sub of set) {
      if (sub.topicKey !== key) continue;
      if (!matchesTarget(target, sub.caller, origin)) continue;
      sub.send(payload);
    }
  }

  function makeCtx<S extends ServiceContract>(service: S, caller: Caller, signal: AbortSignal): HandlerCtx<S> {
    return {
      caller,
      signal,
      emit(sigName, topic, payload) {
        emitRaw(Target.all, service.op(sigName), topic, payload, caller);
      },
      emitTo(target, sigName, topic, payload) {
        emitRaw(target, service.op(sigName), topic, payload, caller);
      },
    };
  }

  function register<S extends ServiceContract>(service: S, impl: ServiceImpl<S>) {
    for (const [k, spec] of Object.entries(service.def.calls ?? {})) {
      const fn = (impl.calls as Record<string, any> | undefined)?.[k];
      if (fn) calls.set(service.op(k), { spec, service, fn });
    }
    for (const [k, spec] of Object.entries(service.def.signals ?? {})) {
      const onSub = (impl.onSubscribe as Record<string, any> | undefined)?.[k];
      signals.set(service.op(k), { spec, service, onSub });
    }
    for (const [k, spec] of Object.entries(service.def.streamsOut ?? {})) {
      const fn = (impl.streamsOut as Record<string, any> | undefined)?.[k];
      if (fn) streamsOut.set(service.op(k), { spec, service, fn });
    }
    for (const [k, spec] of Object.entries(service.def.streamsIn ?? {})) {
      const fn = (impl.streamsIn as Record<string, any> | undefined)?.[k];
      if (fn) streamsIn.set(service.op(k), { spec, service, fn });
    }
    for (const [k, spec] of Object.entries(service.def.channels ?? {})) {
      const fn = (impl.channels as Record<string, any> | undefined)?.[k];
      if (fn) channels.set(service.op(k), { spec, service, fn });
    }
    for (const [k, spec] of Object.entries(service.def.clientCalls ?? {})) {
      clientCalls.set(service.op(k), spec);
    }
    return router;
  }

  async function runCall(op: string, rawInput: unknown, caller: Caller, signal: AbortSignal): Promise<unknown> {
    const entry = calls.get(op);
    if (!entry) throw new IpcError("UNSUPPORTED", `Unknown call '${op}'`);
    const validIn = validateSchema(entry.spec.input, rawInput, `${op} input`);
    const out = await entry.fn(validIn, makeCtx(entry.service, caller, signal));
    return validateSchema(entry.spec.output, out, `${op} output`);
  }

  async function addSub(
    ep: ConnectedEndpoint,
    op: string,
    rawTopic: unknown,
    send: (p: unknown) => void,
    close: (e?: IpcError) => void,
  ): Promise<SubRecord> {
    const entry = signals.get(op);
    if (!entry) throw new IpcError("UNSUPPORTED", `Unknown signal '${op}'`);
    const validTopic = validateSchema(entry.spec.topic, rawTopic, `${op} topic`);
    const initial: unknown[] = [];
    if (entry.onSub) {
      const ac = new AbortController();
      const allowed = await entry.onSub(validTopic, makeCtx(entry.service, ep.caller, ac.signal), (p) => initial.push(p));
      if (allowed === false) throw new IpcError("FORBIDDEN", `Subscription denied for '${op}'`);
    }
    const rec: SubRecord = { op, topicKey: canonicalTopicKey(validTopic), caller: ep.caller, send, close };
    let set = subsByOp.get(op);
    if (!set) { set = new Set(); subsByOp.set(op, set); }
    set.add(rec);
    ep.subs.add(rec);
    for (const p of initial) send(p);
    return rec;
  }

  function removeSub(ep: ConnectedEndpoint, rec: SubRecord) {
    ep.subs.delete(rec);
    subsByOp.get(rec.op)?.delete(rec);
  }

  function detachEndpoint(clientId: string) {
    const ep = endpoints.get(clientId);
    if (!ep) return;
    endpoints.delete(clientId);
    for (const ac of ep.aborts) ac.abort();
    ep.aborts.clear();
    for (const sub of ep.subs) subsByOp.get(sub.op)?.delete(sub);
    ep.subs.clear();
  }

  // Attach ANY duplex pipe (WebSocket, Sweetview webview, Electron, Tauri, Qt, Memory).
  // One window pipe transparently hosts BOTH `main` AND any number of `frameId` iframes!
  function attachPipe(pipe: DuplexPipe, info: { windowId?: string; kind: Caller["kind"]; auth?: unknown }) {
    const connNum = nextClientNum++;
    const windowId = info.windowId ?? `web-${connNum}`;
    const frameEndpoints = new Map<string, ConnectedEndpoint>();
    const frameSubs = new Map<string, SubRecord>(); // `${frameId}:${subId}` -> SubRecord
    const frameAborts = new Map<string, AbortController>();
    const frameStreamsIn = new Map<string, { queue: ReturnType<typeof createAsyncQueue<Uint8Array>>; consumed: number }>();
    const frameStreamsOut = new Map<string, { credit: number; wake: Array<() => void> }>();
    const frameChannels = new Map<string, { queue: ReturnType<typeof createAsyncQueue<unknown>>; listeners: Set<(d: unknown) => void>; closed: boolean }>();
    const binStreamFrame = new Map<number, string>(); // streamId -> frameId
    let nextServerCallId = 1;
    const pendingReverse = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();

    const sendFrame = (f: Frame) => pipe.send(JSON.stringify(f));
    const sendChunk = (id: number, chunk: Uint8Array, frameId?: string) => {
      if (pipe.supportsBinary && !frameId) pipe.send(packBinaryChunk(id, chunk));
      else sendFrame({ t: "chunk", id, b64: toBase64(chunk), ...(frameId ? { frameId } : {}) });
    };

    const getOrCreateEndpoint = (frameId: string): ConnectedEndpoint => {
      let ep = frameEndpoints.get(frameId);
      if (ep) return ep;
      const clientId = `${windowId}:${frameId}`;
      ep = {
        caller: { clientId, windowId, frameId, kind: info.kind, auth: info.auth },
        subs: new Set(),
        aborts: new Set(),
        sendReverseCall(op, input, timeoutMs = 5_000) {
          const id = nextServerCallId++;
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              if (pendingReverse.delete(id)) {
                sendFrame({ t: "cancel", id, ...(frameId !== "main" ? { frameId } : {}) });
                reject(new IpcError("TIMEOUT", `Reverse call ${op} timed out`));
              }
            }, timeoutMs);
            pendingReverse.set(id, {
              resolve: (v) => { clearTimeout(timer); resolve(v); },
              reject: (e) => { clearTimeout(timer); reject(e); },
            });
            sendFrame({ t: "call", id, op, input, ...(frameId !== "main" ? { frameId } : {}) });
          });
        },
      };
      frameEndpoints.set(frameId, ep);
      endpoints.set(clientId, ep);
      return ep;
    };

    const cleanupFrame = (frameId: string) => {
      const ep = frameEndpoints.get(frameId);
      if (!ep) return;
      frameEndpoints.delete(frameId);
      detachEndpoint(ep.caller.clientId);
      for (const [k, ac] of frameAborts) {
        if (k.startsWith(`${frameId}:`)) { ac.abort(); frameAborts.delete(k); }
      }
      for (const [k] of frameSubs) {
        if (k.startsWith(`${frameId}:`)) frameSubs.delete(k);
      }
      for (const [k, si] of frameStreamsIn) {
        if (k.startsWith(`${frameId}:`)) { si.queue.fail(new IpcError("DISCONNECTED", "Frame closed")); frameStreamsIn.delete(k); }
      }
      for (const [k, ch] of frameChannels) {
        if (k.startsWith(`${frameId}:`)) { ch.closed = true; ch.queue.end(); frameChannels.delete(k); }
      }
    };

    pipe.onMessage((raw) => {
      if (raw instanceof Uint8Array) {
        const unpacked = unpackBinaryChunk(raw);
        if (!unpacked) return;
        const fid = binStreamFrame.get(unpacked.id) ?? "main";
        const key = `${fid}:${unpacked.id}`;
        const si = frameStreamsIn.get(key);
        if (si) si.queue.push(unpacked.chunk);
        return;
      }

      const msg = JSON.parse(raw) as Frame;
      const frameId = ("frameId" in msg && msg.frameId) ? msg.frameId : "main";
      const tag = frameId === "main" ? {} : { frameId };

      if (msg.t === "frame_close") {
        cleanupFrame(msg.frameId);
        return;
      }

      if (msg.t === "hello") {
        const ep = getOrCreateEndpoint(frameId);
        sendFrame({
          t: "welcome",
          proto: 1,
          clientId: ep.caller.clientId,
          windowId: ep.caller.windowId,
          frameId: ep.caller.frameId,
          ops: advertisedOps(),
          ...tag,
        });
        return;
      }

      const ep = getOrCreateEndpoint(frameId);
      const opKey = `${frameId}:${"id" in msg ? msg.id : 0}`;

      switch (msg.t) {
        case "call": {
          const ac = new AbortController();
          frameAborts.set(opKey, ac);
          ep.aborts.add(ac);
          void runCall(msg.op, msg.input, ep.caller, ac.signal).then(
            (output) => {
              frameAborts.delete(opKey);
              ep.aborts.delete(ac);
              sendFrame({ t: "ok", id: msg.id, output, ...tag });
            },
            (e) => {
              frameAborts.delete(opKey);
              ep.aborts.delete(ac);
              const err = isIpcError(e) ? e : new IpcError("INTERNAL", e instanceof Error ? e.message : String(e));
              sendFrame({ t: "err", id: msg.id, error: err.toJSON(), ...tag });
            },
          );
          break;
        }
        case "ok": {
          const p = pendingReverse.get(msg.id);
          if (p) { pendingReverse.delete(msg.id); p.resolve(msg.output); }
          break;
        }
        case "err": {
          const p = pendingReverse.get(msg.id);
          if (p) { pendingReverse.delete(msg.id); p.reject(reviveError(msg.error)); }
          break;
        }
        case "cancel": {
          frameAborts.get(opKey)?.abort();
          frameAborts.delete(opKey);
          break;
        }
        case "sub": {
          void addSub(
            ep,
            msg.op,
            msg.topic,
            (data) => sendFrame({ t: "event", id: msg.id, data, ...tag }),
            (err) => sendFrame({ t: "sub_end", id: msg.id, ...(err ? { error: err.toJSON() } : {}), ...tag }),
          ).then(
            (rec) => {
              frameSubs.set(opKey, rec);
              sendFrame({ t: "sub_ok", id: msg.id, ...tag });
            },
            (e) => {
              const err = isIpcError(e) ? e : new IpcError("INTERNAL", String(e));
              sendFrame({ t: "sub_end", id: msg.id, error: err.toJSON(), ...tag });
            },
          );
          break;
        }
        case "unsub": {
          const rec = frameSubs.get(opKey);
          if (rec) {
            frameSubs.delete(opKey);
            removeSub(ep, rec);
          }
          break;
        }
        case "stream": {
          binStreamFrame.set(msg.id, frameId);
          if (msg.dir === "out") {
            const entry = streamsOut.get(msg.op);
            if (!entry) {
              sendFrame({ t: "err", id: msg.id, error: new IpcError("UNSUPPORTED", `Unknown streamOut '${msg.op}'`).toJSON(), ...tag });
              break;
            }
            const ac = new AbortController();
            frameAborts.set(opKey, ac);
            const flow = { credit: STREAM_WINDOW_CHUNKS, wake: [] as Array<() => void> };
            frameStreamsOut.set(opKey, flow);
            void (async () => {
              try {
                const validIn = validateSchema(entry.spec.input, msg.input, `${msg.op} input`);
                for await (const raw of entry.fn(validIn, makeCtx(entry.service, ep.caller, ac.signal))) {
                  if (ac.signal.aborted) break;
                  for (let off = 0; off < raw.byteLength; off += CHUNK_SIZE) {
                    while (flow.credit <= 0 && !ac.signal.aborted) {
                      await new Promise<void>((r) => flow.wake.push(r));
                    }
                    if (ac.signal.aborted) break;
                    flow.credit--;
                    sendChunk(msg.id, raw.subarray(off, off + CHUNK_SIZE), frameId === "main" ? undefined : frameId);
                  }
                }
                sendFrame({ t: "stream_end", id: msg.id, ...tag });
              } catch (e) {
                const err = isIpcError(e) ? e : new IpcError("INTERNAL", String(e));
                sendFrame({ t: "stream_end", id: msg.id, error: err.toJSON(), ...tag });
              } finally {
                frameAborts.delete(opKey);
                frameStreamsOut.delete(opKey);
                binStreamFrame.delete(msg.id);
              }
            })();
          } else {
            const entry = streamsIn.get(msg.op);
            if (!entry) {
              sendFrame({ t: "err", id: msg.id, error: new IpcError("UNSUPPORTED", `Unknown streamIn '${msg.op}'`).toJSON(), ...tag });
              break;
            }
            const ac = new AbortController();
            frameAborts.set(opKey, ac);
            const queue = createAsyncQueue<Uint8Array>();
            const st = { queue, consumed: 0 };
            frameStreamsIn.set(opKey, st);
            const iter = queue.iterable();
            const creditIter: AsyncIterable<Uint8Array> = {
              [Symbol.asyncIterator]() {
                const raw = iter[Symbol.asyncIterator]();
                return {
                  async next() {
                    const r = await raw.next();
                    if (!r.done) {
                      st.consumed++;
                      if (st.consumed >= STREAM_WINDOW_CHUNKS / 2) {
                        const grant = st.consumed;
                        st.consumed = 0;
                        sendFrame({ t: "credit", id: msg.id, chunks: grant, ...tag });
                      }
                    }
                    return r;
                  },
                };
              },
            };
            void (async () => {
              try {
                const validIn = validateSchema(entry.spec.input, msg.input, `${msg.op} input`);
                const output = await entry.fn(validIn, creditIter, makeCtx(entry.service, ep.caller, ac.signal));
                sendFrame({ t: "stream_end", id: msg.id, output, ...tag });
              } catch (e) {
                const err = isIpcError(e) ? e : new IpcError("INTERNAL", String(e));
                sendFrame({ t: "stream_end", id: msg.id, error: err.toJSON(), ...tag });
              } finally {
                frameAborts.delete(opKey);
                frameStreamsIn.delete(opKey);
                binStreamFrame.delete(msg.id);
              }
            })();
          }
          break;
        }
        case "chunk": {
          frameStreamsIn.get(opKey)?.queue.push(fromBase64(msg.b64));
          break;
        }
        case "credit": {
          const flow = frameStreamsOut.get(opKey);
          if (flow) {
            flow.credit += msg.chunks;
            while (flow.credit > 0 && flow.wake.length) flow.wake.shift()!();
          }
          break;
        }
        case "stream_end": {
          frameStreamsIn.get(opKey)?.queue.end();
          break;
        }
        case "ch_open": {
          const entry = channels.get(msg.op);
          if (!entry) {
            sendFrame({ t: "err", id: msg.id, error: new IpcError("UNSUPPORTED", `Unknown channel '${msg.op}'`).toJSON(), ...tag });
            break;
          }
          const ac = new AbortController();
          const chState = { queue: createAsyncQueue<unknown>(), listeners: new Set<(d: unknown) => void>(), closed: false };
          frameChannels.set(opKey, chState);
          const peer: RawChannel = {
            send(data) {
              if (!chState.closed) sendFrame({ t: "ch_msg", id: msg.id, data, ...tag });
            },
            onMessage(cb) {
              chState.listeners.add(cb);
              return () => chState.listeners.delete(cb);
            },
            incoming: chState.queue.iterable(() => peer.close()),
            closed: new Promise(() => {}),
            close() {
              if (chState.closed) return;
              chState.closed = true;
              frameChannels.delete(opKey);
              chState.queue.end();
              sendFrame({ t: "ch_close", id: msg.id, ...tag });
            },
          };
          sendFrame({ t: "ch_ok", id: msg.id, ...tag });
          void Promise.resolve(entry.fn(msg.input, peer, makeCtx(entry.service, ep.caller, ac.signal))).finally(() => peer.close());
          break;
        }
        case "ch_msg": {
          const ch = frameChannels.get(opKey);
          if (ch && !ch.closed) {
            for (const fn of ch.listeners) fn(msg.data);
            ch.queue.push(msg.data);
          }
          break;
        }
        case "ch_close": {
          const ch = frameChannels.get(opKey);
          if (ch && !ch.closed) {
            ch.closed = true;
            frameChannels.delete(opKey);
            ch.queue.end();
          }
          break;
        }
      }
    });

    pipe.onClose(() => {
      for (const fid of [...frameEndpoints.keys()]) cleanupFrame(fid);
    });
  }

  // Standard Web Fetch handler — works identically in Bun.serve, Node, Cloudflare, Deno!
  function httpHandler(prefix = "/rpc") {
    const cleanPrefix = prefix.replace(/\/$/, "");
    return async (req: Request, auth?: unknown): Promise<Response | null> => {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(cleanPrefix + "/")) return null;
      const rest = url.pathname.slice(cleanPrefix.length + 1);

      if (rest === "capabilities" && req.method === "GET") {
        return Response.json({ version: 1, ops: advertisedOps() });
      }

      const httpCaller: Caller = {
        clientId: `http-${nextClientNum++}`,
        windowId: "http",
        frameId: "main",
        kind: "web",
        auth,
      };

      if (rest.startsWith("call/") && req.method === "POST") {
        const op = decodeURIComponent(rest.slice(5));
        try {
          const body = (await req.json()) as { input?: unknown };
          const output = await runCall(op, body.input, httpCaller, req.signal);
          return Response.json({ ok: true, output });
        } catch (e) {
          const err = isIpcError(e) ? e : new IpcError("INTERNAL", e instanceof Error ? e.message : String(e));
          const status = err.code === "INVALID_INPUT" ? 400 : err.code === "FORBIDDEN" ? 403 : err.code === "NOT_FOUND" ? 404 : 500;
          return Response.json({ ok: false, error: err.toJSON() }, { status });
        }
      }

      if (rest.startsWith("sse/") && req.method === "GET") {
        const op = decodeURIComponent(rest.slice(4));
        const rawTopic = url.searchParams.has("topic") ? JSON.parse(url.searchParams.get("topic")!) : undefined;
        const ep: ConnectedEndpoint = { caller: httpCaller, subs: new Set(), aborts: new Set() };
        endpoints.set(httpCaller.clientId, ep);
        const enc = new TextEncoder();

        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            const writeEvent = (ev: string, data: unknown) => {
              try {
                controller.enqueue(enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`));
              } catch {}
            };
            try {
              await addSub(
                ep,
                op,
                rawTopic,
                (payload) => writeEvent("data", payload),
                (err) => {
                  if (err) writeEvent("error", err.toJSON());
                  try { controller.close(); } catch {}
                },
              );
              writeEvent("ready", true);
            } catch (e) {
              const err = isIpcError(e) ? e : new IpcError("INTERNAL", String(e));
              writeEvent("error", err.toJSON());
              try { controller.close(); } catch {}
            }
            req.signal.addEventListener("abort", () => {
              detachEndpoint(httpCaller.clientId);
              try { controller.close(); } catch {}
            }, { once: true });
          },
          cancel() {
            detachEndpoint(httpCaller.clientId);
          },
        });

        return new Response(body, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
          },
        });
      }

      if (rest.startsWith("stream-out/") && req.method === "POST") {
        const op = decodeURIComponent(rest.slice(11));
        const entry = streamsOut.get(op);
        if (!entry) return Response.json(new IpcError("UNSUPPORTED", `Unknown streamOut '${op}'`).toJSON(), { status: 404 });
        const body = (await req.json()) as { input?: unknown };
        const validIn = validateSchema(entry.spec.input, body.input, `${op} input`);
        const iter = entry.fn(validIn, makeCtx(entry.service, httpCaller, req.signal));
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for await (const chunk of iter) controller.enqueue(chunk);
              controller.close();
            } catch (e) {
              controller.error(e);
            }
          },
        });
        return new Response(stream, { headers: { "Content-Type": "application/octet-stream" } });
      }

      if (rest.startsWith("stream-in/") && req.method === "POST") {
        const op = decodeURIComponent(rest.slice(10));
        const entry = streamsIn.get(op);
        if (!entry) return Response.json({ ok: false, error: new IpcError("UNSUPPORTED", `Unknown streamIn '${op}'`).toJSON() }, { status: 404 });
        try {
          const rawInput = url.searchParams.has("input") ? JSON.parse(url.searchParams.get("input")!) : undefined;
          const validIn = validateSchema(entry.spec.input, rawInput, `${op} input`);
          const reader = req.body!.getReader();
          const chunks: AsyncIterable<Uint8Array> = {
            async *[Symbol.asyncIterator]() {
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  yield value;
                }
              } finally {
                reader.releaseLock();
              }
            },
          };
          const output = await entry.fn(validIn, chunks, makeCtx(entry.service, httpCaller, req.signal));
          return Response.json({ ok: true, output });
        } catch (e) {
          const err = isIpcError(e) ? e : new IpcError("INTERNAL", String(e));
          return Response.json({ ok: false, error: err.toJSON() }, { status: 500 });
        }
      }

      return null;
    };
  }

  // Bun.serve WebSocket adapter (~25 lines!)
  function bunWsHandler() {
    const wsPipes = new WeakMap<object, { push: (m: string | Uint8Array) => void; close: () => void }>();
    return {
      websocket: {
        open(ws: { send: (m: string | Uint8Array) => void; close: () => void; data?: { auth?: unknown } }) {
          const msgListeners = new Set<(m: string | Uint8Array) => void>();
          const closeListeners = new Set<(r?: string) => void>();
          const pipe: DuplexPipe = {
            supportsBinary: true,
            send: (m) => ws.send(m),
            onMessage: (cb) => { msgListeners.add(cb); return () => msgListeners.delete(cb); },
            onClose: (cb) => { closeListeners.add(cb); return () => closeListeners.delete(cb); },
            close: () => ws.close(),
          };
          wsPipes.set(ws, {
            push: (m) => { for (const fn of msgListeners) fn(m); },
            close: () => { for (const fn of closeListeners) fn("ws closed"); },
          });
          attachPipe(pipe, { kind: "web", auth: ws.data?.auth });
        },
        message(ws: object, data: string | Uint8Array) {
          const normalized = typeof data === "string" ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          wsPipes.get(ws)?.push(normalized);
        },
        close(ws: object) {
          wsPipes.get(ws)?.close();
        },
      },
    };
  }

  async function callClients<S extends ServiceContract, M extends keyof NonNullable<S["def"]["clientCalls"]> & string>(
    target: TargetSpec,
    service: S,
    member: M,
    input: NonNullable<S["def"]["clientCalls"]>[M] extends ClientCallSpec<infer I, any> ? I : never,
  ): Promise<Array<{ caller: Caller; ok: true; value: any } | { caller: Caller; ok: false; error: IpcError }>> {
    const op = service.op(member);
    const matched = [...endpoints.values()].filter((ep) => ep.sendReverseCall && matchesTarget(target, ep.caller));
    return Promise.all(
      matched.map(async (ep) => {
        try {
          const value = await ep.sendReverseCall!(op, input);
          return { caller: ep.caller, ok: true as const, value };
        } catch (e) {
          return { caller: ep.caller, ok: false as const, error: reviveError(e) };
        }
      }),
    );
  }

  const router = {
    register,
    attachPipe,
    httpHandler,
    bunWsHandler,
    callClients,
    emit<S extends ServiceContract, N extends keyof NonNullable<S["def"]["signals"]> & string>(
      service: S,
      signalName: N,
      topic: NonNullable<S["def"]["signals"]>[N] extends SignalSpec<infer T, any> ? T : never,
      payload: NonNullable<S["def"]["signals"]>[N] extends SignalSpec<any, infer P> ? P : never,
      target: TargetSpec = Target.all,
    ) {
      emitRaw(target, service.op(signalName), topic, payload);
    },
    clients(): Caller[] {
      return [...endpoints.values()].map((e) => e.caller);
    },
    windowIds(): string[] {
      return [...new Set([...endpoints.values()].map((e) => e.caller.windowId))];
    },
  };

  return router;
}

// ============================================================================
// 9. END-TO-END PROOF: Same Feature Code Across ALL 6 Topologies!
// ============================================================================

type Note = { id: string; title: string; rev: number };

// Example A: Contract WITH optional runtime schemas (mix of Standard Schema & simple `.parse`!)
const NonEmptyString: Schema<string> = {
  "~standard": {
    validate(v) {
      return typeof v === "string" && v.trim().length > 0
        ? { value: v.trim() }
        : { issues: [{ message: "must be a non-empty string" }] };
    },
  },
};

const RenameInputSchema: Schema<{ id: string; title: string }> = {
  parse(v) {
    if (!v || typeof v !== "object") throw new Error("expected object");
    const obj = v as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id) throw new Error("id required");
    const title = validateSchema(NonEmptyString, obj.title, "title");
    return { id: obj.id, title };
  },
};

const notesService = defineService("notes", {
  calls: {
    get: call<{ id: string }, Note>(), // Pure TS (0 schema boilerplate)
    rename: call(RenameInputSchema, undefined as Schema<Note> | undefined), // Runtime validated!
    whoAmI: call<void, { clientId: string; windowId: string; frameId: string }>(),
  },
  signals: {
    changed: signal<{ noteId: string }, Note>(),
    notice: signal<void, string>(),
  },
  streamsOut: {
    download: streamOut<{ id: string }>(),
  },
  streamsIn: {
    upload: streamIn<{ name: string }, { bytes: number }>(),
  },
  channels: {
    scrub: channel<{ id: string }, { seq: number; ms: number }, { seq: number; frame: string }>(),
  },
});

// Example B: Optional desktop host service (absent on plain web!)
const hostService = defineService("host", {
  calls: {
    windowCount: call<void, number>(),
  },
  clientCalls: {
    beforeClose: clientCall<void, { allow: boolean; reason?: string }>({ mode: "all" }),
  },
});

// Shared backend state & pure domain service (ZERO transport imports!)
function makeBackend(includeHost: boolean) {
  const store = new Map<string, Note>([["n1", { id: "n1", title: "Original", rev: 1 }]]);
  const router = createRouter();

  router.register(notesService, {
    calls: {
      get({ id }) {
        const note = store.get(id);
        if (!note) throw new IpcError("NOT_FOUND", `No note ${id}`);
        return note;
      },
      rename({ id, title }, ctx) {
        const cur = store.get(id);
        if (!cur) throw new IpcError("NOT_FOUND", `No note ${id}`);
        const next: Note = { id, title, rev: cur.rev + 1 };
        store.set(id, next);
        ctx.emit("changed", { noteId: id }, next);
        return next;
      },
      whoAmI(_in, ctx) {
        return {
          clientId: ctx.caller.clientId,
          windowId: ctx.caller.windowId,
          frameId: ctx.caller.frameId,
        };
      },
    },
    onSubscribe: {
      changed({ noteId }, _ctx, emitInitial) {
        const cur = store.get(noteId);
        if (cur) emitInitial(cur);
        return true;
      },
    },
    streamsOut: {
      async *download({ id }) {
        yield new TextEncoder().encode(`chunk1:${id}:`);
        yield new TextEncoder().encode(`chunk2:${id}`);
      },
    },
    streamsIn: {
      async upload(_input, chunks) {
        let bytes = 0;
        for await (const c of chunks) bytes += c.byteLength;
        return { bytes };
      },
    },
    channels: {
      async scrub({ id }, peer) {
        for await (const seek of peer.incoming) {
          peer.send({ seq: seek.seq, frame: `${id}@${seek.ms}ms` });
        }
      },
    },
  });

  if (includeHost) {
    router.register(hostService, {
      calls: {
        windowCount: () => router.windowIds().length,
      },
    });
  }

  return router;
}

// ONE frontend feature function — ZERO transport imports, ZERO `if (isDesktop)`!
async function loadNoteState(ipc: ReturnType<typeof createIpc>, noteId: string) {
  const notes = ipc.use(notesService);
  const seen: string[] = [];

  if (ipc.can(notesService, "changed")) {
    const sub = notes.on.changed({ noteId }, (note) => seen.push(`${note.title}@${note.rev}`));
    await sub.ready;
    return { mode: "live" as const, seen, stop: () => sub.unsubscribe() };
  }
  if (ipc.can(notesService, "get")) {
    const snap = await notes.get({ id: noteId });
    seen.push(`${snap.title}@${snap.rev}`);
    return { mode: "snapshot" as const, seen, stop: () => {} };
  }
  throw new Error("No read capability");
}

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function runTests() {
  // Start a real Bun.serve exposing HTTP JSON + SSE + WebSocket + Legacy REST route
  const webRouter = makeBackend(false);
  const rpcHttp = webRouter.httpHandler("/rpc");
  const wsAdapter = webRouter.bunWsHandler();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        return srv.upgrade(req, { data: {} }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      // Legacy REST endpoint (simulating an existing app we don't want to rewrite!)
      if (url.pathname === "/api/legacy/notes/n1" && req.method === "GET") {
        return Response.json({ id: "n1", title: "LegacyTitle", rev: 99 });
      }
      const rpcRes = await rpcHttp(req);
      if (rpcRes) return rpcRes;
      return new Response("Not found", { status: 404 });
    },
    websocket: wsAdapter.websocket,
  });

  const base = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/ws`;

  try {
    // 1. HTTP JSON ONLY (zero SSE, zero WS)
    {
      const ipc = createIpc({ transports: [httpTransport({ baseUrl: `${base}/rpc` })] });
      assert(ipc.can(notesService, "get") === true, "HTTP-only supports get");
      assert(ipc.can(notesService, "changed") === false, "HTTP-only does NOT claim signals");
      assert(ipc.can(hostService, "beforeClose") === false, "HTTP-only has no reverse calls");
      assert(ipc.canPush === false, "HTTP-only canPush is false");

      const view = await loadNoteState(ipc, "n1");
      assert(view.mode === "snapshot" && view.seen[0] === "Original@1", "HTTP-only degrades to snapshot");

      // Validation rejects bad input locally BEFORE hitting network
      let rejected = false;
      try {
        await ipc.use(notesService).rename({ id: "n1", title: "   " });
      } catch (e) {
        rejected = isIpcError(e, "INVALID_INPUT");
      }
      assert(rejected, "Standard Schema rejects blank title as INVALID_INPUT");

      // Binary download + upload work over plain HTTP streaming fetch!
      const notes = ipc.use(notesService);
      let dl = "";
      for await (const chunk of notes.download({ id: "n1" })) dl += new TextDecoder().decode(chunk);
      assert(dl === "chunk1:n1:chunk2:n1", "HTTP streamOut works");
      const up = await notes.upload({ name: "a.bin" }, (async function* () { yield new Uint8Array(1024); })());
      assert(up.bytes === 1024, "HTTP streamIn works");
      console.log("✓ 1. HTTP JSON only (calls + streaming fetch + honest capability fallback)");
    }

    // 2. SSE ONLY (zero calls!)
    {
      const ipc = createIpc({ transports: [sseTransport({ baseUrl: `${base}/rpc` })] });
      assert(ipc.can(notesService, "changed") === true, "SSE-only supports signals");
      assert(ipc.can(notesService, "rename") === false, "SSE-only has no calls");

      const view = await loadNoteState(ipc, "n1");
      assert(view.mode === "live" && view.seen[0] === "Original@1", "SSE-only delivers initial snapshot");
      webRouter.emit(notesService, "changed", { noteId: "n1" }, { id: "n1", title: "FromServer", rev: 2 });
      await wait(30);
      assert(view.seen[1] === "FromServer@2", "SSE-only delivers live push");
      view.stop();
      console.log("✓ 2. SSE only (live signal push, calls cleanly unavailable)");
    }

    // 3. HTTP JSON + SSE (zero WebSockets!)
    {
      const ipc = createIpc({
        transports: [
          httpTransport({ baseUrl: `${base}/rpc` }),
          sseTransport({ baseUrl: `${base}/rpc` }),
        ],
      });
      assert(ipc.can(notesService, "rename") && ipc.can(notesService, "changed"), "HTTP+SSE supports both calls and signals");
      assert(ipc.canReverseCall === false, "HTTP+SSE has no reverse calls");

      const view = await loadNoteState(ipc, "n1");
      await ipc.use(notesService).rename({ id: "n1", title: "HttpRenamed" });
      await wait(30);
      assert(view.seen.includes("HttpRenamed@2"), `HTTP rename pushed live over SSE (saw ${view.seen})`);
      view.stop();
      console.log("✓ 3. HTTP JSON + SSE (calls over HTTP, live signals over SSE)");
    }

    // 4. WebSocket ONLY (calls, signals [on + watch], binary streams, reverse calls, raw channel!)
    {
      const ws = wsTransport(wsUrl);
      await ws.ready;
      const ipc = createIpc({ transports: [ws] });
      const notes = ipc.use(notesService);

      const view = await loadNoteState(ipc, "n1");
      await notes.rename({ id: "n1", title: "WsRenamed" });
      await wait(20);
      assert(view.seen.includes("WsRenamed@3"), "WS signal received rename");
      view.stop();

      // AsyncIterable `watch` flavor works identically!
      const ac = new AbortController();
      const watched: string[] = [];
      const watchTask = (async () => {
        try {
          for await (const n of notes.watch.changed({ noteId: "n1" }, { signal: ac.signal })) {
            watched.push(n.title);
            if (watched.length === 2) break;
          }
        } catch {}
      })();
      await wait(20);
      await notes.rename({ id: "n1", title: "WatchedRename" });
      await watchTask;
      assert(watched.join(" -> ") === "WsRenamed -> WatchedRename", `watch iterable got ${watched}`);

      // Binary streamOut + streamIn over raw 0x01 WS binary frames
      let dl = "";
      for await (const chunk of notes.download({ id: "ws" })) dl += new TextDecoder().decode(chunk);
      assert(dl === "chunk1:ws:chunk2:ws", "WS binary streamOut works");
      const up = await notes.upload({ name: "big.bin" }, (async function* () {
        yield new Uint8Array(70_000); // > 64 KiB, exercises chunk splitting!
        yield new Uint8Array(500);
      })());
      assert(up.bytes === 70_500, "WS binary streamIn works across chunks");

      // Raw bidirectional channel (`scrub`)
      const pipe = await notes.open.scrub({ id: "clip1" });
      pipe.send({ seq: 1, ms: 420 });
      const frames: string[] = [];
      for await (const f of pipe.incoming) {
        frames.push(f.frame);
        break;
      }
      pipe.close();
      assert(frames[0] === "clip1@420ms", "WS raw channel works");
      ipc.close();
      console.log("✓ 4. WebSocket only (calls, Qt on.* + watch.*, binary streams, raw channel)");
    }

    // 5. MIXED: Legacy REST endpoint + SSE signals + WS channel (gradual migration!)
    {
      const legacyRest = customRoutes("legacy-rest", {
        calls: {
          "notes.get": async ({ id }) => {
            const r = await fetch(`${base}/api/legacy/notes/${id}`);
            return r.json();
          },
        },
      });
      const ws = wsTransport(wsUrl);
      await ws.ready;
      const ipc = createIpc({
        transports: [
          legacyRest, // wins for notes.get!
          sseTransport({ baseUrl: `${base}/rpc` }), // wins for signals!
          ws, // handles channels & everything else!
        ],
      });
      const notes = ipc.use(notesService);
      const legacyNote = await notes.get({ id: "n1" });
      assert(legacyNote.title === "LegacyTitle", "Legacy REST route wrapped cleanly without rewriting server");
      const pipe = await notes.open.scrub({ id: "mixed" });
      pipe.send({ seq: 7, ms: 100 });
      for await (const f of pipe.incoming) {
        assert(f.frame === "mixed@100ms", "WS channel works alongside legacy REST");
        break;
      }
      pipe.close();
      ipc.close();
      console.log("✓ 5. Mixed (legacy REST + SSE + WS composed seamlessly)");
    }

    // 6. DESKTOP SHELL: 3 Windows × 3 Iframes each = 12 live views on ONE shared backend!
    {
      const desktopRouter = makeBackend(true);
      type WinBundle = {
        windowId: string;
        main: ReturnType<typeof createIpc>;
        iframes: Array<{ frameId: string; ipc: ReturnType<typeof createIpc>; detach: () => void }>;
      };

      const windows: WinBundle[] = [];
      for (let w = 1; w <= 3; w++) {
        const windowId = `win-${w}`;
        // Simulate a text-only webview channel (supportsBinary: false, like WebView2/WKWebView postMessage!)
        const [pagePipe, hostPipe] = createMemoryPipePair({ supportsBinary: false });
        desktopRouter.attachPipe(hostPipe, { windowId, kind: "desktop" });
        const mainMux = createMuxTransport(pagePipe, { name: "sweetview" });
        await mainMux.ready;
        const main = createIpc({ transports: [mainMux] });

        const iframes: WinBundle["iframes"] = [];
        for (let f = 1; f <= 3; f++) {
          const frameId = `iframe-${f}`;
          const [childPort, parentPort] = createMemoryPipePair({ supportsBinary: false });
          // Make win-3/iframe-3 a restricted plugin iframe (only allowed notes.get + notes.changed)
          const allow = (w === 3 && f === 3) ? new Set(["notes.get", "notes.changed"]) : undefined;
          const detach = main.attachIframePort(frameId, parentPort, allow);
          const childMux = createMuxTransport(childPort, { name: "iframe", frameId });
          await childMux.ready;
          iframes.push({ frameId, ipc: createIpc({ transports: [childMux] }), detach });
        }
        windows.push({ windowId, main, iframes });
      }

      // Verify host knows exact window count & all 12 views!
      assert(desktopRouter.windowIds().length === 3, "Backend sees exactly 3 native windows");
      assert(desktopRouter.clients().length === 12, "Backend sees all 12 views (3 windows × [main + 3 iframes])");
      assert(await windows[0]!.main.use(hostService).windowCount() === 3, "host.windowCount() returns 3");

      // Verify caller identity from inside win-2 / iframe-3
      const who = await windows[1]!.iframes[2]!.ipc.use(notesService).whoAmI();
      assert(who.windowId === "win-2" && who.frameId === "iframe-3", `Accurate caller identity: ${JSON.stringify(who)}`);

      // Subscribe views to notes.changed AND notes.notice (skip notice on restricted win-3:iframe-3)
      const received = new Map<string, string[]>();
      const notices = new Map<string, string[]>();
      const allViews = windows.flatMap((w) => [
        { id: `${w.windowId}:main`, ipc: w.main },
        ...w.iframes.map((f) => ({ id: `${w.windowId}:${f.frameId}`, ipc: f.ipc })),
      ]);

      // Verify capability check inside restricted win-3:iframe-3 accurately reflects allowlist!
      const restricted = windows[2]!.iframes[2]!.ipc;
      assert(restricted.can(notesService, "get") === true, "Restricted iframe advertises allowed notes.get");
      assert(restricted.can(notesService, "changed") === true, "Restricted iframe advertises allowed notes.changed");
      assert(restricted.can(notesService, "rename") === false, "Restricted iframe hides disallowed notes.rename");
      assert(restricted.can(notesService, "notice") === false, "Restricted iframe hides disallowed notes.notice");

      for (const v of allViews) {
        received.set(v.id, []);
        notices.set(v.id, []);
        const s1 = v.ipc.use(notesService).on.changed({ noteId: "n1" }, (n) => received.get(v.id)!.push(n.title));
        if (v.ipc.can(notesService, "notice")) {
          const s2 = v.ipc.use(notesService).on.notice(undefined, (msg) => notices.get(v.id)!.push(msg));
          await Promise.all([s1.ready, s2.ready]);
        } else {
          await s1.ready;
        }
      }

      // Edit from win-1 / iframe-2 → all 12 views receive it!
      await windows[0]!.iframes[1]!.ipc.use(notesService).rename({ id: "n1", title: "EditedInIframe2" });
      await wait(20);
      for (const [id, list] of received) {
        assert(list.includes("EditedInIframe2"), `${id} received broadcast edit`);
      }

      // Targeted emit to ONLY win-2 (main + its 3 iframes)
      desktopRouter.emit(notesService, "notice", undefined, "OnlyWin2", Target.window("win-2"));
      await wait(20);
      for (const [id, list] of notices) {
        const expected = id.startsWith("win-2:");
        assert(list.includes("OnlyWin2") === expected, `Target.window('win-2') isolation on ${id}`);
      }

      // Restricted iframe (win-3 / iframe-3) gets UNSUPPORTED locally (and FORBIDDEN if bypassed on wire), succeeds on get!
      let denied = false;
      try {
        await restricted.use(notesService).rename({ id: "n1", title: "Hack" });
      } catch (e) {
        denied = isIpcError(e, "UNSUPPORTED") || isIpcError(e, "FORBIDDEN");
      }
      assert(denied, "Optional allowlist blocks forbidden op in restricted iframe");
      assert((await restricted.use(notesService).get({ id: "n1" })).title === "EditedInIframe2", "Restricted iframe can still call allowed ops");

      // Detach win-1 / iframe-2 → drops from 12 to 11 clients; sibling iframes keep receiving updates!
      windows[0]!.iframes[1]!.detach();
      await wait(20);
      assert(desktopRouter.clients().length === 11, "Detaching 1 iframe cleans up only that iframe (12 -> 11)");
      await windows[0]!.main.use(notesService).rename({ id: "n1", title: "AfterDetach" });
      await wait(20);
      assert(!received.get("win-1:iframe-2")!.includes("AfterDetach"), "Detached iframe stops receiving");
      assert(received.get("win-1:iframe-1")!.includes("AfterDetach"), "Sibling iframe-1 keeps receiving");
      assert(received.get("win-1:iframe-3")!.includes("AfterDetach"), "Sibling iframe-3 keeps receiving");

      // Reverse call `beforeClose` on win-2 (both main and an iframe register guards!)
      windows[1]!.main.use(hostService).handle.beforeClose(() => ({ allow: true }));
      windows[1]!.iframes[0]!.ipc.use(hostService).handle.beforeClose(() => ({ allow: false, reason: "Unsaved panel" }));
      const closeAnswers = await desktopRouter.callClients(Target.window("win-2"), hostService, "beforeClose", undefined);
      const veto = closeAnswers.find((r) => r.ok && r.value.allow === false);
      assert(Boolean(veto), "Reverse call beforeClose caught dirty iframe veto on win-2");

      // Text-only webview channel still carries binary streams cleanly (base64 fallback)!
      let webviewDl = "";
      for await (const c of windows[0]!.main.use(notesService).download({ id: "wv" })) {
        webviewDl += new TextDecoder().decode(c);
      }
      assert(webviewDl === "chunk1:wv:chunk2:wv", "Binary streamOut works over text-only webview channel");

      for (const w of windows) w.main.close();
      console.log("✓ 6. Desktop shell: 3 windows × 3 iframes (12 views), targeting, isolation, allowlist, reverse calls & text-channel streams");
    }

    console.log("\nALL 6 TOPOLOGIES PASSED!");
  } finally {
    server.stop(true);
  }
}

await runTests();

// Compile-time type safety assertions (verified by `tsc --noEmit --strict`, never executed)
if (false) {
  const dummy = createIpc({ transports: [] });
  const notes = dummy.use(notesService);
  // @ts-expect-error -- rename requires { id, title }
  void notes.rename({ id: "a" });
  // @ts-expect-error -- unknown capability member name rejected at compile time
  dummy.can(notesService, "nonexistent");
  // @ts-expect-error -- signal topic requires { noteId }
  notes.on.changed({ wrongKey: 1 }, () => {});
}
