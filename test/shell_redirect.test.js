import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('entrada legada de Agent redireciona ao Shell preservando query e fragmento', () => {
  const source = readFileSync(new URL('../views/Index.svelte', import.meta.url), 'utf8')
  const home = readFileSync(new URL('../views/Home.svelte', import.meta.url), 'utf8')
  assert.match(home, /<Index \/>/)
  assert.match(source, /window\.location\.search/)
  assert.match(source, /window\.location\.replace\(`\$\{destination\}\$\{query\}\$\{hash\}`\)/)
  assert.match(source, /\/view\/shell\/Index/)
})
