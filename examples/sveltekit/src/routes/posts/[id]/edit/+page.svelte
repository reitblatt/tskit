<script>
  let { data } = $props();
</script>

<svelte:head><title>Edit · tskit example</title></svelte:head>

<h1>Edit post</h1>
<form method="post">
  <label>Title <input type="text" name="title" required value={data.post.title} /></label>
  <label>Body <textarea name="body" required value={data.post.body}></textarea></label>
  <p><button>Save</button></p>
</form>
