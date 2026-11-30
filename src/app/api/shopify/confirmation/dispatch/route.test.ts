import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { POST } from './route'
import { encrypt } from '@/lib/whatsapp/encryption'

const { admin, dispatch } = vi.hoisted(() => ({ admin: vi.fn(), dispatch: vi.fn() }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: admin }))
vi.mock('@/lib/shopify/initial-confirmation-dispatcher', () => ({ dispatchInitialConfirmations: dispatch }))

const checkpointHeader = 'x-shopify-dispatch-checkpoint'
const call = (secret?: string, checkpoint: string | null = 'start') => POST(new Request('https://example.test/api/shopify/confirmation/dispatch', {
  method: 'POST', headers: { ...(secret !== undefined && { 'x-cron-secret': secret }),
    ...(checkpoint !== null && { [checkpointHeader]: checkpoint }) },
  body: '{"account_id":"untrusted","limit":1000}',
}))

beforeEach(() => {
  vi.stubEnv('AUTOMATION_CRON_SECRET', 'mock-cron-secret')
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example.test')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'mock-service-key')
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', '')
})
afterEach(() => { vi.unstubAllEnvs(); dispatch.mockReset(); admin.mockReset() })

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
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(db, { current: null })
  expect(result.headers.get(checkpointHeader)).toBe('start')
})

it.each([null, 'forged', `${'a'.repeat(24)}:00:${'a'.repeat(32)}`])('rejects a missing or forged checkpoint without dispatch', async checkpoint => {
  const result = await call('mock-cron-secret', checkpoint)
  expect(result.status).toBe(400)
  expect(await result.json()).toEqual({ error: 'invalid dispatch checkpoint' })
  expect(admin).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
})

it.each(['42', '9007199254740993', 'gid://shopify/Order/42'])('round-trips order ID %s without normalization', async orderId => {
  const cursor = { p_after_created_at: '2026-12-01T02:03:04.123456+00:00',
    p_after_account_id: '0adac47d-e798-48b4-8097-d675bcfb0090', p_after_shop: 'fixture.myshopify.com', p_after_order_id: orderId }
  dispatch.mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = cursor; return { listUnavailable: false } })
    .mockResolvedValueOnce({ listUnavailable: false })
  const first = await call('mock-cron-secret')
  expect(first.status).toBe(200)
  const second = await call('mock-cron-secret', first.headers.get(checkpointHeader))
  expect(second.status).toBe(200)
  expect(dispatch.mock.calls[1][1]).toEqual({ current: cursor })
})

it.each(['0', '00', '01', 'gid://shopify/Order/0', '-1', 'abc', '123456789012345678901'])('rejects invalid order ID %s on read and write', async orderId => {
  const cursor = { p_after_created_at: '2026-12-01T02:03:04.123456+00:00',
    p_after_account_id: '0adac47d-e798-48b4-8097-d675bcfb0090', p_after_shop: 'fixture.myshopify.com', p_after_order_id: orderId }
  const token = encrypt(JSON.stringify(['shopify-initial-dispatch-v1', ...Object.values(cursor)]))
  const read = await call('mock-cron-secret', token)
  expect(read.status).toBe(400)
  expect(await read.json()).toEqual({ error: 'invalid dispatch checkpoint' })
  expect(dispatch).not.toHaveBeenCalled()
  dispatch.mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = cursor; return { listUnavailable: false } })
  const write = await call('mock-cron-secret')
  expect(write.status).toBe(503)
  expect(write.headers.get(checkpointHeader)).toBeNull()
  expect(await write.json()).toEqual({ error: 'dispatch unavailable' })
})

it('returns an opaque checkpoint the next authenticated run can consume', async () => {
  const cursor = { p_after_created_at: '2026-12-01T02:03:04.123456+00:00',
    p_after_account_id: '0adac47d-e798-48b4-8097-d675bcfb0090', p_after_shop: 'fixture.myshopify.com',
    p_after_order_id: 'gid://shopify/Order/42' }
  const aggregate = { scanned: 15, skipped: 15, listUnavailable: false }
  dispatch.mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = cursor; return aggregate })
    .mockResolvedValueOnce(aggregate)
  const first = await call('mock-cron-secret')
  const value = first.headers.get(checkpointHeader)
  expect(value).toMatch(/^[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/)
  expect(value).not.toContain(cursor.p_after_shop)
  expect(await first.json()).toEqual(aggregate)
  const second = await call('mock-cron-secret', value)
  expect(second.status).toBe(200)
  expect(dispatch.mock.calls[1][1]).toEqual({ current: cursor })
})

it('returns an aggregate 503 when listing fails', async () => {
  const counters = { scanned: 0, skipped: 0, authorizationUnknown: 0, accepted: 0, failed: 0, unknown: 0, finishUnconfirmed: 0, listUnavailable: true }
  dispatch.mockResolvedValue(counters)
  const result = await call('mock-cron-secret')
  expect(result.status).toBe(503)
  expect(result.headers.get(checkpointHeader)).toBeNull()
  expect(await result.json()).toEqual(counters)
})

it('returns partial scan progress on 503, then omits it when the scan does not advance', async () => {
  const cursor = { p_after_created_at: '2026-12-01T02:03:04.123456+00:00',
    p_after_account_id: '0adac47d-e798-48b4-8097-d675bcfb0090', p_after_shop: 'fixture.myshopify.com',
    p_after_order_id: 'gid://shopify/Order/42' }
  const partial = { scanned: 5, skipped: 5, listUnavailable: true }
  const unavailable = { scanned: 0, skipped: 0, listUnavailable: true }
  dispatch.mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = cursor; return partial })
    .mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = { ...cursor }; return unavailable })
    .mockImplementationOnce(async (_, checkpoint) => {
      checkpoint.current.p_after_order_id = 'gid://shopify/Order/43'
      return partial
    })
  const first = await call('mock-cron-secret')
  expect(first.status).toBe(503)
  expect(await first.json()).toEqual(partial)
  const checkpoint = first.headers.get(checkpointHeader)
  expect(checkpoint).toMatch(/^[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/)
  expect(checkpoint).not.toContain(cursor.p_after_shop)

  const second = await call('mock-cron-secret', checkpoint)
  expect(dispatch.mock.calls[1][1]).toEqual({ current: cursor })
  expect(second.status).toBe(503)
  expect(second.headers.get(checkpointHeader)).toBeNull()
  expect(await second.json()).toEqual(unavailable)

  const third = await call('mock-cron-secret', checkpoint)
  expect(third.status).toBe(503)
  expect(third.headers.get(checkpointHeader)).toMatch(/^[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/)
  expect(await third.json()).toEqual(partial)
  const mutated = third.headers.get(checkpointHeader)
  dispatch.mockResolvedValueOnce({ scanned: 0, skipped: 0, listUnavailable: false })
  const fourth = await call('mock-cron-secret', mutated)
  expect(fourth.status).toBe(200)
  expect(dispatch.mock.calls[3][1]).toEqual({ current: { ...cursor, p_after_order_id: 'gid://shopify/Order/43' } })
})

it('signals preflight outage and returns a wrap checkpoint on exhausted tail', async () => {
  const cursor = { p_after_created_at: '2026-12-01T02:03:04.123456+00:00',
    p_after_account_id: '0adac47d-e798-48b4-8097-d675bcfb0090', p_after_shop: 'fixture.myshopify.com',
    p_after_order_id: 'gid://shopify/Order/42' }
  dispatch.mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = cursor; return { listUnavailable: false, preflightUnavailable: 0 } })
    .mockImplementationOnce(async (_, checkpoint) => { checkpoint.current = null; return { listUnavailable: false, preflightUnavailable: 1 } })
  const first = await call('mock-cron-secret')
  const second = await call('mock-cron-secret', first.headers.get(checkpointHeader))
  expect(second.status).toBe(503)
  const wrapped = second.headers.get(checkpointHeader)
  expect(wrapped).toMatch(/^[a-f0-9]+:[a-f0-9]+:[a-f0-9]+$/)
  expect(await second.json()).toEqual({ listUnavailable: false, preflightUnavailable: 1 })
  dispatch.mockResolvedValueOnce({ listUnavailable: false, preflightUnavailable: 0 })
  const third = await call('mock-cron-secret', wrapped)
  expect(third.status).toBe(200)
  expect(dispatch.mock.calls[2][1]).toEqual({ current: null })
})

it('suppresses exception text', async () => {
  dispatch.mockRejectedValue(new Error('private provider response'))
  const result = await call('mock-cron-secret')
  expect(result.status).toBe(503)
  expect(await result.json()).toEqual({ error: 'dispatch unavailable' })
})
