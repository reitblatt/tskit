<script>
  import { elementHtml } from '@tskit/ui';
</script>

<svelte:head><title>Account · tskit example</title></svelte:head>

<h1>Account</h1>
<h3>Moderation decisions about you</h3>
{@html elementHtml('ts-appeal-form', { 'empty-text': 'None. Keep it up!' })}
