# A browser check for the proposal

From this directory, `bun run.mjs` starts a disposable Bun server bound to a random loopback port. Opening the printed URL in a browser runs the checks. The server prints the observed routes and exits. There is no install step. The server also exits after a 60-second deadline.

[The client](browser.mjs) runs one feature against seven static binding tables using the browser's real `XMLHttpRequest`, `EventSource` and `WebSocket`. [The server](run.mjs) checks which transports actually delivered each operation. The POST that reports test results and the HTML/JS assets are test infrastructure, separate from the service routes.

| Case | Expected service traffic |
| --- | --- |
| JSON only | XHR read, save, conflicting save, refresh. No SSE or socket. |
| SSE only | Current snapshot, then a host edit. The attempted UI write fails locally. |
| JSON + SSE | Snapshot stream, XHR read and writes |
| WS only | One socket for subscription, read and writes |
| JSON + WS | Socket subscription, XHR read and writes |
| SSE + WS | SSE subscription, socket read and writes |
| All three | SSE subscription, XHR read, socket writes |

Each writable case must observe revision 8 and reject a stale edit. The server counts four socket upgrades across these seven deployments and checks that no subscription remains.

This is an executable example for evaluating the design. The three hardcoded member names stand in for the descriptor compiler. The store holds one mod per profile. There is no authentication, production validation, automatic reconnect or native adapter. Never expose this fixture as an application server.
