<script setup lang="ts">
const route = useRoute();
const session = useSessionState();
const { data, error } = await useFetch(`/api/posts/${encodeURIComponent(String(route.params.id))}`);
// Held and blocked posts are their author's only: anyone else gets a 404 page.
if (error.value?.statusCode === 404) setResponseStatus(useRequestEvent()!, 404);
else if (error.value) throw createError({ statusCode: error.value.statusCode ?? 500, fatal: true });

const user = computed(() => session.value.user);
const active = computed(() => Boolean(session.value.me?.active));
const own = computed(() => data.value?.post.authorId === user.value?.id);
// The API leaves out the title of a deleted post, and of a removed one for anyone but its author.
useHead({ title: () => (data.value ? (data.value.post.title ?? (data.value.post.status === 'deleted' ? 'Post deleted' : 'Post removed')) : 'Not found') });
</script>

<template>
  <p v-if="!data" data-testid="not-available">This post is not available.</p>
  <div v-else>
    <div v-if="data.post.status === 'deleted'" class="card removed" data-testid="post-deleted">[deleted by author]</div>
    <div v-else-if="data.post.status === 'removed' && !own" class="card removed" data-testid="post-removed">
      <ModerationNotice :target="`post:${data.post.id}`" :owner="false" />
    </div>
    <article v-else class="card" :class="{ removed: data.post.status === 'removed' }" data-testid="post" :data-id="data.post.id" :data-status="data.post.status">
      <div v-if="data.post.status === 'removed'" data-testid="post-removed-own">
        <ModerationNotice :target="`post:${data.post.id}`" :owner="true" />
      </div>
      <UploadStatus v-if="own && (data.post.status === 'held' || data.post.status === 'blocked')" :target="`post:${data.post.id}`" :state="data.post.status" />
      <h1 style="margin: 0">{{ data.post.title }}</h1>
      <div class="muted small">
        by <NuxtLink :to="`/users/${data.post.username}`">@{{ data.post.username }}</NuxtLink> · <When :iso="data.post.createdAt" /><template v-if="data.post.edited"> · edited</template>
      </div>
      <img v-if="data.post.hasImage" :src="`/posts/${data.post.id}/image`" alt="" data-testid="post-image" />
      <p data-testid="post-body">{{ data.post.body }}</p>
      <div v-if="user" class="actions">
        <template v-if="own">
          <NuxtLink v-if="data.post.status === 'published'" :to="`/posts/${data.post.id}/edit`">Edit</NuxtLink>
          <form class="inline" method="post" :action="`/posts/${data.post.id}/delete`"><button class="link">Delete</button></form>
        </template>
        <ReportButton v-else-if="data.post.status === 'published'" :target="`post:${data.post.id}`" />
      </div>
    </article>

    <h3>Comments</h3>
    <template v-for="c in data.comments" :key="c.id">
      <div v-if="c.status === 'deleted'" :id="c.id" class="card removed" data-testid="comment-deleted">[deleted]</div>
      <div v-else-if="c.status === 'removed' && c.authorId !== user?.id" :id="c.id" class="card removed" data-testid="comment-removed">
        <ModerationNotice :target="`comment:${c.id}`" :owner="false" />
      </div>
      <div v-else :id="c.id" class="card" :class="{ removed: c.status === 'removed' }" data-testid="comment" :data-id="c.id">
        <ModerationNotice v-if="c.status === 'removed'" :target="`comment:${c.id}`" :owner="true" />
        <div class="muted small">
          <NuxtLink :to="`/users/${c.username}`">@{{ c.username }}</NuxtLink> · <When :iso="c.createdAt" />
        </div>
        <div data-testid="comment-body">{{ c.body }}</div>
        <div v-if="user" class="actions">
          <form v-if="c.authorId === user.id" class="inline" method="post" :action="`/comments/${c.id}/delete`"><button class="link">Delete</button></form>
          <ReportButton v-else :target="`comment:${c.id}`" />
        </div>
      </div>
    </template>
    <form v-if="user && active && data.post.status === 'published'" method="post" :action="`/posts/${data.post.id}/comments`">
      <label>Add a comment <textarea name="body" required maxlength="2000" /></label>
      <p><button data-testid="submit-comment">Comment</button></p>
    </form>
  </div>
</template>
