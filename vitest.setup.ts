import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

import { writeBundle } from './packages/ui/scripts/embed-bundle.js';

export default function setup() {
  // The UI tests and the Express and AdonisJS routes serve @tskit/ui's dist: build it here, so
  // they never run against a missing or stale build whatever ran before.
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-b', 'packages/ui'], { cwd: import.meta.dirname, stdio: 'inherit' });
  writeBundle();
  if (!process.env.TSKIT_TEST_PG_URL) console.log('\n[tskit] Postgres tests skipped: set TSKIT_TEST_PG_URL (pnpm test:pg) to run them.\n');
}
