import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { buildMetaTemplatePayload } from './template-components'
import { orderConfirmationPayload, orderConfirmationSample } from './order-confirmation-preset'

const expectedBody = 'Hola, {{1}}\n\nQueremos confirmar los detalles de tu pedido y la dirección en donde sera entregado:\n✔ Producto: {{2}}\n✔ Valor: {{3}}\n📍 Dirección: {{4}}\n\nSi toda la información es correcta, pulsa en Confirmar Pedido para continuar con el envío 👇🏼'

describe('order confirmation preset', () => {
  it('builds exactly one fixed Spanish utility definition, with positional synthetic values', () => {
    expect(buildMetaTemplatePayload(orderConfirmationPayload('demo-handle'))).toStrictEqual({
      name: 'mokka_confirmacion_con_imagen_v2',
      language: 'es',
      category: 'UTILITY',
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['demo-handle'] } },
        { type: 'BODY', text: expectedBody, example: { body_text: [['Cliente de ejemplo', 'Producto de ejemplo', '$50.000', 'Dirección ficticia']] } },
        { type: 'BUTTONS', buttons: [
          { type: 'QUICK_REPLY', text: 'CONFIRMAR PEDIDO' },
          { type: 'QUICK_REPLY', text: 'Modificar Datos' },
        ] },
      ],
    })
  })

  it('bundles a decodable 320×180 RGB PNG with multiple colors, without any image URL', () => {
    const { fileName, mimeType, bytes } = orderConfirmationSample()
    expect(fileName).toBe('order-confirmation-sample.png')
    expect(mimeType).toBe('image/png')
    const png = Buffer.from(bytes)
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.subarray(12, 16).toString()).toBe('IHDR')
    expect(png.readUInt32BE(16)).toBe(320)
    expect(png.readUInt32BE(20)).toBe(180)
    expect([...png.subarray(24, 29)]).toEqual([8, 2, 0, 0, 0])
    const imageData = []
    let offset = 8
    while (offset < png.length) {
      const length = png.readUInt32BE(offset)
      const type = png.subarray(offset + 4, offset + 8).toString()
      if (type === 'IDAT') imageData.push(png.subarray(offset + 8, offset + 8 + length))
      offset += length + 12
      if (type === 'IEND') break
    }
    expect(offset).toBe(png.length)
    const pixels = inflateSync(Buffer.concat(imageData))
    expect(pixels.length).toBe(180 * (1 + 320 * 3))
    expect(new Set(pixels).size).toBeGreaterThan(3)
  })
})
