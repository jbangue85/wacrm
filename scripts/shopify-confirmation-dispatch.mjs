#!/usr/bin/env node
import { constants } from 'node:fs'
import { lstat, open, mkdir, rmdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const header = 'x-shopify-dispatch-checkpoint'
const valid = value => value === 'start' || /^[a-f0-9]{24}:(?:[a-f0-9]{2}){1,512}:[a-f0-9]{32}$/.test(value)
const secure = (stat, directory) => (directory ? stat.isDirectory() : stat.isFile()) && stat.uid === process.getuid() && (stat.mode & 0o077) === 0

export async function run(env = process.env, fetchImpl = fetch) {
  const origin = env.SHOPIFY_CONFIRMATION_DISPATCH_ORIGIN
  const secret = env.AUTOMATION_CRON_SECRET
  const statePath = env.SHOPIFY_CONFIRMATION_DISPATCH_STATE_DIR
  let url
  try { url = new URL(origin) } catch { throw Error('configuration') }
  if (!origin || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || !/^https:\/\/[^/?#]+\/?$/i.test(origin) || !secret?.trim() || /[^\x20-\x7e]/.test(secret) || !statePath || !isAbsolute(statePath)) throw Error('configuration')
  const dir = await realpath(statePath)
  if (!secure(await lstat(dir), true)) throw Error('state')
  for (let path = dirname(dir); ; path = dirname(path)) {
    const parent = await lstat(path)
    if (!parent.isDirectory() || (parent.uid !== 0 && parent.uid !== process.getuid()) ||
        ((parent.mode & 0o022) && !(parent.mode & 0o1000))) throw Error('state')
    if (dirname(path) === path) break
  }
  const lock = join(dir, 'lock')
  await mkdir(lock, { mode: 0o700 })
  try {
    const checkpoint = join(dir, 'checkpoint')
    let current = 'start'
    let file
    try {
      file = await open(checkpoint, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = await file.stat()
      if (!secure(stat, false) || stat.size > 1100) throw Error('state')
      current = await file.readFile('utf8')
      if (!valid(current)) throw Error('state')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    } finally { await file?.close() }
    const response = await fetchImpl(new URL('/api/shopify/confirmation/dispatch', url).href, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
      headers: { 'x-cron-secret': secret, [header]: current },
    })
    const next = response.headers.get(header)
    // A later list page can fail after earlier rows were visited. Never rewind on an error.
    const partialProgress = response.status === 503 && next !== 'start' && next !== current
    if ((response.status !== 200 && !partialProgress) || !next || !valid(next)) throw Error('response')
    const temporary = join(dir, `.checkpoint-${randomBytes(16).toString('hex')}`)
    let tempFile
    try {
      tempFile = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      await tempFile.writeFile(next); await tempFile.sync(); await tempFile.close(); tempFile = undefined
      await rename(temporary, checkpoint)
      const directory = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try { await directory.sync() } finally { await directory.close() }
    } finally {
      await tempFile?.close()
      try { await unlink(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    if (partialProgress) throw Error('response')
  } finally { await rmdir(lock) }
}

// Node may preserve the entrypoint symlink in import.meta.url.
if (process.argv[1] && await realpath(fileURLToPath(import.meta.url)) === await realpath(process.argv[1])) {
  const args = process.argv.slice(2)
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    console.log('Usage: node scripts/shopify-confirmation-dispatch.mjs --run')
  } else if (args.length !== 1 || args[0] !== '--run') {
    console.error('Invalid arguments.'); process.exitCode = 1
  } else {
    try { await run(); console.log('Dispatch complete.') } catch { console.error('Dispatch failed.'); process.exitCode = 1 }
  }
}
