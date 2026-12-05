# IPC Proposals

Three options. 1 and 2 are alternatives for the transport seam. 3 is a contract layer that runs on either.
All names are proposed, nothing here exists yet.

---

## 0. Wire protocol (shared by all three)

```ts
type Frame =
  | { k: "hello"; v: 1 }                                        // page→host, once per page load
  | { k: "welcome"; session: string; caps: string[] }           // host→page; resolves client.ready
  | { k: "ready" }                                              // page→host, after mount
  | { k: "call"; seq: number | null; m: string; p: unknown }    // seq:null = notify, never replied to
  | { k: "reply"; seq: number; ok: true; r: unknown }
  | { k: "reply"; seq: number; ok: false; e: { code: string; message: string; data?: unknown } }
  | { k: "event"; n: string; p: unknown }
  | { k: "bye"; reason?: string };                              // either direction
```

| Rule | Value |
|---|---|
| Encoding | one JSON text per frame |
| `void` / `undefined` result or payload | `null` on the wire, `undefined` out of the client |
| `notify()` | `seq: null`, no reply, handler error logged on host |
| Session id | minted by host on `hello`, one per page load |
| Second `hello` on same pipe | `endSession(old)` then new session (reload) |
| Pipe close or `bye` | `endSession(id)`, client rejects in-flight with `code: "closed"` |
| Malformed frame | host replies `code: "bad_frame"` if `seq` is readable, else drops and logs |
| Unknown method | `code: "unknown_method"` |
| Handler throws | `code: "handler_error"`, `message` from the error, `data` from `error.data` |
| Result not serialisable | `code: "bad_result"` |
| Listener throws | caught per listener, fan-out continues |

---

## 1. One Pipe

Per-host code is a `Pipe`. Client and host router are written once.

```ts
interface Pipe {
  send(text: string): void;
  onMessage(fn: (text: string) => void): void;
  onClose(fn: (reason?: string) => void): void;
  close(): void;
}

type Contract = {
  methods: Record<string, [params: unknown, result: unknown]>;
  events: Record<string, unknown>;
};

type HostKind = "ws" | "sweetview" | "electron" | "tauri" | "memory";
type Ctx = { session: { id: string; host: HostKind }; signal: AbortSignal };

type Emit<C extends Contract> =
  <N extends keyof C["events"]>(name: N, payload: C["events"][N], to?: string) => void;

declare function defineService<C extends Contract>(
  setup: (emit: Emit<C>) => {
    methods: {
      [M in keyof C["methods"]]:
        (p: C["methods"][M][0], ctx: Ctx) => C["methods"][M][1] | Promise<C["methods"][M][1]>;
    };
    startSession?(id: string, host: HostKind): void;
    readySession?(id: string): void;              // page sent `ready`
    endSession?(id: string): void;
    dispose?(): void | Promise<void>;
  },
): Service<C>;

declare function createHost<C extends Contract>(service: Service<C>): {
  attach(pipe: Pipe, host: HostKind): void;
  dispose(): Promise<void>;                       // bye to all, endSession all, await service.dispose
};

interface Client<C extends Contract> {
  readonly ready: Promise<{ session: string; caps: string[] }>;
  call<M extends keyof C["methods"]>(m: M, p: C["methods"][M][0]): Promise<C["methods"][M][1]>;
  notify<M extends keyof C["methods"]>(m: M, p: C["methods"][M][0]): void;
  on<N extends keyof C["events"]>(n: N, fn: (p: C["events"][N]) => void): () => void;
  signalReady(): void;
  onClose(fn: (reason?: string) => void): () => void;
  dispose(): void;
}
declare function createClient<C extends Contract>(pipe: Pipe): Client<C>;
declare function autoPipe(opts?: { wsUrl?: string }): Pipe;   // sweetview → electron → tauri → ws
```

### Carriers

| Carrier | page→host | host→page | `endSession` fires on |
|---|---|---|---|
| `wsPipe(url)` + `bunWs(host)` | `ws.send(text)` | `ws.send(text)` | socket close |
| `sweetviewPipe()` | `webview_bind("__sv_send")` | `webview_dispatch` + `eval("__sv_recv(" + JSON.stringify(text) + ")")` | new `hello`, window destroy |
| `electronPipe()` | preload `ipcRenderer.send("sv", text)` | `webContents.send("sv", text)` | new `hello`, `webContents` `destroyed` |
| `tauriPipe()` | `invoke("plugin:svipc\|send", { text })` | `Channel<String>` | new `hello`, `WindowEvent::Destroyed` |
| `memoryPipes()` | direct call, JSON round-trip | direct call, JSON round-trip | `close()` |

### Where the service runs

| Host | Service runtime | Constraint |
|---|---|---|
| ws | Bun main thread | none |
| Sweetview | Bun Worker; text crosses UI thread via `postMessage` in, ring + `webview_dispatch` out | ring stays, but carries opaque text only |
| Electron | Node main process | no `Bun.*` in the service |
| Tauri 2 | Rust: `svipc` crate implements the host router, service rewritten in Rust | contract types duplicated by hand |

### HTTP

Not covered. Needs a custom-scheme handler in the webview fork taking `(req: Request) => Response`.

---

## 2. Server Is The App

One carrier: WebSocket + HTTP on a Bun server. Desktop hosts open a window on a loopback URL.

```ts
interface AppDef<C extends Contract> {
  service?: Service<C>;                                       // same defineService as proposal 1
  fetch?: (req: Request) => Response | Promise<Response>;     // existing HTTP routes
  wsPath?: string;                                            // default "/ipc"
}

interface Listening {
  url: string;                                                // includes ?t=<token> when token:true
  origin: string;
  port: number;
  stop(): Promise<void>;                                      // bye all, endSession all, service.dispose
}

declare function createApp<C extends Contract>(def: AppDef<C>): {
  listen(o: { hostname?: string; port?: number; token?: boolean }): Listening;
};

// page, every host
const api = createClient<Api>(wsPipe(new URL("/ipc", location.href).href.replace(/^http/, "ws")));
```

```ts
// web.ts
app.listen({ port: 3000 });

// desktop.ts (Sweetview)
const srv = app.listen({ hostname: "127.0.0.1", port: 0, token: true });
shell.window({ url: srv.url });
```

### Loopback auth

```
GET /?t=<token>        → Set-Cookie: sv=<token>; HttpOnly; SameSite=Strict; Path=/   → 302 /
any other request      → 403 unless cookie sv === token
WS upgrade on /ipc     → 403 unless cookie sv === token AND Origin === srv.origin
bind                   → 127.0.0.1 only, port 0 (OS-assigned), token = 32 random bytes per launch
```

### Hosts

| Host | Backend runs as | Port handoff | Window |
|---|---|---|---|
| Browser | `bun web.ts` | fixed port | user navigates |
| Sweetview | Bun Worker in the app process, UI thread stays in `webview_run()` | `SharedArrayBuffer` + `Atomics.wait` | navigate to `srv.url` |
| Electron | `child_process.spawn` of the `bun build --compile` binary | first stdout line | `win.loadURL(url)`, no preload |
| Tauri 2 | `externalBin` sidecar via `tauri-plugin-shell` | first stdout line | `WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))` |

Checked on Bun 1.4.4 / Windows: a Worker running `Bun.serve` answered HTTP and a WebSocket echo while the main thread was blocked in `Atomics.wait` and `spawnSync`.

### What leaves the app-traffic path in Sweetview

`webview_bind` RPC, `webview_return`, `eval("__sweetview_emit")`, the 1 MiB ring, `Atomics.wait` backpressure, `onRequest` over the ring, one-worker-per-window. The ring remains only for `Shell` calls (section 4).

---

## 3. Contract As A Value

Runs on `Pipe` (proposal 1) or on the single ws carrier (proposal 2). Adds runtime validation, a proxy client, live values, and a language-neutral schema.

```ts
import type { StandardSchemaV1 as S } from "@standard-schema/spec";   // zod, valibot, arktype

type Rpc<I, O> = { t: "rpc"; in: I; out: O };
type Live<O>   = { t: "live"; out: O };
type Ev<P>     = { t: "event"; payload: P };
type Node      = Rpc<any, any> | Live<any> | Ev<any> | { [k: string]: Node };

declare const rpc:   <I extends S | undefined = undefined, O extends S | undefined = undefined>(d?: { in?: I; out?: O }) => Rpc<I, O>;
declare const live:  <O extends S>(d: { out: O }) => Live<O>;
declare const event: <P extends S>(payload: P) => Ev<P>;
declare function defineContract<T extends Record<string, Node>>(tree: T): T;

type In<X>  = X extends S ? S.InferInput<X>  : void;
type Out<X> = X extends S ? S.InferOutput<X> : void;

interface Cell<V> { get(): V; set(v: V): void; subscribe(fn: (v: V) => void): () => void }
declare function cell<V>(initial: V): Cell<V>;

type Impl<T> = {
  [K in keyof T as T[K] extends Ev<any> ? never : K]:
    T[K] extends Rpc<infer I, infer O> ? (p: Out<I>, ctx: Ctx) => In<O> | Promise<In<O>> :
    T[K] extends Live<infer O>         ? (ctx: Ctx) => Cell<In<O>> :       // per-session or shared cell
    Impl<T[K]>;
};

type EmitTree<T> = {
  [K in keyof T as T[K] extends Rpc<any, any> | Live<any> ? never : K]:
    T[K] extends Ev<infer P> ? (payload: In<P>, to?: string) => void : EmitTree<T[K]>;
};

type Api<T> = {
  [K in keyof T]:
    T[K] extends Rpc<infer I, infer O> ? (p: In<I>) => Promise<Out<O>> :
    T[K] extends Live<infer O>         ? { get(): Promise<Out<O>>; subscribe(fn: (v: Out<O>) => void): () => void } :
    T[K] extends Ev<infer P>           ? { on(fn: (p: Out<P>) => void): () => void } :
    Api<T[K]>;
};

declare function implement<T>(contract: T, setup: (emit: EmitTree<T>) => Impl<T> & {
  endSession?(id: string): void; dispose?(): void | Promise<void>;
}): Service<any>;

declare function client<T>(contract: T, pipe: Pipe): Api<T> & Pick<Client<any>, "ready" | "signalReady" | "onClose" | "dispose">;
```

```ts
// contract.ts
export const contract = defineContract({
  todo: {
    add:     rpc({ in: z.object({ title: z.string() }), out: Todo }),
    list:    live({ out: z.array(Todo) }),
    cleared: event(z.object({ count: z.number() })),
  },
});

// backend.ts
const todos = cell<Todo[]>([]);
export const service = implement(contract, (emit) => ({
  todo: {
    add: ({ title }) => { const t = make(title); todos.set([...todos.get(), t]); return t; },
    list: () => todos,
  },
}));

// page.ts
const api = client(contract, autoPipe());
await api.todo.add({ title: "x" });
api.todo.list.subscribe(render);
api.todo.cleared.on(({ count }) => toast(count));
```

### Extra wire frames

```ts
| { k: "sub";   id: number; n: string }        // page→host
| { k: "value"; id: number; v: unknown }       // host→page: first is the snapshot, then one per set()
| { k: "unsub"; id: number }                   // page→host
```

Method and event names on the wire are the dotted path: `todo.add`, `todo.cleared`.

### Validation points

| Where | Validates | Failure |
|---|---|---|
| host, before handler | `in` | reply `code: "bad_params"`, `data` = schema issues |
| host, after handler (dev only) | `out` | reply `code: "bad_result"` |
| client, on reply and event (dev only) | `out`, `payload` | reject / drop with console error |

### Rust path (Tauri-native backend)

```
bun x svipc schema contract.ts > contract.schema.json     # Standard Schema → JSON Schema
cargo typify contract.schema.json > src/contract.rs       # JSON Schema → Rust types
```

Rust `svipc` crate implements section 0 and a `Pipe` trait. Handlers are rewritten in Rust; contract, page code and conformance vectors are reused.

---

## 4. Shell capabilities (separate from every app contract)

```ts
type CapMap = {
  "window.minimize":     [void, void];
  "window.close":        [void, void];
  "window.startDrag":    [void, void];
  "dialog.pickFolder":   [{ title?: string }, string | null];
  "notify.show":         [{ title: string; body?: string }, void];
  "clipboard.writeText": [string, void];
  "tray.set":            [{ icon?: string; tooltip?: string }, void];
};

interface Shell {
  has(cap: keyof CapMap): boolean;                                        // from `welcome.caps`
  call<K extends keyof CapMap>(cap: K, p: CapMap[K][0]): Promise<CapMap[K][1]>;   // rejects code:"unsupported"
}
declare const shell: Shell;                                               // page side
// backend side: ctx.shell, scoped to the calling session's window
```

| Capability | Sweetview | Electron | Tauri 2 | Browser |
|---|---|---|---|---|
| `window.*` | FFI | `BrowserWindow` | `@tauri-apps/api/window` | absent |
| `dialog.pickFolder` | FFI | `dialog.showOpenDialog` | `plugin-dialog` | `showDirectoryPicker` where present, else absent |
| `notify.show` | FFI | `Notification` | `plugin-notification` | Web Notifications |
| `clipboard.writeText` | FFI | `clipboard` | `plugin-clipboard-manager` | `navigator.clipboard` |
| `tray.set` | FFI | `Tray` | `tray-icon` feature | absent |

---

## 5. Matrix

| | 1 One Pipe | 2 Server Is The App | 3 Contract As A Value |
|---|---|---|---|
| Per-host code | 1 `Pipe` each (5) | 0 | inherits 1 or 2 |
| Carriers to keep in parity | 5 | 1 | inherits |
| Existing Bun ws/http app | rewrite messages onto contract | unchanged, contract optional | plus schemas |
| HTTP routes on desktop | no | yes | inherits |
| Listening port on desktop | no | yes, loopback + token | inherits |
| Multi-window shared service | Sweetview carrier must route N windows to 1 worker | free (N sockets) | inherits |
| Reload ends session | via `hello` | free (socket close) | inherits |
| Electron backend | Node main, no `Bun.*` | Bun child process | inherits |
| Tauri 2 backend | Rust, hand-copied types | Bun sidecar | Rust, generated types |
| Runtime param validation | no | no | yes |
| Snapshot on subscribe | no | no | yes (`live`) |

---

## 6. Conformance suite

```ts
declare function conformance(name: string, make: () => Promise<{ page: Pipe; host: Pipe; teardown(): Promise<void> }>): void;
```

Cases, identical for every carrier:

1. `void` result arrives as `undefined`
2. `null` and `undefined` params and event payloads
3. `notify()` produces no reply frame; handler error does not reach the page
4. `ready` resolves with a session id; two pipes get two ids
5. second `hello` on one pipe: `endSession(old)` called once, new id issued
6. `dispose()` with 3 in-flight calls: all reject `code: "closed"`
7. host `dispose()` with in-flight calls: page gets `bye`, calls reject, `onClose` fires once
8. throwing listener does not stop the next listener
9. frame of 8 MiB round-trips
10. unknown method, malformed frame, unserialisable result: exact `code` values from section 0
11. targeted `emit(..., to)` reaches one session; broadcast reaches all
12. events emitted before `ready` are delivered after `welcome`
