import { SHOP_DOMAIN } from '@/lib/shopify/installation'
import { isShopifyClientId } from '@/lib/shopify/shop-ownership'

const ACCOUNT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const APP_SECRET = /^[!-~]{32,256}$/
const PRODUCT_ID = /^gid:\/\/shopify\/Product\/[1-9][0-9]{0,19}$/
const VARIANT_ID = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/
const TIMEOUT_MS = 5_000
const SHOPIFY_API_VERSION = '2026-01'

// Only public catalog paths, raster image filenames, and Shopify's numeric asset version.
const CDN_IMAGE = /^https:\/\/cdn\.shopify\.com\/s\/files\/1\/(?:[0-9]+\/)+(?:products|files)\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.([a-zA-Z]+)(?:\?v=[0-9]+)?$/
const IMAGE_EXTENSION = /^(?:jpe?g|png|gif|webp|avif)$/i
const MEDIA_QUERY = `query ConfirmationProductImage($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Product {
      id
      featuredMedia {
        __typename
        ... on MediaImage { image { url } }
      }
    }
    ... on ProductVariant {
      id
      product { id }
      image { url }
    }
  }
}`

type LookupOrder = {
  accountId: string
  shop: string
  items: readonly { product_id: string | null; variant_id: string | null }[]
}

type CatalogCredentials = { shop: string; clientId: string; appSecret: string }
type ImageBinding = CatalogCredentials & { accountId: string }
type GrantFailure = 'grant_rejected' | 'missing_scope' | 'unavailable'
type CatalogGrant = { ok: true; token: string } | { ok: false; reason: GrantFailure }

type ImageResult = { ok: true; url: string } | {
  ok: false
  reason: GrantFailure | 'invalid_binding' | 'invalid_item' | 'image_not_available'
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function publicImage(value: unknown): string | undefined {
  const url = record(value)?.url
  if (typeof url !== 'string' || url.length > 2048) return undefined
  const extension = CDN_IMAGE.exec(url)?.[1]
  return extension && IMAGE_EXTENSION.test(extension) ? url : undefined
}

function validCatalogCredentials({ shop, clientId, appSecret }: CatalogCredentials) {
  return typeof shop === 'string' && SHOP_DOMAIN.test(shop) && isShopifyClientId(clientId) &&
    typeof appSecret === 'string' && APP_SECRET.test(appSecret)
}

function requestOptions() {
  return {
    method: 'POST', redirect: 'manual', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(TIMEOUT_MS),
  } as const satisfies RequestInit
}

async function requestCatalogGrant({ shop, clientId, appSecret }: CatalogCredentials, options: RequestInit): Promise<CatalogGrant> {
  const grant = await fetch(`https://${shop}/admin/oauth/access_token`, {
    ...options,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: appSecret }),
  })
  if (grant.status !== 200 || grant.redirected) {
    void grant.body?.cancel().catch(() => {})
    return { ok: false, reason: grant.status === 429 || grant.status >= 500 ? 'unavailable' : 'grant_rejected' }
  }
  const authorization = record(await grant.json())
  const token = authorization?.access_token
  if (typeof token !== 'string' || !token.trim() || token !== token.trim()) return { ok: false, reason: 'grant_rejected' }

  const scope = typeof authorization?.scope === 'string' ? authorization.scope.split(',').map(value => value.trim()) : []
  const canRead = (resource: 'orders' | 'products') => scope.includes(`read_${resource}`) || scope.includes(`write_${resource}`)
  if (!canRead('orders') || !canRead('products')) return { ok: false, reason: 'missing_scope' }
  return { ok: true, token }
}

/** Server only: prove both effective read scopes without returning the access token. */
export async function verifyConfirmationCatalogAccess(credentials: CatalogCredentials): Promise<'verified' | GrantFailure> {
  if (!validCatalogCredentials(credentials)) return 'grant_rejected'
  try {
    const grant = await requestCatalogGrant(credentials, requestOptions())
    return grant.ok ? 'verified' : grant.reason
  } catch {
    return 'unavailable'
  }
}

/** Server only: use the stored signed item IDs and a trusted account/shop credential binding, never browser input. */
export async function resolveConfirmationProductImage(order: LookupOrder, binding: ImageBinding): Promise<ImageResult> {
  const { accountId, shop } = binding
  if (
    typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId) || accountId !== order.accountId ||
    shop !== order.shop || !validCatalogCredentials(binding)
  ) return { ok: false, reason: 'invalid_binding' }

  const item = order.items[0]
  if (!item || typeof item.product_id !== 'string' || !PRODUCT_ID.test(item.product_id) ||
      (item.variant_id !== null && (typeof item.variant_id !== 'string' || !VARIANT_ID.test(item.variant_id)))) {
    return { ok: false, reason: 'invalid_item' }
  }
  const { product_id: productId, variant_id: variantId } = item
  const ids = variantId === null ? [productId] : [productId, variantId]

  try {
    const options = requestOptions()
    const grant = await requestCatalogGrant(binding, options)
    if (!grant.ok) return grant

    const response = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': grant.token },
      body: JSON.stringify({ query: MEDIA_QUERY, variables: { ids } }),
    })
    if (response.status !== 200 || response.redirected) {
      void response.body?.cancel().catch(() => {})
      return { ok: false, reason: 'unavailable' }
    }
    const result = record(await response.json())
    const nodes = record(result?.data)?.nodes
    if (!result || 'errors' in result || !Array.isArray(nodes) || nodes.length !== ids.length) {
      return { ok: false, reason: 'unavailable' }
    }

    const product = record(nodes[0])
    if (!product || product.id !== productId) return { ok: false, reason: 'image_not_available' }
    if (variantId !== null) {
      const variant = record(nodes[1])
      if (!variant || variant.id !== variantId || record(variant.product)?.id !== productId) {
        return { ok: false, reason: 'image_not_available' }
      }
      const url = publicImage(variant.image)
      if (url) return { ok: true, url }
    }

    const featured = record(product.featuredMedia)
    const url = featured?.__typename === 'MediaImage' ? publicImage(featured.image) : undefined
    return url ? { ok: true, url } : { ok: false, reason: 'image_not_available' }
  } catch {
    // Do not preserve, log, or return upstream payloads or network exceptions.
    return { ok: false, reason: 'unavailable' }
  }
}
