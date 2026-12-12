<script setup lang="ts">
// Suspended users reach this page too: it is where they appeal.
definePageMeta({ middleware: 'auth' });
useHead({ title: 'Account' });
</script>

<template>
  <div>
    <h1>Account</h1>
    <h3>Moderation decisions about you</h3>
    <ts-appeal-form empty-text="None. Keep it up!" />
  </div>
</template>
