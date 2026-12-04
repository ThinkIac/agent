<script>
  import { onMount } from 'svelte'

  const destination = '/view/shell/Index'
  let theme = 'dark'

  onMount(() => {
    theme = localStorage.getItem('think:theme') === 'light' ? 'light' : 'dark'
    const query = window.location.search
    const hash = window.location.hash
    window.location.replace(`${destination}${query}${hash}`)
  })
</script>

<svelte:head><title>ThinkIac</title></svelte:head>

<main data-theme={theme} aria-busy="true" aria-live="polite">
  <p>Redirecionando para o ThinkIac Shell…</p>
</main>

<style>
  [data-theme='dark'] { --tk-bg:#111111; --tk-text:#f5f5f5; --tk-font:'Ubuntu',system-ui,sans-serif; }
  [data-theme='light'] { --tk-bg:#ffffff; --tk-text:#1a1a1a; --tk-font:'Ubuntu',system-ui,sans-serif; }
  main { min-height:100dvh; display:grid; place-items:center; margin:0; background:var(--tk-bg); color:var(--tk-text); font:400 14px var(--tk-font); }
</style>
