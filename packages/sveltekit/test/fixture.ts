import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const source = fileURLToPath(new URL('./fixture/', import.meta.url));
const packageDir = fileURLToPath(new URL('../', import.meta.url));
/** Under node_modules (ignored by git), where the build's imports of @sveltejs/kit resolve. */
export const cache = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url));
const vite = join(createRequire(import.meta.url).resolve('vite/package.json'), '../bin/vite.js');

export interface Fixture {
  /** The build: the app under `app`, SvelteKit's output under `kit/output`, Vite's cache under `vite`. */
  outDir: string;
  /** The built app's response to `request`, as an adapter gets it. */
  respond(request: Request): Promise<Response>;
  close(): Promise<void>;
}

export interface FixtureOptions {
  /** SvelteKit's `paths.base`. Default `''`. */
  base?: string;
  /** Kills the build past this. Keep it below the calling hook's timeout. Default 90 s. */
  timeoutMs?: number;
  /** Where to create the build's directory. Default `cache`; it must be under packages/sveltekit. */
  parent?: string;
}

/**
 * `test/fixture` built for production (`vite build`, without an adapter) in a new directory,
 * and served in-process by SvelteKit's `Server`: its CSRF check runs as in production, unlike
 * under `vite dev`. Builds may overlap; each writes only its own directory, removed by `close()`
 * or when the build or setup fails.
 */
export async function buildFixture(opts: FixtureOptions = {}): Promise<Fixture> {
  const parent = opts.parent ?? cache;
  await mkdir(parent, { recursive: true });
  const outDir = await mkdtemp(join(parent, 'fixture-'));
  const close = () => rm(outDir, { recursive: true, force: true });
  try {
    // A copy, built in its directory as SvelteKit expects: Vite and SvelteKit write next to it.
    const root = join(outDir, 'app');
    await cp(source, root, { recursive: true });
    await promisify(execFile)(process.execPath, [vite, 'build'], {
      cwd: root,
      env: { ...process.env, TSKIT_FIXTURE_OUT: outDir, TSKIT_FIXTURE_BASE: opts.base ?? '', TSKIT_PACKAGE_DIR: packageDir },
      timeout: opts.timeoutMs ?? 90_000,
      killSignal: 'SIGKILL',
    });
    const server = join(outDir, 'kit/output/server');
    const { Server } = await import(pathToFileURL(join(server, 'index.js')).href);
    const { manifest } = await import(pathToFileURL(join(server, 'manifest.js')).href);
    const app = new Server(manifest);
    await app.init({ env: {} });
    return { outDir, respond: (request) => app.respond(request, { getClientAddress: () => '127.0.0.1' }), close };
  } catch (e) {
    await close();
    throw e;
  }
}
