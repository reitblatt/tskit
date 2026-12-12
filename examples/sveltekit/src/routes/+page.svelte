<script>
  import FeedCard from '#lib/FeedCard.svelte';

  let { data } = $props();
</script>

<svelte:head><title>Home · tskit example</title></svelte:head>

{#if data.user}
  {#if data.active}
    <form class="card" method="post" action="/posts" enctype="multipart/form-data" data-testid="new-post-form">
      <label>Title <input type="text" name="title" required maxlength="140" /></label>
      <label>Body <textarea name="body" required maxlength="5000"></textarea></label>
      <label>Image (optional) <input type="file" name="image" accept="image/png,image/jpeg,image/gif,image/webp" /></label>
      <p><button data-testid="submit-post">Post</button></p>
    </form>
  {:else}
    <p class="banner" data-testid="posting-suspended">Your account is suspended: you cannot post.</p>
  {/if}
{/if}
{#each data.posts as post (post.id)}
  <FeedCard {post} />
{:else}
  <p class="muted">No posts yet.</p>
{/each}
