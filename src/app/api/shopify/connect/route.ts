import { ForbiddenError, UnauthorizedError, requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { prepareInstallation } from '@/lib/shopify/installation'
import { isShopifyClientId, verifyShopOwnership } from '@/lib/shopify/shop-ownership'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

export const runtime = 'nodejs'

const failure = (status: number, error: string) => Response.json({ error }, { status })
const fields = new Set(['shop_domain', 'cod_gateway', 'client_id', 'app_secret'])

function isSameOrigin(request: Request) {
  // Browser Fetch Metadata stays reliable behind a reverse proxy, even when
  // the framework's request URL uses an internal hostname. Older browsers
  // must supply a matching Origin. Never trust caller-supplied forwarded hosts.
  const site = request.headers.get('sec-fetch-site')
  if (site === 'cross-site' || site === 'same-site') return false
  const origin = request.headers.get('origin')
  if (origin === 'null') return false
  return site === 'same-origin' || origin === new URL(request.url).origin
}

/** Verify an installed app and create this workspace's first binding only. */
export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    if (!isSameOrigin(request)) return failure(403, 'cross_origin_request')
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') return failure(415, 'json_required')
    const rate = checkRateLimit(`shopify-connect:${userId}`, RATE_LIMITS.adminAction)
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
        Object.keys(input).some(key => !fields.has(key))) return failure(400, 'invalid_settings')
    const { shop_domain: shop, cod_gateway: gateway, client_id: clientId, app_secret: appSecret } = input as Record<string, unknown>
    if (typeof shop !== 'string' || typeof gateway !== 'string' || typeof appSecret !== 'string' ||
        !isShopifyClientId(clientId)) return failure(400, 'invalid_settings')

    let prepared: ReturnType<typeof prepareInstallation>
    try {
      // This also validates the shop, gateway and Shopify-issued secret before fetch.
      prepared = prepareInstallation(accountId, shop, gateway, appSecret)
    } catch {
      return failure(400, 'invalid_settings')
    }
    const proof = await verifyShopOwnership({ shop, clientId, appSecret })
    if (proof === 'rejected') return failure(422, 'shopify_verification_failed')
    if (proof === 'missing_scope') return failure(422, 'shopify_read_orders_required')
    if (proof !== 'verified') return failure(503, 'shopify_unavailable')

    const { data, error } = await supabaseAdmin().rpc('shopify_bind_installation', {
      p_actor_id: userId,
      p_account_id: accountId,
      p_shop_domain: shop,
      p_cod_gateway: prepared.cod_gateway,
      p_app_secret_ciphertext: prepared.app_secret_ciphertext,
      p_app_secret_fingerprint: prepared.app_secret_fingerprint,
    })
    if (error) throw error
    if (data === 'conflict') return failure(409, 'binding_conflict')
    if (data === 'forbidden') return failure(403, 'membership_changed')
    if (data !== 'bound') return failure(503, 'settings_unavailable')
    return Response.json({ configured: true, shop_domain: shop, cod_gateway: gateway }, { status: 201 })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) return toErrorResponse(error)
    // Never include a thrown cause: storage errors can contain submitted row data.
    console.error('[shopify connect] Binding operation failed')
    return failure(503, 'settings_unavailable')
  }
}
