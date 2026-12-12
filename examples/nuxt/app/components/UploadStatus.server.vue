<script setup lang="ts">
import { uploadStatusHtml } from '@tskit/ui';

/** The author's view of their post's status (held, blocked, removed, published). */
defineProps<{ target: string; state: string }>();
</script>

<template>
  <div v-html="uploadStatusHtml({ ref: target, state, owner: true })" />
</template>
