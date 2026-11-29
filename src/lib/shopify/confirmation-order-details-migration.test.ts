import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const migration = 'supabase/migrations/068_shopify_confirmation_order_details.sql'

function sql() {
  expect(existsSync(migration), '068 must publish the order details contract').toBe(true)
  return readFileSync(migration, 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()
}

describe('Shopify order details migration contract (static SQL)', () => {
  it('adds a nullable snapshot with no default or backfill, independent of installation settings or RPCs', () => {
    const text = sql()
    expect(text).toMatch(/^ALTER TABLE public\.shopify_cod_orders ADD COLUMN confirmation_snapshot JSONB, ADD CONSTRAINT /)
    expect(text.split(';').filter(Boolean)).toHaveLength(1)
    expect(text).not.toMatch(/\b(?:DEFAULT|UPDATE|INSERT|DELETE|TRUNCATE|DROP|GRANT|REVOKE|POLICY|DISABLE)\b/i)
    expect(text).not.toMatch(/shopify_cod_installations|shopify_confirmation_candidates|confirmation_activated_at/)
  })

  it('requires contactability, signed time, and only bounded, complete body values and catalog references when non-null', () => {
    const text = sql()
    expect(text).toContain('CHECK ( confirmation_snapshot IS NULL OR (')
    expect(text).toContain("status = 'pending' AND phone IS NOT NULL AND shopify_created_at IS NOT NULL")
    expect(text).toContain("jsonb_typeof(confirmation_snapshot) = 'object'")
    expect(text).toContain("confirmation_snapshot ?& ARRAY['first_name', 'product', 'total', 'address', 'items']")
    expect(text).toContain("confirmation_snapshot - ARRAY['first_name', 'product', 'total', 'address', 'items'] = '{}'::jsonb")
    for (const [field, max] of [['first_name', 64], ['product', 256], ['address', 384]]) {
      expect(text).toContain(`jsonb_typeof(confirmation_snapshot->'${field}') = 'string'`)
      expect(text).toContain(`char_length(confirmation_snapshot->>'${field}') BETWEEN 1 AND ${max}`)
    }
    expect(text).toContain("jsonb_typeof(confirmation_snapshot->'total') = 'string'")
    expect(text).toContain("confirmation_snapshot->>'total' ~ '^(0|[1-9][0-9]{0,15})([.][0-9]{1,4})? [A-Z]{3}$'")
    expect(text).toContain("jsonb_typeof(confirmation_snapshot->'items') = 'array'")
    expect(text).toContain("jsonb_array_length(confirmation_snapshot->'items') BETWEEN 1 AND 10")
    expect(text).toContain('NOT (confirmation_snapshot @?')
    expect(text).toContain('!exists(@.product_id) || !exists(@.variant_id)')
    expect(text).toContain('@.key != "product_id" && @.key != "variant_id"')
    expect(text).toContain('@.product_id.type() != "null"')
    expect(text).toContain('@.variant_id.type() != "null"')
    expect(text).toContain('^gid://shopify/Product/[1-9][0-9]{0,19}$')
    expect(text).toContain('^gid://shopify/ProductVariant/[1-9][0-9]{0,19}$')
  })
})
