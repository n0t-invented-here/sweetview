// SweetIPC 1.0 — Full 5-Package Compile-Time Contract Verification
// Verifies @mrowr/ipc, @mrowr/ipc.web, @mrowr/ipc.browser, @mrowr/ipc.resources, and @mrowr/ipc.desktop
// under strict + exactOptionalPropertyTypes + noUncheckedIndexedAccess + skipLibCheck: false.
// Run: tsc -p tsconfig.json

import {
  call,
  createBackend,
  createIpc,
  createMemoryPipePair,
  defineService,
  implement,
  signal,
  stream,
  via,
  type Backend,
  type IpcClient,
  type Pipe,
} from "@mrowr/ipc";
import {
  createWebHost,
  httpTransport,
  sseTransport,
  webSocketTransport,
  webTransports,
  type BunServeOptions,
  type WebHost,
} from "@mrowr/ipc.web";
import {
  browserTransports,
  createBrowserBridge,
  type BrowserBridge,
  type FrameElement,
} from "@mrowr/ipc.browser";
import {
  createResources,
  type Resources,
} from "@mrowr/ipc.resources";
import {
  Shell,
  acquireSingleInstance,
  createDesktopHost,
  singleInstanceEndpoint,
  type DesktopHost,
  type DesktopWindowsAdapter,
  type FilePick,
  type WindowInfo,
} from "@mrowr/ipc.desktop";

// ============================================================================
// 1. Shared Service Contracts
// ============================================================================

interface Note {
  id: string;
  title: string;
  revision: number;
}

const Notes = defineService("notes", {
  get: call<{ id: string }, Note>(),
  rename: call<{ id: string; title: string }, Note>(),
  changed: signal<{ id: string }, Note>(),
  export: stream<{ query: string }, Note>(),
});

const Files = defineService("files", {
  download: call<{ id: string }, { name: string; url: string }>(),
});

// ============================================================================
// 2. @mrowr/ipc.resources — Token-Backed & Custom Provider Modes
// ============================================================================

const webResources: Resources = createResources({
  baseUrl: "/ipc/file",
});

const nativeResources: Resources = createResources({
  provider: {
    fileUrl: (filePath) => `app-file://local/${encodeURIComponent(filePath)}`,
    revokeFileUrl: () => {},
  },
});

// @ts-expect-error createResources requires either baseUrl or provider
createResources({});
// @ts-expect-error createResources rejects supplying both baseUrl and provider
createResources({
  baseUrl: "/ipc/file",
  provider: { fileUrl: (filePath: string) => filePath },
});

// Services consume resources via ordinary dependency injection / imports (not HandlerContext)
const filesService = implement(Files, () => ({
  async download({ id }) {
    return {
      name: `${id}.txt`,
      url: webResources.fileUrl(`/var/data/${id}.txt`, { type: "text/plain" }),
    };
  },
}));

const notesService = implement(Notes, ({ emit }) => ({
  get: ({ id }) => ({ id, title: "Hello", revision: 1 }),
  rename: ({ id, title }, context) => {
    void context.userId;
    const updated: Note = { id, title, revision: 2 };
    emit.changed({ id }, updated);
    return updated;
  },
  async *export({ query }) {
    yield { id: query, title: query, revision: 1 };
  },
}));

// ============================================================================
// 3. @mrowr/ipc.web — Transports, Discovery, WebHost & Bun Integration
// ============================================================================

const httpOnlyClient: IpcClient = createIpc({
  transports: httpTransport({ baseUrl: "/ipc" }),
});

const httpAndSseClient: IpcClient = createIpc({
  transports: [
    httpTransport({ baseUrl: "/ipc" }),
    sseTransport({ baseUrl: "/ipc" }),
  ],
});

const splitWebClient: IpcClient = createIpc({
  transports: [
    via(httpTransport({ baseUrl: "/ipc" })).only(Notes.get),
    via(sseTransport({ baseUrl: "/ipc" })).only(Notes.changed),
    via(webSocketTransport("wss://example.invalid/ipc/websocket")).fallback(),
  ],
});

const webDiscoveredClient: IpcClient = createIpc({
  transports: webTransports({ url: "/ipc" }),
});

// @ts-expect-error webTransports requires url
webTransports({});

const webBackend: Backend = createBackend([notesService, filesService]);

const web: WebHost = createWebHost(webBackend, {
  base: "/ipc",
  http: true,
  streams: true,
  sse: true,
  webSocket: true,
  resources: webResources,
  origins: ["https://app.example.invalid"],
  context: async ({ request, authentication, client }) => ({
    origin: request.headers.get("origin") ?? "",
    userId: authentication.authorization ? client.id : "anonymous",
  }),
});

// @ts-expect-error createWebHost only allowlist rejects non-TargetReference values
createWebHost(webBackend, { only: [42] });

const bunConfig: BunServeOptions = web.bunOptions();
void bunConfig.fetch;
void bunConfig.websocket.open;
void bunConfig.websocket.message;
void bunConfig.websocket.close;
void bunConfig.websocket.drain;

// Verify WebHost owns portable base, match, fetch, attach, bunOptions without mutating Backend
const basePath: string = web.base;
const sampleRequest = new Request("https://example.invalid/ipc");
const matched: boolean = web.match(sampleRequest);
const responsePromise: Promise<Response> = web.fetch(sampleRequest);
const [wsPipe] = createMemoryPipePair();
const detachWs = web.attach(wsPipe, sampleRequest);
detachWs();

// @ts-expect-error createWebHost must not add web() onto core Backend
webBackend.web();

void httpOnlyClient;
void httpAndSseClient;
void splitWebClient;
void webDiscoveredClient;
void basePath;
void matched;
void responsePromise;

// ============================================================================
// 4. @mrowr/ipc.browser — Automatic Bootstrap & Iframe Bridge Composition
// ============================================================================

const browserClient: IpcClient = createIpc({
  transports: browserTransports({ url: "/ipc" }),
});

const desktopOnlyBrowserClient: IpcClient = createIpc({
  transports: browserTransports(),
});

const remoteApiBrowserClient: IpcClient = createIpc({
  transports: browserTransports({
    url: "https://api.example.invalid/ipc",
    skipHost: true,
  }),
});

const browser: BrowserBridge = createBrowserBridge(browserClient);
const stopAutoBridge = browser.enableIframeBridge({
  allowedOrigins: ["https://app.example.invalid"],
});

const fakeIframe: FrameElement = {
  contentWindow: {},
  name: "inspector",
};
const detachIframe = browser.relayIframe(fakeIframe, {
  name: "inspector",
  only: [Notes],
});

// @ts-expect-error relayIframe only allowlist rejects arbitrary strings
browser.relayIframe(fakeIframe, { only: ["notes.get"] });

// @ts-expect-error createBrowserBridge must not add relayIframe onto core IpcClient
browserClient.relayIframe(fakeIframe);

stopAutoBridge();
detachIframe();
browser.close();

void desktopOnlyBrowserClient;
void remoteApiBrowserClient;

// ============================================================================
// 5. @mrowr/ipc.desktop — createDesktopHost, Partial Shell & Single-Instance
// ============================================================================

const mockWindows: DesktopWindowsAdapter & {
  onConnect(listener: (window: WindowInfo, pipe: Pipe) => void): () => void;
} = {
  listWindows: () => [],
  openWindow: async (options) => ({
    id: "win-1",
    title: options.title ?? "App",
    route: options.route,
    focused: true,
    visible: true,
  }),
  focusWindow: async () => {},
  closeWindow: async () => {},
  confirmClose: async () => true,
  pickFiles: async () => ({ cancelled: true, files: [] }),
  onConnect: () => () => {},
};

const desktop: DesktopHost = createDesktopHost({
  windows: mockWindows,
  resources: nativeResources,
});

const desktopBackend: Backend = createBackend([
  notesService,
  desktop.shellService,
]);

mockWindows.onConnect((window, pipe) => {
  desktopBackend.attach(pipe, {
    transport: "sweetview",
    window: window.id,
  });
});

export async function consumeDesktopFrontend(ipc: IpcClient = browserClient) {
  const shell = ipc.use(Shell);
  await ipc.ready;

  if (ipc.has(Shell.openWindow)) {
    const opened: WindowInfo = await shell.openWindow({
      route: "/settings",
      key: "settings",
    });
    await shell.focusWindow({ id: opened.id });
  }

  if (ipc.has(Shell.pickFiles)) {
    const picked = await shell.pickFiles({ multiple: true });
    const first: FilePick | undefined = picked.files[0];
    void first?.mimeType;
  }

  const endpoint: string = singleInstanceEndpoint("com.example.app");
  const lock = await acquireSingleInstance({
    appId: "com.example.app",
    argv: [],
    cwd: "/",
    onSecondLaunch: (launch) => desktop.pushLaunch(launch),
  });
  lock.close();
  desktop.close();
  nativeResources.close();
  webResources.close();

  return endpoint;
}
