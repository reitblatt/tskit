<script setup lang="ts">
definePageMeta({ middleware: 'auth' });
useHead({ title: 'Notifications' });
</script>

<template>
  <div>
    <h1>Notifications</h1>
    <ts-notifications mark-read empty-text="No notifications." />
  </div>
</template>
