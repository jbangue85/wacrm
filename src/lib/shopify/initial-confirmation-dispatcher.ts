import 'server-only'
import { createHash } from 'node:crypto'
import type { supabaseAdmin } from '@/lib/automations/admin-client'
import { openInstallation, SHOP_DOMAIN } from './installation'
import { resolveConfirmationProductImage } from './confirmation-product-image'
import { isShopifyClientId } from './shop-ownership'
import { verifyConfirmationTemplateApproval } from '@/lib/whatsapp/confirmation-template-approval'
import { decrypt } from '@/lib/whatsapp/encryption'
import { ORDER_CONFIRMATION_KEY, orderConfirmationPayload } from '@/lib/whatsapp/order-confirmation-preset'
import { buildSendComponents } from '@/lib/whatsapp/template-send-builder'
import type { MessageTemplate } from '@/types'

type Db = ReturnType<typeof supabaseAdmin>
type Candidate = {
  account_id: string; shop_domain: string; shopify_order_id: string; shopify_created_at: string
  generation: string; phone: string; confirmation_snapshot: unknown; input_fingerprint: string
  catalog_client_id: string; shop_secret_fingerprint: string; shop_secret_ciphertext_fingerprint: string
  whatsapp_config_id: string; whatsapp_phone_number_id: string; whatsapp_waba_id: string
  whatsapp_token_fingerprint: string; meta_template_id: string
}
type Prepared = { url: string; headers: Record<string, string>; body: string }
type Outcome = { status: 'accepted'; id: string } | { status: 'failed' | 'unknown'; id: null }

const PAGE_SIZE = 5
const MAX_PAGES = 3
const PRE_AUTHORIZE_MS = 20_000 // Reserve another 5s for the POST and 2s for finalization.
const DB_TIMEOUT_MS = 2_000
const SEND_TIMEOUT_MS = 5_000
const MAX_REPLY_BYTES = 32 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const META_ID = /^[0-9]+$/
const PHONE = /^\+[1-9][0-9]{6,14}$/
const AMOUNT = /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})? [A-Z]{3}$/
const template: MessageTemplate = { ...orderConfirmationPayload(), id: '', user_id: '', created_at: '' }
const unknown: Outcome = { status: 'unknown', id: null }
// Recognized Graph validation/authentication failures that reject rather than queue a send.
const DEFINITIVE_REJECTIONS = new Set([190, 131008, 131009, 131030, 132000, 132001, 132012])

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value)

/** Also bound our wait for shared read-only helpers that have their own network deadlines. */
async function beforeDeadline<T>(signal: AbortSignal, run: () => PromiseLike<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    const result = await Promise.race([deadline, run()])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

function readBodyValues(snapshot: Record<string, unknown>) {
  const values = [snapshot.first_name, snapshot.product, snapshot.total, snapshot.address]
  const lengths = [64, 256, 25, 384]
  if (!values.every((value, i): value is string => typeof value === 'string' && value.length > 0 &&
    value.length <= lengths[i] && value === value.trim().replace(/\s+/gu, ' ') && !/[\p{Cc}\p{Cs}]/u.test(value))) return null
  return AMOUNT.test(values[2]) ? values : null
}

/** The resolver already restricts the catalog path, host and query. Never rewrite the URL. */
async function checkImage(url: string, budget: AbortSignal) {
  const extension = /\.(jpe?g|png)$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase()
  if (!extension) return false
  const expectedMime = extension === 'png' ? 'image/png' : 'image/jpeg'
  const signal = AbortSignal.any([budget, AbortSignal.timeout(DB_TIMEOUT_MS)])
  return beforeDeadline(signal, async () => {
    const response = await fetch(url, { method: 'HEAD', cache: 'no-store', redirect: 'error', credentials: 'omit', signal })
    void response.body?.cancel().catch(() => {})
    const length = response.headers.get('content-length')
    if (response.status === 429 || response.status >= 500) throw new Error('Image unavailable')
    return response.status === 200 && !response.redirected &&
      response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === expectedMime &&
      matches(length, /^[1-9][0-9]*$/) && Number(length) <= MAX_IMAGE_BYTES
  })
}

async function preflight(db: Db, row: Candidate, budget: AbortSignal): Promise<Prepared | null> {
  const { account_id, shop_domain, phone, catalog_client_id: clientId,
    whatsapp_config_id: configId, whatsapp_waba_id: wabaId, whatsapp_phone_number_id: phoneId,
    meta_template_id: expectedTemplateId } = row
  if (!matches(account_id, UUID) || !matches(shop_domain, SHOP_DOMAIN) || !matches(phone, PHONE) ||
      !matches(row.generation, UUID) || !isShopifyClientId(clientId) || !matches(configId, UUID) ||
      !matches(wabaId, META_ID) || !matches(phoneId, META_ID) || !matches(expectedTemplateId, META_ID)) return null
  const snapshot = record(row.confirmation_snapshot)
  const values = snapshot && readBodyValues(snapshot)
  if (!values || !snapshot || !Array.isArray(snapshot.items) || !record(snapshot.items[0])) return null

  const shopSignal = AbortSignal.any([budget, AbortSignal.timeout(DB_TIMEOUT_MS)])
  const installation = await beforeDeadline(shopSignal, () => db.from('shopify_cod_installations')
    .select('account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint, confirmation_catalog_client_id, confirmation_catalog_secret_fingerprint')
    .match({ account_id, shop_domain }).abortSignal(shopSignal).maybeSingle().retry(false))
  if (installation.error) throw new Error('Installation unavailable')
  const shop = record(installation.data)
  if (!shop || shop.account_id !== account_id || shop.shop_domain !== shop_domain ||
      shop.confirmation_catalog_client_id !== clientId || shop.app_secret_fingerprint !== row.shop_secret_fingerprint ||
      shop.confirmation_catalog_secret_fingerprint !== row.shop_secret_fingerprint ||
      typeof shop.app_secret_ciphertext !== 'string' || sha256(shop.app_secret_ciphertext) !== row.shop_secret_ciphertext_fingerprint) return null
  const binding = openInstallation(shop, shop_domain)
  if (!binding) return null

  const configSignal = AbortSignal.any([budget, AbortSignal.timeout(DB_TIMEOUT_MS)])
  const whatsapp = await beforeDeadline(configSignal, () => db.from('whatsapp_config')
    .select('account_id, status, id, waba_id, phone_number_id, access_token')
    .match({ account_id, id: configId, status: 'connected' }).abortSignal(configSignal).maybeSingle().retry(false))
  if (whatsapp.error) throw new Error('WhatsApp config unavailable')
  const config = record(whatsapp.data)
  if (!config || config.account_id !== account_id || config.id !== configId || config.status !== 'connected' ||
      config.waba_id !== wabaId || config.phone_number_id !== phoneId || typeof config.access_token !== 'string' ||
      sha256(config.access_token) !== row.whatsapp_token_fingerprint) return null
  const accessToken = decrypt(config.access_token)
  if (!matches(accessToken, /^[\x21-\x7e]+$/)) return null

  const image = await beforeDeadline(budget, () => resolveConfirmationProductImage({
    accountId: account_id, shop: shop_domain, items: snapshot.items as Parameters<typeof resolveConfirmationProductImage>[0]['items'],
  }, { accountId: binding.account, shop: binding.shop, clientId, appSecret: binding.secret }))
  if (!image.ok) {
    if (image.reason === 'unavailable') throw new Error('Catalog unavailable')
    return null
  }
  if (!(await checkImage(image.url, budget))) return null

  const approval = await beforeDeadline(budget, () => verifyConfirmationTemplateApproval({ wabaId, accessToken, expectedTemplateId }))
  if (!approval.approved && approval.reason === 'unavailable') throw new Error('Approval unavailable')
  if (!approval.approved || approval.templateId !== expectedTemplateId) return null

  // Static QUICK_REPLY buttons are part of the Meta template. No order data or new reply
  // behavior is attached; exact-order reply handling belongs to a separate change.
  const request = {
    url: `https://graph.facebook.com/v21.0/${phoneId}/messages`,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      messaging_product: 'whatsapp', recipient_type: 'individual', to: phone.slice(1), type: 'template',
      template: { name: approval.templateName, language: { code: ORDER_CONFIRMATION_KEY.language },
        components: buildSendComponents(template, { body: values, headerMediaUrl: image.url }) },
    }),
  }
  return request
}

async function readProviderReply(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return record(JSON.parse(text + decoder.decode()))
      size += value.byteLength
      if (size > MAX_REPLY_BYTES) return undefined
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function sendOnce({ url, headers, body }: Prepared): Promise<Outcome> {
  const signal = AbortSignal.timeout(SEND_TIMEOUT_MS)
  try {
    return await beforeDeadline(signal, async () => {
      // No redirect, fallback sender, DB/inbox side effects, or replay.
      const response = await fetch(url, { method: 'POST', headers, body, signal, cache: 'no-store', redirect: 'error' })
      if (!response.body || response.redirected || ![200, 400, 401, 403, 404].includes(response.status)) {
        void response.body?.cancel().catch(() => {})
        return unknown
      }
      const payload = await readProviderReply(response.body)
      if (!payload) return unknown
      if (response.status === 200 && !('error' in payload) && Array.isArray(payload.messages) && payload.messages.length === 1) {
        const id = record(payload.messages[0])?.id
        if (typeof id === 'string' && id.length >= 1 && id.length <= 512 && !/[\s\p{Cc}\p{Cs}]/u.test(id)) {
          return { status: 'accepted', id }
        }
      } else if (response.status !== 200 && !('messages' in payload)) {
        const code = record(payload.error)?.code
        if (typeof code === 'number' && DEFINITIVE_REJECTIONS.has(code)) return { status: 'failed', id: null }
      }
      return unknown
    })
  } catch {
    return unknown
  }
}

export type DispatchCursor = { p_after_created_at: string; p_after_account_id: string; p_after_shop: string; p_after_order_id: string }

export async function dispatchInitialConfirmations(db: Db, checkpoint?: { current: DispatchCursor | null }) {
  const totals = { scanned: 0, skipped: 0, preflightUnavailable: 0, authorizationUnknown: 0, accepted: 0, failed: 0, unknown: 0, finishUnconfirmed: 0, listUnavailable: false }
  const budget = AbortSignal.timeout(PRE_AUTHORIZE_MS)
  let cursor = checkpoint?.current ?? undefined
  for (let page = 0; page < MAX_PAGES && !budget.aborted; page++) {
    const listSignal = AbortSignal.any([budget, AbortSignal.timeout(DB_TIMEOUT_MS)])
    let rows: Candidate[]
    try {
      const listed = await beforeDeadline(listSignal, () => db.rpc('shopify_list_initial_confirmation', { p_limit: PAGE_SIZE, ...cursor })
        .retry(false).abortSignal(listSignal))
      if (listed.error || !Array.isArray(listed.data) || listed.data.length > PAGE_SIZE) throw new Error('List unavailable')
      rows = listed.data
    } catch {
      totals.listUnavailable = true
      break
    }

    for (const row of rows) {
      if (budget.aborted) return totals
      totals.scanned++
      cursor = row && { p_after_created_at: row.shopify_created_at, p_after_account_id: row.account_id,
        p_after_shop: row.shop_domain, p_after_order_id: row.shopify_order_id }
      if (!cursor || !Object.values(cursor).every(value => typeof value === 'string' && value.length > 0)) {
        totals.listUnavailable = true
        return totals
      }
      const prepared = await preflight(db, row, budget).catch(() => { totals.preflightUnavailable++; return null })
      // Retry a later interrupted row next run; a first-row interruption must not block the queue.
      if (checkpoint && (!budget.aborted || totals.scanned === 1)) checkpoint.current = cursor
      if (!prepared || budget.aborted) {
        totals.skipped++
        continue
      }
      const key = { p_account_id: row.account_id, p_shop_domain: row.shop_domain, p_shopify_order_id: row.shopify_order_id }
      const authSignal = AbortSignal.any([budget, AbortSignal.timeout(DB_TIMEOUT_MS)])
      let attempt: string
      try {
        const { data, error } = await beforeDeadline(authSignal, () => db.rpc('shopify_authorize_initial_confirmation', {
          ...key, p_generation: row.generation, p_shopify_created_at: row.shopify_created_at, p_input_fingerprint: row.input_fingerprint,
        }).retry(false).abortSignal(authSignal))
        if (error === null && data === null) {
          totals.skipped++
          continue
        }
        if (error !== null || !matches(data, UUID)) throw new Error('Authorization unconfirmed')
        attempt = data
      } catch {
        totals.authorizationUnknown++
        continue
      }

      const outcome = await sendOnce(prepared)
      totals[outcome.status]++
      const finishSignal = AbortSignal.timeout(DB_TIMEOUT_MS)
      try {
        const { data, error } = await beforeDeadline(finishSignal, () => db.rpc('shopify_finish_initial_confirmation', {
          ...key, p_attempt_id: attempt, p_status: outcome.status, p_provider_message_id: outcome.id,
        }).retry(false).abortSignal(finishSignal))
        if (error !== null || data !== true) totals.finishUnconfirmed++
      } catch {
        totals.finishUnconfirmed++
      }
    }
    if (rows.length < PAGE_SIZE && !budget.aborted) {
      if (checkpoint) checkpoint.current = null
      break
    }
  }
  return totals
}
