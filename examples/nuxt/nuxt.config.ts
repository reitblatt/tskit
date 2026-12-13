export default defineNuxtConfig({
  compatibilityDate: '2026-11-01',
  devtools: { enabled: false },
  telemetry: false,
  css: ['~/assets/main.css'],
  vue: {
    // <ts-*> are @tskit/ui's Web Components.
    compilerOptions: { isCustomElement: (tag) => tag.startsWith('ts-') },
  },
  nitro: { preset: 'node-server' },
});
