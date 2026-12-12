# A browser check for the proposal

From this directory, `bun run.mjs` starts a disposable Bun server bound to a random loopback port. Opening the printed URL in a browser runs the checks. The server prints the observed routes and exits. There is no install step. The server also exits after a 60-second deadline.

## Seven deployments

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

## Two windows, six iframes

`bun run.mjs --panels` prints two URLs. Opening each in its own browser window during the same run gives each top document one socket and [three real iframe panels](panels.mjs). The order doesn't matter.

1. Every iframe uses local ID 1 for its own named profile and ID 2 for the same shared profile. Each parent uses one `MessageChannel` per frame to route replies.
2. The server waits for all six subscriptions, then updates the shared profile from revision 7 to 8. All six children must observe both revisions in order and receive the right private test label.
3. A disposes its panels and closes its connection. The server then publishes revision 9. B's three children must see it, and B must still be able to read the updated state. The server checks two socket upgrades and zero remaining subscriptions.

Both tests ran successfully in headless Chrome against Bun. The window test used two isolated browser profiles. This demonstrates the browser routing and disposal pattern, including colliding child IDs. It doesn't exercise native window handles, FFI, a WebView reload, or untrusted plugins.

## Limits

This is an executable example for evaluating the design. The three hardcoded member names stand in for expanding a service contract into routes. The store holds one mod per profile. There is no authentication, production validation, automatic reconnect or native adapter. Never expose this fixture as an application server.
