<script setup lang="ts">
const session = useSessionState();
const { data: posts } = await useFetch('/api/feed');
useHead({ title: 'Home' });
</script>

<template>
  <div>
    <template v-if="session.user">
      <form v-if="session.me?.active" class="card" method="post" action="/posts" enctype="multipart/form-data" data-testid="new-post-form">
        <label>Title <input type="text" name="title" required maxlength="140" /></label>
        <label>Body <textarea name="body" required maxlength="5000" /></label>
        <label>Image (optional) <input type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp" /></label>
        <p><button data-testid="submit-post">Post</button></p>
      </form>
      <p v-else class="banner" data-testid="posting-suspended">Your account is suspended: you cannot post.</p>
    </template>
    <PostCard v-for="p in posts" :key="p.id" :post="p" />
    <p v-if="!posts?.length" class="muted">No posts yet.</p>
  </div>
</template>
