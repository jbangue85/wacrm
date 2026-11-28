import { ForbiddenError, UnauthorizedError, requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { decrypt } from '@/lib/whatsapp/encryption'
import { submitMessageTemplate, uploadResumableMedia } from '@/lib/whatsapp/meta-api'
import {
  ORDER_CONFIRMATION_KEY,
  orderConfirmationPayload,
  orderConfirmationSample,
} from '@/lib/whatsapp/order-confirmation-preset'
import { buildMetaTemplatePayload } from '@/lib/whatsapp/template-components'
import { normalizeStatus } from '@/lib/whatsapp/template-status-normalize'

const RECOVERY = 'Sync from Meta and check the template before trying again.'
const { name, language } = ORDER_CONFIRMATION_KEY
const definition = buildMetaTemplatePayload(orderConfirmationPayload())
const [expectedHeader, expectedBody, expectedButtons] = definition.components

function failure(status: number, code: string, error: string, metaId?: string) {
  return Response.json({ code, error, ...(metaId ? { meta_template_id: metaId } : {}) }, { status })
}

function success(outcome: 'submitted' | 'existing', id: string, metaId: string, status: string) {
  return Response.json({
    success: true,
    outcome,
    template: { name, language, id, meta_template_id: metaId, status },
  }, { status: outcome === 'submitted' ? 201 : 200 })
}

function isSameOrigin(request: Request) {
  const site = request.headers.get('sec-fetch-site')
  const origin = request.headers.get('origin')
  if (site === 'cross-site' || site === 'same-site' || origin === 'null') return false
  return site === 'same-origin' || origin === new URL(request.url).origin
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function matchesDefinition(remote: Record<string, unknown>) {
  if (remote.category !== definition.category || !Array.isArray(remote.components)) return false
  // Sample values and image handles are review artifacts, not message
  // components delivered to recipients. Never fetch or copy remote samples.
  if (remote.components.length !== definition.components.length) return false
  const components = remote.components.map(record)
  const header = components.find(c => c?.type === expectedHeader.type)
  const body = components.find(c => c?.type === expectedBody.type)
  const buttons = components.find(c => c?.type === expectedButtons.type)?.buttons
  return header?.format === expectedHeader.format && body?.text === expectedBody.text &&
    Array.isArray(buttons) && buttons.length === expectedButtons.buttons?.length &&
    expectedButtons.buttons.every((button, i) => {
      const actual = record(buttons[i])
      return actual?.type === button.type && actual.text === button.text
    })
}

type Lookup =
  | { kind: 'absent' | 'unavailable' | 'conflict' }
  | { kind: 'verified'; id: string; status: 'APPROVED' | 'PENDING' }

async function lookup(wabaId: string, accessToken: string): Promise<Lookup> {
  const params = new URLSearchParams({ name, fields: 'id,name,language,status,category,components' })
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${wabaId}/message_templates?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return { kind: 'unavailable' }
    const result = record(await res.json())
    // Fail closed if the name-filtered read isn't complete; never follow
    // a next URL with the WABA's access token.
    if (!Array.isArray(result?.data) || result.error || record(result.paging)?.next) {
      return { kind: 'unavailable' }
    }
    const rows = result.data.map(record)
    if (rows.some(row => typeof row?.name !== 'string' || typeof row.language !== 'string')) {
      return { kind: 'unavailable' }
    }
    const candidates = rows.filter(row => row?.name === name && row.language === language)
    if (candidates.length === 0) return { kind: 'absent' }
    const [candidate] = candidates
    const id = candidate?.id
    const status = candidate?.status === 'PENDING_REVIEW' ? 'PENDING' : candidate?.status
    if (candidates.length !== 1 || !candidate || typeof id !== 'string' || !id ||
        (status !== 'APPROVED' && status !== 'PENDING') || !matchesDefinition(candidate)) {
      return { kind: 'conflict' }
    }
    return { kind: 'verified', id, status }
  } catch {
    return { kind: 'unavailable' }
  }
}

const remoteConflict = (metaId?: string) => failure(409, 'remote_conflict',
  `Meta has a conflicting or unverifiable template. ${RECOVERY}`, metaId)

/** Install one server-defined template, with no request-body parameters. */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')
    if (!isSameOrigin(request)) {
      return failure(403, 'cross_origin_request', 'Use the template manager to install this preset.')
    }
    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)
    if (['true', '1'].includes(process.env.WHATSAPP_TEMPLATES_DRY_RUN ?? '')) {
      return failure(503, 'dry_run_enabled', 'Template installation is disabled in dry-run mode.')
    }

    const { data: config, error: configError } = await supabase.from('whatsapp_config')
      .select('waba_id, access_token').eq('account_id', accountId).maybeSingle()
    if (configError) throw configError
    if (!/^\d+$/.test(config?.waba_id ?? '') || !config?.access_token) {
      return failure(400, 'whatsapp_not_connected', 'Connect WhatsApp before installing this template.')
    }

    const { data: local, error: localError } = await supabase.from('message_templates')
      .select('id, status, meta_template_id').eq('account_id', accountId)
      .eq('name', name).eq('language', language).maybeSingle()
    if (localError) throw localError
    if (local && (!local.meta_template_id || local.status === 'DRAFT')) {
      return failure(409, 'local_conflict', 'A local template already uses this name and language. Check it manually before installing.')
    }

    const wabaId: string = config.waba_id
    const accessToken = decrypt(config.access_token)
    const remote = await lookup(wabaId, accessToken)
    if (remote.kind === 'unavailable') {
      return failure(502, 'meta_lookup_failed', `Could not verify the template in Meta. ${RECOVERY}`)
    }
    if (remote.kind === 'conflict') return remoteConflict()
    if (local) {
      return remote.kind === 'verified' && remote.id === local.meta_template_id
        ? success('existing', local.id, remote.id, remote.status)
        : remoteConflict()
    }

    let outcome: 'submitted' | 'existing' = 'existing'
    let metaId: string
    let status: string
    let handle: string | undefined
    if (remote.kind === 'verified') {
      ;({ id: metaId, status } = remote)
    } else {
      const appId = process.env.META_APP_ID
      if (!appId) return failure(503, 'meta_app_id_missing', 'Configure META_APP_ID before installing this template.')
      try {
        ;({ handle } = await uploadResumableMedia({ appId, accessToken, ...orderConfirmationSample() }))
      } catch {
        return failure(502, 'sample_upload_failed', 'Could not upload the sample image to Meta. Check the WhatsApp connection.')
      }

      try {
        // Meta enforces unique name/language pairs per WABA, even when
        // concurrent requests both miss the read. Make only one create call.
        const created = await submitMessageTemplate({
          wabaId, accessToken, payload: buildMetaTemplatePayload(orderConfirmationPayload(handle)),
        })
        if (created.category !== undefined && created.category !== definition.category) {
          return remoteConflict(created.id)
        }
        metaId = created.id
        status = normalizeStatus(created.status)
        outcome = 'submitted'
      } catch {
        // A create error could be a duplicate or a lost success. Verify
        // against Meta, not by guessing from the error or issuing a retry.
        const found = await lookup(wabaId, accessToken)
        if (found.kind === 'conflict') return remoteConflict()
        if (found.kind !== 'verified') {
          return failure(502, 'submission_unconfirmed', `Could not confirm Meta's submission result. ${RECOVERY}`)
        }
        ;({ id: metaId, status } = found)
        handle = undefined // The winning request may have uploaded a different handle.
      }
    }

    try {
      // Insert only. The catalog's tenant/name/language unique index also
      // protects local drafts or rows written by sync/webhooks during the POST.
      const { data: saved, error } = await supabase.from('message_templates').insert({
        ...orderConfirmationPayload(handle),
        account_id: accountId,
        user_id: userId,
        meta_template_id: metaId,
        status,
        ...(outcome === 'submitted' ? { last_submitted_at: new Date().toISOString() } : {}),
      }).select('id').single()
      if (!error && saved) return success(outcome, saved.id, metaId, status)
    } catch {
      // A transport failure can leave local persistence uncertain too.
    }
    return failure(500, 'local_save_failed', `The template exists in Meta but could not be saved locally. ${RECOVERY}`, metaId)
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) return toErrorResponse(error)
    return failure(500, 'installation_failed', 'Could not prepare the template installation. Check the WhatsApp connection.')
  }
}
