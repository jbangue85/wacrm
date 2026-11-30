import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, chmod, mkdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { run } from './shopify-confirmation-dispatch.mjs'

const token = `${'a'.repeat(24)}:aa:${'b'.repeat(32)}`
const env = dir => ({ SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN: 'https://example.test', AUTOMATION_CRON_SECRET: 'secret', SHOPIFY_CONFIRMATION_DISPATCH_STATE_DIR: dir })
async function fixture(t) { const dir = await mkdtemp(join(tmpdir(), 'shopify-adapter-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('opens existing checkpoint with nonblocking and no-follow flags', async () => {
  const source = await readFile(new URL('./shopify-confirmation-dispatch.mjs', import.meta.url), 'utf8')
  assert.match(source, /open\(checkpoint,\s*constants\.O_RDONLY\s*\|\s*constants\.O_NOFOLLOW\s*\|\s*constants\.O_NONBLOCK\)/)
})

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

test('persists partial scan progress on HTTP 503 and still reports failure', async t => {
  const dir = await fixture(t)
  const seen = []
  const fetch = async (_url, { headers }) => {
    seen.push(headers['x-shopify-dispatch-checkpoint'])
    return seen.length === 1
      ? new Response(null, { status: 503, headers: { 'x-shopify-dispatch-checkpoint': token } })
      : new Response(null, { status: 200, headers: { 'x-shopify-dispatch-checkpoint': 'start' } })
  }
  await assert.rejects(run(env(dir), fetch), { message: 'response' })
  assert.equal(await readFile(join(dir, 'checkpoint'), 'utf8'), token)
  await run(env(dir), fetch)
  assert.deepEqual(seen, ['start', token])
  assert.equal(await readFile(join(dir, 'checkpoint'), 'utf8'), 'start')
})

test('errors and invalid response retain previous checkpoint', async t => {
  const dir = await fixture(t); await writeFile(join(dir, 'checkpoint'), token, { mode: 0o600 })
  for (const fetch of [async () => new Response(null, { status: 503 }), async () => new Response(null, { status: 503, headers: { 'x-shopify-dispatch-checkpoint': 'start' } }), async () => new Response(null, { status: 503, headers: { 'x-shopify-dispatch-checkpoint': 'bad' } }), async () => new Response(null, { status: 500, headers: { 'x-shopify-dispatch-checkpoint': `${'c'.repeat(24)}:aa:${'d'.repeat(32)}` } }), async () => new Response(null, { status: 200 }), async () => new Response(null, { headers: { 'x-shopify-dispatch-checkpoint': 'bad' } }), async () => { throw Error('secret') }]) {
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

test('uses the validated canonical directory after a symlink and parent segment', async t => {
  const root = await fixture(t); const canonical = join(root, 'actual', 'state')
  await mkdir(join(root, 'actual', 'nested'), { recursive: true, mode: 0o700 })
  await mkdir(canonical, { mode: 0o700 }); await mkdir(join(root, 'state'), { mode: 0o700 })
  await symlink(join(root, 'actual', 'nested'), join(root, 'alias'))
  await run(env(`${root}/alias/../state`), async () => new Response(null, { headers: { 'x-shopify-dispatch-checkpoint': token } }))
  assert.equal(await readFile(join(canonical, 'checkpoint'), 'utf8'), token)
  await assert.rejects(readFile(join(root, 'state', 'checkpoint')), { code: 'ENOENT' })
})

test('rejects a private state directory beneath a writable non-sticky ancestor', async t => {
  const parent = await fixture(t); await chmod(parent, 0o777)
  const dir = join(parent, 'state'); await mkdir(dir, { mode: 0o700 })
  let calls = 0
  await assert.rejects(run(env(dir), async () => { calls++; return new Response(null, { headers: { 'x-shopify-dispatch-checkpoint': token } }) }))
  assert.equal(calls, 0)
  await assert.rejects(readFile(join(dir, 'checkpoint')), { code: 'ENOENT' })
})

test('CLI runs via a symlink rather than returning silent success', async t => {
  const path = join(await fixture(t), 'runner.mjs')
  await symlink(new URL('./shopify-confirmation-dispatch.mjs', import.meta.url), path)
  for (const flags of [[], ['--preserve-symlinks-main']]) {
    const result = spawnSync(process.execPath, [...flags, path, '--run'], { encoding: 'utf8', env: {} })
    assert.equal(result.status, 1, flags.join(' '))
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'Dispatch failed.\n')
  }
})

test('CLI defaults to help and rejects unknown arguments without secrets', () => {
  for (const args of [[], ['--help'], ['--run', '--unknown']]) {
    const result = spawnSync(process.execPath, ['scripts/shopify-confirmation-dispatch.mjs', ...args], { encoding: 'utf8', env: {} })
    assert.equal(result.status, args.includes('--unknown') ? 1 : 0)
    assert.doesNotMatch(result.stdout + result.stderr, /secret/i)
  }
})
