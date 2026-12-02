import 'server-only'
import { orderConfirmationPayload } from './order-confirmation-preset'
import { buildMetaTemplatePayload } from './template-components'

const definition = buildMetaTemplatePayload(orderConfirmationPayload())
const [expectedHeader, expectedBody, expectedButtons] = definition.components
const MAX_RESPONSE_BYTES = 128 * 1024

export type ConfirmationTemplateApproval =
  | { approved: true; templateId: string; templateName: string }
  | { approved: false; reason: 'not_approved' | 'unavailable' }

const unavailable = () => ({ approved: false, reason: 'unavailable' } as const)
const notApproved = () => ({ approved: false, reason: 'not_approved' } as const)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isMetaId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]+$/.test(value)
}

function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every(key => keys.includes(key))
}

function isCompletePage(result: Record<string, unknown>) {
  if (!('paging' in result)) return true
  // Cursors can be present on a terminal page. Any continuation or unexpected
  // paging shape is unverifiable; never send the token to a supplied URL.
  const paging = result.paging
  if (!isRecord(paging) || !onlyKeys(paging, ['cursors'])) return false
  if (!('cursors' in paging)) return true
  const cursors = paging.cursors
  return isRecord(cursors) && onlyKeys(cursors, ['before', 'after']) &&
    Object.values(cursors).every(value => typeof value === 'string' && value.length > 0)
}

function matchesComponents(components: unknown[]) {
  if (components.length !== definition.components.length || !components.every(isRecord)) return false
  const header = components.find(component => component.type === expectedHeader.type)
  const body = components.find(component => component.type === expectedBody.type)
  const buttons = components.find(component => component.type === expectedButtons.type)
  const replies = buttons?.buttons
  const expectedReplies = expectedButtons.buttons

  // Ignore review samples, not delivered content. Button order is significant.
  return header && onlyKeys(header, ['type', 'format', 'example']) && header.format === expectedHeader.format &&
    body && onlyKeys(body, ['type', 'text', 'example']) && body.text === expectedBody.text &&
    buttons && onlyKeys(buttons, ['type', 'buttons']) && Array.isArray(replies) &&
    expectedReplies && replies.length === expectedReplies.length &&
    expectedReplies.every((expected, i) => {
      const actual: unknown = replies[i]
      return isRecord(actual) && onlyKeys(actual, ['type', 'text']) &&
        actual.type === expected.type && actual.text === expected.text
    })
}

async function readBoundedJson(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<unknown> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let json = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) return JSON.parse(json + decoder.decode())
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) return undefined
      json += decoder.decode(value, { stream: true })
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Live server-side check. The caller must supply the connected workspace's credentials. */
export async function verifyConfirmationTemplateApproval({ wabaId, accessToken, expectedTemplateId }: {
  wabaId: string
  accessToken: string
  expectedTemplateId?: string
}): Promise<ConfirmationTemplateApproval> {
  if (!isMetaId(wabaId) || !/^[\x21-\x7e]+$/.test(accessToken) ||
      (expectedTemplateId !== undefined && !isMetaId(expectedTemplateId))) return unavailable()

  const timeout = AbortSignal.timeout(10_000)
  const controller = new AbortController()
  const signal = expectedTemplateId === undefined ? timeout : AbortSignal.any([timeout, controller.signal])

  async function lookup(name: string): Promise<ConfirmationTemplateApproval | 'absent'> {
    try {
      signal.throwIfAborted()
      const params = new URLSearchParams({ name, fields: 'id,name,language,status,category,components' })
      const response = await fetch(`https://graph.facebook.com/v21.0/${wabaId}/message_templates?${params}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
        redirect: 'error',
        signal,
      })
      if (response.status !== 200 || response.redirected) {
        void response.body?.cancel().catch(() => {})
        return unavailable()
      }
      if (!response.body) return unavailable()
      const result = await readBoundedJson(response.body, signal)
      if (!isRecord(result) || 'error' in result || !Array.isArray(result.data) || !isCompletePage(result)) {
        return unavailable()
      }

      const seenIds = new Set<string>()
      let candidate: { id: string; status: unknown; category: unknown; components: unknown } | undefined
      for (const row of result.data as unknown[]) {
        if (!isRecord(row) || typeof row.name !== 'string' || !row.name.trim() ||
            typeof row.language !== 'string' || !row.language.trim() || !isMetaId(row.id) ||
            seenIds.has(row.id)) return unavailable()
        seenIds.add(row.id)
        if (row.name === name && row.language === definition.language) {
          if (candidate) return unavailable()
          const { id, status, category, components } = row
          candidate = { id, status, category, components }
        }
      }
      if (!candidate) {
        return expectedTemplateId !== undefined && !seenIds.has(expectedTemplateId) ? 'absent' : notApproved()
      }
      if (typeof candidate.status !== 'string' || typeof candidate.category !== 'string' ||
          !Array.isArray(candidate.components)) return unavailable()
      if (expectedTemplateId !== undefined && candidate.id !== expectedTemplateId) {
        return expectedTemplateId !== undefined && !seenIds.has(expectedTemplateId) ? 'absent' : notApproved()
      }
      if (candidate.status !== 'APPROVED' || candidate.category !== definition.category ||
          !matchesComponents(candidate.components)) return notApproved()
      return { approved: true, templateId: candidate.id, templateName: name }
    } catch {
      // Never propagate transport errors, upstream payloads, or authorization data.
      return unavailable()
    }
  }

  if (expectedTemplateId === undefined) {
    const result = await lookup(definition.name)
    return result === 'absent' ? notApproved() : result
  }

  return new Promise(resolve => {
    const results: (ConfirmationTemplateApproval | 'absent')[] = []
    for (const name of [definition.name, 'confirmacion_con_imagen_v2']) {
      void lookup(name).then(result => {
        if (result !== 'absent' && result.approved) {
          controller.abort()
          resolve(result)
        } else {
          results.push(result)
          if (results.length === 2) {
            resolve(results.some(value => value !== 'absent' && !value.approved && value.reason === 'unavailable')
              ? unavailable() : notApproved())
          }
        }
      })
    }
  })
}
