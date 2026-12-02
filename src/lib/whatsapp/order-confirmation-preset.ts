import type { TemplatePayload } from './template-validators'

export const ORDER_CONFIRMATION_KEY = {
  name: 'mokka_confirmacion_con_imagen_v2',
  language: 'es',
} as const

export function orderConfirmationPayload(handle?: string): TemplatePayload {
  return {
    ...ORDER_CONFIRMATION_KEY,
    category: 'Utility',
    header_type: 'image',
    ...(handle ? { header_handle: handle } : {}),
    body_text: 'Hola, {{1}}\n\nQueremos confirmar los detalles de tu pedido y la dirección en donde sera entregado:\n✔ Producto: {{2}}\n✔ Valor: {{3}}\n📍 Dirección: {{4}}\n\nSi toda la información es correcta, pulsa en Confirmar Pedido para continuar con el envío 👇🏼',
    buttons: [
      { type: 'QUICK_REPLY', text: 'CONFIRMAR PEDIDO' },
      { type: 'QUICK_REPLY', text: 'Modificar Datos' },
    ],
    sample_values: { body: ['Cliente de ejemplo', 'Producto de ejemplo', '$50.000', 'Dirección ficticia'] },
  }
}

// Original 320×180 illustration of a parcel and checkmark. Bundled inline so
// the server can upload bytes without a public URL, extra asset tracing or PII.
const SAMPLE_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAAEEklEQVR42u3dMW4UQRCGUZ+F+3AbH8ABp+AmRNyC2BIhEZHDJbDkhGXZ2amqru5+1pebXv1PsvB4+un325ukSXvyEUgASwJYEsASwJIAlgSwJIAlgCUBLAlgCWBJAEsCWBLAEsCSAJYEsCSAJYAlASwJYAlgSQBLAlgSwBLAkgCWBLAkgCWAJQEsCWAJYEkASwJYEsASwJIAlgSwBLBPQQJYEsCSAJYA3qxf3140RbYKMMAAAwywAAYYYAEMMMAAAwywAAYYYAEMMMACGGCAAQYYYAEMMMACGGCAARbADwD+/uWz8gIYYIABBhhggAEGGOAhffr6fDSAAQZ4PrfdJAMM8I6AQ+h2YAwwwLktT3csYwMDeBfAqXRHMTYwgNcHXEa3nrGBAbw44CF6ywwbGMArAx6ot8awgQG8JuCBaC+XSxljAwN4QcBj9f4NOM+wgQG8GuDheq8CTjJsYAADHKwXYIABnljvvwBnGDYwgNcB3ETvDcDhhg0M4EUA99F7G3CsYQMDGOBgvQADDPDEev8LONCwgQEMcLBegAEGOF7vPa5C9N75jQAGGOBjgEMMX+74AhhggIN/eD6k64ze+78FwAADHPakVLFegAHeHXDGw1JlekMMGxjAmwI+hC1JL8AAA5z4yFS2XoAB3hdwzVNTqXrPGzYwgHcHfINfgV6AAQY45dmpGr0AAwxw/ONTZXoBBhjgYMOVegEGGOD4X+eW6QUYYICrDfd5d7SBAbwd4JOGW7383cAA3hHww4a73d5gYABvCvgBww2vXzEwgPcFfMhwz/uTDAzgrQEH/oE+wAADPOY9WAP1AgwwwMNeEAswwAD3Bdz/DmEDAxhggAEWwAADDHCr/8dqrhdggAG+/tJZgAHWfICTbnIAGGCA0x/nqL9gyXuhAQb4ed4ABnh3wPMadjcSwAADbGMATw54RsPuBwYYYIABBngJwHMZDjy1gQEMMMAAazTgWQzHHtnAAF4HcH/D4ec1MICXAtzZcMZhDQxggAEGWG0A9zScdFIDA3hBwN0M5x3TwABeE3ATxtkHNDCAVwY81nDB6QwM4MUBjzJcczQDA3h9wMWMKw9lYADvAriAcf1xDAzgvQAnMR51EAMDeEfAgYzHHsHAAN4X8BnJTf7lBgYwwBNnYAADDDDAAhhggAEWwAADDLAAPtGP15/vMZbax+dscgCftXo1xmoAX804AT4sFuA+gHkG+BG06h/A6ApjgNEVxgADLIABBhhggDEWugBjLHQBhll+Dwwwz8QCTLVYBRhvRAUw6lgCLAlgSQBLAlgCWBLAkgCWBLAEsCSAJQEsASwJYEkASwJYAlgSwJIAlgCWBLAkgCUBLAEsCWBJAEsCWAJYEsCSAJYAlgSwJIAlASyt2x8f9Uyl07U8qgAAAABJRU5ErkJggg=='

export function orderConfirmationSample() {
  return {
    fileName: 'order-confirmation-sample.png',
    mimeType: 'image/png',
    bytes: Buffer.from(SAMPLE_PNG, 'base64'),
  }
}
