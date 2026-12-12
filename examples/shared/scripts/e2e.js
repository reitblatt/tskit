#!/usr/bin/env node
// Runs `playwright test <args>` in the current example while holding the examples' E2E lock, so
// two examples' suites never overlap: they share Coop, HMA and the Docker bridge. Waits while
// another run holds it. An example's `test:e2e` script is `node ../shared/scripts/e2e.js`.
//
// The lock is a listening socket on 127.0.0.1:LOCK_PORT: binding it is atomic, it covers every
// checkout in this network namespace (a run inside a container doesn't see one on the host), and
// the kernel frees it once every process holding it has exited. Playwright inherits the socket, so
// killing this wrapper alone, even with SIGKILL, doesn't free the lock while the suite still runs.
// The holder answers connections with a banner, so a waiter can tell a run from another program
// on the port. On macOS the bind can succeed beside a program listening on *:LOCK_PORT, taking its
// loopback connections for the run: set TSKIT_E2E_LOCK_PORT if something else uses the port.
import { spawn } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { constants } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

// Not on the Fetch standard's blocked-ports list, nor used by an example.
const LOCK_PORT = Number(process.env.TSKIT_E2E_LOCK_PORT || 4099);
const BANNER = 'tskit-e2e-lock';
const REMIND_EVERY = 60_000;

const listen = () =>
  new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.end(`${BANNER} pid ${process.pid} in ${process.cwd()}\n`));
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: LOCK_PORT }, () => resolve(server));
  });

// What holds the port: the holder's banner line, '' when nothing answers in time (a run whose
// wrapper died while Playwright still holds the socket), or null when another program answers.
const holder = () =>
  new Promise((resolve) => {
    let data = '';
    const socket = createConnection({ host: '127.0.0.1', port: LOCK_PORT });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(2000, () => done(data.startsWith(BANNER) ? data.trim() : data ? null : ''));
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => done(data.startsWith(BANNER) ? data.trim() : data ? null : ''));
    socket.on('error', () => done(''));
  });

let lock;
const since = Date.now();
let reminded = 0;
while (!lock) {
  try {
    lock = await listen();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    if (Date.now() - reminded >= REMIND_EVERY) {
      const held = await holder();
      if (held === null) {
        console.error(
          `127.0.0.1:${LOCK_PORT}, the E2E lock's port, is used by another program, not an E2E run ` +
            `(\`lsof -nP -iTCP:${LOCK_PORT} -sTCP:LISTEN\`). Stop it or set TSKIT_E2E_LOCK_PORT to a free port.`,
        );
        process.exit(1);
      }
      const minutes = Math.round((Date.now() - since) / 60_000);
      console.error(
        `waiting for the E2E lock (127.0.0.1:${LOCK_PORT}), held by ${held || 'a run that is still finishing'}` +
          `${minutes ? `, ${minutes} min so far` : ''}`,
      );
      reminded = Date.now();
    }
    await sleep(1000);
  }
}

// Passed to Playwright as fd 3. `_handle.fd` is internal to Node; without it the wrapper alone holds the lock.
const fd = lock._handle?.fd;
const child = spawn('playwright', ['test', ...process.argv.slice(2)], {
  stdio: ['inherit', 'inherit', 'inherit', ...(Number.isInteger(fd) && fd > 2 ? [fd] : [])],
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (e) => {
  console.error(e.message);
  process.exit(1);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 0)));
