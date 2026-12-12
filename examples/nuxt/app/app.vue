<script setup lang="ts">
// @tskit/ui's Web Components (uiScript()): reports, notifications and appeals talk to /tskit/api.
useHead({
  titleTemplate: (title) => (title ? `${title} · tskit example` : 'tskit example'),
  htmlAttrs: { lang: 'en' },
  meta: [{ name: 'tskit-base', content: '/tskit' }],
  script: [{ type: 'module', src: '/tskit/ui/elements.js' }],
});
</script>

<template>
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
</template>
