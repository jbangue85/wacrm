import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'
import { prepareInstallation } from '@/lib/shopify/installation'
import { encrypt } from '@/lib/whatsapp/encryption'
import { GET, PUT } from './route'

const { from, rpc, requireRole, approve } = vi.hoisted(() => ({
  from: vi.fn(), rpc: vi.fn(), requireRole: vi.fn(), approve: vi.fn(),
}))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ from, rpc }) }))
vi.mock('@/lib/auth/account', async importActual => ({ ...(await importActual<typeof import('@/lib/auth/account')>()), requireRole }))
vi.mock('@/lib/whatsapp/confirmation-template-approval', () => ({ verifyConfirmationTemplateApproval: approve }))
import { ForbiddenError, UnauthorizedError } from '@/lib/auth/account'

const accountId = '11111111-2222-4333-8444-555555555555'
const userId = '11111111-2222-4333-8444-555555555556'
const configId = '11111111-2222-4333-8444-555555555557'
const generation = '11111111-2222-4333-8444-555555555558'
const shop = 'fixture.myshopify.com'
const endpoint = 'https://crm.example.test/api/shopify/confirmation'
const token = 'fixture-not-a-live-whatsapp-token'
const installation = { account_id: accountId, shop_domain: shop,
  ...prepareInstallation(accountId, shop, 'COD', 'synthetic-shopify-secret-never-for-live-use') }
const binding = { ...installation,
  confirmation_catalog_client_id: 'synthetic_catalog_client_id',
  confirmation_catalog_secret_fingerprint: installation.app_secret_fingerprint }
const whatsapp = { id: configId, waba_id: '123', phone_number_id: '456', access_token: encrypt(token), status: 'connected' }
const input = { expected_shop: shop, expected_generation: null, enabled: true }
const noFetch = vi.fn(() => { throw new Error('Unexpected outbound request') })
let shops: Record<string, unknown>[]
let config: typeof whatsapp | null
let settings: { enabled_at: string | null; generation: string } | null

function put(body: unknown = input, headers: Record<string, string> = {}) {
  return PUT(new Request(endpoint, { method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: new URL(endpoint).origin, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

async function reply(result: Promise<Response>, status: number, body: unknown) {
  const response = await result
  expect(response.status).toBe(status)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual(body)
}

function credentials() {
  return {
    p_catalog_client_id: binding.confirmation_catalog_client_id,
    p_shop_secret_fingerprint: binding.app_secret_fingerprint,
    p_shop_secret_ciphertext: binding.app_secret_ciphertext,
    p_whatsapp_config_id: configId,
    p_whatsapp_phone_number_id: whatsapp.phone_number_id,
    p_whatsapp_waba_id: whatsapp.waba_id,
    p_whatsapp_token_fingerprint: createHash('sha256').update(whatsapp.access_token).digest('hex'),
    p_meta_template_id: '789',
  }
}

const writeBase = { p_actor_id: userId, p_account_id: accountId, p_expected_shop: shop, p_expected_generation: null }

beforeEach(() => {
  vi.resetAllMocks()
  __resetRateLimitForTests()
  vi.stubGlobal('fetch', noFetch)
  shops = [{ ...binding }]
  config = { ...whatsapp }
  settings = null
  requireRole.mockResolvedValue({ accountId, userId })
  approve.mockResolvedValue({ approved: true, templateId: '789', templateName: 'mokka_confirmacion_con_imagen_v2' })
  rpc.mockResolvedValue({ data: { status: 'saved', enabled: true, generation } })
  from.mockImplementation((table: string) => ({ select: () => ({
    match: (filter: Record<string, string>) => {
      if (table === 'shopify_cod_installations') {
        expect(filter).toEqual({ account_id: accountId })
        return { limit: async (limit: number) => ({ data: shops.slice(0, limit) }) }
      }
      if (table === 'whatsapp_config') {
        expect(filter).toEqual({ account_id: accountId, status: 'connected' })
        return { maybeSingle: async () => ({ data: config?.status === 'connected' ? config : null }) }
      }
      expect(table).toBe('shopify_initial_confirmation_settings')
      expect(filter).toEqual({ account_id: accountId, shop_domain: shop })
      return { maybeSingle: async () => ({ data: settings }) }
    },
  }) }))
})

afterEach(() => { expect(noFetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('returns only safe, tenant-scoped local readiness and never contacts Meta on GET', async () => {
  await reply(GET(), 200, { shop_domain: shop, enabled: false, generation: null, ready: true, reasons: [] })
  settings = { enabled_at: '2026-01-01T00:00:00Z', generation }
  config = null
  await reply(GET(), 200, { shop_domain: shop, enabled: true, generation, ready: false, reasons: ['whatsapp_not_connected'] })
  expect(requireRole).toHaveBeenCalledWith('admin')
  expect(approve).not.toHaveBeenCalled()
  expect(rpc).not.toHaveBeenCalled()
})

it('reports a missing binding without looking up credentials', async () => {
  shops = []
  await reply(GET(), 200, { shop_domain: null, enabled: false, generation: null, ready: false, reasons: ['setup_required'] })
  expect(from.mock.calls).toEqual([['shopify_cod_installations']])
})

it('uses only server-resolved identities and exact approval, then returns the RPC generation', async () => {
  await reply(put(), 200, { shop_domain: shop, enabled: true, generation })
  expect(requireRole).toHaveBeenCalledWith('admin')
  expect(approve).toHaveBeenCalledExactlyOnceWith({ wabaId: whatsapp.waba_id, accessToken: token })
  expect(rpc).toHaveBeenCalledExactlyOnceWith('shopify_set_initial_confirmation', { ...writeBase, p_enabled: true, ...credentials() })
})

it('disables without opening either credential or contacting either provider, even when already off', async () => {
  shops = [{ account_id: accountId, shop_domain: shop }]
  config = null
  rpc.mockResolvedValue({ data: { status: 'saved', enabled: false, generation } })
  await reply(put({ ...input, enabled: false }), 200, { shop_domain: shop, enabled: false, generation })
  expect(from.mock.calls.map(([table]) => table)).not.toContain('whatsapp_config')
  expect(approve).not.toHaveBeenCalled()
  expect(rpc).toHaveBeenCalledExactlyOnceWith('shopify_set_initial_confirmation', { ...writeBase, p_enabled: false })
})

it.each([
  [401, 'unauthorized', () => requireRole.mockRejectedValue(new UnauthorizedError())],
  [403, 'forbidden', () => requireRole.mockRejectedValue(new ForbiddenError())],
  [409, 'ambiguous_binding', () => shops.push({ ...binding, shop_domain: 'second.myshopify.com' })],
  [409, 'setup_required', () => { shops = [] }],
  [409, 'binding_changed', () => { shops[0].shop_domain = 'second.myshopify.com' }],
  [409, 'generation_changed', () => { settings = { enabled_at: null, generation } }],
  [409, 'app_secret_required', () => { shops[0].app_secret_ciphertext = null }],
  [409, 'catalog_binding_required', () => { shops[0].confirmation_catalog_secret_fingerprint = 'a'.repeat(64) }],
  [409, 'whatsapp_not_connected', () => { config = { ...whatsapp, status: 'disconnected' } }],
  [409, 'whatsapp_credentials_invalid', () => { config = { ...whatsapp, access_token: 'invalid' } }],
] as const)('rejects %s %s before approval or mutation', async (status, error, arrange) => {
  arrange()
  await reply(put(), status, { error })
  expect(approve).not.toHaveBeenCalled()
  expect(rpc).not.toHaveBeenCalled()
})

it.each([
  [403, 'cross_origin_request', input, { Origin: 'https://other.example.test' }],
  [415, 'json_required', input, { 'Content-Type': 'text/plain' }],
  [413, 'payload_too_large', ' '.repeat(4097), {}],
  [400, 'invalid_settings', '{', {}],
  [400, 'invalid_settings', { ...input, account_id: accountId }, {}],
  [400, 'invalid_settings', { enabled: true, expected_shop: shop }, {}],
  [400, 'invalid_settings', { ...input, enabled: 'true' }, {}],
  [400, 'invalid_settings', { ...input, expected_generation: 'invalid' }, {}],
] as const)('rejects invalid requests with %s %s and no database or provider activity', async (status, error, body, headers) => {
  await reply(put(body, headers), status, { error })
  expect(from).not.toHaveBeenCalled()
  expect(approve).not.toHaveBeenCalled()
  expect(rpc).not.toHaveBeenCalled()
})

it.each([[422, 'template_not_approved', 'not_approved'], [503, 'meta_unavailable', 'unavailable']] as const)(
  'leaves settings unchanged and returns %s %s when approval fails', async (status, error, reason) => {
    approve.mockResolvedValue({ approved: false, reason })
    await reply(put(), status, { error })
    expect(rpc).not.toHaveBeenCalled()
  },
)

it.each([[403, 'forbidden'], [409, 'generation_changed'], [409, 'binding_changed'], [409, 'credentials_changed']] as const)(
  'uses the authoritative transaction result after approval: %s %s', async (status, error) => {
    rpc.mockResolvedValue({ data: { status: error } })
    await reply(put(), status, { error })
    expect(rpc).toHaveBeenCalledExactlyOnceWith('shopify_set_initial_confirmation', { ...writeBase, p_enabled: true, ...credentials() })
  },
)

it('rate limits repeated valid PUTs before DB or provider work', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(0)
  const off = { ...input, enabled: false }
  rpc.mockResolvedValue({ data: { status: 'saved', enabled: false, generation } })
  for (let i = 0; i < RATE_LIMITS.adminAction.limit; i++) expect((await put(off)).status).toBe(200)
  const response = await put(off)
  expect(response.status).toBe(429)
  expect(response.headers.get('Retry-After')).toBe('60')
  expect(await response.json()).toEqual({ error: 'Rate limit exceeded', retry_after_seconds: 60 })
  expect(rpc).toHaveBeenCalledTimes(RATE_LIMITS.adminAction.limit)
  expect(approve).not.toHaveBeenCalled()
})
