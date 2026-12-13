import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const root = fileURLToPath(new URL('./fixture/', import.meta.url));
// Under node_modules (ignored by git), where the build's imports of @sveltejs/kit resolve.
const cache = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url));
const vite = join(createRequire(import.meta.url).resolve('vite/package.json'), '../bin/vite.js');

export interface Fixture {
  /** The built app's response to `request`, as an adapter gets it. */
  respond(request: Request): Promise<Response>;
  close(): Promise<void>;
}

/**
 * `test/fixture` built for production (`vite build` in its directory, as SvelteKit expects, without
 * an adapter) into a new directory, and served in-process by SvelteKit's `Server`: its CSRF
 * check runs as in production, unlike under `vite dev`.
 */
export async function buildFixture(): Promise<Fixture> {
  await mkdir(cache, { recursive: true });
  const outDir = await mkdtemp(join(cache, 'fixture-'));
  const close = () => rm(outDir, { recursive: true, force: true });
  try {
    await promisify(execFile)(process.execPath, [vite, 'build'], { cwd: root, env: { ...process.env, TSKIT_FIXTURE_OUT: outDir } });
    const { Server } = await import(pathToFileURL(join(outDir, 'output/server/index.js')).href);
    const { manifest } = await import(pathToFileURL(join(outDir, 'output/server/manifest.js')).href);
    const server = new Server(manifest);
    await server.init({ env: {} });
    return { respond: (request) => server.respond(request, { getClientAddress: () => '127.0.0.1' }), close };
  } catch (e) {
    await close();
    throw e;
  }
}
