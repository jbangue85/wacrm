import { ForbiddenError, UnauthorizedError, requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { verifyConfirmationCatalogAccess } from '@/lib/shopify/confirmation-product-image'
import { openInstallation, SHOP_DOMAIN } from '@/lib/shopify/installation'
import { isShopifyClientId } from '@/lib/shopify/shop-ownership'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

export const runtime = 'nodejs'

const table = 'shopify_cod_installations'
const columns = 'account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint, confirmation_catalog_client_id, confirmation_catalog_secret_fingerprint'
const failure = (status: number, error: string) => Response.json({ error }, { status })
const catalogStatus = (body: { configured: boolean; shop_domain?: string; reason?: string }, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

async function bindings(db: ReturnType<typeof supabaseAdmin>, accountId: string) {
  // Like config, resolve by session account, not a shop submitted by the browser.
  const { data, error } = await db.from(table).select(columns).match({ account_id: accountId }).limit(2)
  if (error) throw error
  return data
}

function isSameOrigin(request: Request) {
  // Match the connect route's browser policy, including reverse-proxy support.
  const site = request.headers.get('sec-fetch-site')
  if (site === 'cross-site' || site === 'same-site') return false
  const origin = request.headers.get('origin')
  return origin !== 'null' && (site === 'same-origin' || origin === new URL(request.url).origin)
}

function reportSettingsError() {
  // An exception can contain the failing row or upstream payload.
  console.error('[shopify catalog] Settings operation failed')
}

/** Report whether stored proof matches the current installation; never contact Shopify here. */
export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const rows = await bindings(supabaseAdmin(), accountId)
    if (rows.length > 1) return catalogStatus({ configured: false, reason: 'ambiguous_binding' }, 409)
    const row = rows[0]
    if (!row) return catalogStatus({ configured: false, reason: 'setup_required' })
    const shop = row.shop_domain
    if (!openInstallation(row, shop)) {
      return catalogStatus({ configured: false, shop_domain: shop, reason: 'app_secret_required' })
    }
    if (!isShopifyClientId(row.confirmation_catalog_client_id) ||
        row.confirmation_catalog_secret_fingerprint !== row.app_secret_fingerprint) {
      return catalogStatus({ configured: false, shop_domain: shop, reason: 'catalog_binding_required' })
    }
    return catalogStatus({ configured: true, shop_domain: shop })
  } catch (error) {
    if (error instanceof UnauthorizedError) return catalogStatus({ configured: false, reason: 'unauthorized' }, 401)
    if (error instanceof ForbiddenError) return catalogStatus({ configured: false, reason: 'forbidden' }, 403)
    reportSettingsError()
    return catalogStatus({ configured: false, reason: 'settings_unavailable' }, 503)
  }
}

/** Verify catalog access with the stored secret, then bind proof to that exact version. */
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    if (!isSameOrigin(request)) return failure(403, 'cross_origin_request')
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') return failure(415, 'json_required')
    const rate = checkRateLimit(`shopify-confirmation-catalog:${userId}`, RATE_LIMITS.adminAction)
    if (!rate.success) return rateLimitResponse(rate)

    const raw = await readCappedBody(request, 4096)
    if (raw === null) return failure(413, 'payload_too_large')
    let input: unknown
    try {
      input = JSON.parse(raw)
    } catch {
      return failure(400, 'invalid_settings')
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => key !== 'expected_shop' && key !== 'client_id')) {
      return failure(400, 'invalid_settings')
    }
    const { expected_shop: expectedShop, client_id: clientId } = input as Record<string, unknown>
    if (typeof expectedShop !== 'string' || !SHOP_DOMAIN.test(expectedShop) || !isShopifyClientId(clientId)) {
      return failure(400, 'invalid_settings')
    }

    const db = supabaseAdmin()
    const rows = await bindings(db, accountId)
    if (rows.length > 1) return failure(409, 'ambiguous_binding')
    const row = rows[0]
    if (!row) return failure(409, 'setup_required')
    const { shop_domain: shop, app_secret_fingerprint: fingerprint } = row
    if (shop !== expectedShop) return failure(409, 'binding_changed')
    const installation = openInstallation(row, shop)
    if (!installation) return failure(409, 'app_secret_required')

    const proof = await verifyConfirmationCatalogAccess({ shop, clientId, appSecret: installation.secret })
    if (proof === 'grant_rejected') return failure(422, 'shopify_verification_failed')
    if (proof === 'missing_scope') return failure(422, 'shopify_catalog_scopes_required')
    if (proof !== 'verified') return failure(503, 'shopify_unavailable')

    const { data, error } = await db.from(table).update({
      confirmation_catalog_client_id: clientId,
      confirmation_catalog_secret_fingerprint: fingerprint,
    }).match({ account_id: accountId, shop_domain: shop, app_secret_fingerprint: fingerprint })
      .select('shop_domain').maybeSingle()
    if (error) throw error
    if (!data) return failure(409, 'binding_changed')
    return catalogStatus({ configured: true, shop_domain: shop })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) return toErrorResponse(error)
    reportSettingsError()
    return failure(503, 'settings_unavailable')
  }
}
