<script>
  let { mode, error } = $props();
  const signup = $derived(mode === 'signup');
</script>

<svelte:head><title>{signup ? 'Sign up' : 'Log in'} · tskit example</title></svelte:head>

<h1>{signup ? 'Sign up' : 'Log in'}</h1>
{#if error}<p class="banner" data-testid="form-error">{error}</p>{/if}
<form method="post" action="/{mode}" data-testid="{mode}-form">
  <label>Username <input type="text" name="username" required pattern={'[A-Za-z0-9_\\-]{3,32}'} /></label>
  <label>Password <input type="password" name="password" required minlength="6" /></label>
  {#if signup}<label>Bio <input type="text" name="bio" maxlength="200" /></label>{/if}
  <p><button>{signup ? 'Sign up' : 'Log in'}</button></p>
</form>
