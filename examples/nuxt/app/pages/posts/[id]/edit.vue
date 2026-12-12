<script setup lang="ts">
// Only the author of a published post, while active; the POST is server/routes/posts/[id]/edit.post.ts.
definePageMeta({ middleware: 'auth' });
const route = useRoute();
const session = useSessionState();
if (!session.value.me?.active) throw createError({ statusCode: 403, statusMessage: 'Your account is suspended.', fatal: true });
const { data } = await useFetch(`/api/posts/${encodeURIComponent(String(route.params.id))}`);
const post = data.value?.post;
if (!post || post.authorId !== session.value.user?.id || post.status !== 'published') throw createError({ statusCode: 404, statusMessage: 'Not found', fatal: true });
useHead({ title: 'Edit' });
</script>

<template>
  <div>
    <h1>Edit post</h1>
    <form method="post" :action="`/posts/${post.id}/edit`">
      <label>Title <input type="text" name="title" required :value="post.title" /></label>
      <label>Body <textarea name="body" required :value="post.body" /></label>
      <p><button>Save</button></p>
    </form>
  </div>
</template>
