// A side proof for the desktop page: one running instance, and a second start that hands its
// command line and working directory to the first and exits. Pure Bun, no C++, no TCP port:
// a named pipe on Windows, a Unix socket elsewhere.
//
//   bun docs/ipc-proposal/snapshots/lets-finish-this/fable/with-integrated-ideas/proof/single-instance.ts
//
// The script starts itself a second time, from another directory, with other arguments.

import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Launch = { argv: string[]; cwd: string };

/** Becomes the one instance, or hands this start over to the one that is running. */
export async function claimSingleInstance(appId: string, onLaunch: (launch: Launch) => void): Promise<{ primary: boolean; release(): void }> {
  const path = process.platform === "win32" ? `\\\\.\\pipe\\${appId}-instance` : join(tmpdir(), `${appId}-${process.getuid?.() ?? 0}.sock`);
  const mine: Launch = { argv: process.argv.slice(2), cwd: process.cwd() };

  // Is one running? Hand over and wait for its "ok", so a failed hand-over is an error and not a silent loss.
  const handedOver = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500);
    Bun.connect({
      unix: path,
      socket: {
        open: (socket) => void socket.write(`${JSON.stringify(mine)}\n`),
        data: (socket, chunk) => {
          if (!new TextDecoder().decode(chunk).startsWith("ok")) return;
          clearTimeout(timer);
          socket.end();
          resolve(true);
        },
        error: () => (clearTimeout(timer), resolve(false)),
        close: () => {},
        connectError: () => (clearTimeout(timer), resolve(false)),
      },
    }).catch(() => (clearTimeout(timer), resolve(false)));
  });
  if (handedOver) return { primary: false, release() {} };

  if (process.platform !== "win32") await unlink(path).catch(() => {}); // a socket file left by a crashed instance
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket, chunk) {
        onLaunch(JSON.parse(new TextDecoder().decode(chunk)) as Launch);
        socket.write("ok\n");
      },
    },
  });
  onLaunch(mine); // the first start and every later one take the same path
  return { primary: true, release: () => server.stop(true) };
}

if (import.meta.main) {
  const appId = process.env.PROOF_APP_ID ?? `ipc-proof-${crypto.randomUUID()}`;
  const launches: Launch[] = [];
  const instance = await claimSingleInstance(appId, (launch) => launches.push(launch));

  if (!instance.primary) process.exit(0); // the second start: handed over, nothing else to do

  // The first start: launch this script again from another directory with other arguments.
  const second = Bun.spawn([process.execPath, import.meta.path, "--open", ".\\saves\\one.ess", "second start"], { cwd: tmpdir(), env: { ...process.env, PROOF_APP_ID: appId }, stdout: "inherit", stderr: "inherit" });
  const exitCode = await second.exited;
  for (let i = 0; i < 100 && launches.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  instance.release();

  console.table(launches.map((l, i) => ({ start: i === 0 ? "first (this process)" : "second (handed over, then exited)", argv: JSON.stringify(l.argv), cwd: l.cwd })));
  const ok = exitCode === 0 && launches.length === 2 && JSON.stringify(launches[1]?.argv) === JSON.stringify(["--open", ".\\saves\\one.ess", "second start"]) && launches[1]?.cwd !== launches[0]?.cwd;
  console.log(ok ? "single-instance.ts: the second start handed over its arguments and its own working directory, and exited" : "single-instance.ts: FAILED");
  process.exit(ok ? 0 : 1);
}
