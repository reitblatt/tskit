<script setup lang="ts">
// Errors from pages and from server routes (a refused form post: 400, 401, 403, 404, 409) render here,
// with the error's status.
import type { NuxtError } from '#app';

const props = defineProps<{ error: NuxtError<{ retry?: string }> }>();
const message = computed(() => (props.error.statusCode === 404 ? 'Not found.' : props.error.statusMessage || 'Something went wrong.'));
const retry = computed(() => props.error.data?.retry);
useHead({ title: () => String(props.error.statusCode) });
</script>

<template>
  <NuxtLayout>
    <p class="banner" data-testid="form-error">{{ message }}</p>
    <p v-if="retry"><a :href="retry">Try again</a></p>
  </NuxtLayout>
</template>
