# Executable design checks

This directory stands alone. It uses Bun, a recent browser and no third-party packages. Commands below run from this directory. The two browser checks bind an ephemeral loopback port, print the test URLs, then exit on completion or after 80 seconds. Asset loading and the final test report are separate from the operations under test.

## 1 · One backend in a real Worker

```sh
bun check.ts
```

[The check](check.ts) passes independent document ports to [one Worker](worker.ts), exercises a shared edit, verifies caller metadata, breaks out of an active scan, replaces a document and delivers a stale retirement. The surviving window can still read the same state. Additional checks cover conflicting routes, missing capabilities, a forbidden panel call, invalid input and an interrupted write.

The identity and ports stand in for engine callbacks. This is a real Bun Worker with simulated native documents.

## 2 · One browser feature across eight deployments

```sh
bun run.mjs
```

Opening the printed address runs [one feature](browser.ts) against real `XMLHttpRequest`, `EventSource`, streaming fetch and WebSocket APIs. [The server](run.mjs) independently records the path and member of every service operation and checks the expected order. The app uses the same contract, client and backend in every row.

| Case | Verified work |
| --- | --- |
| XHR only | Read, rename, stale rename refused, explicit refresh. No socket or event source. |
| SSE only | Initial state and an edit from the host. Zero service POSTs. |
| XHR + SSE | XHR commands and live snapshots |
| XHR + NDJSON | XHR commands and ordered scan results via a separate streaming endpoint |
| WS only | Calls, signal and stream on the socket |
| XHR + WS | XHR calls with socket updates and scan |
| SSE + WS | SSE updates with socket calls and scan |
| All three | XHR get, WS rename and scan, SSE updates |

A WebSocket is first opened after the HTTP cases and reused for the socket cases. Every case checks an absent native picker and rejects the call locally. The fixture can serve all modes, so the trace is what proves each client actually used only its assigned routes.

## 3 · Two windows and six panels

```sh
bun run.mjs --windows
```

Opening the two printed URLs in separate browser windows starts [the panel check](windows.ts). Either order works. Each top document opens one socket and embeds three same-origin iframes. Each child starts its own operation counter at 1, reads its own named record and subscribes to the same shared profile. The server records all six parent-assigned labels.

After six subscriptions the host publishes revision 8. A tears down its panels and connection. The host then publishes revision 9. All three B panels must receive it, B must read it back, and every subscription must be released on exit. The windows do not need to belong to the same browser profile.

## Code map

| File | Responsibility |
| --- | --- |
| [contract.ts](contract.ts) | Typed service and an optional runtime validator |
| [backend.ts](backend.ts) | The application store, handlers and shared topic listeners |
| [core.ts](core.ts) | Service descriptors, typed handlers, client, per-member routing and panel grants |
| [pipe.ts](pipe.ts) | Ordered text dispatch, ID correlation, explicit pull and cancellation |
| [web.ts](web.ts) | XHR, SSE, NDJSON and browser WS bindings |

With a local TypeScript installation, this command checks the typed files.

```sh
tsc --noEmit --strict --noUncheckedIndexedAccess --allowImportingTsExtensions --module ESNext --moduleResolution bundler --target ESNext --lib ESNext,DOM,DOM.Iterable --skipLibCheck core.ts contract.ts backend.ts pipe.ts web.ts worker.ts check.ts browser.ts windows.ts
```

The negative examples in `check.ts` must remain compile errors. Strict type checking, the Worker checks and both browser runs passed with TypeScript 5.9.3, Bun 1.4.4 and headless Chrome on Windows.

## Limits

This is a reference slice for the proposed API, with synthetic data and trusted paired endpoints. It deliberately has no package publishing, persistent store, authentication, protocol hardening, queue quotas, complete fault normalization, automatic reconnect or discovery. The server's transport wrappers dispatch into a single demo service. A public server must restrict mounted members and validate untrusted input. The frame test covers cooperating panels, not hostile plugin isolation.

The native C++ lifecycle, OS integration, other shell bindings and file providers are design specifications in the [desktop](../desktop.md) and [file](../files.md) guides. The example doesn't claim native engine tests or bulk transfer measurements.
