import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, chmod, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { run } from './shopify-confirmation-dispatch.mjs'

const token = `${'a'.repeat(24)}:aa:${'b'.repeat(32)}`
const env = dir => ({ SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'https://example.test', AUTOMATION_CRON_SECRET: 'secret', SHOPIFY_CONFIRMATION_DISPATCH_STATE_DIR: dir })
async function fixture(t) { const dir = await mkdtemp(join(tmpdir(), 'shopify-adapter-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('sends start then persists and reuses opaque checkpoint', async t => {
  const dir = await fixture(t); const calls = []
  const fetch = async (url, options) => { calls.push([url, options]); return new Response(null, { status: 200, headers: { 'x-shopify-dispatch-checkpoint': token } }) }
  await run(env(dir), fetch); await run(env(dir), fetch)
  assert.equal(calls[0][0], 'https://example.test/api/shopify/confirmation/dispatch')
  assert.equal(calls[0][1].method, 'POST'); assert.equal(calls[0][1].body, undefined)
  assert.equal(calls[0][1].redirect, 'error'); assert.equal(calls[0][1].headers['x-cron-secret'], 'secret')
  assert.equal(calls[0][1].headers['x-shopify-dispatch-checkpoint'], 'start')
  assert.equal(calls[1][1].headers['x-shopify-dispatch-checkpoint'], token)
  assert.equal(await readFile(join(dir, 'checkpoint'), 'utf8'), token)
})

test('errors and invalid response retain previous checkpoint', async t => {
  const dir = await fixture(t); await writeFile(join(dir, 'checkpoint'), token, { mode: 0o600 })
  for (const fetch of [async () => new Response(null, { status: 503 }), async () => new Response(null, { status: 200 }), async () => new Response(null, { headers: { 'x-shopify-dispatch-checkpoint': 'bad' } }), async () => { throw Error('secret') }]) {
    await assert.rejects(run(env(dir), fetch)); assert.equal(await readFile(join(dir, 'checkpoint'), 'utf8'), token)
  }
})

test('rejects corrupt or insecure state and concurrent lock before network', async t => {
  const dir = await fixture(t); let calls = 0; const fetch = async () => { calls++; return new Response() }
  await writeFile(join(dir, 'checkpoint'), 'bad', { mode: 0o600 }); await assert.rejects(run(env(dir), fetch))
  await writeFile(join(dir, 'checkpoint'), token); await chmod(join(dir, 'checkpoint'), 0o644); await assert.rejects(run(env(dir), fetch))
  await chmod(join(dir, 'checkpoint'), 0o600); await mkdir(join(dir, 'lock')); await assert.rejects(run(env(dir), fetch))
  assert.equal(calls, 0)
})

test('rejects invalid configuration before network', async t => {
  const dir = await fixture(t); let calls = 0
  for (const patch of [{ SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'http://example.test' }, { SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'https://u:p@example.test' }, { SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'https://example.test/path' }, { SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'https://example.test?x=1' }, { SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'https://example.test#x' }, { AUTOMATION_CRON_SECRET: '' }, { SHOPIFY_CONFIRMATION_DISPATCH_STATE_DIR: 'relative' }]) {
    await assert.rejects(run({ ...env(dir), ...patch }, async () => { calls++ }))
  }
  await chmod(dir, 0o755)
  await assert.rejects(run(env(dir), async () => { calls++ }))
  assert.equal(calls, 0)
})

test('CLI defaults to help and rejects unknown arguments without secrets', () => {
  for (const args of [[], ['--help'], ['--run', '--unknown']]) {
    const result = spawnSync(process.execPath, ['scripts/shopify-confirmation-dispatch.mjs', ...args], { encoding: 'utf8', env: {} })
    assert.equal(result.status, args.includes('--unknown') ? 1 : 0)
    assert.doesNotMatch(result.stdout + result.stderr, /secret/i)
  }
})
