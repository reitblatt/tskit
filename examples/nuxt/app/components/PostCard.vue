<script setup lang="ts">
defineProps<{ post: { id: string; username: string; title: string; body: string; hasImage: boolean; createdAt: string; edited: boolean } }>();
</script>

<template>
  <article class="card" data-testid="feed-post" :data-id="post.id">
    <h2 style="margin: 0"><NuxtLink :to="`/posts/${post.id}`">{{ post.title }}</NuxtLink></h2>
    <div class="muted small">
      by <NuxtLink :to="`/users/${post.username}`">@{{ post.username }}</NuxtLink> · <When :iso="post.createdAt" /><template v-if="post.edited"> · edited</template>
    </div>
    <img v-if="post.hasImage" :src="`/posts/${post.id}/image`" alt="" data-testid="post-image" />
    <p>{{ post.body.length > 200 ? `${post.body.slice(0, 200)}…` : post.body }}</p>
  </article>
</template>
