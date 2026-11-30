import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { POST } from './route'

const { admin, dispatch } = vi.hoisted(() => ({ admin: vi.fn(), dispatch: vi.fn() }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: admin }))
vi.mock('@/lib/shopify/initial-confirmation-dispatcher', () => ({ dispatchInitialConfirmations: dispatch }))

const call = (secret?: string) => POST(new Request('https://example.test/api/shopify/confirmation/dispatch', {
  method: 'POST', headers: secret === undefined ? {} : { 'x-cron-secret': secret },
  body: '{"account_id":"untrusted","limit":1000}',
}))

beforeEach(() => {
  vi.stubEnv('AUTOMATION_CRON_SECRET', 'mock-cron-secret')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example.test')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'mock-service-key')
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', '')
})
afterEach(() => vi.unstubAllEnvs())

it.each([undefined, 'short', 'mock-cron-secreT'])('rejects an invalid cron header %s without dispatch', async secret => {
  const result = await call(secret)
  expect(result.status).toBe(401)
  expect(await result.json()).toEqual({ error: 'Unauthorized' })
  expect(admin).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
})

it.each([
  ['AUTOMATION_CRON_SECRET', '', 'cron not configured'],
  ['NEXT_PUBLIC_SUPABASE_URL', '', 'dispatch not configured'],
  ['SUPABASE_SERVICE_ROLE_KEY', '', 'dispatch not configured'],
  ['ENCRYPTION_KEY', 'bad-key', 'dispatch not configured'],
  ['WHATSAPP_TEMPLATES_DRY_RUN', 'true', 'dispatch disabled by dry run'],
  ['WHATSAPP_TEMPLATES_DRY_RUN', '1', 'dispatch disabled by dry run'],
])('fails closed when %s=%s', async (key, value, error) => {
  vi.stubEnv(key, value)
  const result = await call('mock-cron-secret')
  expect(result.status).toBe(503)
  expect(result.headers.get('cache-control')).toBe('no-store')
  expect(await result.json()).toEqual({ error })
  expect(admin).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
})

it('uses the service client only and returns the aggregate, ignoring caller inputs', async () => {
  const counters = { scanned: 1, skipped: 0, authorizationUnknown: 0, accepted: 1, failed: 0, unknown: 0, finishUnconfirmed: 0, listUnavailable: false }
  const db = {}
  admin.mockReturnValue(db)
  dispatch.mockResolvedValue(counters)
  const result = await call('mock-cron-secret')
  expect(result.status).toBe(200)
  expect(result.headers.get('cache-control')).toBe('no-store')
  expect(await result.json()).toEqual(counters)
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(db)
})

it('returns an aggregate 503 when listing fails', async () => {
  const counters = { scanned: 0, skipped: 0, authorizationUnknown: 0, accepted: 0, failed: 0, unknown: 0, finishUnconfirmed: 0, listUnavailable: true }
  dispatch.mockResolvedValue(counters)
  const result = await call('mock-cron-secret')
  expect(result.status).toBe(503)
  expect(await result.json()).toEqual(counters)
})

it('suppresses exception text', async () => {
  dispatch.mockRejectedValue(new Error('private provider response'))
  const result = await call('mock-cron-secret')
  expect(result.status).toBe(503)
  expect(await result.json()).toEqual({ error: 'dispatch unavailable' })
})
