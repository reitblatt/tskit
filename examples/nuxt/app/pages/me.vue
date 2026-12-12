<script setup lang="ts">
definePageMeta({ middleware: 'auth' });
useHead({ title: 'My posts' });
const { data: posts } = await useFetch('/api/me/posts');
</script>

<template>
  <div>
    <h1>My posts</h1>
    <p v-if="!posts?.length" class="muted">You have not posted anything yet.</p>
    <div v-for="p in posts" :key="p.id" class="card" data-testid="my-post" :data-id="p.id" :data-status="p.status">
      <NuxtLink :to="`/posts/${p.id}`">{{ p.title }}</NuxtLink>
      <img v-if="p.hasImage" :src="`/posts/${p.id}/image`" alt="" data-testid="post-image" />
      <UploadStatus :target="`post:${p.id}`" :state="p.status" />
      <ts-appeal-form v-if="p.decision" :enforcement="p.decision" />
      <form method="post" :action="`/posts/${p.id}/delete`"><button data-testid="delete">Delete</button></form>
    </div>
  </div>
</template>
