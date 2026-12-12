<script>
  import { elementHtml } from '@tskit/ui';
</script>

<svelte:head><title>Notifications · tskit example</title></svelte:head>

<h1>Notifications</h1>
{@html elementHtml('ts-notifications', { 'mark-read': true, 'empty-text': 'No notifications.' })}
