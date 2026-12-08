import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const COOP_CONFIG_PATH = path.join(ROOT, 'coop-config.json');

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name} (copy .env.example to .env)`);
  return v;
}

export function env() {
  return {
    coopUrl: process.env.COOP_URL ?? 'http://localhost:8080',
    coopUiUrl: process.env.COOP_UI_URL ?? 'http://localhost:3000',
    coopApiKey: required('COOP_API_KEY'),
    coopAdminEmail: process.env.COOP_ADMIN_EMAIL,
    coopAdminPassword: process.env.COOP_ADMIN_PASSWORD,
    hmaUrl: process.env.HMA_URL ?? 'http://localhost:9876',
    appUrl: process.env.APP_URL ?? 'http://localhost:4200',
    // Base URL for media links handed to Coop. HMA runs in Docker and fetches them too, so
    // `localhost` does not work here; use an address reachable from containers *and* from the
    // moderator's browser (the Docker bridge gateway on a dev box).
    mediaBaseUrl: process.env.MEDIA_BASE_URL ?? process.env.APP_URL ?? 'http://localhost:4200',
    port: Number(process.env.PORT ?? 4200),
    // Signs media URLs handed to Coop/HMA (see src/media.js). Not a Coop secret.
    mediaSecret: process.env.MEDIA_URL_SECRET ?? 'dev-only-media-secret',
    sessionSecret: process.env.SESSION_SECRET ?? 'dev-only-session-secret',
    dataDir: process.env.DATA_DIR ?? path.join(ROOT, 'data'),
  };
}

/** IDs produced by `pnpm setup:coop`. [glue] The app has to know Coop's opaque IDs. */
export function loadCoopConfig() {
  if (!fs.existsSync(COOP_CONFIG_PATH)) {
    throw new Error('coop-config.json missing: run `pnpm setup:coop` first');
  }
  return JSON.parse(fs.readFileSync(COOP_CONFIG_PATH, 'utf8'));
}
