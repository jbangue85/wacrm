import { createHmac, timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '@/lib/automations/admin-client'

export const runtime = 'nodejs'

const MAX_BODY_BYTES = 1024 * 1024
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ORDER_GID = /^gid:\/\/shopify\/Order\/[1-9][0-9]{0,19}$/
const INTERNATIONAL_PHONE = /^\+[1-9][0-9]{6,14}$/

function installation() {
  const secret = process.env.SHOPIFY_APP_SECRET
  const shop = process.env.SHOPIFY_SHOP_DOMAIN
  const account = process.env.SHOPIFY_CRM_ACCOUNT_ID
  const gateway = process.env.SHOPIFY_COD_GATEWAY
  if (
    !secret || secret !== secret.trim() ||
    !shop || !SHOP_DOMAIN.test(shop) ||
    !account || !UUID.test(account) ||
    !gateway || gateway !== gateway.trim() || gateway.length > 128 ||
    gateway.toLowerCase() === 'manual'
  ) return null
  return { secret, shop, account, gateway }
}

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

function parseOrder(body: Buffer) {
  const order: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  if (!isObject(order)) return null
  const { admin_graphql_api_id: id, name, payment_gateway_names: gateways } = order
  if (
    typeof id !== 'string' || !ORDER_GID.test(id) ||
    typeof name !== 'string' || !name.trim() || name.length > 128 || name.includes('\0') ||
    !Array.isArray(gateways) || !gateways.every((gateway) => typeof gateway === 'string' && gateway.length > 0)
  ) return null

  const shipping = isObject(order.shipping_address) ? order.shipping_address.phone : null
  const phone = normalizePhone(order.phone ?? shipping)
  return { id, name, gateways, phone }
}

const accepted = () => Response.json({ ok: true })
const invalid = () => Response.json({ error: 'Invalid order payload' }, { status: 400 })
const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401 })
const unavailable = () => Response.json({ error: 'Order intake unavailable' }, { status: 503 })

export async function POST(request: Request) {
  const config = installation()
  if (!config) return Response.json({ error: 'Webhook not configured' }, { status: 503 })

  const supplied = request.headers.get('x-shopify-hmac-sha256')
  if (
    request.headers.get('x-shopify-shop-domain') !== config.shop ||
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

  const expected = createHmac('sha256', config.secret).update(body).digest('base64')
  if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return unauthorized()

  let order: ReturnType<typeof parseOrder>
  try {
    order = parseOrder(body)
  } catch {
    return invalid()
  }
  if (!order) return invalid()
  if (order.gateways.length !== 1 || order.gateways[0] !== config.gateway) return accepted()

  try {
    const db = supabaseAdmin()
    const { data: binding, error: bindingError } = await db.from('shopify_cod_installations')
      .select('shop_domain')
      .match({ account_id: config.account, shop_domain: config.shop })
      .maybeSingle()
    if (bindingError || !binding) return unavailable()

    const { error } = await db.from('shopify_cod_orders').upsert({
      account_id: config.account,
      shop_domain: config.shop,
      shopify_order_id: order.id,
      order_reference: order.name,
      phone: order.phone,
      status: order.phone ? 'pending' : 'uncontactable',
    }, { onConflict: 'account_id,shop_domain,shopify_order_id', ignoreDuplicates: true })
    if (error) return unavailable()
  } catch {
    return unavailable()
  }
  return accepted()
}
