import { createHmac, timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { initialConfirmationSnapshot } from '@/lib/shopify/confirmation-order-details'
import { openInstallation, SHOP_DOMAIN } from '@/lib/shopify/installation'

export const runtime = 'nodejs'

const MAX_BODY_BYTES = 1024 * 1024
const ORDER_GID = /^gid:\/\/shopify\/Order\/[1-9][0-9]{0,19}$/
const INTERNATIONAL_PHONE = /^\+[1-9][0-9]{6,14}$/
const SHOPIFY_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i

// A declared size can reject early, but only counting streamed bytes enforces the limit.
async function readBody(request: Request): Promise<Buffer | null> {
  const declared = request.headers.get('content-length')
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) return null
  if (!request.body) return Buffer.alloc(0)

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return Buffer.concat(chunks, total)
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {})
        return null
      }
      if (value.byteLength) chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizePhone(candidate: unknown): string | null {
  if (typeof candidate !== 'string' || !/^\+[0-9]+(?: +[0-9]+)*$/.test(candidate)) return null
  const phone = candidate.replaceAll(' ', '')
  return INTERNATIONAL_PHONE.test(phone) ? phone : null
}

function parseShopifyCreatedAt(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const parts = SHOPIFY_TIMESTAMP.exec(value)
  if (!parts) return null
  const [, date, time, fraction = '', zone] = parts

  // Date can roll impossible days into the next month; check the local date before applying the offset.
  const midnight = new Date(`${date}T00:00:00Z`)
  if (date.startsWith('0000') || !Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date)) return null

  const utc = new Date(`${date}T${time}${zone.toUpperCase()}`).toISOString()
  if (utc[0] === '+' || utc.startsWith('0000')) return null
  // Keep PostgreSQL's microsecond precision without rounding the creation time forward.
  return `${utc.slice(0, 19)}.${fraction.slice(0, 6).padEnd(3, '0')}Z`
}

function parseOrder(raw: string) {
  const order: unknown = JSON.parse(raw)
  if (!isObject(order)) return null
  const { admin_graphql_api_id: id, name, payment_gateway_names: gateways } = order
  if (
    typeof id !== 'string' || !ORDER_GID.test(id) ||
    typeof name !== 'string' || !name.trim() || name.length > 128 || name.includes('\0') ||
    !Array.isArray(gateways) || !gateways.every((gateway) => typeof gateway === 'string' && gateway.length > 0)
  ) return null

  const shipping = isObject(order.shipping_address) ? order.shipping_address.phone : null
  const phone = normalizePhone(order.phone ?? shipping)
  return { id, name, gateways, phone, createdAt: order.created_at }
}

const accepted = () => Response.json({ ok: true })
const invalid = () => Response.json({ error: 'Invalid order payload' }, { status: 400 })
const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401 })
const unavailable = () => Response.json({ error: 'Order intake unavailable' }, { status: 503 })

export async function POST(request: Request) {
  const shop = request.headers.get('x-shopify-shop-domain')
  const supplied = request.headers.get('x-shopify-hmac-sha256')
  if (
    !shop || !SHOP_DOMAIN.test(shop) ||
    request.headers.get('x-shopify-topic') !== 'orders/create' ||
    !supplied || !/^[A-Za-z0-9+/]{43}=$/.test(supplied)
  ) return unauthorized()

  let body: Buffer | null
  try {
    body = await readBody(request)
  } catch {
    return invalid()
  }
  if (!body) return Response.json({ error: 'Payload too large' }, { status: 413 })

  // The header only selects a candidate; Shopify signs the body, not the header.
  let db: ReturnType<typeof supabaseAdmin>
  let config: ReturnType<typeof openInstallation>
  try {
    db = supabaseAdmin()
    const { data: binding, error } = await db.from('shopify_cod_installations')
      .select('account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint')
      .match({ shop_domain: shop })
      .maybeSingle()
    if (error) throw error
    if (!binding) return unauthorized()
    config = openInstallation(binding, shop)
  } catch {
    console.error('[shopify webhook] Installation lookup failed')
    return unavailable()
  }
  if (!config) {
    console.error('[shopify webhook] Unusable installation')
    return unauthorized()
  }

  const expected = createHmac('sha256', config.secret).update(body).digest('base64')
  if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return unauthorized()

  let order: ReturnType<typeof parseOrder>
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(body)
    order = parseOrder(raw)
  } catch {
    return invalid()
  }
  if (!order) return invalid()
  if (order.gateways.length !== 1 || order.gateways[0] !== config.gateway) return accepted()

  try {
    const createdAt = parseShopifyCreatedAt(order.createdAt)
    const { error } = await db.from('shopify_cod_orders').upsert({
      account_id: config.account,
      shop_domain: config.shop,
      shopify_order_id: order.id,
      order_reference: order.name,
      shopify_created_at: createdAt,
      phone: order.phone,
      status: order.phone ? 'pending' : 'uncontactable',
      confirmation_snapshot: order.phone && createdAt ? initialConfirmationSnapshot(raw) : null,
    }, { onConflict: 'account_id,shop_domain,shopify_order_id', ignoreDuplicates: true })
    if (error) throw error
  } catch {
    console.error('[shopify webhook] Order write failed')
    return unavailable()
  }
  return accepted()
}
