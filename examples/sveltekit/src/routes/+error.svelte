<script>
  import { page } from '$app/state';
</script>

<svelte:head><title>{page.status === 404 ? 'Not found' : 'Error'} · tskit example</title></svelte:head>

{#if page.error?.notAvailable}
  <p data-testid="not-available">This post is not available.</p>
{:else}
  <p>{page.error?.message}</p>
{/if}
