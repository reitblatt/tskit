// [glue] Verify Coop's `Coop-Signature` header (docs/development/api-auth.md).
// RSASSA-PKCS1-v1_5 + SHA-256 over the *raw* request body, base64 signature, no timestamp.
// The public key is fetched by the setup script (GraphQL `myOrg.publicSigningKey`); there is no
// REST/API-key way to fetch it, and nothing tells the app when it is rotated.
import crypto from 'node:crypto';

export function makeCoopVerifier(publicKeyPem) {
  const key = crypto.createPublicKey(publicKeyPem);
  return function verify(rawBody, signatureHeader) {
    if (!signatureHeader || !rawBody) return false;
    try {
      return crypto.verify('sha256', rawBody, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(signatureHeader), 'base64'));
    } catch {
      return false;
    }
  };
}
