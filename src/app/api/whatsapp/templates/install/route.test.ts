import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetRateLimitForTests, RATE_LIMITS } from '@/lib/rate-limit'
import { POST } from './route'

const NAME = 'mokka_confirmacion_con_imagen_v2'
const KEY = { name: NAME, language: 'es' }
const BODY = 'Hola, {{1}}\n\nQueremos confirmar los detalles de tu pedido y la dirección en donde sera entregado:\n✔ Producto: {{2}}\n✔ Valor: {{3}}\n📍 Dirección: {{4}}\n\nSi toda la información es correcta, pulsa en Confirmar Pedido para continuar con el envío 👇🏼'
const SAMPLE = ['Cliente de ejemplo', 'Producto de ejemplo', '$50.000', 'Dirección ficticia']
const BUTTONS = [
  { type: 'QUICK_REPLY', text: 'CONFIRMAR PEDIDO' },
  { type: 'QUICK_REPLY', text: 'Modificar Datos' },
]
const WABA = '1234'
const META = 'https://graph.facebook.com/v21.0'
const RECOVERY = 'Sync from Meta and check the template before trying again.'
const template = { ...KEY, id: '987', status: 'PENDING', category: 'UTILITY', components: [
  { type: 'HEADER', format: 'IMAGE' },
  { type: 'BODY', text: BODY },
  { type: 'BUTTONS', buttons: BUTTONS },
] }
const fetchMeta = vi.fn<typeof fetch>()
const writes = vi.fn<(row: object) => void>()
const read = vi.fn<(table: string, filters: Record<string, unknown>) => void>()
const tenant = { account_id: 'workspace-1' }
let user: { id: string } | null
let role: string
let config: { waba_id: string; access_token: string } | null
let local: object | null
let saveError: { code: string; message: string } | null

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: () => 'test-token' }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user } }) },
    from(table: string) {
      const filters: Record<string, unknown> = {}
      let row: object | undefined
      const b = {
        select: () => b,
        eq: (key: string, value: unknown) => { filters[key] = value; return b },
        insert: (value: object) => { writes(value); row = value; return b },
        async maybeSingle() {
          if (row) return { data: saveError ? null : { id: 'local-1', ...row }, error: saveError }
          read(table, filters)
          const rows: Record<string, unknown> = {
            profiles: { ...tenant, account_role: role },
            accounts: { id: tenant.account_id, name: 'Workspace' },
            whatsapp_config: config,
            message_templates: local && ('name' in local) && local.name !== filters.name ? null : local,
          }
          return { data: rows[table], error: null }
        },
        single() { return b.maybeSingle() },
      }
      return b
    },
  }),
}))

beforeEach(() => {
  __resetRateLimitForTests()
  vi.clearAllMocks()
  fetchMeta.mockReset()
  vi.stubGlobal('fetch', fetchMeta)
  vi.stubEnv('META_APP_ID', '4567')
  vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', '')
  user = { id: 'user-1' }
  role = 'admin'
  config = { waba_id: WABA, access_token: 'fake-encrypted' }
  local = null
  saveError = null
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

function install(options: RequestInit = {}) {
  return POST(new Request('https://crm.example.test/api/whatsapp/templates/install', {
    ...options,
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin', ...options.headers },
  }))
}
function lookup(...data: object[]) {
  fetchMeta.mockResolvedValueOnce(Response.json({ data }))
}
function upload() {
  fetchMeta.mockResolvedValueOnce(Response.json({ id: 'upload:demo' }))
  fetchMeta.mockResolvedValueOnce(Response.json({ h: 'demo-handle' }))
}
async function expectFailure(response: Response, status: number, body: object, requests: number) {
  expect(response.status).toBe(status)
  expect(await response.json()).toStrictEqual(body)
  expect(fetchMeta).toHaveBeenCalledTimes(requests)
  expect(writes).not.toHaveBeenCalled()
}

describe('POST /api/whatsapp/templates/install', () => {
  it('requires an authenticated admin before querying configuration or calling Meta', async () => {
    user = null
    const anonymous = await install()
    expect(anonymous.status).toBe(401)
    expect(await anonymous.json()).toStrictEqual({ error: expect.any(String) })
    user = { id: 'user-1' }
    role = 'agent'
    const agent = await install()
    expect(agent.status).toBe(403)
    expect(await agent.json()).toStrictEqual({ error: expect.any(String) })
    expect(read).not.toHaveBeenCalledWith('whatsapp_config', expect.anything())
    expect(fetchMeta).not.toHaveBeenCalled()
    expect(writes).not.toHaveBeenCalled()
  })

  it('refuses cross-origin browser requests before reading config', async () => {
    await expectFailure(await install({ headers: { 'sec-fetch-site': 'same-site' } }), 403,
      { code: 'cross_origin_request', error: 'Use the template manager to install this preset.' }, 0)
    expect(read).not.toHaveBeenCalledWith('whatsapp_config', expect.anything())
  })

  it.each([null, { waba_id: '', access_token: 'fake-encrypted' }])('requires a connected WABA (%j)', async (value) => {
    config = value
    await expectFailure(await install(), 400, { code: 'whatsapp_not_connected', error: 'Connect WhatsApp before installing this template.' }, 0)
  })

  it('honors the dry-run guard without creating a fake template', async () => {
    vi.stubEnv('WHATSAPP_TEMPLATES_DRY_RUN', 'true')
    await expectFailure(await install(), 503, { code: 'dry_run_enabled', error: 'Template installation is disabled in dry-run mode.' }, 0)
  })

  it('uploads and creates only the fixed preset on the authenticated WABA, ignoring caller overrides', async () => {
    lookup()
    upload()
    fetchMeta.mockResolvedValueOnce(Response.json({ id: template.id, status: 'PENDING_REVIEW', category: 'UTILITY' }))
    const res = await install({ body: JSON.stringify({ account_id: 'other', waba_id: 'other', name: 'other', header_media_url: 'https://invalid.test/ignore.png' }) })
    expect(res.status).toBe(201)
    expect(await res.json()).toStrictEqual({ success: true, outcome: 'submitted', template: { ...KEY, id: 'local-1', meta_template_id: '987', status: 'PENDING' } })
    expect(read).toHaveBeenCalledWith('whatsapp_config', tenant)
    expect(read).toHaveBeenCalledWith('message_templates', { ...tenant, ...KEY })
    const calls = fetchMeta.mock.calls
    expect(calls).toHaveLength(4)
    expect(String(calls[0][0])).toBe(`${META}/${WABA}/message_templates?name=${NAME}&fields=id%2Cname%2Clanguage%2Cstatus%2Ccategory%2Ccomponents`)
    expect(calls[0][1]).toMatchObject({ headers: { Authorization: 'Bearer test-token' } })
    const uploadUrl = new URL(String(calls[1][0]))
    expect(uploadUrl.origin + uploadUrl.pathname).toBe(`${META}/4567/uploads`)
    const bytes = calls[2][1]?.body as unknown as Uint8Array
    expect(Object.fromEntries(uploadUrl.searchParams)).toStrictEqual({ file_name: 'order-confirmation-sample.png', file_length: String(bytes.byteLength), file_type: 'image/png', access_token: 'test-token' })
    expect(Buffer.from(bytes).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(calls[2]).toEqual([`${META}/upload:demo`, { method: 'POST', headers: { Authorization: 'OAuth test-token', file_offset: '0' }, body: bytes }])
    expect(calls[3][0]).toBe(`${META}/${WABA}/message_templates`)
    expect(calls[3][1]).toMatchObject({ method: 'POST', headers: { Authorization: 'Bearer test-token' } })
    expect(JSON.parse(String(calls[3][1]?.body))).toStrictEqual({ ...KEY, category: 'UTILITY', components: [
      { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['demo-handle'] } },
      { type: 'BODY', text: BODY, example: { body_text: [SAMPLE] } },
      { type: 'BUTTONS', buttons: BUTTONS },
    ] })
    expect(writes).toHaveBeenCalledExactlyOnceWith({ ...tenant, ...KEY, user_id: 'user-1', category: 'Utility', header_type: 'image', header_handle: 'demo-handle', body_text: BODY, buttons: BUTTONS, sample_values: { body: SAMPLE }, status: 'PENDING', meta_template_id: '987', last_submitted_at: expect.any(String) })
  })

  it('leaves the old local and remote identity untouched and submits only the prefixed preset', async () => {
    local = { id: 'old-local', name: 'confirmacion_con_imagen_v2', status: 'DRAFT', meta_template_id: null }
    lookup({ ...template, id: 'old-meta', name: 'confirmacion_con_imagen_v2', status: 'APPROVED' })
    upload()
    fetchMeta.mockResolvedValueOnce(Response.json({ id: 'new-meta', status: 'PENDING' }))
    const res = await install()
    expect(res.status).toBe(201)
    expect(await res.json()).toStrictEqual({ success: true, outcome: 'submitted', template: { ...KEY, id: 'local-1', meta_template_id: 'new-meta', status: 'PENDING' } })
    expect(read).toHaveBeenCalledWith('message_templates', { ...tenant, ...KEY })
    expect(fetchMeta).toHaveBeenCalledTimes(4)
    expect(String(fetchMeta.mock.calls[0][0])).toContain(`name=${NAME}`)
    expect(JSON.parse(String(fetchMeta.mock.calls[3][1]?.body)).name).toBe(NAME)
    expect(fetchMeta.mock.calls.every(([, init]) => init?.method !== 'DELETE')).toBe(true)
    expect(writes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...KEY, meta_template_id: 'new-meta' }))
  })

  it('does not touch a same-key local draft', async () => {
    local = { id: 'draft', status: 'DRAFT', meta_template_id: null }
    await expectFailure(await install(), 409, { code: 'local_conflict', error: 'A local template already uses this name and language. Check it manually before installing.' }, 0)
  })

  it.each(['APPROVED', 'PENDING'] as const)('reuses a verified %s template without resubmitting', async (status) => {
    lookup({ ...template, status })
    const res = await install()
    expect(res.status).toBe(200)
    expect(await res.json()).toStrictEqual({ success: true, outcome: 'existing', template: { ...KEY, id: 'local-1', meta_template_id: '987', status } })
    expect(fetchMeta).toHaveBeenCalledTimes(1)
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('checks a linked local template against Meta before reuse and never rewrites it', async () => {
    local = { id: 'existing-local', meta_template_id: '987', status: 'PENDING' }
    lookup({ ...template, status: 'APPROVED' })
    const res = await install()
    expect(res.status).toBe(200)
    expect(await res.json()).toStrictEqual({ success: true, outcome: 'existing', template: { ...KEY, id: 'existing-local', meta_template_id: '987', status: 'APPROVED' } })
    expect(fetchMeta).toHaveBeenCalledTimes(1)
    expect(writes).not.toHaveBeenCalled()
  })

  it.each([
    { status: 'REJECTED' }, { status: 'UNKNOWN' }, { category: 'MARKETING' }, { components: undefined },
    { components: [...template.components, { type: 'FOOTER', text: 'Other' }] },
    { components: [template.components[0], { type: 'BODY', text: BODY + ' ' }, template.components[2]] },
    { components: [...template.components.slice(0, 2), { type: 'BUTTONS', buttons: [...BUTTONS].reverse() }] },
  ])('stops on a remote conflict or unverifiable definition (%j)', async (overrides) => {
    lookup({ ...template, ...overrides })
    await expectFailure(await install(), 409, { code: 'remote_conflict', error: `Meta has a conflicting or unverifiable template. ${RECOVERY}` }, 1)
  })

  it('does not create when Meta lookup is incomplete', async () => {
    fetchMeta.mockResolvedValueOnce(Response.json({ data: [], paging: { next: 'https://invalid.test' } }))
    await expectFailure(await install(), 502, { code: 'meta_lookup_failed', error: `Could not verify the template in Meta. ${RECOVERY}` }, 1)
  })

  it('does not create or save if resumable upload fails', async () => {
    lookup()
    fetchMeta.mockResolvedValueOnce(Response.json({ error: { message: 'private Meta error' } }, { status: 400 }))
    await expectFailure(await install(), 502, { code: 'sample_upload_failed', error: 'Could not upload the sample image to Meta. Check the WhatsApp connection.' }, 2)
  })

  it('reconciles a Meta duplicate by checking the actual definition, not by posting again', async () => {
    lookup()
    upload()
    fetchMeta.mockResolvedValueOnce(Response.json({ error: { code: 100, error_subcode: 2388024 } }, { status: 400 }))
    lookup(template)
    const res = await install()
    expect(res.status).toBe(200)
    expect(await res.json()).toStrictEqual({ success: true, outcome: 'existing', template: { ...KEY, id: 'local-1', meta_template_id: '987', status: 'PENDING' } })
    expect(fetchMeta).toHaveBeenCalledTimes(5)
    expect(fetchMeta.mock.calls[4][1]?.method).not.toBe('POST')
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('reports an unresolved submission without retrying POST or writing a draft', async () => {
    lookup()
    upload()
    fetchMeta.mockRejectedValueOnce(new Error('transport detail'))
    lookup()
    await expectFailure(await install(), 502, { code: 'submission_unconfirmed', error: `Could not confirm Meta's submission result. ${RECOVERY}` }, 5)
    expect(fetchMeta.mock.calls[4][1]?.method).not.toBe('POST')
  })

  it('reports the Meta id if local persistence fails after creating the template', async () => {
    lookup()
    upload()
    fetchMeta.mockResolvedValueOnce(Response.json({ id: template.id, status: 'PENDING' }))
    saveError = { code: '23505', message: 'private database error' }
    const res = await install()
    expect(res.status).toBe(500)
    expect(await res.json()).toStrictEqual({ code: 'local_save_failed', error: `The template exists in Meta but could not be saved locally. ${RECOVERY}`, meta_template_id: '987' })
    expect(writes).toHaveBeenCalledTimes(1)
    expect(fetchMeta).toHaveBeenCalledTimes(4)
  })

  it('shares the WhatsApp admin rate limit without making more Meta calls', async () => {
    for (let i = 0; i < RATE_LIMITS.whatsappAdmin.limit; i++) {
      config = null
      expect((await install()).status).toBe(400)
    }
    expect((await install()).status).toBe(429)
    expect(fetchMeta).not.toHaveBeenCalled()
    expect(writes).not.toHaveBeenCalled()
  })
})
