import { createHash } from 'node:crypto'
import { ForbiddenError, UnauthorizedError, requireRole } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { openInstallation, SHOP_DOMAIN } from '@/lib/shopify/installation'
import { isShopifyClientId } from '@/lib/shopify/shop-ownership'
import { verifyConfirmationTemplateApproval } from '@/lib/whatsapp/confirmation-template-approval'
import { decrypt } from '@/lib/whatsapp/encryption'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'

export const runtime = 'nodejs'

const GENERATION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const META_ID = /^[0-9]+$/
const bindingColumns = 'account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint, confirmation_catalog_client_id, confirmation_catalog_secret_fingerprint'
type Db = ReturnType<typeof supabaseAdmin>

const reply = (body: object, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const failure = (status: number, error: string) => reply({ error }, status)

async function bindings(db: Db, accountId: string, credentials = true) {
  const table = db.from('shopify_cod_installations')
  const query = credentials ? table.select(bindingColumns) : table.select('shop_domain')
  const { data, error } = await query.match({ account_id: accountId }).limit(2)
  if (error) throw error
  return data
}

async function settings(db: Db, accountId: string, shop: string) {
  const { data, error } = await db.from('shopify_initial_confirmation_settings').select('enabled_at, generation')
    .match({ account_id: accountId, shop_domain: shop }).maybeSingle()
  if (error) throw error
  return data
}

function catalogProof(binding: Record<string, unknown>, shop: string) {
  const { app_secret_fingerprint: fingerprint, app_secret_ciphertext: ciphertext,
    confirmation_catalog_client_id: clientId } = binding
  if (typeof fingerprint !== 'string' || typeof ciphertext !== 'string' || !openInstallation(binding, shop)) {
    return { reason: 'app_secret_required' } as const
  }
  if (!isShopifyClientId(clientId) || binding.confirmation_catalog_secret_fingerprint !== fingerprint) {
    return { reason: 'catalog_binding_required' } as const
  }
  return { fingerprint, ciphertext, clientId } as const
}

async function whatsappCredentials(db: Db, accountId: string) {
  const { data, error } = await db.from('whatsapp_config').select('id, waba_id, phone_number_id, access_token')
    .match({ account_id: accountId, status: 'connected' }).maybeSingle()
  if (error) throw error
  if (!data) return { reason: 'whatsapp_not_connected' } as const
  if (typeof data.waba_id !== 'string' || !META_ID.test(data.waba_id) ||
      typeof data.phone_number_id !== 'string' || !META_ID.test(data.phone_number_id) || !data.access_token) {
    return { reason: 'whatsapp_credentials_invalid' } as const
  }
  try {
    const token = decrypt(data.access_token)
    if (/^[\x21-\x7e]+$/.test(token)) return { data, token } as const
  } catch {
    // An unreadable token should not block a disable or leak decryption errors.
  }
  return { reason: 'whatsapp_credentials_invalid' } as const
}

function isSameOrigin(request: Request) {
  // Match Shopify connect and catalog, including browser requests behind a reverse proxy.
  const site = request.headers.get('sec-fetch-site')
  if (site === 'cross-site' || site === 'same-site') return false
  const origin = request.headers.get('origin')
  return origin !== 'null' && (site === 'same-origin' || origin === new URL(request.url).origin)
}

function settingsError(error: unknown) {
  if (error instanceof UnauthorizedError) return failure(401, 'unauthorized')
  if (error instanceof ForbiddenError) return failure(403, 'forbidden')
  console.error('[shopify confirmation] Settings operation failed')
  return failure(503, 'settings_unavailable')
}

/** Local prerequisites only. Only an enable request checks live Meta approval. */
export async function GET() {
  try {
    const { accountId } = await requireRole('admin')
    const db = supabaseAdmin()
    const rows = await bindings(db, accountId)
    if (rows.length > 1) return failure(409, 'ambiguous_binding')
    const binding = rows[0]
    if (!binding) return reply({ shop_domain: null, enabled: false, generation: null, ready: false, reasons: ['setup_required'] })
    const shop = binding.shop_domain
    const state = await settings(db, accountId, shop)
    const catalog = catalogProof(binding, shop)
    const whatsapp = await whatsappCredentials(db, accountId)
    const reasons = [catalog.reason, whatsapp.reason].filter(Boolean)
    return reply({ shop_domain: shop, enabled: state?.enabled_at != null, generation: state?.generation ?? null,
      ready: reasons.length === 0, reasons })
  } catch (error) {
    return settingsError(error)
  }
}

export async function PUT(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin')
    if (!isSameOrigin(request)) return failure(403, 'cross_origin_request')
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') return failure(415, 'json_required')
    const rate = checkRateLimit(`shopify-confirmation:${userId}`, RATE_LIMITS.adminAction)
    if (!rate.success) {
      const response = rateLimitResponse(rate)
      response.headers.set('Cache-Control', 'no-store')
      return response
    }

    const raw = await readCappedBody(request, 4096)
    if (raw === null) return failure(413, 'payload_too_large')
    let input: unknown
    try { input = JSON.parse(raw) } catch { return failure(400, 'invalid_settings') }
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => key !== 'expected_shop' && key !== 'expected_generation' && key !== 'enabled')) {
      return failure(400, 'invalid_settings')
    }
    const { expected_shop: shop, expected_generation: generation, enabled } = input as Record<string, unknown>
    if (typeof shop !== 'string' || !SHOP_DOMAIN.test(shop) || typeof enabled !== 'boolean' ||
        (generation !== null && (typeof generation !== 'string' || !GENERATION.test(generation)))) {
      return failure(400, 'invalid_settings')
    }

    const db = supabaseAdmin()
    const rows = await bindings(db, accountId, enabled)
    if (rows.length > 1) return failure(409, 'ambiguous_binding')
    const binding = rows[0]
    if (!binding) return failure(409, 'setup_required')
    if (binding.shop_domain !== shop) return failure(409, 'binding_changed')
    const state = await settings(db, accountId, shop)
    if ((state?.generation ?? null) !== generation) return failure(409, 'generation_changed')

    const args = { p_actor_id: userId, p_account_id: accountId, p_expected_shop: shop,
      p_expected_generation: generation, p_enabled: enabled }
    let proof = {}
    if (enabled) {
      const catalog = catalogProof(binding, shop)
      if (catalog.reason) return failure(409, catalog.reason)
      const whatsapp = await whatsappCredentials(db, accountId)
      if (whatsapp.reason) return failure(409, whatsapp.reason)
      const { data: config, token } = whatsapp
      const approval = await verifyConfirmationTemplateApproval({ wabaId: config.waba_id, accessToken: token })
      if (!approval.approved) return approval.reason === 'not_approved'
        ? failure(422, 'template_not_approved') : failure(503, 'meta_unavailable')
      proof = {
        p_catalog_client_id: catalog.clientId, p_shop_secret_fingerprint: catalog.fingerprint,
        p_shop_secret_ciphertext: catalog.ciphertext, p_whatsapp_config_id: config.id,
        p_whatsapp_phone_number_id: config.phone_number_id, p_whatsapp_waba_id: config.waba_id,
        p_whatsapp_token_fingerprint: createHash('sha256').update(config.access_token).digest('hex'),
        p_meta_template_id: approval.templateId,
      }
    }

    const { data, error } = await db.rpc('shopify_set_initial_confirmation', { ...args, ...proof })
    if (error) throw error
    switch (data?.status) {
      case 'saved': return reply({ shop_domain: shop, enabled: data.enabled, generation: data.generation })
      case 'forbidden': return failure(403, 'forbidden')
      case 'binding_changed':
      case 'generation_changed':
      case 'credentials_changed': return failure(409, data.status)
      default: return failure(503, 'settings_unavailable')
    }
  } catch (error) {
    return settingsError(error)
  }
}
