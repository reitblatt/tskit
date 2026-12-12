<script>
  import { when } from '#lib/format.js';

  let { post } = $props();
</script>

<article class="card" data-testid="feed-post" data-id={post.id}>
  <h2 style="margin:0"><a href="/posts/{post.id}">{post.title}</a></h2>
  <div class="muted small">
    by <a href="/users/{post.username}">@{post.username}</a> · {when(post.createdAt)}{#if post.editedAt}&nbsp;· edited{/if}
  </div>
  {#if post.hasImage}<img src="/posts/{post.id}/image" alt="" data-testid="post-image" />{/if}
  <p>{post.body.slice(0, 200)}{post.body.length > 200 ? '…' : ''}</p>
</article>
