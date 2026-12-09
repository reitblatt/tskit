export default function setup() {
  if (!process.env.TSKIT_TEST_PG_URL) console.log('\n[tskit] Postgres tests skipped: set TSKIT_TEST_PG_URL (pnpm test:pg) to run them.\n');
}
