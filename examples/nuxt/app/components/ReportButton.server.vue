<script setup lang="ts">
import { reportButtonHtml } from '@tskit/ui';

/** `target`: `post:<id>`, `comment:<id>` or `user:<id>`. */
defineProps<{ target: string; heading?: string }>();
</script>

<template>
  <span v-html="reportButtonHtml(target, heading ? { heading } : {})" />
</template>
