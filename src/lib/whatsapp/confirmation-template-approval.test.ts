import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyConfirmationTemplateApproval } from './confirmation-template-approval'

vi.mock('server-only', () => ({}))

const workspace = { wabaId: '1234', accessToken: 'workspace-test-token' }
const approved = {
  id: '5678',
  name: 'mokka_confirmacion_con_imagen_v2',
  language: 'es',
  status: 'APPROVED',
  category: 'UTILITY',
  components: [
    { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['remote-example'] } },
    { type: 'BODY', text: 'Hola, {{1}}\n\nQueremos confirmar los detalles de tu pedido y la dirección en donde sera entregado:\n✔ Producto: {{2}}\n✔ Valor: {{3}}\n📍 Dirección: {{4}}\n\nSi toda la información es correcta, pulsa en Confirmar Pedido para continuar con el envío 👇🏼' },
    { type: 'BUTTONS', buttons: [
      { type: 'QUICK_REPLY', text: 'CONFIRMAR PEDIDO' },
      { type: 'QUICK_REPLY', text: 'Modificar Datos' },
    ] },
  ],
}
const [header, body, buttons] = approved.components
const unavailable = { approved: false, reason: 'unavailable' }
const notApproved = { approved: false, reason: 'not_approved' }
const request = vi.fn<typeof fetch>()

beforeEach(() => {
  request.mockReset().mockImplementation(async () => Response.json({ data: [] }))
  vi.stubGlobal('fetch', request)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function reply(data: unknown) {
  request.mockResolvedValueOnce(Response.json(data))
}

describe('verifyConfirmationTemplateApproval', () => {
  it.each(['503', 'pagination', 'hang'])('verifies a saved legacy ID despite unrelated prefixed %s', async failure => {
    const legacy = { ...approved, name: 'confirmacion_con_imagen_v2' }
    let unrelatedSignal: AbortSignal | undefined
    request.mockImplementation((input, init) => {
      if (new URL(String(input)).searchParams.get('name') === legacy.name) return Promise.resolve(Response.json({ data: [legacy] }))
      unrelatedSignal = init?.signal as AbortSignal
      if (failure === '503') return Promise.resolve(new Response(null, { status: 503 }))
      if (failure === 'pagination') return Promise.resolve(Response.json({ data: [], paging: { next: 'https://example.invalid' } }))
      return new Promise((_resolve, reject) => unrelatedSignal?.addEventListener('abort', () => reject(new Error('aborted'))))
    })
    const result = await Promise.race([
      verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' }),
      new Promise(resolve => setTimeout(() => resolve('slow'), 100)),
    ])
    expect(result).toEqual({ approved: true, templateId: '5678', templateName: legacy.name })
    expect(request).toHaveBeenCalledTimes(2)
    expect(unrelatedSignal?.aborted).toBe(true)
  })

  it.each(['prefixed', 'legacy'] as const)('rejects a paused saved %s ID despite lookup failure for the other name', async saved => {
    const paused = { ...approved, name: saved === 'legacy' ? 'confirmacion_con_imagen_v2' : approved.name, status: 'PAUSED' }
    request.mockImplementation(async input => new URL(String(input)).searchParams.get('name') === paused.name
      ? Response.json({ data: [paused] }) : new Response(null, { status: 503 }))
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: paused.id })).toEqual(notApproved)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it('does not wait on a stalled unrelated lookup after identifying a paused saved ID', async () => {
    reply({ data: [{ ...approved, status: 'PAUSED' }] })
    let unrelatedSignal: AbortSignal | null | undefined
    request.mockImplementationOnce((_input, init) => {
      unrelatedSignal = init?.signal
      return new Promise((_resolve, reject) => unrelatedSignal?.addEventListener('abort', () => reject(unrelatedSignal?.reason)))
    })
    const result = await Promise.race([
      verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: approved.id }),
      new Promise(resolve => setTimeout(() => resolve('slow'), 100)),
    ])
    expect(result).toEqual(notApproved)
    expect(unrelatedSignal?.aborted).toBe(true)
  })

  it('rejects an unrelated ID even when the other lookup is incomplete', async () => {
    reply({ data: [], paging: { next: 'https://example.invalid' } })
    reply({ data: [{ ...approved, name: 'confirmacion_con_imagen_v2', id: '9999' }] })
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' })).toEqual(unavailable)
  })
  it('requires the prefixed name on activation and verifies the saved legacy ID after a different prefixed ID', async () => {
    const legacy = { ...approved, name: 'confirmacion_con_imagen_v2' }
    reply({ data: [legacy] })
    expect(await verifyConfirmationTemplateApproval(workspace)).toEqual(notApproved)
    expect(request).toHaveBeenCalledTimes(1)
    reply({ data: [{ ...approved, id: '9012' }] })
    reply({ data: [legacy] })
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' })).toEqual({ approved: true, templateId: '5678', templateName: legacy.name })
    expect(new URL(String(request.mock.calls[2][0])).searchParams.get('name')).toBe(legacy.name)
    expect(request.mock.calls[2][1]?.signal).toBe(request.mock.calls[1][1]?.signal)
  })

  it.each([
    ['paused', { data: [{ ...approved, name: 'confirmacion_con_imagen_v2', status: 'PAUSED' }] }, notApproved],
    ['wrong language', { data: [{ ...approved, name: 'confirmacion_con_imagen_v2', language: 'es_MX' }] }, notApproved],
    ['wrong definition', { data: [{ ...approved, name: 'confirmacion_con_imagen_v2', category: 'MARKETING' }] }, notApproved],
    ['malformed', { data: [{ ...approved, name: 'confirmacion_con_imagen_v2', components: null }] }, unavailable],
    ['incomplete', { data: [], paging: { next: 'https://example.invalid' } }, unavailable],
  ])('fails closed on legacy %s', async (_label, legacy, expected) => {
    reply({ data: [] })
    reply(legacy)
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' })).toEqual(expected)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('never substitutes another legacy ID or falls back for a paused saved prefixed ID', async () => {
    reply({ data: [] })
    reply({ data: [{ ...approved, name: 'confirmacion_con_imagen_v2', id: '9999' }] })
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' })).toEqual(notApproved)
    reply({ data: [{ ...approved, status: 'PAUSED' }] })
    reply({ data: [] })
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' })).toEqual(notApproved)
    expect(request).toHaveBeenCalledTimes(4)
  })
  it('reads only the workspace WABA, with a bounded, uncached, redirect-free HTTPS GET', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    reply({ data: [{ ...approved, components: [body, header, buttons] }], paging: { cursors: { before: 'a', after: 'b' } } })
    expect(await verifyConfirmationTemplateApproval(workspace)).toStrictEqual({ approved: true, templateId: '5678', templateName: 'mokka_confirmacion_con_imagen_v2' })
    expect(request).toHaveBeenCalledTimes(1)
    const [input, options] = request.mock.calls[0]
    const url = new URL(String(input))
    expect(`${url.origin}${url.pathname}`).toBe('https://graph.facebook.com/v21.0/1234/message_templates')
    expect([...url.searchParams]).toStrictEqual([
      ['name', 'mokka_confirmacion_con_imagen_v2'], ['fields', 'id,name,language,status,category,components'],
    ])
    expect(timeout).toHaveBeenCalledExactlyOnceWith(10_000)
    expect(options).toStrictEqual({
      method: 'GET', headers: { Authorization: 'Bearer workspace-test-token' }, cache: 'no-store',
      redirect: 'error', signal: timeout.mock.results[0].value,
    })
  })

  it('checks a selected ID on every call, including after approval changes and between workspaces', async () => {
    const selected = { ...workspace, expectedTemplateId: '5678' }
    reply({ data: [approved] })
    reply({ data: [] })
    reply({ data: [{ ...approved, status: 'PAUSED' }] })
    reply({ data: [] })
    reply({ data: [{ ...approved, id: '9012' }] })
    reply({ data: [] })
    expect(await verifyConfirmationTemplateApproval(selected)).toStrictEqual({ approved: true, templateId: '5678', templateName: 'mokka_confirmacion_con_imagen_v2' })
    expect(await verifyConfirmationTemplateApproval(selected)).toStrictEqual(notApproved)
    expect(await verifyConfirmationTemplateApproval({ ...selected, wabaId: '4321', accessToken: 'other-test-token' })).toStrictEqual(notApproved)
    expect(request).toHaveBeenCalledTimes(6)
    const [input, options] = request.mock.calls[4]
    expect(new URL(String(input)).pathname).toBe('/v21.0/4321/message_templates')
    expect(options?.headers).toStrictEqual({ Authorization: 'Bearer other-test-token' })
  })

  it.each([
    ['no template', []],
    ['another name', [{ ...approved, name: 'another_template' }]],
    ['another language', [{ ...approved, language: 'es_MX' }]],
    ['pending', [{ ...approved, status: 'PENDING' }]],
    ['pending review', [{ ...approved, status: 'PENDING_REVIEW' }]],
    ['rejected', [{ ...approved, status: 'REJECTED' }]],
    ['nonliteral approval', [{ ...approved, status: 'approved' }]],
    ['another category', [{ ...approved, category: 'MARKETING' }]],
    ['text header', [{ ...approved, components: [{ ...header, format: 'TEXT' }, body, buttons] }]],
    ['changed copy', [{ ...approved, components: [header, { ...body, text: body.text?.replace('sera', 'será') }, buttons] }]],
    ['reordered variables', [{ ...approved, components: [header, { ...body, text: body.text?.replace('{{2}}', '{{3}}') }, buttons] }]],
    ['footer', [{ ...approved, components: [...approved.components, { type: 'FOOTER', text: 'Extra' }] }]],
    ['duplicate component', [{ ...approved, components: [header, body, body] }]],
    ['reversed replies', [{ ...approved, components: [header, body, { ...buttons, buttons: buttons.buttons?.slice().reverse() }] }]],
    ['one reply', [{ ...approved, components: [header, body, { ...buttons, buttons: buttons.buttons?.slice(0, 1) }] }]],
    ['changed button type', [{ ...approved, components: [header, body, { ...buttons, buttons: [buttons.buttons?.[0], { type: 'URL', text: 'Modificar Datos' }] }] }]],
    ['changed button copy', [{ ...approved, components: [header, body, { ...buttons, buttons: [buttons.buttons?.[0], { type: 'QUICK_REPLY', text: 'Modificar datos' }] }] }]],
  ])('refuses %s', async (_label, data) => {
    reply({ data })
    expect(await verifyConfirmationTemplateApproval(workspace)).toStrictEqual(notApproved)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['duplicate exact candidates', { data: [approved, { ...approved, id: '9999', status: 'PENDING' }] }],
    ['duplicated row', { data: [approved, approved] }],
    ['same ID in another namespace', { data: [approved, { ...approved, language: 'es_MX' }] }],
    ['missing namespace fields', { data: [approved, { name: approved.name }] }],
    ['missing template ID', { data: [{ ...approved, id: undefined }] }],
    ['malformed template ID', { data: [{ ...approved, id: 'raw-meta-diagnostic' }] }],
    ['missing status', { data: [{ ...approved, status: undefined }] }],
    ['missing category', { data: [{ ...approved, category: undefined }] }],
    ['missing components', { data: [{ ...approved, components: undefined }] }],
    ['next page', { data: [approved], paging: { next: 'https://example.invalid/raw-meta-diagnostic' } }],
    ['malformed pagination', { data: [approved], paging: { next: false } }],
    ['malformed envelope', { data: approved }],
    ['Meta error envelope', { data: [approved], error: { message: workspace.accessToken } }],
  ])('fails closed on %s', async (_label, envelope) => {
    reply(envelope)
    expect(await verifyConfirmationTemplateApproval({ ...workspace, expectedTemplateId: '5678' })).toStrictEqual(unavailable)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['unsafe WABA path', { ...workspace, wabaId: '1234/../4321' }],
    ['absent token', { ...workspace, accessToken: '' }],
    ['invalid authorization header', { ...workspace, accessToken: 'test-token\r\n' }],
    ['invalid selected ID', { ...workspace, expectedTemplateId: '' }],
  ])('makes no request for %s', async (_label, input) => {
    expect(await verifyConfirmationTemplateApproval(input)).toStrictEqual(unavailable)
    expect(request).not.toHaveBeenCalled()
  })

  it.each([206, 302, 429, 500])('discards response %i without reading it', async (status) => {
    const response = Response.json({ data: [approved] }, { status, headers: { Location: 'https://example.invalid' } })
    const read = vi.spyOn(response.body!, 'getReader')
    const cancel = vi.spyOn(response.body!, 'cancel')
    request.mockResolvedValueOnce(response)
    expect(await verifyConfirmationTemplateApproval(workspace)).toStrictEqual(unavailable)
    expect(read).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('does not expose thrown transport errors or malformed bodies', async () => {
    request.mockRejectedValueOnce(new Error(workspace.accessToken))
    request.mockResolvedValueOnce(new Response(workspace.accessToken))
    expect(await verifyConfirmationTemplateApproval(workspace)).toStrictEqual(unavailable)
    expect(await verifyConfirmationTemplateApproval(workspace)).toStrictEqual(unavailable)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('rejects an oversized response even when the JSON would otherwise authenticate the template', async () => {
    reply({ data: [approved], ignored: 'x'.repeat(128 * 1024) })
    expect(await verifyConfirmationTemplateApproval(workspace)).toStrictEqual(unavailable)
    expect(request).toHaveBeenCalledTimes(1)
  })
})
