<script setup lang="ts">
// POST /login is server/routes/login.post.ts.
useHead({ title: 'Log in' });
</script>

<template>
  <AuthForm mode="login" />
</template>
