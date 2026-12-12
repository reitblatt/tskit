<script setup lang="ts">
// UTC on both sides, so server and client render the same text.
const props = defineProps<{ iso: string }>();
const text = computed(() => new Date(props.iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC');
</script>

<template>
  <time :datetime="iso">{{ text }}</time>
</template>
