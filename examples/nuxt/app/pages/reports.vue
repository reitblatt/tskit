<script setup lang="ts">
definePageMeta({ middleware: 'auth' });
useHead({ title: 'My reports' });
</script>

<template>
  <div>
    <h1>My reports</h1>
    <ts-my-reports />
  </div>
</template>
