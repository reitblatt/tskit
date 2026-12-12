import type { NextConfig } from 'next';

const config: NextConfig = {
  poweredByHeader: false,
  // Loaded by Node, not bundled: @tskit/ui serves files next to its own module (uiDir).
  serverExternalPackages: ['@tskit/core', '@tskit/media', '@tskit/ui', '@tskit-examples/shared'],
  // forbidden(): 403 for suspended users posting, commenting or editing.
  experimental: { authInterrupts: true },
};

export default config;
