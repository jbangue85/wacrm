import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { supabaseAdmin } from '@/lib/automations/admin-client'
import { prepareInstallation } from './installation'
import { encrypt } from '@/lib/whatsapp/encryption'
import { orderConfirmationPayload } from '@/lib/whatsapp/order-confirmation-preset'
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components'
import { dispatchInitialConfirmations } from './initial-confirmation-dispatcher'

vi.mock('server-only', () => ({}))

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const account_id = '0adac47d-e798-48b4-8097-d675bcfb0090'
const shop_domain = 'fixture.myshopify.com'
const secret = 'synthetic-app-secret-not-for-real-use'
const token = 'synthetic-meta-token'
const stored = prepareInstallation(account_id, shop_domain, 'cod', secret)
const shop = { ...stored, account_id, shop_domain, confirmation_catalog_client_id: 'a'.repeat(32), confirmation_catalog_secret_fingerprint: stored.app_secret_fingerprint }
const config = { account_id, status: 'connected', id: '68f17aa2-77d3-4116-902b-8655cb82e53d', waba_id: '123', phone_number_id: '456', access_token: encrypt(token) }
const product_id = 'gid://shopify/Product/9007199254740993'
const variant_id = 'gid://shopify/ProductVariant/123'
const candidate = {
  account_id, shop_domain, shopify_order_id: '42', shopify_created_at: '2026-12-01T02:03:04.123456+00:00',
  generation: '4e79291f-9793-46fc-a553-cc4c7ccb02ad', phone: '+15550100100',
  confirmation_snapshot: { first_name: 'Ficticia', product: 'Caja', total: '38000 COP', address: 'Calle Ficticia, CO', items: [{ product_id, variant_id }] },
  catalog_client_id: shop.confirmation_catalog_client_id, shop_secret_fingerprint: stored.app_secret_fingerprint,
  shop_secret_ciphertext_fingerprint: hash(stored.app_secret_ciphertext), whatsapp_config_id: config.id,
  whatsapp_phone_number_id: config.phone_number_id, whatsapp_waba_id: config.waba_id,
  whatsapp_token_fingerprint: hash(config.access_token), meta_template_id: '789', input_fingerprint: 'opaque-fingerprint',
}
const attempt = '0418ac90-fca9-43f3-a8bd-45fca31fda05'
const approved = { ...buildMetaTemplatePayload(orderConfirmationPayload()), status: 'APPROVED', id: '789' }
const image = 'https://cdn.shopify.com/s/files/1/02/03/products/variant.jpg?v=123'
const key = { p_account_id: account_id, p_shop_domain: shop_domain, p_shopify_order_id: '42' }
const authorizeArgs = { ...key, p_generation: candidate.generation,
  p_shopify_created_at: candidate.shopify_created_at, p_input_fingerprint: candidate.input_fingerprint }
const messages = 'https://graph.facebook.com/v21.0/456/messages'
const stats = { scanned: 1, skipped: 0, preflightUnavailable: 0, authorizationUnknown: 0, accepted: 0, failed: 0, unknown: 0, finishUnconfirmed: 0, listUnavailable: false }
const events: string[] = []
const params = vi.fn()
const fetchMock = vi.fn<typeof fetch>()

function result(data: unknown, error: string | null = null) { return { data, error } }
function query(read: () => unknown) {
  const builder = { select: () => builder, maybeSingle: () => builder, retry: (value: boolean) => {
    expect(value).toBe(false)
    return builder
  }, abortSignal: (signal: AbortSignal) => {
    expect(signal).toBeInstanceOf(AbortSignal)
    return builder
  }, match: (value: unknown) => { params(value); return builder },
  then: (resolve: (value: unknown) => void, reject: (error: unknown) => void) => Promise.resolve().then(read).then(resolve, reject) }
  return builder
}

function database({ pages = [[candidate]], shopRow = shop, configRow = config, readError = '', authorization = result(attempt), finish = result(true), beforeAuthorization = () => {} } = {}) {
  let page = 0
  const rpc = vi.fn((name: string, args: unknown) => query(() => {
    events.push(name)
    if (name === 'shopify_list_initial_confirmation') return result(pages[page++] ?? [])
    if (name === 'shopify_authorize_initial_confirmation') {
      beforeAuthorization()
      return authorization
    }
    if (name === 'shopify_finish_initial_confirmation') return finish
    throw new Error(`unexpected rpc ${name}: ${typeof args}`)
  }))
  const from = vi.fn((name: string) => query(() => {
    events.push(name)
    return result(name === 'shopify_cod_installations' ? shopRow : configRow, name === readError ? 'unavailable' : null)
  }))
  return { db: { rpc, from } as unknown as ReturnType<typeof supabaseAdmin>, rpc, from }
}

function providers({ url = image, fallbackUrl = image.replace('variant', 'product'), mime = 'image/jpeg', meta = approved, metaResponse = Response.json({ data: [meta] }), legacyResponse = Response.json({ data: [] }) } = {}) {
  fetchMock.mockResolvedValueOnce(Response.json({ access_token: 'mock-catalog-token', scope: 'read_orders,read_products' }))
    .mockResolvedValueOnce(Response.json({ data: { nodes: [
      { id: product_id, featuredMedia: { __typename: 'MediaImage', image: { url: fallbackUrl } } },
      { id: variant_id, product: { id: product_id }, image: { url } },
    ] } }))
    .mockResolvedValueOnce(new Response(null, { headers: { 'Content-Type': mime, 'Content-Length': '10000' } }))
    .mockResolvedValueOnce(metaResponse)
    .mockResolvedValueOnce(legacyResponse)
}

beforeEach(() => {
  events.length = 0
  fetchMock.mockReset().mockRejectedValue(new Error('unexpected request with private fields'))
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    events.push(init?.method + ' ' + new URL(String(input)).pathname)
    return fetchMock(input, init)
  })
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it.each([true, false])('deadline interruption at later position=%s preserves fairness', async later => {
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 20_000 ? deadline.signal : timeout(ms))
  const earlier = { ...candidate, shopify_order_id: '41', phone: 'invalid' }
  const interrupted = { ...candidate, shopify_order_id: '42' }
  const checkpoint: { current: import('./initial-confirmation-dispatcher').DispatchCursor | null } = { current: null }
  const first = database({ pages: [later ? [earlier, interrupted] : [interrupted]] })
  fetchMock.mockImplementationOnce(() => { deadline.abort(); return new Promise(() => {}) })
  expect(await dispatchInitialConfirmations(first.db, checkpoint)).toMatchObject({ scanned: later ? 2 : 1, skipped: later ? 2 : 1, preflightUnavailable: 1, accepted: 0 })
  expect(checkpoint.current?.p_after_order_id).toBe(later ? '41' : '42')
  expect(first.rpc).toHaveBeenCalledTimes(1)
  vi.restoreAllMocks()
  const next = database({ pages: [[{ ...candidate, shopify_order_id: later ? '42' : '43' }]] })
  providers()
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ id: 'wamid.resumed' }] }))
  expect(await dispatchInitialConfirmations(next.db, checkpoint)).toMatchObject({ scanned: 1, accepted: 1 })
  expect(next.rpc.mock.calls[0][1]).toMatchObject({ p_after_order_id: later ? '41' : '42' })
})

it('resumes past a persistent rejected tenant prefix and sends the next workspace order', async () => {
  const blocked = 'd9e20da4-a2e1-481d-989b-64e0783feaf0'
  const older = Array.from({ length: 15 }, (_, i) => ({ ...candidate, account_id: blocked,
    shopify_order_id: `gid://shopify/Order/${i + 100}`, phone: 'unusable' }))
  const first = database({ pages: [older.slice(0, 5), older.slice(5, 10), older.slice(10)] })
  const checkpoint = { current: null }
  expect(await dispatchInitialConfirmations(first.db, checkpoint)).toMatchObject({ scanned: 15, skipped: 15, accepted: 0 })
  expect(fetchMock).not.toHaveBeenCalled()
  const second = database()
  providers()
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ id: 'wamid.resumed' }] }))
  expect(await dispatchInitialConfirmations(second.db, checkpoint)).toMatchObject({ scanned: 1, accepted: 1 })
  expect(second.rpc).toHaveBeenNthCalledWith(1, 'shopify_list_initial_confirmation', {
    p_limit: 5, p_after_created_at: candidate.shopify_created_at, p_after_account_id: blocked,
    p_after_shop: shop_domain, p_after_order_id: older[14].shopify_order_id,
  })
  expect(fetchMock.mock.calls.filter(([url]) => url === messages)).toHaveLength(1)
  expect(checkpoint.current).toBeNull()
})

it.each(['unapproved', 'image'])('advances beyond persistent %s preflight rejections and wraps', async reason => {
  const older = Array.from({ length: 15 }, (_, i) => ({ ...candidate, shopify_order_id: `gid://shopify/Order/${100 + i}` }))
  const first = database({ pages: [older.slice(0, 5), older.slice(5, 10), older.slice(10)] })
  for (const ignored of older) {
    void ignored
    if (reason === 'unapproved') providers({ meta: { ...approved, status: 'PAUSED' } })
    else {
      fetchMock.mockResolvedValueOnce(Response.json({ access_token: 'mock-catalog-token', scope: 'read_orders,read_products' }))
        .mockResolvedValueOnce(Response.json({ data: { nodes: [
          { id: product_id, featuredMedia: { __typename: 'MediaImage', image: { url: image.replace('.jpg', '.webp') } } },
          { id: variant_id, product: { id: product_id }, image: { url: image.replace('.jpg', '.webp') } },
        ] } }))
    }
  }
  const checkpoint = { current: null }
  expect(await dispatchInitialConfirmations(first.db, checkpoint)).toMatchObject({ scanned: 15, skipped: 15, preflightUnavailable: 0 })
  expect(first.rpc).toHaveBeenCalledTimes(3)
  const second = database()
  providers()
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ id: 'wamid.resumed' }] }))
  expect(await dispatchInitialConfirmations(second.db, checkpoint)).toMatchObject({ scanned: 1, accepted: 1 })
  expect(second.rpc.mock.calls[0][1]).toMatchObject({ p_after_order_id: older[14].shopify_order_id })
  expect(checkpoint.current).toBeNull()
})

it.each(['shopify_cod_installations', 'whatsapp_config'])('reports DB read errors on %s without authorizing', async readError => {
  const { db, rpc } = database({ readError })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1, preflightUnavailable: 1 })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([429, 503])('reports an unavailable image HEAD on HTTP %s without authorization', async status => {
  const { db, rpc } = database()
  providers()
  fetchMock.mockReset().mockResolvedValueOnce(Response.json({ access_token: 'mock-catalog-token', scope: 'read_orders,read_products' }))
    .mockResolvedValueOnce(Response.json({ data: { nodes: [
      { id: product_id, featuredMedia: { __typename: 'MediaImage', image: { url: image } } },
      { id: variant_id, product: { id: product_id }, image: { url: image } },
    ] } })).mockResolvedValueOnce(new Response(null, { status }))
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1, preflightUnavailable: 1 })
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('reports unavailable catalog and Meta verification separately from ordinary skips', async () => {
  const first = database()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect(await dispatchInitialConfirmations(first.db)).toEqual({ ...stats, skipped: 1, preflightUnavailable: 1 })
  const second = database()
  providers()
  fetchMock.mockReset().mockResolvedValueOnce(Response.json({ access_token: 'mock-catalog-token', scope: 'read_orders,read_products' }))
    .mockResolvedValueOnce(Response.json({ data: { nodes: [
      { id: product_id }, { id: variant_id, product: { id: product_id }, image: { url: image } },
    ] } })).mockResolvedValueOnce(new Response(null, { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '100' } }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ data: [] }))
  expect(await dispatchInitialConfirmations(second.db)).toEqual({ ...stats, skipped: 1, preflightUnavailable: 1 })
  expect(first.rpc).toHaveBeenCalledTimes(1)
  expect(second.rpc).toHaveBeenCalledTimes(1)
})

it('renders the exact variant image and signed values, rechecks Meta, authorizes last, and sends exactly once', async () => {
  const { db, rpc } = database()
  providers()
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ id: 'wamid.fake' }] }))
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, accepted: 1 })
  expect(params.mock.calls).toEqual([[{ account_id, shop_domain }], [{ account_id, id: config.id, status: 'connected' }]])
  expect(events).toEqual([
    'shopify_list_initial_confirmation', 'shopify_cod_installations', 'whatsapp_config',
    'POST /admin/oauth/access_token', 'POST /admin/api/2026-01/graphql.json',
    'HEAD /s/files/1/02/03/products/variant.jpg', 'GET /v21.0/123/message_templates', 'GET /v21.0/123/message_templates',
    'shopify_authorize_initial_confirmation', 'POST /v21.0/456/messages', 'shopify_finish_initial_confirmation',
  ])
  expect(String(fetchMock.mock.calls[0][0])).toBe(`https://${shop_domain}/admin/oauth/access_token`)
  expect((fetchMock.mock.calls[0][1]?.body as URLSearchParams).get('client_secret')).toBe(secret)
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).variables.ids).toEqual([product_id, variant_id])
  expect(fetchMock.mock.calls[2][0]).toBe(image)
  expect(fetchMock.mock.calls[3][1]?.headers).toEqual({ Authorization: `Bearer ${token}` })
  const [target, init] = fetchMock.mock.calls[5]
  expect(target).toBe(messages)
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } })
  expect(JSON.parse(String(init?.body))).toEqual({
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '15550100100', type: 'template',
    template: { name: 'mokka_confirmacion_con_imagen_v2', language: { code: 'es' }, components: [
      { type: 'header', parameters: [{ type: 'image', image: { link: image } }] },
      { type: 'body', parameters: ['Ficticia', 'Caja', '38000 COP', 'Calle Ficticia, CO'].map(text => ({ type: 'text', text })) },
    ] },
  })
  expect(rpc).toHaveBeenNthCalledWith(2, 'shopify_authorize_initial_confirmation', authorizeArgs)
  expect(rpc).toHaveBeenNthCalledWith(3, 'shopify_finish_initial_confirmation',
    { ...key, p_attempt_id: attempt, p_status: 'accepted', p_provider_message_id: 'wamid.fake' })
})

it('sends the verified legacy name only for the same saved ID when the prefixed lookup is unavailable', async () => {
  const { db, rpc } = database()
  providers({ metaResponse: new Response(null, { status: 503 }),
    legacyResponse: Response.json({ data: [{ ...approved, name: 'confirmacion_con_imagen_v2' }] }) })
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ id: 'wamid.legacy' }] }))
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, accepted: 1 })
  expect(new URL(String(fetchMock.mock.calls[4][0])).searchParams.get('name')).toBe('confirmacion_con_imagen_v2')
  expect(JSON.parse(String(fetchMock.mock.calls[5][1]?.body)).template.name).toBe('confirmacion_con_imagen_v2')
  expect(rpc).toHaveBeenNthCalledWith(2, 'shopify_authorize_initial_confirmation', authorizeArgs)
  expect(fetchMock.mock.calls.filter(([url]) => url === messages)).toHaveLength(1)
})

it.each([
  ['unavailable', new Response(null, { status: 503 })],
  ['malformed', Response.json({ data: [{ ...approved, id: null }] })],
  ['paused', Response.json({ data: [{ ...approved, status: 'PAUSED' }] })],
])('does not authorize or send when legacy is absent and the prefixed lookup is %s', async (_label, response) => {
  const { db, rpc } = database()
  providers({ metaResponse: response })
  expect(await dispatchInitialConfirmations(db)).toMatchObject({ skipped: 1, accepted: 0 })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(fetchMock).toHaveBeenCalledTimes(5)
  expect(fetchMock.mock.calls.filter(([url]) => url === messages)).toHaveLength(0)
})

it('does not authorize or send when neither name has the saved ID', async () => {
  const { db, rpc } = database()
  providers({ meta: { ...approved, id: '987' },
    legacyResponse: Response.json({ data: [{ ...approved, id: '654', name: 'confirmacion_con_imagen_v2' }] }) })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1 })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(fetchMock.mock.calls.filter(([url]) => url === messages)).toHaveLength(0)
})

it.each([
  { account_id: 'another-tenant' }, { shop_domain: 'other.myshopify.com' }, { app_secret_fingerprint: 'different' },
  { app_secret_ciphertext: 'rotated' }, { confirmation_catalog_secret_fingerprint: 'changed' }, { confirmation_catalog_client_id: 'b'.repeat(32) },
])('does not use mismatched installation %j', async fields => {
  const { db, rpc } = database({ shopRow: { ...shop, ...fields } })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1 })
  expect(fetchMock).not.toHaveBeenCalled()
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each([
  { id: 'other-config' }, { waba_id: '999' }, { phone_number_id: '777' }, { account_id: 'other-tenant' },
  { access_token: encrypt(token) }, { status: 'not-connected' },
])('does not use mismatched WhatsApp config %j', async fields => {
  const { db, rpc } = database({ configRow: { ...config, ...fields } })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1 })
  expect(fetchMock).not.toHaveBeenCalled()
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each([
  [{ url: image.replace('.jpg', '.webp') }, 2], [{ mime: 'image/gif' }, 3],
  [{ url: 'https://elsewhere.example.test/private.jpg', fallbackUrl: 'https://elsewhere.example.test/product.jpg' }, 2],
  [{ meta: { ...approved, status: 'PAUSED' } }, 5],
] as const)('skips unsuitable images or templates %j before authorization', async (provider, calls) => {
  const { db, rpc } = database()
  providers(provider)
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1 })
  expect(fetchMock).toHaveBeenCalledTimes(calls)
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('passes the complete cursor unchanged after a page of unsuitable candidates', async () => {
  const unsuitable = Array.from({ length: 5 }, (_, i) => ({ ...candidate, phone: 'invalid', shopify_order_id: String(i) }))
  const { db, rpc } = database({ pages: [unsuitable, [candidate]] })
  providers({ url: image.replace('.jpg', '.png'), mime: 'image/png' })
  fetchMock.mockResolvedValueOnce(Response.json({ messages: [{ id: 'wamid.fake' }] }))
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, scanned: 6, skipped: 5, accepted: 1 })
  expect(rpc).toHaveBeenNthCalledWith(1, 'shopify_list_initial_confirmation', { p_limit: 5 })
  expect(rpc).toHaveBeenNthCalledWith(2, 'shopify_list_initial_confirmation', {
    p_limit: 5, p_after_created_at: candidate.shopify_created_at, p_after_account_id: account_id,
    p_after_shop: shop_domain, p_after_order_id: '4',
  })
})

it.each([null, undefined, 'malformed', { data: attempt, error: 'private DB error' }])('does not send or retry without positive authorization: %j', async data => {
  const { db, rpc } = database({ authorization: data && typeof data === 'object' ? data : result(data) })
  providers()
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, ...(data === null ? { skipped: 1 } : { authorizationUnknown: 1 }) })
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(fetchMock).toHaveBeenCalledTimes(5)
})

it('does not send if a positive authorization result arrives after its deadline', async () => {
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 20_000 ? deadline.signal : timeout(ms))
  const { db, rpc } = database({ beforeAuthorization: () => deadline.abort() })
  providers()
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, authorizationUnknown: 1 })
  expect(rpc).toHaveBeenCalledTimes(2)
  expect(fetchMock).toHaveBeenCalledTimes(5)
})

it('still finalizes unknown when the single POST times out', async () => {
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms === 5_000 && fetchMock.mock.calls.length === 5 ? deadline.signal : timeout(ms))
  const { db, rpc } = database()
  providers()
  fetchMock.mockImplementationOnce(() => {
    deadline.abort()
    return new Promise(() => {})
  })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, unknown: 1 })
  expect(rpc).toHaveBeenNthCalledWith(3, 'shopify_finish_initial_confirmation',
    { ...key, p_attempt_id: attempt, p_status: 'unknown', p_provider_message_id: null })
  expect(fetchMock).toHaveBeenCalledTimes(6)
})

it('rejects unrenderable signed body values before network preflight', async () => {
  const { db, rpc } = database({ pages: [[{ ...candidate,
    confirmation_snapshot: { ...candidate.confirmation_snapshot, address: 'extra\nline' },
  }]] })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, skipped: 1 })
  expect(rpc).toHaveBeenCalledTimes(1)
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each([
  ['network error', () => { throw new Error('private ref') }, 'unknown'],
  ['malformed success', () => new Response('{'), 'unknown'],
  ['invalid ID', () => Response.json({ messages: [{ id: 'bad id' }] }), 'unknown'],
  ['inconsistent success', () => Response.json({ messages: [{ id: 'wamid.fake' }], error: { code: 190 } }), 'unknown'],
  ['redirect', () => new Response(null, { status: 302 }), 'unknown'],
  ['rate limit', () => Response.json({ error: { code: 130429 } }, { status: 429 }), 'unknown'],
  ['server error', () => Response.json({ error: { code: 190 } }, { status: 503 }), 'unknown'],
  ['definitive rejection', () => Response.json({ error: { code: 132001 } }, { status: 400 }), 'failed'],
] as const)('settles %s once without retry, including if finish is unconfirmed', async (_name, response, status) => {
  const { db, rpc } = database({ pages: [[candidate], []], finish: result(false) })
  providers()
  fetchMock.mockImplementationOnce(async () => response())
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, [status]: 1, finishUnconfirmed: 1 })
  expect(rpc).toHaveBeenNthCalledWith(3, 'shopify_finish_initial_confirmation',
    { ...key, p_attempt_id: attempt, p_status: status, p_provider_message_id: null })
  expect(await dispatchInitialConfirmations(db)).toEqual({ ...stats, scanned: 0 })
  expect(fetchMock.mock.calls.filter(([url]) => url === messages)).toHaveLength(1)
})
