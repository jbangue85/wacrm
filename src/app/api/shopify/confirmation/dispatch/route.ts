import { timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { dispatchInitialConfirmations } from '@/lib/shopify/initial-confirmation-dispatcher'

export const runtime = 'nodejs'
export const maxDuration = 30

const reply = (body: object, status = 200) => Response.json(body, {
  status, headers: { 'Cache-Control': 'no-store' },
})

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

  try {
    const results = await dispatchInitialConfirmations(supabaseAdmin())
    return reply(results, results.listUnavailable ? 503 : 200)
  } catch {
    // Never expose candidate data, credentials or raw provider/database errors.
    return reply({ error: 'dispatch unavailable' }, 503)
  }
}
