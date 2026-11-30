import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

function migration() {
  return readFileSync('supabase/migrations/070_shopify_initial_confirmation_settings.sql', 'utf8')
    .replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()
}

it('keeps activation separate, disabled by default and inaccessible to client roles', () => {
  const sql = migration()
  expect(sql).toContain('PRIMARY KEY (account_id, shop_domain)')
  expect(sql).toContain('FOREIGN KEY (account_id, shop_domain) REFERENCES public.shopify_cod_installations(account_id, shop_domain) ON DELETE CASCADE')
  expect(sql).toMatch(/enabled_at TIMESTAMPTZ, generation UUID NOT NULL DEFAULT pg_catalog\.gen_random_uuid\(\)/)
  expect(sql).toContain('ALTER TABLE public.shopify_initial_confirmation_settings ENABLE ROW LEVEL SECURITY')
  expect(sql).toContain('REVOKE ALL ON TABLE public.shopify_initial_confirmation_settings FROM PUBLIC, anon, authenticated, service_role')
  expect(sql).toContain('GRANT SELECT ON TABLE public.shopify_initial_confirmation_settings TO service_role')
  expect(sql).not.toMatch(/\b(?:confirmation_activated_at|confirmation_template_id|CREATE POLICY)\b/)
  expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.shopify_set_initial_confirmation\([^)]*\) FROM PUBLIC, anon, authenticated, service_role;/)
  expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.shopify_set_initial_confirmation\([^)]*\) TO service_role;/)
})

it('locks and checks current membership, binding, generation and exact credential proof before an enable write', () => {
  const sql = migration()
  expect(sql).toMatch(/SECURITY DEFINER SET search_path = ''/)
  expect(sql).toMatch(/FROM public\.profiles AS p WHERE p\.user_id = p_actor_id AND p\.account_id = p_account_id AND p\.account_role IN \('admin', 'owner'\) FOR SHARE/)
  expect(sql).toMatch(/FROM public\.accounts AS a WHERE a\.id = p_account_id FOR UPDATE.*FROM public\.shopify_cod_installations AS i WHERE i\.account_id = p_account_id AND i\.shop_domain = p_expected_shop FOR SHARE/)
  expect(sql).toMatch(/FROM public\.shopify_initial_confirmation_settings AS s .*FOR UPDATE; IF v_settings\.generation IS DISTINCT FROM p_expected_generation/)
  expect(sql).toMatch(/v_binding\.confirmation_catalog_client_id IS DISTINCT FROM p_catalog_client_id/)
  expect(sql).toMatch(/v_binding\.confirmation_catalog_secret_fingerprint IS DISTINCT FROM v_binding\.app_secret_fingerprint/)
  expect(sql).toMatch(/v_binding\.app_secret_fingerprint IS DISTINCT FROM p_shop_secret_fingerprint/)
  expect(sql).toMatch(/v_binding\.app_secret_ciphertext IS DISTINCT FROM p_shop_secret_ciphertext/)
  expect(sql).toMatch(/FROM public\.whatsapp_config AS w WHERE w\.account_id = p_account_id AND w\.status = 'connected' FOR SHARE/)
  expect(sql).toMatch(/v_whatsapp\.id IS DISTINCT FROM p_whatsapp_config_id.*v_whatsapp\.phone_number_id IS DISTINCT FROM p_whatsapp_phone_number_id.*v_whatsapp\.waba_id IS DISTINCT FROM p_whatsapp_waba_id.*pg_catalog\.sha256\(pg_catalog\.convert_to\(v_whatsapp\.access_token, 'UTF8'\)\)/)
})

it('rotates the fence on disable without checking credentials, and only stamps a new enable after verification', () => {
  const sql = migration()
  expect(sql).toMatch(/IF NOT p_enabled THEN .*? NULL, pg_catalog\.gen_random_uuid\(\)\).*?ON CONFLICT .*? DO UPDATE SET enabled_at = NULL, generation = EXCLUDED\.generation, .*? RETURN .*? END IF; IF .*?p_catalog_client_id/)
  expect(sql).toMatch(/IF v_settings\.enabled_at IS NOT NULL AND .*?v_settings\.whatsapp_token_fingerprint = p_whatsapp_token_fingerprint AND v_settings\.meta_template_id = p_meta_template_id THEN RETURN .*?v_settings\.generation.*? END IF;/)
  expect(sql).toMatch(/VALUES \( p_account_id, p_expected_shop, pg_catalog\.clock_timestamp\(\), pg_catalog\.gen_random_uuid\(\),/)
})
