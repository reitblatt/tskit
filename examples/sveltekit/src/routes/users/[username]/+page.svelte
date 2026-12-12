<script>
  import { reportButtonHtml } from '@tskit/ui';

  import FeedCard from '#lib/FeedCard.svelte';
  import { when } from '#lib/format.js';

  let { data } = $props();
  const profile = $derived(data.profile);
</script>

<svelte:head><title>@{profile.username} · tskit example</title></svelte:head>

<h1>@{profile.username}</h1>
{#if profile.suspended}<p class="banner" data-testid="profile-suspended">This account is suspended.</p>{/if}
<p>{profile.bio}</p>
<p class="muted small">Joined {when(profile.createdAt)}</p>
{#if data.user && data.user.id !== profile.id}
  <div>{@html reportButtonHtml(`user:${profile.id}`, { heading: `Report @${profile.username}` })}</div>
{/if}
<h3>Posts</h3>
{#each data.posts as post (post.id)}
  <FeedCard {post} />
{:else}
  <p class="muted">None.</p>
{/each}
