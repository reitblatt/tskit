// Every Coop callback. tskit verifies the signature over the unparsed bytes.
export default defineEventHandler(async (event) => {
  const ts = await useTrustSafety();
  const rawBody = await readLimitedBody(event, 1024 * 1024);
  const result = await ts.handleWebhook({
    rawBody,
    signature: getHeader(event, 'coop-signature'),
    deliveryId: getHeader(event, 'coop-delivery-id'),
  });
  setResponseStatus(event, result.status);
  return result.body;
});
