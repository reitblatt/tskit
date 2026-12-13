import type { NextConfig } from 'next';

const config: NextConfig = {
  poweredByHeader: false,
  // Loaded by Node, not bundled, when installed from npm (workspace packages are bundled regardless).
  serverExternalPackages: ['@tskit/core', '@tskit/media', '@tskit-examples/shared'],
  // forbidden(): 403 for suspended users posting, commenting or editing.
  experimental: { authInterrupts: true },
};

export default config;
