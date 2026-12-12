<script>
  import { elementHtml, uploadStatusHtml } from '@tskit/ui';

  let { data } = $props();
</script>

<svelte:head><title>My posts · tskit example</title></svelte:head>

<h1>My posts</h1>
{#each data.posts as p (p.id)}
  <div class="card" data-testid="my-post" data-id={p.id} data-status={p.status}>
    <a href="/posts/{p.id}">{p.title}</a>
    {#if p.hasImage}<img src="/posts/{p.id}/image" alt="" data-testid="post-image" />{/if}
    {@html uploadStatusHtml({ ref: `post:${p.id}`, state: p.status, owner: true })}
    {#if p.decision}{@html elementHtml('ts-appeal-form', { enforcement: p.decision })}{/if}
    <form method="post" action="/posts/{p.id}/delete"><button data-testid="delete">Delete</button></form>
  </div>
{:else}
  <p class="muted">You have not posted anything yet.</p>
{/each}
