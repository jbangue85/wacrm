import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from './route'

const { from, select, match, maybeSingle, upsert } = vi.hoisted(() => ({
  from: vi.fn(), select: vi.fn(), match: vi.fn(), maybeSingle: vi.fn(), upsert: vi.fn(),
}))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ from }) }))

const secret = 'fixture-app-secret'
const shop = 'orders-fixture.myshopify.com'
const account = '11111111-2222-4333-8444-555555555555'
const gateway = 'Cash on Delivery (COD)'
const order = {
  admin_graphql_api_id: 'gid://shopify/Order/9007199254740993',
  name: '#1001',
  phone: '+573001234567',
  payment_gateway_names: [gateway],
  email: 'not-stored@example.test',
}
const record = {
  account_id: account,
  shop_domain: shop,
  shopify_order_id: order.admin_graphql_api_id,
  order_reference: order.name,
  phone: order.phone,
  status: 'pending',
}
const conflict = {
  onConflict: 'account_id,shop_domain,shopify_order_id',
  ignoreDuplicates: true,
}

function signed(raw: string, overrides: Record<string, string> = {}) {
  return new Request('https://example.test/api/shopify/webhook', {
    method: 'POST',
    body: raw,
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': createHmac('sha256', secret).update(raw).digest('base64'),
      'x-shopify-shop-domain': shop,
      'x-shopify-topic': 'orders/create',
      ...overrides,
    },
  })
}

async function respond(request: Request, status: number, body: unknown) {
  const response = await POST(request)
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual(body)
}

function noWrite() {
  expect(from).not.toHaveBeenCalled()
  expect(upsert).not.toHaveBeenCalled()
}

function mockBinding(binding: { account_id: string; shop_domain: string } | null) {
  maybeSingle.mockReset().mockImplementation(async () => ({
    data: binding && Object.entries(match.mock.lastCall?.[0] ?? {})
      .every(([key, value]) => binding[key as keyof typeof binding] === value)
      ? { shop_domain: binding.shop_domain } : null,
    error: null,
  }))
}

describe('POST /api/shopify/webhook', () => {
  beforeEach(() => {
    vi.stubEnv('SHOPIFY_APP_SECRET', secret)
    vi.stubEnv('SHOPIFY_SHOP_DOMAIN', shop)
    vi.stubEnv('SHOPIFY_CRM_ACCOUNT_ID', account)
    vi.stubEnv('SHOPIFY_COD_GATEWAY', gateway)
    from.mockImplementation((table) => table === 'shopify_cod_installations' ? { select } : { upsert })
    select.mockReturnValue({ match })
    match.mockReturnValue({ maybeSingle })
    mockBinding({ account_id: account, shop_domain: shop })
    upsert.mockReset().mockResolvedValue({ error: null })
  })

  afterEach(() => vi.unstubAllEnvs())

  it('authenticates the exact bytes and persists only the account-scoped order fields', async () => {
    await respond(signed(`\n${JSON.stringify(order, null, 2)}\n`), 200, { ok: true })
    expect(from.mock.calls).toEqual([['shopify_cod_installations'], ['shopify_cod_orders']])
    expect(match).toHaveBeenCalledExactlyOnceWith({ account_id: account, shop_domain: shop })
    expect(upsert).toHaveBeenCalledExactlyOnceWith(record, conflict)
  })

  it.each([
    ['missing', null],
    ['different account', { account_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', shop_domain: shop }],
    ['different shop', { account_id: account, shop_domain: 'another-shop.myshopify.com' }],
  ] as const)('refuses COD intake with a %s binding', async (_, binding) => {
    mockBinding(binding)
    await respond(signed(JSON.stringify(order)), 503, { error: 'Order intake unavailable' })
    expect(from).toHaveBeenCalledExactlyOnceWith('shopify_cod_installations')
    expect(upsert).not.toHaveBeenCalled()
  })

  it('returns a retryable response without disclosing binding read errors', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: { message: 'private details' } })
    await respond(signed(JSON.stringify(order)), 503, { error: 'Order intake unavailable' })
    expect(from).toHaveBeenCalledExactlyOnceWith('shopify_cod_installations')
    expect(upsert).not.toHaveBeenCalled()
  })

  it.each([
    ['SHOPIFY_APP_SECRET', ''],
    ['SHOPIFY_SHOP_DOMAIN', 'https://orders-fixture.myshopify.com'],
    ['SHOPIFY_CRM_ACCOUNT_ID', 'not-a-uuid'],
    ['SHOPIFY_COD_GATEWAY', 'manual'],
  ])('fails closed for invalid configuration: %s', async (key, value) => {
    vi.stubEnv(key, value)
    await respond(signed(JSON.stringify(order)), 503, { error: 'Webhook not configured' })
    noWrite()
  })

  it.each([
    ['x-shopify-hmac-sha256', ''],
    ['x-shopify-hmac-sha256', 'A'.repeat(43) + '='],
    ['x-shopify-shop-domain', 'another-shop.myshopify.com'],
    ['x-shopify-shop-domain', shop.toUpperCase()],
    ['x-shopify-topic', 'orders/updated'],
  ])('does not persist unauthorized deliveries: %s = %s', async (header, value) => {
    await respond(signed(JSON.stringify(order), { [header]: value }), 401, {
      error: 'Unauthorized',
    })
    noWrite()
  })

  it.each(['{', 'null', '{"payment_gateway_names":"COD"}', JSON.stringify({ ...order, name: '' })])(
    'rejects signed malformed input: %s',
    async (raw) => {
      await respond(signed(raw), 400, { error: 'Invalid order payload' })
      noWrite()
    },
  )

  it.each([false, true])('caps intake even without Content-Length (header present: %s)', async (declared) => {
    const raw = 'x'.repeat(1024 * 1024 + 1)
    await respond(signed(raw, declared ? { 'content-length': String(raw.length) } : {}), 413, {
      error: 'Payload too large',
    })
    noWrite()
  })

  it.each([['manual'], ['card'], [gateway, 'card'], [gateway.toLowerCase()], []].map((gateways) => ({ gateways })))(
    'acknowledges but ignores non-COD or ambiguous payment: $gateways',
    async ({ gateways }) => {
      await respond(signed(JSON.stringify({ ...order, payment_gateway_names: gateways })), 200, { ok: true })
      noWrite()
    },
  )

  it('uses the shipping phone only if the order phone is absent', async () => {
    const shipping = '+573009876543'
    await respond(signed(JSON.stringify({ ...order, phone: null, shipping_address: { phone: shipping } })), 200, { ok: true })
    expect(upsert).toHaveBeenCalledExactlyOnceWith({ ...record, phone: shipping }, conflict)
  })

  it('normalizes a space-grouped number with an explicit international prefix', async () => {
    await respond(signed(JSON.stringify({ ...order, phone: '+57 300 123 4567' })), 200, { ok: true })
    expect(from).toHaveBeenCalledWith('shopify_cod_orders')
    expect(upsert).toHaveBeenCalledExactlyOnceWith(record, conflict)
  })

  it.each([null, '3001234567', '+57 300 CALL 4567', '+57 300 123 4567 ext 8', '+57\n3001234567', 573001234567])(
    'records unusable phone %s as uncontactable', async (phone) => {
      await respond(signed(JSON.stringify({
        ...order, phone, customer: { phone: order.phone },
        shipping_address: phone === null ? null : { phone: order.phone },
      })), 200, { ok: true })
      expect(upsert).toHaveBeenCalledExactlyOnceWith({ ...record, phone: null, status: 'uncontactable' }, conflict)
    },
  )

  it('uses conflict-ignore for concurrent deliveries without overwriting the first record', async () => {
    const rows = new Map<string, typeof record>()
    upsert.mockImplementation(async (row: typeof record, options: typeof conflict) => {
      expect(options).toEqual(conflict)
      const key = [row.account_id, row.shop_domain, row.shopify_order_id].join('/')
      if (!rows.has(key)) rows.set(key, row)
      return { error: null }
    })
    await Promise.all([
      respond(signed(JSON.stringify(order)), 200, { ok: true }),
      respond(signed(JSON.stringify({ ...order, phone: '+573009876543' })), 200, { ok: true }),
    ])
    expect(upsert).toHaveBeenCalledTimes(2)
    expect([...rows.values()]).toEqual([record])
  })

  it('returns a retryable response without disclosing DB errors', async () => {
    upsert.mockResolvedValue({ error: { message: 'private details' } })
    await respond(signed(JSON.stringify(order)), 503, { error: 'Order intake unavailable' })
    expect(upsert).toHaveBeenCalledExactlyOnceWith(record, conflict)
  })
})
