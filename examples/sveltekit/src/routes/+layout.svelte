<script>
  import '../app.css';

  import { suspendedBannerHtml, uiScript } from '@tskit/ui';

  let { data, children } = $props();
</script>

<svelte:head>
  {@html uiScript()}
</svelte:head>

<header>
  <a class="brand" href="/">tskit example</a>
  {#if data.user}
    <a href="/notifications" data-testid="nav-notifications"
      >Notifications{#if data.me.unread}&nbsp;<span class="badge" data-testid="unread-count">{data.me.unread}</span>{/if}</a
    >
    <a href="/me">My posts</a>
    <a href="/reports">My reports</a>
    <a href="/account">Account</a>
    <span>
      <a href="/users/{data.user.username}" data-testid="whoami">@{data.user.username}</a>
      {#if !data.me.active}<b data-testid="suspended-badge">(suspended)</b>{/if}
    </span>
    <form class="inline" method="post" action="/logout"><button class="link">Log out</button></form>
  {:else}
    <a href="/login">Log in</a> <a href="/signup">Sign up</a>
  {/if}
</header>
{#if data.user}{@html suspendedBannerHtml(data.me, { appealHref: '/account' })}{/if}
{#if data.flash}<p class="flash" data-testid="flash">{data.flash}</p>{/if}
{@render children()}
