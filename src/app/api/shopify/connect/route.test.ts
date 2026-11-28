import { __resetRateLimitForTests } from '@/lib/rate-limit'
import { openInstallation, prepareInstallation } from '@/lib/shopify/installation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from './route'

const { createClient, admin, rpc } = vi.hoisted(() => ({
  createClient: vi.fn(), admin: vi.fn(), rpc: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: admin }))

const account = '11111111-2222-4333-8444-555555555555'
const actor = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
const otherAccount = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const shop = 'fixture.myshopify.com'
const gateway = 'Cash on Delivery (COD)'
const clientId = '11112222333344445555666677778888'
const appSecret = 'synthetic-shopify-connect-secret-for-tests-only'
const accessToken = 'mock-token-never-store-or-return'
const settings = { shop_domain: shop, cod_gateway: gateway, client_id: clientId, app_secret: appSecret }
const endpoint = 'https://crm.example.test/api/shopify/connect'
const success = { configured: true, shop_domain: shop, cod_gateway: gateway }
const fixtureProof = () => Response.json({ access_token: accessToken, scope: 'read_products,read_orders', expires_in: 86399 })
const outbound = vi.fn<typeof fetch>()
const legacy = {
  account_id: otherAccount, shop_domain: 'legacy-fixture.myshopify.com',
  cod_gateway: null, app_secret_ciphertext: null, app_secret_fingerprint: null,
}
let rows: Record<string, unknown>[]
let role: string | null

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

async function reject(status: number, error: string, body: unknown = settings, headers?: Record<string, string>) {
  const before = structuredClone(rows)
  await reply(post(body, headers), status, { error })
  expect(rows).toEqual(before)
}

beforeEach(() => {
  __resetRateLimitForTests()
  role = 'admin'
  rows = [{ ...legacy }]
  vi.stubGlobal('fetch', outbound)
  outbound.mockReset().mockImplementation(async () => fixtureProof())
  createClient.mockImplementation(async () => ({
    auth: { getUser: async () => ({ data: { user: role ? { id: actor } : null } }) },
    from: (table: string) => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: table === 'profiles'
        ? { account_id: account, account_role: role }
        : { id: account, name: 'Fixture' },
      }) }) }),
    }),
  }))
  admin.mockReturnValue({ rpc })
  rpc.mockReset().mockImplementation(async (_name, payload) => {
    const { p_account_id, p_shop_domain, p_cod_gateway, p_app_secret_ciphertext, p_app_secret_fingerprint } = payload
    if (rows.some(row => row.account_id === p_account_id || row.shop_domain === p_shop_domain ||
        row.app_secret_fingerprint === p_app_secret_fingerprint)) return { data: 'conflict' }
    rows.push({ account_id: p_account_id, shop_domain: p_shop_domain, cod_gateway: p_cod_gateway,
      app_secret_ciphertext: p_app_secret_ciphertext, app_secret_fingerprint: p_app_secret_fingerprint })
    return { data: 'bound' }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('POST /api/shopify/connect', () => {
  it.each(['admin', 'owner'])('allows %s to bind the session workspace only after Shopify proof', async callerRole => {
    role = callerRole
    outbound.mockImplementationOnce(async () => {
      expect(admin).not.toHaveBeenCalled()
      return fixtureProof()
    })
    await reply(post(), 201, success)
    expect(outbound).toHaveBeenCalledExactlyOnceWith(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: appSecret }),
      redirect: 'manual', signal: expect.any(AbortSignal),
    })
    expect(rpc).toHaveBeenCalledExactlyOnceWith('shopify_bind_installation', {
      p_actor_id: actor, p_account_id: account, p_shop_domain: shop, p_cod_gateway: gateway,
      p_app_secret_ciphertext: expect.any(String), p_app_secret_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual(legacy)
    expect(openInstallation(rows[1], shop)).toEqual({ account, shop, gateway, secret: appSecret })
    for (const credential of [clientId, appSecret, accessToken]) {
      expect(JSON.stringify(rpc.mock.calls)).not.toContain(credential)
      expect(JSON.stringify(rows)).not.toContain(credential)
    }
  })

  it.each([
    [null, 401, 'Unauthorized'],
    ['agent', 403, "This action requires the 'admin' role or higher"],
    ['viewer', 403, "This action requires the 'admin' role or higher"],
  ] as const)('rejects session role %s before proof or storage', async (callerRole, status, error) => {
    role = callerRole
    await reject(status, error)
    expect(outbound).not.toHaveBeenCalled()
    expect(admin).not.toHaveBeenCalled()
  })

  it.each([
    [{ 'sec-fetch-site': 'cross-site' }, 403, 'cross_origin_request'],
    [{ 'sec-fetch-site': 'same-site' }, 403, 'cross_origin_request'],
    [{ origin: 'https://other.example.test' }, 403, 'cross_origin_request'],
    [{ origin: 'null' }, 403, 'cross_origin_request'],
    [{ 'content-type': 'text/plain' }, 415, 'json_required'],
    [{ 'content-length': '4097' }, 413, 'payload_too_large'],
  ] as const)('rejects unsafe headers %j before proof or storage', async (headers, status, error) => {
    await reject(status, error, settings, headers)
    expect(outbound).not.toHaveBeenCalled()
    expect(admin).not.toHaveBeenCalled()
  })

  it('caps actual body bytes, not just declared length or character count', async () => {
    await reject(413, 'payload_too_large', 'é'.repeat(2049))
    expect(outbound).not.toHaveBeenCalled()
    expect(admin).not.toHaveBeenCalled()
  })

  it.each([
    ['malformed JSON', '{'], ['array', [settings]],
    ['account override', { ...settings, account_id: otherAccount }],
    ['actor override', { ...settings, user_id: actor }],
    ['URL rather than domain', { ...settings, shop_domain: `https://${shop}` }],
    ['extra domain suffix', { ...settings, shop_domain: `${shop}.example.test` }],
    ['noncanonical case', { ...settings, shop_domain: shop.toUpperCase() }],
    ['newline', { ...settings, shop_domain: `${shop}\n` }],
    ['multi-label host', { ...settings, shop_domain: `other.${shop}` }],
    ['port', { ...settings, shop_domain: `${shop}:443` }],
    ['manual gateway', { ...settings, cod_gateway: 'Manual' }],
    ['missing client ID', { ...settings, client_id: undefined }],
    ['invalid client ID', { ...settings, client_id: `${clientId}&x=1` }],
    ['short secret', { ...settings, app_secret: 'short' }],
    ['invalid secret', { ...settings, app_secret: `${appSecret}\n` }],
  ])('rejects %s without contacting Shopify or storage', async (_, body) => {
    await reject(400, 'invalid_settings', body)
    expect(outbound).not.toHaveBeenCalled()
    expect(admin).not.toHaveBeenCalled()
  })

  it.each([
    ['rejected credentials', () => new Response(appSecret, { status: 401 }), 422, 'shopify_verification_failed'],
    ['redirect', () => Response.redirect('https://elsewhere.example.test/token'), 422, 'shopify_verification_failed'],
    ['missing token', () => Response.json({ scope: 'read_orders' }), 422, 'shopify_verification_failed'],
    ['missing exact scope', () => Response.json({ access_token: accessToken, scope: 'read_orders_extra,read_products' }), 422, 'shopify_read_orders_required'],
    ['Shopify throttling', () => new Response(null, { status: 429 }), 503, 'shopify_unavailable'],
    ['Shopify outage', () => new Response(appSecret, { status: 500 }), 503, 'shopify_unavailable'],
  ] as const)('rejects %s without invoking the binding RPC', async (_, response, status, error) => {
    outbound.mockResolvedValueOnce(response())
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await reject(status, error)
    expect(outbound).toHaveBeenCalledTimes(1)
    expect(admin).not.toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toContain(appSecret)
  })

  it('binds a shop whose granted write_orders scope already includes order read access', async () => {
    outbound.mockResolvedValueOnce(Response.json({ access_token: accessToken, scope: 'write_orders' }))
    await reply(post(), 201, success)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual(legacy)
    expect(openInstallation(rows[1], shop)).toEqual({ account, shop, gateway, secret: appSecret })
  })

  it('sets a bounded timeout and does not disclose fetch failures', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    outbound.mockRejectedValueOnce(new DOMException(appSecret, 'TimeoutError'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await reject(503, 'shopify_unavailable')
    expect(timeout).toHaveBeenCalledExactlyOnceWith(5000)
    expect(admin).not.toHaveBeenCalled()
    expect(JSON.stringify(log.mock.calls)).not.toContain(appSecret)
  })

  it.each([
    ['same workspace on a different shop', { ...legacy, account_id: account }],
    ['same shop in another workspace', { ...legacy, shop_domain: shop }],
    ['same existing workspace and shop', { ...legacy, account_id: account, shop_domain: shop }],
    ['app shared with another shop', { ...legacy, ...prepareInstallation(otherAccount, legacy.shop_domain, gateway, appSecret) }],
  ])('rejects %s without changing the existing binding', async (_, existing) => {
    rows = [existing]
    await reject(409, 'binding_conflict')
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('rejects changed membership at write time and sanitizes storage failures', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    rpc.mockResolvedValueOnce({ data: 'forbidden' })
    await reject(403, 'membership_changed')
    rpc.mockResolvedValueOnce({ data: null, error: { message: `Private storage failure: ${appSecret}` } })
    await reject(503, 'settings_unavailable')
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(log.mock.calls)).not.toContain(appSecret)
  })

  it('rate limits requests before proof or storage', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0)
    for (let i = 0; i < 30; i++) await reject(400, 'invalid_settings', '{')
    const before = structuredClone(rows)
    const res = await reply(post(), 429, { error: 'Rate limit exceeded', retry_after_seconds: 60 })
    expect(res.headers.get('Retry-After')).toBe('60')
    expect(rows).toEqual(before)
    expect(outbound).not.toHaveBeenCalled()
    expect(admin).not.toHaveBeenCalled()
  })
})
