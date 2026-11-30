import { existsSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const path = 'supabase/migrations/069_shopify_confirmation_catalog.sql'

function sql() {
  expect(existsSync(path), '069 must publish the catalog binding fields').toBe(true)
  return readFileSync(path, 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()
}

it('adds a nullable, validated pair without constraining current secret rotation or requiring 066', () => {
  const [alter] = sql().split(';')
  expect(alter).toMatch(/^ALTER TABLE public\.shopify_cod_installations ADD COLUMN confirmation_catalog_client_id TEXT, ADD COLUMN confirmation_catalog_secret_fingerprint TEXT, ADD CONSTRAINT \w+ CHECK /)
  expect(alter).toContain('(confirmation_catalog_client_id IS NULL AND confirmation_catalog_secret_fingerprint IS NULL) OR (')
  expect(alter).toContain("confirmation_catalog_client_id IS NOT NULL AND confirmation_catalog_secret_fingerprint IS NOT NULL AND confirmation_catalog_client_id ~ '^[A-Za-z0-9_-]{16,128}$' AND confirmation_catalog_secret_fingerprint ~ '^[0-9a-f]{64}$'")
  expect(alter).not.toMatch(/\b(?:app_secret_fingerprint|confirmation_activated_at|DEFAULT|REFERENCES)\b/)
})

it('grants service role update only on the two new fields and changes no other grants or data', () => {
  const statements = sql().split(';').map(value => value.trim()).filter(Boolean)
  expect(statements).toHaveLength(2)
  expect(statements[1]).toBe('GRANT UPDATE (confirmation_catalog_client_id, confirmation_catalog_secret_fingerprint) ON TABLE public.shopify_cod_installations TO service_role')
})
