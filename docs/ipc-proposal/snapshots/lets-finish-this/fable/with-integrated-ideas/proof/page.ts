// What runs inside a real page: a browser tab (browser.ts) or a WebView2 window (native.ts),
// in the top document and in every iframe. The same file in all of them, picked by `?mode=`.
//
//   mode=matrix   one page tries each web transport in turn                (browser only)
//   mode=window   a top document that embeds `panels` iframes and relays for them
//   mode=panel    one of those iframes

import { Harness, Profiles, frontend } from "./app.ts";
import type { Row } from "./app.ts";
import { createIpc, http, sse, ws } from "./ipc.ts";
import type { Ipc } from "./ipc.ts";

const params = new URLSearchParams(location.search);
const mode = params.get("mode") ?? "window";
const who = params.get("who") ?? "?";
const url = params.get("url") ?? undefined; // in a browser: where the backend is. In a desktop shell: absent, the bridge is on the page.
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Tells the runner something: over plain HTTP in a browser, over the IPC itself in a desktop window. */
async function tell(ipc: Ipc | undefined, kind: string, payload: unknown): Promise<unknown> {
  if (url) return (await fetch(`/harness/${kind}`, { method: "POST", body: JSON.stringify(payload) })).json().catch(() => undefined);
  return (ipc as Ipc).use(Harness).tell({ kind, payload });
}

async function matrix() {
  const socket = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/full/ws`;
  const rows: Record<string, () => Ipc> = {
    "1 plain HTTP": () => createIpc({ url: "/plain" }),
    "2 SSE only": () => createIpc({ transport: sse("/events") }),
    "3 HTTP + SSE": () => createIpc({ url: "/events" }),
    "4 WebSocket": () => createIpc({ url: "/full" }),
    "5 HTTP calls + WS signals": () => createIpc({ transport: [http("/full"), ws(socket)] }),
  };
  const out: Record<string, Row | { error: string }> = {};
  for (const [name, open] of Object.entries(rows)) {
    const profileId = `matrix-${name[0]}`;
    await tell(undefined, "log", `${name}: starting`);
    const ipc = open();
    out[name] = await frontend(ipc, { profileId, anotherWindowEdits: () => tell(undefined, "edit", { profileId }) }).catch((e) => ({ error: String(e) }));
    ipc.close();
  }
  await tell(undefined, "report", { who, rows: out });
}

async function windowOrPanel() {
  // The whole bootstrap of a real app. In a desktop shell the bridge is found; in an iframe the parent is asked; else the URL.
  const ipc = createIpc({ url });
  try {
    if (mode === "window") {
      for (const name of ["a", "b", "c"].slice(0, Number(params.get("panels") ?? 0))) {
        const el = document.createElement("iframe");
        ipc.relay(el, { name, only: [Profiles, Harness] }); // before it loads
        el.src = `${location.pathname}?mode=panel&who=${who}-${name}${url ? `&url=${encodeURIComponent(url)}` : ""}`;
        document.body.append(el);
      }
    }
    const row = await frontend(ipc, { profileId: who, anotherWindowEdits: () => tell(ipc, "edit", { profileId: who }) });

    // Every page and iframe of every window follows one shared profile. The runner edits it once all have joined.
    const shared: number[] = [];
    const sub = ipc.use(Profiles).on.changed({ profileId: "shared" }, (p) => shared.push(p.rev));
    await sub.ready;
    await tell(ipc, "joined", { who });
    for (let i = 0; i < 1500 && !shared.includes(2); i++) await sleep(10);
    await tell(ipc, "report", { who, row, shared: shared.join(",") });
  } catch (e) {
    await tell(ipc, "report", { who, error: String(e) }).catch(() => {});
  }
}

document.title = `${mode} ${who}`;
void (mode === "matrix" ? matrix() : windowOrPanel());
