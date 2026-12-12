<script>
  import { moderationNoticeHtml, reportButtonHtml, uploadStatusHtml } from '@tskit/ui';

  import { when } from '#lib/format.js';

  let { data } = $props();
  const post = $derived(data.post);
  const user = $derived(data.user);
  const own = $derived(Boolean(user) && post.authorId === user.id);
  const removedNotice = (ref, owner) => moderationNoticeHtml({ ref, state: 'removed', owner }, { appealHref: '/account' });
</script>

<svelte:head><title>{post.title ?? `Post ${post.status}`} · tskit example</title></svelte:head>

{#if post.status === 'deleted'}
  <div class="card removed" data-testid="post-deleted">[deleted by author]</div>
{:else if post.status === 'removed' && !own}
  <div class="card removed" data-testid="post-removed">{@html removedNotice(`post:${post.id}`, false)}</div>
{:else}
  <article class="card" class:removed={post.status === 'removed'} data-testid="post" data-id={post.id} data-status={post.status}>
    {#if post.status === 'removed'}
      <div data-testid="post-removed-own">{@html removedNotice(`post:${post.id}`, true)}</div>
    {:else if own && post.status !== 'published'}
      {@html uploadStatusHtml({ ref: `post:${post.id}`, state: post.status, owner: true })}
    {/if}
    <h1 style="margin:0">{post.title}</h1>
    <div class="muted small">
      by <a href="/users/{post.username}">@{post.username}</a> · {when(post.createdAt)}{#if post.editedAt}&nbsp;· edited{/if}
    </div>
    {#if post.hasImage}<img src="/posts/{post.id}/image" alt="" data-testid="post-image" />{/if}
    <p data-testid="post-body">{post.body}</p>
    {#if user}
      <div class="actions">
        {#if own}
          {#if post.status === 'published'}<a href="/posts/{post.id}/edit">Edit</a>{/if}
          <form class="inline" method="post" action="/posts/{post.id}/delete"><button class="link">Delete</button></form>
        {:else if post.status === 'published'}
          {@html reportButtonHtml(`post:${post.id}`)}
        {/if}
      </div>
    {/if}
  </article>
{/if}

<h3>Comments</h3>
{#each data.comments as c (c.id)}
  {@const mine = Boolean(user) && c.authorId === user.id}
  {#if c.status === 'deleted'}
    <div class="card removed" id={c.id} data-testid="comment-deleted">[deleted]</div>
  {:else if c.status === 'removed' && !mine}
    <div class="card removed" id={c.id} data-testid="comment-removed">{@html removedNotice(`comment:${c.id}`, false)}</div>
  {:else}
    <div class="card" class:removed={c.status === 'removed'} id={c.id} data-testid="comment" data-id={c.id}>
      {#if c.status === 'removed'}{@html removedNotice(`comment:${c.id}`, true)}{/if}
      <div class="muted small"><a href="/users/{c.username}">@{c.username}</a> · {when(c.createdAt)}</div>
      <div data-testid="comment-body">{c.body}</div>
      {#if user}
        <div class="actions">
          {#if mine}
            <form class="inline" method="post" action="/comments/{c.id}/delete"><button class="link">Delete</button></form>
          {:else}
            {@html reportButtonHtml(`comment:${c.id}`)}
          {/if}
        </div>
      {/if}
    </div>
  {/if}
{/each}
{#if user && data.active && post.status === 'published'}
  <form method="post" action="/posts/{post.id}/comments">
    <label>Add a comment <textarea name="body" required maxlength="2000"></textarea></label>
    <p><button data-testid="submit-comment">Comment</button></p>
  </form>
{/if}
