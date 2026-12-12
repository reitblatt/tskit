<script setup lang="ts">
const props = defineProps<{ mode: 'signup' | 'login' }>();
const signup = computed(() => props.mode === 'signup');
</script>

<template>
  <div>
    <h1>{{ signup ? 'Sign up' : 'Log in' }}</h1>
    <form method="post" :action="`/${mode}`" :data-testid="`${mode}-form`">
      <label>Username <input type="text" name="username" required pattern="[A-Za-z0-9_\-]{3,32}" /></label>
      <label>Password <input type="password" name="password" required minlength="6" /></label>
      <label v-if="signup">Bio <input type="text" name="bio" maxlength="200" /></label>
      <p>
        <button>{{ signup ? 'Sign up' : 'Log in' }}</button>
      </p>
    </form>
  </div>
</template>
