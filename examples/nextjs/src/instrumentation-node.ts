// Starts tskit (its migrations, and the poller that sends items, reports and appeals to Coop) and
// closes it on shutdown.
import { prisma } from './lib/db';
import { tskit } from './lib/tskit';

const ts = await tskit().catch((e: Error) => {
  // Next.js would serve every request with a 500; exit instead, as a plain Node server would.
  console.error(`${e.message}\nRun \`pnpm provision\` first (see README).`);
  process.exit(1);
});
console.log(`tskit: Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${process.env.RUN_WORKER === '0' ? ', web only' : ''}`);

// NEXT_MANUAL_SIG_HANDLE (package.json): Next.js leaves SIGTERM and SIGINT to the app. Finish
// in-flight sends to Coop before exiting; claims of sends cut short expire on their own.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    ts.close()
      .then(() => prisma.$disconnect())
      .finally(() => process.exit(0));
  });
}
