const MAX_NAME = 64
const MAX_PRODUCT = 256
const MAX_ADDRESS = 384
const MAX_ITEMS = 10
const ID = /^[1-9][0-9]{0,19}$/
const AMOUNT = /^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/
const CURRENCY = /^[A-Z]{3}$/

type CatalogItem = { product_id: string | null; variant_id: string | null }

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().replace(/\s+/gu, ' ')
  return normalized && normalized.length <= max && !/[\p{Cc}\p{Cs}]/u.test(normalized)
    ? normalized : null
}

function address(shipping: Record<string, unknown>): string | null {
  const { address1, address2, city, province, zip, country_code: country } = shipping
  if (typeof country !== 'string' || !/^[A-Za-z]{2}$/.test(country)) return null
  const street = text(address1, MAX_ADDRESS)
  const locality = text(city, MAX_ADDRESS)
  if (!street || !locality) return null

  const parts = [street]
  for (const part of [address2, locality, province, zip]) {
    if (part == null || (typeof part === 'string' && !part.trim())) continue
    const normalized = text(part, MAX_ADDRESS)
    if (!normalized) return null // Do not drop a supplied but unusable address component.
    parts.push(normalized)
  }
  parts.push(country.toUpperCase())
  return text(parts.join(', '), MAX_ADDRESS)
}

function total(order: Record<string, unknown>): string | null {
  const priceSet = object(order.total_price_set)
  if (order.total_price_set != null && !priceSet) return null
  const presentment = object(priceSet?.presentment_money)
  if (priceSet?.presentment_money != null && !presentment) return null
  const amount = presentment ? presentment.amount : order.total_price
  const currency = presentment ? presentment.currency_code : order.currency
  if (order.presentment_currency != null && order.presentment_currency !== currency) return null
  if (typeof amount !== 'string' || !AMOUNT.test(amount) || typeof currency !== 'string' || !CURRENCY.test(currency)) return null
  return `${amount} ${currency}`
}

function gid(kind: 'Product' | 'ProductVariant', value: unknown): string | null {
  return typeof value === 'string' && ID.test(value) ? `gid://shopify/${kind}/${value}` : null
}

// Called only for authenticated COD orders with a usable phone and signed creation time.
export function initialConfirmationSnapshot(raw: string) {
  let parsed: unknown
  try {
    // Read catalog IDs from the signed numeric lexemes, never from rounded JS numbers.
    parsed = JSON.parse(raw, (key: string, value: unknown, context?: { source: string }) => {
      if ((key === 'product_id' || key === 'variant_id') && typeof value === 'number') return context?.source ?? null
      return value
    })
  } catch {
    // A reviver can exceed the call stack on deeply nested JSON; intake need not fail.
    return null
  }
  const order = object(parsed)
  if (!order) return null
  const shipping = object(order.shipping_address)
  if (!shipping) return null
  const firstName = text(shipping.first_name, MAX_NAME)
  const destination = address(shipping)
  const value = total(order)
  if (!firstName || !destination || !value) return null

  const lines: unknown = order.line_items
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_ITEMS) return null
  const labels: string[] = []
  const items: CatalogItem[] = []
  for (const entry of lines) {
    const line = object(entry)
    if (!line) return null
    const label = text(line.name, MAX_PRODUCT)
    const quantity = line.quantity
    if (!label || typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 9999) return null
    labels.push(quantity === 1 ? label : `${quantity} × ${label}`)
    items.push({ product_id: gid('Product', line.product_id), variant_id: gid('ProductVariant', line.variant_id) })
  }
  const product = text(labels.join(', '), MAX_PRODUCT)
  if (!product) return null

  // Body parameters {{1}}, {{2}}, {{3}}, {{4}} respectively; no image from this payload.
  return { first_name: firstName, product, total: value, address: destination, items }
}
