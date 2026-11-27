import { ForbiddenError, UnauthorizedError, requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { openInstallation, prepareInstallation, SHOP_DOMAIN } from '@/lib/shopify/installation'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

export const runtime = 'nodejs'

const table = 'shopify_cod_installations'
const columns = 'account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint'
const failure = (status: number, error: string) => Response.json({ error }, { status })

function handleError(error: unknown) {
  if (error instanceof UnauthorizedError || error instanceof ForbiddenError) return toErrorResponse(error)
  // DB errors can include the conflicting fingerprint or the failing row.
  console.error('[shopify config] Settings operation failed')
  return failure(503, 'settings_unavailable')
}

async function bindings(db: ReturnType<typeof supabaseAdmin>, accountId: string) {
  // The shop is operator-assigned. Legacy workspaces with multiple shops are
  // ambiguous; reading only one row would silently target an arbitrary shop.
  const { data, error } = await db.from(table).select(columns).match({ account_id: accountId }).limit(2)
  if (error) throw error
  return data
}

/** Read only safe settings for the admin's operator-assigned installation. */
export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const rows = await bindings(supabaseAdmin(), accountId)
    if (rows.length > 1) return failure(409, 'ambiguous_binding')
    const row = rows[0]
    if (!row) return Response.json({ configured: false, reason: 'setup_required' })
    const config = openInstallation(row, row.shop_domain)
    return Response.json({
      configured: config !== null,
      shop_domain: row.shop_domain,
      cod_gateway: config?.gateway ?? null,
    })
  } catch (error) {
    return handleError(error)
  }
}

/** Update the exact COD gateway and optionally replace the Shopify-issued secret. */
export async function PUT(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    const site = request.headers.get('sec-fetch-site')
    if (site === 'cross-site' || site === 'same-site') return failure(403, 'cross_origin_request')
    // JSON PUT is not a simple browser request; this endpoint does not allow CORS.
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') return failure(415, 'json_required')
    const rate = checkRateLimit(`shopify-config:${userId}`, RATE_LIMITS.adminAction)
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
        Object.keys(input).some(key => key !== 'expected_shop' && key !== 'cod_gateway' && key !== 'app_secret')) {
      return failure(400, 'invalid_settings')
    }
    const { expected_shop: expectedShop, cod_gateway: gateway, app_secret: supplied } = input as Record<string, unknown>
    if (typeof expectedShop !== 'string' || !SHOP_DOMAIN.test(expectedShop) ||
        typeof gateway !== 'string' || (supplied !== undefined && typeof supplied !== 'string')) {
      return failure(400, 'invalid_settings')
    }

    const db = supabaseAdmin()
    const rows = await bindings(db, accountId)
    if (rows.length > 1) return failure(409, 'ambiguous_binding')
    const row = rows[0]
    if (!row) return failure(409, 'setup_required')
    const shop = row.shop_domain
    // The displayed shop is a precondition, never a write target.
    if (expectedShop !== shop) return failure(409, 'binding_changed')
    const secret = supplied ?? openInstallation(row, shop)?.secret
    if (secret === undefined) return failure(409, 'app_secret_required')

    let prepared: ReturnType<typeof prepareInstallation>
    try {
      // Reuse T4's gateway/secret validation and account+shop-bound encryption.
      prepared = prepareInstallation(accountId, shop, gateway, secret)
    } catch {
      return failure(400, 'invalid_settings')
    }
    // On gateway-only edits, do not overwrite credentials (including a
    // concurrent rotation). The DB CHECK rejects any partially set triple.
    const patch = supplied === undefined ? { cod_gateway: prepared.cod_gateway } : prepared
    const { data, error } = await db.from(table).update(patch)
      .match({ account_id: accountId, shop_domain: shop }).select('shop_domain').maybeSingle()
    if (error?.code === '23505') return failure(409, 'configuration_conflict')
    if (error) throw error
    if (!data) return failure(409, 'binding_changed')
    return Response.json({ configured: true, shop_domain: shop, cod_gateway: gateway })
  } catch (error) {
    return handleError(error)
  }
}
