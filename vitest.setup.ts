import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

import { writeBundle } from './packages/ui/scripts/embed-bundle.js';

export default function setup() {
  // The UI tests and the Express router serve @tskit/ui's dist, and @tskit/next's tests load its
  // dist under plain Node: build them here, so they never run against a missing or stale build
  // whatever ran before.
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-b', 'packages/ui', 'packages/next'], { cwd: import.meta.dirname, stdio: 'inherit' });
  writeBundle();
  if (!process.env.TSKIT_TEST_PG_URL) console.log('\n[tskit] Postgres tests skipped: set TSKIT_TEST_PG_URL (pnpm test:pg) to run them.\n');
}
