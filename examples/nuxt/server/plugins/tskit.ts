// Starts tskit with the server: its tables, Coop state and, unless RUN_WORKER=0, the poller that
// sends queued items, reports and appeals to Coop. Nitro doesn't await plugins, so requests await
// `useTrustSafety()` instead (and /healthz answers once it resolves).
export default defineNitroPlugin((nitroApp) => {
  const ready = startTrustSafety();
  ready.then(
    (ts) => console.log(`tskit ready (Coop ${ts.config.coop.url}, org ${ts.state.orgName ?? ts.state.orgId}${WORKER ? '' : ', web only'}) on ${APP_URL}`),
    (e) => {
      console.error(`${e.message}\nRun \`pnpm provision\` first (see README).`);
      process.exit(1);
    },
  );
  // Nitro calls `close` on SIGTERM/SIGINT once the server stops accepting requests: finish in-flight
  // sends to Coop (claims of sends cut short expire on their own).
  nitroApp.hooks.hook('close', async () => {
    await (await ready.catch(() => null))?.close();
    await prisma.$disconnect();
  });
});
