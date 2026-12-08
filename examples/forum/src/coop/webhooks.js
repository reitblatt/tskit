// Receives Coop's outgoing webhooks:
//   POST /webhooks/coop/action/:effect   custom Action callbacks (one URL per action)
//   POST /webhooks/coop/ignore           "Ignore" decisions in the review console
//   POST /webhooks/coop/appeal           appeal decisions
//
// Verification: Coop signs the exact request body with the org's RSA key
// (RSASSA-PKCS1-v1_5 + SHA-256) and sends the base64 signature in
// `coop-signature`. There is no timestamp or delivery id in the signature or
// body, so we (a) need the *raw* body, (b) dedupe by body hash in a window.
//
// Status codes matter: Coop retries 5xx (briefly, in-process) but treats 4xx
// as final. So: bad signature -> 401; our own processing errors -> 500.

import { createHash, createPublicKey, verify } from 'node:crypto';
import express from 'express';

import { now } from '../db.js';

const DEDUPE_WINDOW_MS = 10 * 60_000;

export function verifyCoopSignature(publicKey, rawBody, signatureHeader) {
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  try {
    return verify('sha256', rawBody, publicKey, Buffer.from(signatureHeader, 'base64'));
  } catch {
    return false;
  }
}

export function makeCoopWebhookRouter({ db, publicKeyPem, moderation, log = console }) {
  const publicKey = createPublicKey(publicKeyPem);
  const router = express.Router();

  const findRecent = db.prepare(
    `SELECT * FROM webhook_events WHERE body_hash = ? AND received_at > ? AND processed_at IS NOT NULL ORDER BY id DESC LIMIT 1`,
  );
  const insert = db.prepare(`INSERT INTO webhook_events (kind, body_hash, body, signature, received_at) VALUES (?, ?, ?, ?, ?)`);
  const finish = db.prepare(`UPDATE webhook_events SET processed_at = ?, outcome = ?, error = ? WHERE id = ?`);

  router.use(express.raw({ type: '*/*', limit: '1mb' }));

  function handle(kind, apply) {
    return (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!verifyCoopSignature(publicKey, raw, req.get('coop-signature'))) {
        log.warn(`[coop-webhook] ${kind}: bad or missing signature`);
        return res.status(401).json({ error: 'invalid signature' });
      }
      let payload;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'invalid JSON' });
      }
      const hash = createHash('sha256').update(kind).update('\0').update(raw).digest('hex');
      const dup = findRecent.get(hash, new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString());
      if (dup) {
        log.info(`[coop-webhook] ${kind}: duplicate of event #${dup.id}, skipping`);
        return res.status(200).json({ ok: true, duplicate: true });
      }
      const { lastInsertRowid: eventId } = insert.run(kind, hash, raw.toString('utf8'), req.get('coop-signature') ?? null, now());
      try {
        const outcome = apply(payload, req);
        finish.run(now(), outcome, null, eventId);
        log.info(`[coop-webhook] ${kind} item=${payload.item?.id ?? payload.id}: ${outcome}`);
        res.status(200).json({ ok: true, outcome });
      } catch (e) {
        finish.run(null, null, String(e.stack ?? e), eventId);
        log.error(`[coop-webhook] ${kind} failed`, e);
        res.status(500).json({ error: 'processing failed' });
      }
    };
  }

  router.post('/action/:effect', (req, res) =>
    handle(`action:${req.params.effect}`, (p) => moderation.applyAction(req.params.effect, p))(req, res),
  );
  router.post('/ignore', handle('ignore', (p) => moderation.applyIgnore(p)));
  router.post('/appeal', handle('appeal', (p) => moderation.applyAppealDecision(p)));

  return router;
}
