import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { prepareInstallation } from '@/lib/shopify/installation'
import { GET, POST } from './route'

const { createClient, serviceFrom } = vi.hoisted(() => ({ createClient: vi.fn(), serviceFrom: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ from: serviceFrom }) }))

const account = '11111111-2222-4333-8444-555555555555'
const foreignAccount = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const shop = 'fixture.myshopify.com'
const otherShop = 'other-fixture.myshopify.com'
const gateway = 'Cash on Delivery (COD)'
const secret = 'synthetic-catalog-secret-not-for-live-use'
const clientId = '11112222333344445555666677778888'
const token = 'synthetic-token-not-for-live-use'
const settings = { expected_shop: shop, client_id: clientId }
const installation = { account_id: account, shop_domain: shop, ...prepareInstallation(account, shop, gateway, secret),
  confirmation_catalog_client_id: null as string | null, confirmation_catalog_secret_fingerprint: null as string | null }
const foreign = { ...installation, account_id: foreignAccount, shop_domain: otherShop,
  ...prepareInstallation(foreignAccount, otherShop, gateway, `${secret}-other`) }
const bound = { configured: true, shop_domain: shop }
const unbound = { configured: false, shop_domain: shop, reason: 'catalog_binding_required' }
let rows: (typeof installation)[]
let role: string | null
let sessionId = 0
const fetchMock = vi.fn<typeof fetch>()
const update = vi.fn()
const writeScope = vi.fn()
const endpoint = 'https://crm.example.test/api/shopify/confirmation/catalog'
const grant = (scope = 'read_orders, read_products', status = 200) => Response.json({ scope, access_token: token }, { status })

function post(body: unknown = settings, headers: Record<string, string> = {}) {
  return POST(new Request(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(endpoint).origin, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

async function reply(result: Promise<Response>, status: number, body: unknown) {
  const response = await result
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual(body)
  return response
}

async function rejectPost(status: number, error: string, body?: unknown, headers?: Record<string, string>) {
  const before = structuredClone(rows)
  await reply(post(body, headers), status, { error })
  expect(rows).toEqual(before)
  expect(update).not.toHaveBeenCalled()
}

beforeEach(() => {
  role = 'admin'
  const user = { id: `catalog-admin-${++sessionId}` }
  rows = [{ ...installation }, { ...foreign }]
  createClient.mockImplementation(async () => ({
    auth: { getUser: async () => ({ data: { user: role ? user : null } }) },
    from: (table: string) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({
      data: table === 'profiles' ? { account_id: account, account_role: role } : { id: account, name: 'Fixture' },
    }) }) }) }),
  }))
  serviceFrom.mockImplementation((table: string) => {
    expect(table).toBe('shopify_cod_installations')
    return {
      select: () => ({ match: (scope: object) => ({
        limit: async (limit: number) => {
          expect(scope).toEqual({ account_id: account })
          return { data: rows.filter(row => row.account_id === account).slice(0, limit) }
        },
      }) }),
      update,
    }
  })
  update.mockImplementation((patch: Partial<typeof installation>) => ({
    match: (scope: Record<string, string>) => {
      writeScope(scope)
      return { select: () => ({ maybeSingle: async () => {
        const row = rows.find(row => Object.entries(scope).every(([key, value]) => row[key as keyof typeof row] === value))
        if (!row) return { data: null }
        Object.assign(row, patch)
        return { data: { shop_domain: row.shop_domain } }
      } }) }
    },
  }))
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected outbound call'))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('binds only the current workspace using its decrypted secret and returns only safe status', async () => {
  const response = await reply(GET(), 200, unbound)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(fetchMock).not.toHaveBeenCalled()
  fetchMock.mockResolvedValueOnce(grant('write_orders,read_products'))
  await reply(post(), 200, bound)
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`https://${shop}/admin/oauth/access_token`, expect.objectContaining({
    method: 'POST', redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: expect.any(AbortSignal),
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret }),
  }))
  const proof = { confirmation_catalog_client_id: clientId, confirmation_catalog_secret_fingerprint: installation.app_secret_fingerprint }
  expect(update).toHaveBeenCalledExactlyOnceWith(proof)
  expect(writeScope).toHaveBeenCalledExactlyOnceWith({ account_id: account, shop_domain: shop, app_secret_fingerprint: installation.app_secret_fingerprint })
  expect(rows).toEqual([{ ...installation, ...proof }, foreign])
  await reply(GET(), 200, bound)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  Object.assign(rows[0], prepareInstallation(account, shop, gateway, `${secret}-rotated`))
  await reply(GET(), 200, unbound)
})

it.each([
  [null, 401, 'unauthorized', 'Unauthorized'],
  ['agent', 403, 'forbidden', "This action requires the 'admin' role or higher"],
] as const)('denies %s before catalog storage or outbound calls', async (caller, status, reason, error) => {
  role = caller
  await reply(GET(), status, { configured: false, reason })
  await rejectPost(status, error)
  expect(serviceFrom).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('does not use a different workspace installation', async () => {
  rows.shift()
  await reply(GET(), 200, { configured: false, reason: 'setup_required' })
  await rejectPost(409, 'setup_required')
  expect(fetchMock).not.toHaveBeenCalled()
})

it('does not choose an arbitrary installation in an ambiguous workspace', async () => {
  rows.push({ ...installation, shop_domain: 'second-fixture.myshopify.com' })
  await reply(GET(), 409, { configured: false, reason: 'ambiguous_binding' })
  await rejectPost(409, 'ambiguous_binding')
  expect(fetchMock).not.toHaveBeenCalled()
})

it('rejects a stale expected shop without probing or writing it', async () => {
  await rejectPost(409, 'binding_changed', { ...settings, expected_shop: otherShop })
  expect(fetchMock).not.toHaveBeenCalled()
})

it('refuses an installation secret that cannot be unwrapped for this tenant and shop', async () => {
  rows[0].app_secret_ciphertext = foreign.app_secret_ciphertext
  await reply(GET(), 200, { configured: false, shop_domain: shop, reason: 'app_secret_required' })
  await rejectPost(409, 'app_secret_required')
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([
  ['{'], [[]], [{ ...settings, expected_shop: 'Fixture.myshopify.com' }], [{ ...settings, expected_shop: `${shop}\n` }],
  [{ client_id: clientId }], [{ expected_shop: shop }], [{ ...settings, client_id: `${clientId}\n` }],
  [{ ...settings, app_secret: secret }], [{ ...settings, account_id: foreignAccount }],
])('rejects invalid settings %j before storage or Shopify', async (body) => {
  await rejectPost(400, 'invalid_settings', body)
  expect(serviceFrom).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([
  [{ 'sec-fetch-site': 'cross-site' }, 403, 'cross_origin_request'],
  [{ 'sec-fetch-site': 'same-site' }, 403, 'cross_origin_request'],
  [{ origin: 'https://other.test' }, 403, 'cross_origin_request'],
  [{ origin: 'null', 'sec-fetch-site': 'same-origin' }, 403, 'cross_origin_request'],
  [{ 'content-type': 'text/plain' }, 415, 'json_required'],
  [{ 'content-length': '4097' }, 413, 'payload_too_large'],
] as const)('guards the POST before making any storage or Shopify calls: %j', async (headers, code, reason) => {
  await rejectPost(code, reason, settings, headers)
  expect(serviceFrom).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('bounds actual body bytes even without a large declared content length', async () => {
  await rejectPost(413, 'payload_too_large', 'é'.repeat(2049), { 'content-length': '10' })
  expect(serviceFrom).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('uses the per-user admin rate limit before storage or Shopify', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(0)
  for (let count = 0; count < 30; count++) await rejectPost(400, 'invalid_settings', '{')
  const response = await reply(post(), 429, { error: 'Rate limit exceeded', retry_after_seconds: 60 })
  expect(response.headers.get('Retry-After')).toBe('60')
  expect(rows).toEqual([installation, foreign])
  expect(update).not.toHaveBeenCalled()
  expect(serviceFrom).not.toHaveBeenCalled()
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([
  [() => grant('read_orders'), 422, 'shopify_catalog_scopes_required'],
  [() => grant('read_products'), 422, 'shopify_catalog_scopes_required'],
  [() => grant('read_orders, read_products_extra'), 422, 'shopify_catalog_scopes_required'],
  [() => grant(undefined, 201), 422, 'shopify_verification_failed'],
  [() => Response.redirect('https://other.test/'), 422, 'shopify_verification_failed'],
  [() => new Response(secret, { status: 403 }), 422, 'shopify_verification_failed'],
  [() => new Response(secret, { status: 429 }), 503, 'shopify_unavailable'],
  [() => new Response('{'), 503, 'shopify_unavailable'],
] as const)('does not persist or leak credentials when Shopify cannot prove both scopes', async (response, status, reason) => {
  fetchMock.mockResolvedValueOnce(response())
  await rejectPost(status, reason)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  await reply(GET(), 200, unbound)
})

it.each(['account', 'shop', 'secret'] as const)('does not persist proof if the %s changes during Shopify verification', async (field) => {
  fetchMock.mockImplementationOnce(async () => {
    if (field === 'account') rows[0].account_id = foreignAccount
    if (field === 'shop') rows[0].shop_domain = 'replacement.myshopify.com'
    if (field === 'secret') Object.assign(rows[0], prepareInstallation(account, shop, gateway, `${secret}-rotated`))
    return grant()
  })
  await reply(post(), 409, { error: 'binding_changed' })
  expect(rows[0].confirmation_catalog_client_id).toBeNull()
  expect(rows[0].confirmation_catalog_secret_fingerprint).toBeNull()
  expect(rows[1]).toEqual(foreign)
})

it('collapses storage errors without disclosing their details', async () => {
  serviceFrom.mockImplementationOnce(() => { throw new Error(`${secret} ${clientId} ${token}`) })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  await reply(GET(), 503, { configured: false, reason: 'settings_unavailable' })
  expect(log).toHaveBeenCalledExactlyOnceWith('[shopify catalog] Settings operation failed')
  expect(fetchMock).not.toHaveBeenCalled()
})
