import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const path = 'supabase/migrations/071_shopify_initial_confirmation_dispatch.sql'

function migration() {
  expect(existsSync(path), '071 must publish the dispatch contract').toBe(true)
  return readFileSync(path, 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()
}

function rpc(sql: string, name: string) {
  const fn = `public.shopify_${name}_initial_confirmation`
  const definition = sql.split(`CREATE FUNCTION ${fn}(`)[1]?.split('$$;')[0]
  expect(definition, fn).toBeDefined()
  return definition!
}

describe('Shopify initial confirmation dispatch migration (static SQL contract)', () => {
  it('keeps new state and all three RPCs service-only and does not depend on 066', () => {
    const sql = migration()
    expect(sql).not.toMatch(/\b(?:confirmation_activated_at|confirmation_waba_id|confirmation_template_id|shopify_confirmation_candidates)\b/)
    expect(sql).toContain('ALTER TABLE public.shopify_initial_confirmation_attempts ENABLE ROW LEVEL SECURITY')
    for (const relation of ['shopify_initial_confirmation_attempts', 'shopify_initial_confirmation_dispatch_eligible']) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${relation} FROM PUBLIC, anon, authenticated, service_role;`)
    }
    for (const name of ['list', 'authorize', 'finish']) {
      expect(rpc(sql, name)).toContain("SECURITY DEFINER SET search_path = ''")
      expect(sql).toMatch(new RegExp(`REVOKE ALL ON FUNCTION public\\.shopify_${name}_initial_confirmation\\([^)]*\\) FROM PUBLIC, anon, authenticated, service_role;`))
      expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.shopify_${name}_initial_confirmation\\([^)]*\\) TO service_role;`))
    }
    expect(sql.match(/GRANT\b/g)).toHaveLength(3)
  })

  it('lists bounded, ordered candidates without writing or authorizing them', () => {
    const sql = migration()
    const list = rpc(sql, 'list')
    expect(list).toContain('LANGUAGE sql STABLE')
    expect(list).toContain('FROM public.shopify_initial_confirmation_dispatch_eligible AS e')
    expect(list).toContain('pg_catalog.num_nonnulls(p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id)')
    expect(list).toContain('(e.shopify_created_at, e.account_id, e.shop_domain, e.shopify_order_id) > (p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id)')
    expect(list).toContain('ORDER BY e.shopify_created_at, e.account_id, e.shop_domain, e.shopify_order_id')
    expect(list).toContain('LIMIT LEAST(100, GREATEST(1, COALESCE(p_limit, 25)))')
    expect(list).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|FOR SHARE)\b/)
    expect(sql).toContain('ON s.account_id = o.account_id AND s.shop_domain = o.shop_domain')
    expect(sql).toContain('s.enabled_at IS NOT NULL AND o.shopify_created_at IS NOT NULL AND o.shopify_created_at > s.enabled_at')
    expect(sql).toContain("o.status = 'pending' AND o.phone ~ '^[+][1-9][0-9]{6,14}$' AND o.confirmation_snapshot IS NOT NULL")
    expect(sql).toContain("o.confirmation_snapshot #>> '{items,0,product_id}' IS NOT NULL")
    expect(sql).toContain('NOT EXISTS ( SELECT 1 FROM public.shopify_initial_confirmation_attempts AS a WHERE a.account_id = o.account_id AND a.shop_domain = o.shop_domain AND a.shopify_order_id = o.shopify_order_id )')
    expect(sql).toContain('NOT EXISTS ( SELECT 1 FROM public.shopify_cod_installations AS other WHERE other.account_id = i.account_id AND other.shop_domain <> i.shop_domain )')
  })

  it('locks in activation order, rechecks the exact eligible snapshot and current credentials, and fails closed', () => {
    const sql = migration()
    const authorize = rpc(sql, 'authorize')
    const locks = [...authorize.matchAll(/FROM public\.(\w+).*?FOR (UPDATE|SHARE);/g)]
    expect(locks.map(([, table, mode]) => `${table}:${mode}`)).toEqual([
      'accounts:UPDATE', 'shopify_cod_installations:SHARE', 'shopify_initial_confirmation_settings:UPDATE',
      'whatsapp_config:SHARE', 'shopify_cod_orders:UPDATE',
    ])
    expect(authorize).toContain('FROM public.shopify_initial_confirmation_dispatch_eligible AS e WHERE e.account_id = p_account_id AND e.shop_domain = p_shop_domain AND e.shopify_order_id = p_shopify_order_id AND e.generation = p_generation AND e.shopify_created_at = p_shopify_created_at AND e.input_fingerprint = p_input_fingerprint')
    expect(sql).toContain('i.confirmation_catalog_client_id = s.catalog_client_id')
    expect(sql).toContain('i.app_secret_fingerprint = s.shop_secret_fingerprint')
    expect(sql).toContain('i.confirmation_catalog_secret_fingerprint = i.app_secret_fingerprint')
    expect(sql).toContain("w.account_id = s.account_id AND w.status = 'connected' AND w.id = s.whatsapp_config_id AND w.phone_number_id = s.whatsapp_phone_number_id AND w.waba_id = s.whatsapp_waba_id")
    expect(sql).toContain("pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(w.access_token, 'UTF8')), 'hex') = s.whatsapp_token_fingerprint")
    expect(sql).toContain("pg_catalog.jsonb_build_array(o.phone, o.confirmation_snapshot, s.catalog_client_id, s.shop_secret_fingerprint, s.whatsapp_config_id, s.whatsapp_phone_number_id, s.whatsapp_waba_id, s.whatsapp_token_fingerprint, s.meta_template_id, catalog.ciphertext_fingerprint)")
    expect(authorize).toContain('IF NOT FOUND THEN RETURN NULL; END IF;')
    expect(authorize).toMatch(/FROM public\.shopify_initial_confirmation_dispatch_eligible .* INSERT INTO public\.shopify_initial_confirmation_attempts /)
  })

  it('never reclaims an attempt and only lets its holder finalize it once', () => {
    const sql = migration()
    const authorize = rpc(sql, 'authorize')
    const finish = rpc(sql, 'finish')
    expect(sql).toContain('PRIMARY KEY (account_id, shop_domain, shopify_order_id)')
    expect(sql).not.toMatch(/REFERENCES public\.(?:shopify_cod_orders|shopify_cod_installations|shopify_initial_confirmation_settings)/)
    expect(sql).toContain("status TEXT NOT NULL DEFAULT 'in_flight'")
    expect(sql.match(/INSERT INTO public\.shopify_initial_confirmation_attempts/g)).toHaveLength(1)
    expect(authorize).toContain('ON CONFLICT (account_id, shop_domain, shopify_order_id) DO NOTHING RETURNING attempt_id INTO v_attempt_id; RETURN v_attempt_id;')
    expect(finish).toContain("p_status NOT IN ('accepted', 'failed', 'unknown')")
    expect(finish).toContain("p_status = 'accepted' AND NOT (p_provider_message_id IS NOT NULL AND pg_catalog.char_length(p_provider_message_id) BETWEEN 1 AND 512 AND p_provider_message_id !~ '[[:space:][:cntrl:]]')")
    expect(finish).toContain("p_status <> 'accepted' AND p_provider_message_id IS NOT NULL")
    expect(finish).toContain("USING ERRCODE = '22023'")
    expect(finish).toContain("WHERE a.account_id = p_account_id AND a.shop_domain = p_shop_domain AND a.shopify_order_id = p_shopify_order_id AND a.attempt_id = p_attempt_id AND a.status = 'in_flight'; RETURN FOUND;")
    expect(finish).not.toMatch(/shopify_initial_confirmation_settings|INSERT|DELETE/)
  })
})
