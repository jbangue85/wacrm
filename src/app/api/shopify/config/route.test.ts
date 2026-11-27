import { openInstallation, prepareInstallation } from '@/lib/shopify/installation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET, PUT } from './route'

const { createClient, serviceFrom } = vi.hoisted(() => ({
  createClient: vi.fn(), serviceFrom: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ from: serviceFrom }) }))

const account = '11111111-2222-4333-8444-555555555555'
const foreignAccount = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const shop = 'fixture.myshopify.com'
const foreignShop = 'foreign-fixture.myshopify.com'
const gateway = 'Cash on Delivery (COD)'
const editedGateway = 'Pago contra entrega'
const secret = 'fixture-not-live-0170b72394ae48e2'
const foreignSecret = 'fixture-not-live-9db5bc5187989a3f'
const settings = { expected_shop: shop, cod_gateway: gateway, app_secret: secret }
const unconfigured = {
  account_id: account, shop_domain: shop, cod_gateway: null,
  app_secret_ciphertext: null, app_secret_fingerprint: null,
}
const foreign = {
  account_id: foreignAccount, shop_domain: foreignShop,
  ...prepareInstallation(foreignAccount, foreignShop, gateway, foreignSecret),
}
const status = (g: string) => ({ configured: true, shop_domain: shop, cod_gateway: g })
let rows: (typeof unconfigured | typeof foreign)[]
let userId = 0
let role: string | null
const writeScope = vi.fn()
const update = vi.fn()

function mockNoMatchingWrite() {
  update.mockImplementation((patch: Partial<typeof foreign>) => ({
    match: (scope: { account_id: string, shop_domain: string }) => {
      writeScope(scope, Object.keys(patch).sort())
      return { select: () => ({ maybeSingle: async () => ({ data: null }) }) }
    },
  }))
}

function put(body: unknown = settings, headers: Record<string, string> = {}) {
  return PUT(new Request('https://crm.example.test/api/shopify/config', {
    method: 'PUT', headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }))
}

async function reply(result: Promise<Response>, code: number, body: unknown) {
  const response = await result
  expect(response.status).toBe(code)
  expect(await response.json()).toEqual(body)
  return response
}

async function rejects(result: Promise<Response>, code: number, error: string) {
  const before = structuredClone(rows)
  await reply(result, code, { error })
  expect(rows).toEqual(before)
}

beforeEach(() => {
  const user = { id: `shopify-test-user-${++userId}` }
  role = 'admin'
  rows = [{ ...unconfigured }, { ...foreign }]
  createClient.mockImplementation(async () => ({
    auth: { getUser: async () => ({ data: { user: role ? user : null } }) },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: table === 'profiles'
            ? { account_id: account, account_role: role }
            : { id: account, name: 'Fixture' } }),
        }),
      }),
    }),
  }))
  serviceFrom.mockImplementation((table: string) => {
    expect(table).toBe('shopify_cod_installations')
    return {
      select: () => ({
        match: ({ account_id }: { account_id: string }) => ({
          limit: async (limit: number) => ({ data: rows.filter(row => row.account_id === account_id).slice(0, limit) }),
        }),
      }),
      update,
    }
  })
  update.mockImplementation((patch: Partial<typeof foreign>) => ({
    match: (scope: { account_id: string, shop_domain: string }) => {
      writeScope(scope, Object.keys(patch).sort())
      return { select: () => ({ maybeSingle: async () => {
        const row = rows.find(row => row.account_id === scope.account_id && row.shop_domain === scope.shop_domain)
        if (!row) return { data: null }
        if (patch.app_secret_fingerprint && rows.some(other => other !== row && other.app_secret_fingerprint === patch.app_secret_fingerprint)) {
          return { data: null, error: { code: '23505', details: patch.app_secret_fingerprint } }
        }
        Object.assign(row, patch)
        return { data: row }
      } }) }
    },
  }))
})

afterEach(() => vi.restoreAllMocks())

describe('/api/shopify/config', () => {
  it('configures an assigned shop, reads it without credentials and rotates its secret', async () => {
    await reply(GET(), 200, { configured: false, shop_domain: shop, cod_gateway: null })
    await reply(put(), 200, status(gateway))
    expect(openInstallation(rows[0], shop)?.secret).toBe(secret)
    await reply(GET(), 200, status(gateway))
    const rotated = `${secret}-rotated`
    await reply(put({ ...settings, app_secret: rotated }), 200, status(gateway))
    expect(openInstallation(rows[0], shop)?.secret).toBe(rotated)
    expect(rows[1]).toEqual(foreign)
    expect(writeScope.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      { account_id: account, shop_domain: shop },
      ['app_secret_ciphertext', 'app_secret_fingerprint', 'cod_gateway'],
    ]))
  })

  it('preserves credential columns on a gateway-only owner edit', async () => {
    role = 'owner'
    await reply(put(), 200, status(gateway))
    const before = { ...rows[0] }
    await reply(put({ expected_shop: shop, cod_gateway: editedGateway }), 200, status(editedGateway))
    expect(rows).toEqual([{ ...before, cod_gateway: editedGateway }, foreign])
    expect(writeScope).toHaveBeenLastCalledWith({ account_id: account, shop_domain: shop }, ['cod_gateway'])
    await reply(GET(), 200, status(editedGateway))
  })

  it.each([
    [null, 401, 'Unauthorized'],
    ['agent', 403, "This action requires the 'admin' role or higher"],
    ['viewer', 403, "This action requires the 'admin' role or higher"],
  ] as const)('denies %s before accessing installation storage', async (caller, code, error) => {
    role = caller
    await reply(GET(), code, { error })
    await rejects(put(), code, error)
    expect(serviceFrom).not.toHaveBeenCalled()
  })

  it('reports setup required even when another workspace is configured', async () => {
    rows.shift()
    await reply(GET(), 200, { configured: false, reason: 'setup_required' })
    await rejects(put(), 409, 'setup_required')
    expect(update).not.toHaveBeenCalled()
  })

  it('fails closed with multiple bindings in the same workspace', async () => {
    rows.push({ ...unconfigured, shop_domain: 'second-fixture.myshopify.com' })
    await reply(GET(), 409, { error: 'ambiguous_binding' })
    await rejects(put(), 409, 'ambiguous_binding')
    expect(update).not.toHaveBeenCalled()
  })

  it.each([
    ['malformed JSON', '{'], ['array body', []],
    ['account override', { ...settings, account_id: foreignAccount }],
    ['shop override', { ...settings, shop_domain: foreignShop }],
    ['empty gateway', { ...settings, cod_gateway: '' }],
    ['manual gateway', { ...settings, cod_gateway: 'Manual' }],
    ['oversize gateway', { ...settings, cod_gateway: 'x'.repeat(129) }],
    ['short secret', { ...settings, app_secret: 'short' }],
    ['explicit secret removal', { ...settings, app_secret: null }],
  ])('rejects %s without issuing an update', async (_, body) => {
    await rejects(put(body), 400, 'invalid_settings')
    expect(update).not.toHaveBeenCalled()
  })

  it.each([undefined, '', null, 'not-a-shop.example', `${shop}\n`])('rejects invalid expected shop %j before storage', async (expected_shop) => {
    mockNoMatchingWrite()
    await rejects(put({ ...settings, expected_shop }), 400, 'invalid_settings')
    expect(serviceFrom).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it('rejects a stale form without issuing an update', async () => {
    mockNoMatchingWrite()
    await reply(GET(), 200, { configured: false, shop_domain: shop, cod_gateway: null })
    rows[0] = { ...unconfigured, shop_domain: 'replacement-fixture.myshopify.com' }
    await rejects(put(), 409, 'binding_changed')
    expect(update).not.toHaveBeenCalled()
  })

  it('returns binding changed when the scoped update matches no row', async () => {
    mockNoMatchingWrite()
    await rejects(put(), 409, 'binding_changed')
    expect(writeScope).toHaveBeenCalledExactlyOnceWith(
      { account_id: account, shop_domain: shop },
      ['app_secret_ciphertext', 'app_secret_fingerprint', 'cod_gateway'],
    )
  })

  it('requires a usable existing secret for a gateway-only edit', async () => {
    const edit = { expected_shop: shop, cod_gateway: editedGateway }
    await rejects(put(edit), 409, 'app_secret_required')
    Object.assign(rows[0], { ...prepareInstallation(account, shop, gateway, secret), app_secret_ciphertext: foreign.app_secret_ciphertext })
    await rejects(put(edit), 409, 'app_secret_required')
    expect(update).not.toHaveBeenCalled()
  })

  it('does not disclose another binding or the fingerprint on uniqueness conflict', async () => {
    await rejects(put({ ...settings, app_secret: foreignSecret }), 409, 'configuration_conflict')
  })

  it('rejects cross-site requests, non-JSON input and oversized bodies before storage', async () => {
    await rejects(put(settings, { 'sec-fetch-site': 'cross-site' }), 403, 'cross_origin_request')
    await rejects(put(settings, { 'content-type': 'text/plain' }), 415, 'json_required')
    await rejects(put('x'.repeat(4097)), 413, 'payload_too_large')
    expect(serviceFrom).not.toHaveBeenCalled()
  })

  it('rate-limits writes per admin before accessing installation storage', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0)
    for (let i = 0; i < 30; i++) await rejects(put('{'), 400, 'invalid_settings')
    const response = await reply(put(), 429, { error: 'Rate limit exceeded', retry_after_seconds: 60 })
    expect(response.headers.get('Retry-After')).toBe('60')
    expect(serviceFrom).not.toHaveBeenCalled()
  })
})
