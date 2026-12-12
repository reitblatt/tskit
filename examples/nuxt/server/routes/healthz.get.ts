export default defineEventHandler(async () => {
  await useTrustSafety();
  return { ok: true };
});
