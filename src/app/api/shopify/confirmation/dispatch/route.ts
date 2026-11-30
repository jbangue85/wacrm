import { timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { dispatchInitialConfirmations, type DispatchCursor } from '@/lib/shopify/initial-confirmation-dispatcher'
import { SHOP_DOMAIN } from '@/lib/shopify/installation'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

export const runtime = 'nodejs'
export const maxDuration = 30

const CHECKPOINT_HEADER = 'x-shopify-dispatch-checkpoint'
const PURPOSE = 'shopify-initial-dispatch-v1'
const ORDER_ID = /^(?:gid:\/\/shopify\/Order\/)?[1-9][0-9]{0,19}$/
const reply = (body: object, status = 200, checkpoint?: string) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store', ...(checkpoint && { [CHECKPOINT_HEADER]: checkpoint }) },
})

function readCheckpoint(header: string | null): DispatchCursor | null {
  if (header === 'start') return null
  // Only authenticated GCM tokens; the generic decrypt helper also accepts legacy CBC.
  if (!header || !/^[a-f0-9]{24}:(?:[a-f0-9]{2}){1,512}:[a-f0-9]{32}$/.test(header)) throw new Error('Invalid checkpoint')
  const values: unknown = JSON.parse(decrypt(header))
  if (Array.isArray(values) && values.length === 1 && values[0] === PURPOSE) return null
  if (!Array.isArray(values) || values.length !== 5 || !values.every(value => typeof value === 'string')) throw new Error('Invalid checkpoint')
  const [purpose, p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id] = values
  if (purpose !== PURPOSE || !/^\d{4}-\d{2}-\d{2}T[0-9:.+-]{8,24}(?:Z)?$/.test(p_after_created_at) ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(p_after_account_id) || !SHOP_DOMAIN.test(p_after_shop) ||
      !ORDER_ID.test(p_after_order_id)) throw new Error('Invalid checkpoint')
  return { p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id }
}

function checkpointValue(cursor: DispatchCursor) {
  const { p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id } = cursor
  if (!ORDER_ID.test(p_after_order_id)) throw new Error('Invalid checkpoint')
  return JSON.stringify([PURPOSE, p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id])
}

export async function POST(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected?.trim()) return reply({ error: 'cron not configured' }, 503)

  const supplied = Buffer.from(request.headers.get('x-cron-secret') ?? '')
  const wanted = Buffer.from(expected)
  if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted)) {
    return reply({ error: 'Unauthorized' }, 401)
  }
  if (['true', '1'].includes(process.env.WHATSAPP_TEMPLATES_DRY_RUN ?? '')) {
    return reply({ error: 'dispatch disabled by dry run' }, 503)
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || !process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
      !/^[0-9a-fA-F]{64}$/.test(process.env.ENCRYPTION_KEY ?? '')) {
    return reply({ error: 'dispatch not configured' }, 503)
  }

  let current: DispatchCursor | null
  try {
    current = readCheckpoint(request.headers.get(CHECKPOINT_HEADER))
  } catch {
    return reply({ error: 'invalid dispatch checkpoint' }, 400)
  }

  try {
    const original = current && checkpointValue(current)
    const checkpoint = { current }
    const results = await dispatchInitialConfirmations(supabaseAdmin(), checkpoint)
    const next = checkpoint.current && checkpointValue(checkpoint.current)
    if (results.listUnavailable || results.preflightUnavailable > 0) {
      const advanced = next !== original
      // The adapter intentionally rejects literal start on 503; authenticate a wrap marker instead.
      return reply(results, 503, advanced ? encrypt(next ?? JSON.stringify([PURPOSE])) : undefined)
    }
    return reply(results, 200, next ? encrypt(next) : 'start')
  } catch {
    // Never expose candidate data, credentials or raw provider/database errors.
    return reply({ error: 'dispatch unavailable' }, 503)
  }
}
