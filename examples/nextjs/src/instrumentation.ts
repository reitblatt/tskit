// Runs once per server process, before it takes requests.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NEXT_PHASE !== 'phase-production-build') await import('./instrumentation-node');
}
