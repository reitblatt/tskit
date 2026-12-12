import { uiDir } from '@tskit/ui';

export default defineNuxtConfig({
  compatibilityDate: '2026-11-01',
  devtools: { enabled: false },
  telemetry: false,
  css: ['~/assets/main.css'],
  vue: {
    // <ts-*> are @tskit/ui's Web Components.
    compilerOptions: { isCustomElement: (tag) => tag.startsWith('ts-') },
  },
  nitro: {
    preset: 'node-server',
    // GET /tskit/ui/*: the Web Components bundle, copied into the build's public assets.
    publicAssets: [{ baseURL: '/tskit/ui', dir: uiDir, maxAge: 0 }],
  },
});
