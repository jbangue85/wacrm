import { createHash, createHmac } from 'node:crypto'
import { prepareInstallation } from '@/lib/shopify/installation'
import { encrypt } from '@/lib/whatsapp/encryption'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from './route'

const { from, select, match, maybeSingle, upsert } = vi.hoisted(() => ({
  from: vi.fn(), select: vi.fn(), match: vi.fn(), maybeSingle: vi.fn(), upsert: vi.fn(),
}))
vi.mock('@/lib/automations/admin-client', () => ({ supabaseAdmin: () => ({ from }) }))

const secret = 'fixture-not-live-0170b72394ae48e2'
const otherSecret = 'fixture-not-live-9db5bc5187989a3f'
const otherShop = 'other-fixture.myshopify.com'
const otherAccount = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const otherGateway = 'Pago contra entrega'
const shop = 'orders-fixture.myshopify.com'
const account = '11111111-2222-4333-8444-555555555555'
const gateway = 'Cash on Delivery (COD)'
const upstreamCreatedAt = '2024-02-29T23:45:12.123456-05:00'
const upstreamCreatedAtUtc = '2024-03-01T04:45:12.123456Z'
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
  shopify_created_at: null as string | null,
  phone: order.phone,
  status: 'pending',
  confirmation_snapshot: null as unknown,
}
const details = {
  created_at: upstreamCreatedAt,
  shipping_address: {
    first_name: '  Ana   María ', last_name: 'Not needed', company: 'Not needed',
    address1: ' Calle 10  # 20-30 ', address2: ' Apto. 301 ', city: ' Medellín ',
    province: ' Antioquia ', zip: ' 050001 ', country_code: 'co',
  },
  customer: { first_name: 'Not the shipping recipient' },
  line_items: [
    { name: ' Camiseta   Azul ', quantity: 2, product_id: 123, variant_id: '9007199254740993', image: { src: 'https://unused.example' } },
    { name: 'Gorra', quantity: 1, product_id: '456', variant_id: null },
  ],
  total_price: '100.00', currency: 'USD',
  total_price_set: { presentment_money: { amount: '400123.50', currency_code: 'COP' } },
  note: 'Not needed',
}
const snapshot = {
  first_name: 'Ana María',
  product: '2 × Camiseta Azul, Gorra',
  total: '400123.50 COP',
  address: 'Calle 10 # 20-30, Apto. 301, Medellín, Antioquia, 050001, CO',
  items: [
    { product_id: 'gid://shopify/Product/123', variant_id: 'gid://shopify/ProductVariant/9007199254740993' },
    { product_id: 'gid://shopify/Product/456', variant_id: null },
  ],
}
const conflict = {
  onConflict: 'account_id,shop_domain,shopify_order_id',
  ignoreDuplicates: true,
}

function signed(raw: string, overrides: Record<string, string> = {}, signer = secret) {
  return new Request('https://example.test/api/shopify/webhook', {
    method: 'POST',
    body: raw,
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': createHmac('sha256', signer).update(raw).digest('base64'),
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
  expect(upsert).not.toHaveBeenCalled()
  expect(from.mock.calls.every(([table]) => table === 'shopify_cod_installations')).toBe(true)
}

function binding(accountId: string, domain: string, gateway: string, secret: string) {
  const context = JSON.stringify(['shopify-cod-v1', accountId, domain])
  return {
    account_id: accountId, shop_domain: domain, cod_gateway: gateway,
    app_secret_ciphertext: encrypt(`${context}\n${secret}`),
    app_secret_fingerprint: createHash('sha256').update(secret).digest('hex'),
  }
}

const first = binding(account, shop, gateway, secret)
const second = {
  account_id: otherAccount,
  shop_domain: otherShop,
  ...prepareInstallation(otherAccount, otherShop, otherGateway, otherSecret),
}

describe('POST /api/shopify/webhook', () => {
  beforeEach(() => {
    vi.stubEnv('SHOPIFY_APP_SECRET', '')
    vi.stubEnv('SHOPIFY_SHOP_DOMAIN', '')
    vi.stubEnv('SHOPIFY_CRM_ACCOUNT_ID', '')
    vi.stubEnv('SHOPIFY_COD_GATEWAY', '')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    from.mockImplementation((table) => table === 'shopify_cod_installations' ? { select } : { upsert })
    select.mockReturnValue({ match })
    match.mockReturnValue({ maybeSingle })
    maybeSingle.mockReset().mockImplementation(async () => ({
      data: [first, second].find(({ shop_domain }) => shop_domain === match.mock.lastCall?.[0].shop_domain) ?? null,
      error: null,
    }))
    upsert.mockReset().mockResolvedValue({ error: null })
  })

  afterEach(() => {
    expect(console.warn).not.toHaveBeenCalled()
    expect(console.log).not.toHaveBeenCalled()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('authenticates the exact bytes and persists only the account-scoped order fields', async () => {
    await respond(signed(`\n${JSON.stringify(order, null, 2)}\n`), 200, { ok: true })
    expect(from.mock.calls).toEqual([['shopify_cod_installations'], ['shopify_cod_orders']])
    expect(match).toHaveBeenCalledExactlyOnceWith({ shop_domain: shop })
    expect(upsert).toHaveBeenCalledExactlyOnceWith(record, conflict)
  })

  it('stores the signed Shopify creation time as UTC, not receipt time', async () => {
    await respond(signed(JSON.stringify({ ...order, created_at: upstreamCreatedAt })), 200, { ok: true })
    expect(upsert).toHaveBeenCalledExactlyOnceWith({ ...record, shopify_created_at: upstreamCreatedAtUtc }, conflict)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('stores only the four normalized template values and exact catalog IDs from authenticated COD', async () => {
    const raw = JSON.stringify({ ...order, ...details, confirmation_snapshot: { address: 'Untrusted shape' } })
      .replace('"9007199254740993"', '9007199254740993')
    await respond(signed(raw), 200, { ok: true })
    expect(from.mock.calls).toEqual([['shopify_cod_installations'], ['shopify_cod_orders']])
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      ...record, shopify_created_at: upstreamCreatedAtUtc, confirmation_snapshot: snapshot,
    }, conflict)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('accepts exact shop money only when no differing presentment currency is declared and keeps unknown IDs null', async () => {
    const raw = JSON.stringify({
      ...order, ...details,
      shipping_address: { first_name: 'Ana', address1: 'Calle 1', city: 'Bogotá', country_code: 'CO' },
      total_price_set: undefined, presentment_currency: 'USD', total_price: '1234567890123456.1234',
      line_items: [{ name: 'Gorra', quantity: 1, product_id: 'https://unused.example', variant_id: '0' }],
    })
    await respond(signed(raw), 200, { ok: true })
    expect(upsert).toHaveBeenCalledExactlyOnceWith({
      ...record, shopify_created_at: upstreamCreatedAtUtc,
      confirmation_snapshot: {
        first_name: 'Ana', product: 'Gorra', total: '1234567890123456.1234 USD',
        address: 'Calle 1, Bogotá, CO', items: [{ product_id: null, variant_id: null }],
      },
    }, conflict)
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([
    { shipping_address: { ...details.shipping_address, first_name: '' } },
    { shipping_address: { ...details.shipping_address, address2: 'x'.repeat(385) } },
    { shipping_address: { ...details.shipping_address, address1: 'x'.repeat(360) } }, // Only the joined address exceeds the limit.
    { shipping_address: { ...details.shipping_address, city: 'Medellín\u0000' } },
    { shipping_address: { ...details.shipping_address, country_code: null } },
    { shipping_address: { ...details.shipping_address, first_name: '\ud800' } },
    { total_price_set: { presentment_money: { amount: '1.23456', currency_code: 'COP' } } },
    { total_price_set: { presentment_money: { amount: 123, currency_code: 'COP' } } },
    { total_price_set: undefined, presentment_currency: 'COP' },
    { line_items: [...details.line_items, { name: 'Broken line' }] },
    { line_items: [{ ...details.line_items[0], name: 'x'.repeat(257) }] },
    { line_items: Array(11).fill(details.line_items[0]) },
  ])('stores no partial snapshot and preserves intake for incomplete or excessive data: %j', async (patch) => {
    await respond(signed(JSON.stringify({ ...order, ...details, ...patch })), 200, { ok: true })
    expect(upsert).toHaveBeenCalledExactlyOnceWith({ ...record, shopify_created_at: upstreamCreatedAtUtc }, conflict)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('does not retain confirmation details without a usable phone or signed creation time', async () => {
    await respond(signed(JSON.stringify({ ...order, ...details, phone: null })), 200, { ok: true })
    await respond(signed(JSON.stringify({ ...order, ...details, created_at: null })), 200, { ok: true })
    expect(upsert.mock.calls).toEqual([
      [{ ...record, shopify_created_at: upstreamCreatedAtUtc, phone: null, status: 'uncontactable' }, conflict],
      [record, conflict],
    ])
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([
    undefined, null, 1709240712,
    '2024-02-29T23:45:12', // no timezone
    '2024-02-29 23:45:12Z', // no T separator
    '2024-02-29T23:45:12Z\n', // trailing whitespace
    '2023-02-29T23:45:12Z', // not a leap year
    '2024-04-31T23:45:12-05:00', // would roll into May
    '2024-02-29T24:00:00Z', // would roll over to the next day
    '2024-02-29T23:45:12+01:60', // invalid offset
  ])('records null without rejecting a missing or malformed creation time: %j', async (created_at) => {
    await respond(signed(JSON.stringify({ ...order, created_at })), 200, { ok: true })
    expect(upsert).toHaveBeenCalledExactlyOnceWith(record, conflict)
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([
    ['legacy', { ...first, cod_gateway: null, app_secret_ciphertext: null, app_secret_fingerprint: null }],
    ['legacy ciphertext format', { ...first, app_secret_ciphertext: `${'0'.repeat(32)}:${'0'.repeat(64)}` }],
    ['tampered ciphertext tag', { ...first, app_secret_ciphertext: `${first.app_secret_ciphertext.slice(0, -1)}${first.app_secret_ciphertext.endsWith('0') ? '1' : '0'}` }],
    ['wrong account for the ciphertext', { ...first, account_id: otherAccount }],
    ['mismatched fingerprint', { ...first, app_secret_fingerprint: second.app_secret_fingerprint }],
    ['invalid gateway', { ...first, cod_gateway: 'manual' }],
  ] as const)('refuses COD intake with an unusable binding: %s', async (_, row) => {
    maybeSingle.mockResolvedValue({ data: row, error: null })
    await respond(signed(JSON.stringify(order)), 401, { error: 'Unauthorized' })
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[shopify webhook] Unusable installation')
    noWrite()
  })

  it('authenticates each company independently with its own gateway and keeps duplicate IDs tenant-scoped', async () => {
    const rows = new Map<string, typeof record>()
    upsert.mockImplementation(async (row: typeof record, options: typeof conflict) => {
      expect(options).toEqual(conflict)
      const key = [row.account_id, row.shop_domain, row.shopify_order_id].join('/')
      if (!rows.has(key)) rows.set(key, row)
      return { error: null }
    })
    const signOther = (patch = {}) => signed(JSON.stringify({
      ...order, payment_gateway_names: [otherGateway], account_id: account, shop_domain: shop, ...patch,
    }), { 'x-shopify-shop-domain': otherShop }, otherSecret)
    await respond(signed(JSON.stringify(order)), 200, { ok: true })
    await respond(signOther(), 200, { ok: true })
    await respond(signOther({ phone: '+573009876543' }), 200, { ok: true })
    await respond(signOther({ payment_gateway_names: [gateway] }), 200, { ok: true })
    // The same secret has the same unique DB key even when encrypted for a different binding.
    expect(prepareInstallation(otherAccount, otherShop, otherGateway, secret).app_secret_fingerprint)
      .toBe(first.app_secret_fingerprint)
    expect(match.mock.calls).toEqual([
      [{ shop_domain: shop }], [{ shop_domain: otherShop }],
      [{ shop_domain: otherShop }], [{ shop_domain: otherShop }],
    ])
    expect(upsert).toHaveBeenCalledTimes(3)
    expect([...rows.values()]).toEqual([record, { ...record, account_id: otherAccount, shop_domain: otherShop }])
    expect(console.error).not.toHaveBeenCalled()
  })

  it.each([otherShop, 'unknown-shop.myshopify.com'])(
    'rejects an unsigned shop header change to %s without parsing the body or modifying storage', async (domain) => {
      await respond(signed('{', { 'x-shopify-shop-domain': domain }), 401, { error: 'Unauthorized' })
      expect(match).toHaveBeenCalledExactlyOnceWith({ shop_domain: domain })
      expect(console.error).not.toHaveBeenCalled()
      noWrite()
    },
  )

  it('returns a retryable response without disclosing binding read errors', async () => {
    maybeSingle.mockResolvedValue({ data: null, error: { message: 'private details' } })
    await respond(signed(JSON.stringify(order)), 503, { error: 'Order intake unavailable' })
    expect(from).toHaveBeenCalledExactlyOnceWith('shopify_cod_installations')
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[shopify webhook] Installation lookup failed')
    noWrite()
  })

  it.each([
    ['x-shopify-hmac-sha256', ''],
    ['x-shopify-hmac-sha256', 'A'.repeat(43) + '='],
    ['x-shopify-shop-domain', shop.toUpperCase()],
    ['x-shopify-topic', 'orders/updated'],
  ])('does not persist unauthorized deliveries: %s = %s', async (header, value) => {
    await respond(signed(JSON.stringify({ ...order, ...details }), { [header]: value }), 401, {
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
      await respond(signed(JSON.stringify({ ...order, ...details, payment_gateway_names: gateways })), 200, { ok: true })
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
      respond(signed(JSON.stringify({ ...order, created_at: upstreamCreatedAt })), 200, { ok: true }),
      respond(signed(JSON.stringify({ ...order, ...details, phone: '+573009876543' })), 200, { ok: true }),
    ])
    expect(upsert).toHaveBeenCalledTimes(2)
    expect(upsert).toHaveBeenNthCalledWith(2, {
      ...record, shopify_created_at: upstreamCreatedAtUtc, phone: '+573009876543', confirmation_snapshot: snapshot,
    }, conflict)
    expect([...rows.values()]).toEqual([{ ...record, shopify_created_at: upstreamCreatedAtUtc }])
    expect(console.error).not.toHaveBeenCalled()
  })

  it('returns a retryable response without disclosing DB errors', async () => {
    upsert.mockResolvedValue({ error: { message: 'private details' } })
    await respond(signed(JSON.stringify(order)), 503, { error: 'Order intake unavailable' })
    expect(upsert).toHaveBeenCalledExactlyOnceWith(record, conflict)
    expect(console.error).toHaveBeenCalledExactlyOnceWith('[shopify webhook] Order write failed')
  })
})
