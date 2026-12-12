<script setup lang="ts">
const route = useRoute();
const session = useSessionState();
const { data, error } = await useFetch(`/api/users/${encodeURIComponent(String(route.params.username))}`);
if (error.value) throw createError({ statusCode: error.value.statusCode ?? 500, statusMessage: 'No such user', fatal: true });
useHead({ title: () => `@${data.value?.user.username}` });
</script>

<template>
  <div v-if="data">
    <h1>@{{ data.user.username }}</h1>
    <p v-if="data.user.suspended" class="banner" data-testid="profile-suspended">This account is suspended.</p>
    <p>{{ data.user.bio }}</p>
    <p class="muted small">Joined <When :iso="data.user.joinedAt" /></p>
    <div v-if="session.user && session.user.id !== data.user.id">
      <ReportButton :target="`user:${data.user.id}`" :heading="`Report @${data.user.username}`" />
    </div>
    <h3>Posts</h3>
    <PostCard v-for="p in data.posts" :key="p.id" :post="p" />
    <p v-if="!data.posts.length" class="muted">None.</p>
  </div>
</template>
