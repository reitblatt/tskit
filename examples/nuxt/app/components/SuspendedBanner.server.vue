<script setup lang="ts">
// Server components (*.server.vue) render @tskit/ui's HTML helpers on the server only: its entry
// reads its own path with node:url, which doesn't load in the browser. The elements upgrade the
// markup in place.
import { type MeView, suspendedBannerHtml } from '@tskit/ui';

defineProps<{ me: MeView | null }>();
</script>

<template>
  <div v-html="suspendedBannerHtml(me, { appealHref: '/account' })" />
</template>
