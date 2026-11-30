import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveConfirmationProductImage } from './confirmation-product-image'

const accountId = '11111111-1111-1111-1111-111111111111'
const shop = 'fixture.myshopify.com'
const binding = {
  accountId, shop, clientId: '11112222333344445555666677778888',
  appSecret: 'synthetic-shopify-image-secret-for-tests-only',
}
const productId = 'gid://shopify/Product/90071992547409931'
const variantId = 'gid://shopify/ProductVariant/90071992547409932'
const otherProductId = 'gid://shopify/Product/42'
const items = [
  { product_id: productId, variant_id: variantId, image_url: 'https://untrusted.test/signed-webhook.png' },
  { product_id: otherProductId, variant_id: 'gid://shopify/ProductVariant/43' },
]
const order = { accountId, shop, items }
const productUrl = 'https://cdn.shopify.com/s/files/1/0001/0002/products/first-product.png?v=123'
const variantUrl = 'https://cdn.shopify.com/s/files/1/0001/0002/files/first-variant.jpg?v=456'
const product = { id: productId, featuredMedia: { __typename: 'MediaImage', image: { url: productUrl } } }
const variant = { id: variantId, product: { id: productId }, image: { url: variantUrl } }
const grant = (scope = 'read_orders, read_products', access_token = 'synthetic-admin-token') =>
  Response.json({ scope, access_token })
const media = (...nodes: unknown[]) => Response.json({ data: { nodes } })
const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected outbound call'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('requests only the exact first signed IDs and returns the variant image without exposing credentials', async () => {
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(media(product, variant))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: true, url: variantUrl })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  const [[grantUrl, grantInit], [apiUrl, apiInit]] = fetchMock.mock.calls
  expect(grantUrl).toBe(`https://${shop}/admin/oauth/access_token`)
  expect(apiUrl).toBe(`https://${shop}/admin/api/2026-01/graphql.json`)
  const safeOptions = { method: 'POST', redirect: 'manual', cache: 'no-store', credentials: 'omit' }
  expect(grantInit).toMatchObject({
    ...safeOptions, headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: binding.clientId, client_secret: binding.appSecret }),
    signal: expect.any(AbortSignal),
  })
  expect(apiInit).toMatchObject({
    ...safeOptions, headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': 'synthetic-admin-token' },
    signal: grantInit?.signal,
  })
  const { query, variables } = JSON.parse(String(apiInit?.body))
  expect(variables).toEqual({ ids: [productId, variantId] })
  expect(query).toMatch(/nodes\(ids: \$ids\)/)
  expect(query).toMatch(/featuredMedia\s*\{[^}]*\.\.\. on MediaImage\s*\{\s*image\s*\{\s*url/)
  expect(query).toMatch(/\.\.\. on ProductVariant\s*\{\s*id\s*product\s*\{\s*id\s*\}\s*image\s*\{\s*url/)
  expect(String(apiInit?.body)).not.toContain('untrusted.test')
})

it('accepts effective write scopes and falls back only to the verified product if the variant has no image', async () => {
  fetchMock.mockResolvedValueOnce(grant('write_orders, write_products'))
    .mockResolvedValueOnce(media(product, { ...variant, image: null }))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: true, url: productUrl })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('looks up only the first product when its signed variant ID is absent', async () => {
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(media(product))
  await expect(resolveConfirmationProductImage({ ...order, items: [{ ...items[0], variant_id: null }, items[1]] }, binding))
    .resolves.toEqual({ ok: true, url: productUrl })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).variables).toEqual({ ids: [productId] })
})

it.each([
  { ...binding, accountId: '22222222-2222-2222-2222-222222222222' },
  { ...binding, shop: 'another.myshopify.com' },
  { ...binding, clientId: 'https://example.test' },
  { ...binding, appSecret: 'short' },
])('rejects mismatched or malformed credential bindings before making an HTTPS request', async (credentials) => {
  await expect(resolveConfirmationProductImage(order, credentials)).resolves.toEqual({ ok: false, reason: 'invalid_binding' })
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each(['Fixture.myshopify.com', `${shop}:443`, `${shop}/`, `${shop}.evil.test`, `evil.test@${shop}`, ` ${shop}`])(
  'rejects a noncanonical shop even if it agrees with the binding: %s', async (invalidShop) => {
    await expect(resolveConfirmationProductImage({ ...order, shop: invalidShop }, { ...binding, shop: invalidShop }))
      .resolves.toEqual({ ok: false, reason: 'invalid_binding' })
    expect(fetchMock).not.toHaveBeenCalled()
  },
)

it.each([
  { invalidItems: [] },
  { invalidItems: [{ ...items[0], product_id: null }, items[1]] },
  { invalidItems: [{ ...items[0], product_id: 'gid://shopify/Product/1?x=2' }, items[1]] },
  { invalidItems: [{ ...items[0], variant_id: productId }, items[1]] },
])('does not skip an unusable first item or rewrite its IDs', async ({ invalidItems }) => {
  await expect(resolveConfirmationProductImage({ ...order, items: invalidItems }, binding))
    .resolves.toEqual({ ok: false, reason: 'invalid_item' })
  expect(fetchMock).not.toHaveBeenCalled()
})

it.each(['read_orders', 'read_orders,read_products_extra', 'read_products'])('requires effective product and order reads: %s', async (scope) => {
  fetchMock.mockResolvedValueOnce(grant(scope))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: false, reason: 'missing_scope' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it.each([
  [() => grant(undefined, '  '), 'grant_rejected'],
  [() => new Response('secret response', { status: 403 }), 'grant_rejected'],
  [() => Response.json({ scope: 'read_orders,read_products', access_token: 'synthetic-admin-token' }, { status: 201 }), 'grant_rejected'],
  [() => Response.json({ scope: 'read_orders,read_products', access_token: 'synthetic-admin-token' }, { status: 206 }), 'grant_rejected'],
  [() => new Response('secret response', { status: 429 }), 'unavailable'],
  [() => new Response('secret response', { status: 500 }), 'unavailable'],
  [() => new Response('{'), 'unavailable'],
  [() => Response.redirect('https://another.myshopify.com/'), 'grant_rejected'],
] as const)('does not use a malformed or rejected grant', async (response, reason) => {
  fetchMock.mockResolvedValueOnce(response())
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: false, reason })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})

it.each([
  [null, variant],
  [{ ...product, id: otherProductId }, variant],
  [product, null],
  [product, { ...variant, id: 'gid://shopify/ProductVariant/43' }],
  [product, { ...variant, product: { id: otherProductId } }],
  [{ ...product, featuredMedia: { __typename: 'Video', image: { url: productUrl } } }, { ...variant, image: null }],
])('fails closed when media or the requested product/variant relationship cannot be verified', async (foundProduct, foundVariant) => {
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(media(foundProduct, foundVariant))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: false, reason: 'image_not_available' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('preserves an uppercase extension on a verified product fallback', async () => {
  const url = 'https://cdn.shopify.com/s/files/1/0001/products/first.JPG?v=123'
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(media(
    { ...product, featuredMedia: { ...product.featuredMedia, image: { url } } }, { ...variant, image: null },
  ))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: true, url })
})

it.each([
  'http://cdn.shopify.com/s/files/1/0001/files/foo.png',
  'https://cdn.shopify.com.evil.test/s/files/1/0001/files/foo.png',
  'https://user:secret@cdn.shopify.com/s/files/1/0001/files/foo.png',
  'https://cdn.shopify.com:443/s/files/1/0001/files/foo.png',
  'https://cdn.shopify.com/s/files/1/0001/files/foo.png?token=private',
  'https://cdn.shopify.com/s/files/1/0001/files/foo.png#private',
  'https://cdn.shopify.com/s/files/1/0001/files/%2e%2e%2ffoo.png',
  'https://cdn.shopify.com/s/files/1/0001/files/foo.svg',
  'https://cdn.shopify.com/private/foo.png',
])('never returns or requests an unsafe catalog image URL: %s', async (url) => {
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(media(
    { ...product, featuredMedia: { ...product.featuredMedia, image: { url } } }, { ...variant, image: { url } },
  ))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: false, reason: 'image_not_available' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it.each([
  () => Response.json({ data: { nodes: [product, variant] }, errors: [{ message: 'private detail' }] }),
  () => Response.json({ data: { nodes: [product, variant] } }, { status: 206 }),
  () => new Response('{'),
  () => Response.redirect('https://evil.test/'),
])('fails closed on upstream GraphQL failures and does not expose responses', async (response) => {
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(response())
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: false, reason: 'unavailable' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('uses one fixed timeout budget and returns a fixed failure when the request aborts', async () => {
  const controller = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
  fetchMock.mockResolvedValueOnce(grant()).mockImplementationOnce(async (_url, options) => {
    controller.abort(new Error('private network detail'))
    options?.signal?.throwIfAborted()
    throw new Error('Expected AbortSignal')
  })
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: false, reason: 'unavailable' })
  expect(timeout).toHaveBeenCalledExactlyOnceWith(5_000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls.map(([, options]) => options?.signal)).toEqual([controller.signal, controller.signal])
})

it('uses a fresh grant for every lookup rather than retaining a previous access token', async () => {
  fetchMock.mockResolvedValueOnce(grant()).mockResolvedValueOnce(media(product, variant))
    .mockResolvedValueOnce(grant(undefined, 'different-token')).mockResolvedValueOnce(media(product, variant))
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: true, url: variantUrl })
  await expect(resolveConfirmationProductImage(order, binding)).resolves.toEqual({ ok: true, url: variantUrl })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(fetchMock.mock.calls[2][0]).toBe(`https://${shop}/admin/oauth/access_token`)
  expect(fetchMock.mock.calls[3][1]?.headers).toMatchObject({ 'X-Shopify-Access-Token': 'different-token' })
})
