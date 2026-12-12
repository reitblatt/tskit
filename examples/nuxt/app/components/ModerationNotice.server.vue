<script setup lang="ts">
import { moderationNoticeHtml } from '@tskit/ui';

/** `target`: `post:<id>` or `comment:<id>`; `owner`: the viewer wrote it. */
defineProps<{ target: string; owner: boolean }>();
</script>

<template>
  <div v-html="moderationNoticeHtml({ ref: target, state: 'removed', owner }, { appealHref: '/account' })" />
</template>
