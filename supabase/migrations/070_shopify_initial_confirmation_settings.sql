CREATE TABLE public.shopify_initial_confirmation_settings (
  account_id UUID NOT NULL,
  shop_domain TEXT NOT NULL,
  enabled_at TIMESTAMPTZ,
  generation UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  catalog_client_id TEXT,
  shop_secret_fingerprint TEXT,
  whatsapp_config_id UUID,
  whatsapp_phone_number_id TEXT,
  whatsapp_waba_id TEXT,
  whatsapp_token_fingerprint TEXT,
  meta_template_id TEXT,
  PRIMARY KEY (account_id, shop_domain),
  FOREIGN KEY (account_id, shop_domain)
    REFERENCES public.shopify_cod_installations(account_id, shop_domain) ON DELETE CASCADE,
  CHECK (pg_catalog.num_nonnulls(catalog_client_id, shop_secret_fingerprint, whatsapp_config_id,
    whatsapp_phone_number_id, whatsapp_waba_id, whatsapp_token_fingerprint, meta_template_id) =
    CASE WHEN enabled_at IS NULL THEN 0 ELSE 7 END)
);

ALTER TABLE public.shopify_initial_confirmation_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shopify_initial_confirmation_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.shopify_initial_confirmation_settings TO service_role;

-- Only the service may attest that the exact preset was approved with these
-- credentials. Check the session actor and recheck the snapshots after that I/O.
CREATE FUNCTION public.shopify_set_initial_confirmation(
  p_actor_id UUID,
  p_account_id UUID,
  p_expected_shop TEXT,
  p_expected_generation UUID,
  p_enabled BOOLEAN,
  p_catalog_client_id TEXT DEFAULT NULL,
  p_shop_secret_fingerprint TEXT DEFAULT NULL,
  p_shop_secret_ciphertext TEXT DEFAULT NULL,
  p_whatsapp_config_id UUID DEFAULT NULL,
  p_whatsapp_phone_number_id TEXT DEFAULT NULL,
  p_whatsapp_waba_id TEXT DEFAULT NULL,
  p_whatsapp_token_fingerprint TEXT DEFAULT NULL,
  p_meta_template_id TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_binding public.shopify_cod_installations%ROWTYPE;
  v_settings public.shopify_initial_confirmation_settings%ROWTYPE;
  v_whatsapp public.whatsapp_config%ROWTYPE;
  v_generation UUID;
BEGIN
  PERFORM 1 FROM public.profiles AS p
  WHERE p.user_id = p_actor_id AND p.account_id = p_account_id
    AND p.account_role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN '{"status":"forbidden"}'::JSONB;
  END IF;

  -- Align with the first-bind RPC: serialize first settings writes and block
  -- concurrent binding inserts via the account FK while checking uniqueness.
  PERFORM 1 FROM public.accounts AS a WHERE a.id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN '{"status":"forbidden"}'::JSONB;
  END IF;

  SELECT i.* INTO v_binding FROM public.shopify_cod_installations AS i
  WHERE i.account_id = p_account_id AND i.shop_domain = p_expected_shop
  FOR SHARE;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM public.shopify_cod_installations AS i
    WHERE i.account_id = p_account_id AND i.shop_domain <> p_expected_shop
  ) THEN
    RETURN '{"status":"binding_changed"}'::JSONB;
  END IF;

  SELECT s.* INTO v_settings FROM public.shopify_initial_confirmation_settings AS s
  WHERE s.account_id = p_account_id AND s.shop_domain = p_expected_shop
  FOR UPDATE;
  IF v_settings.generation IS DISTINCT FROM p_expected_generation THEN
    RETURN '{"status":"generation_changed"}'::JSONB;
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'Missing enabled flag' USING ERRCODE = '22023';
  END IF;

  IF NOT p_enabled THEN
    -- Even an already-disabled binding needs a fresh fence: an enable may
    -- be in flight using the same generation (including the initial null).
    INSERT INTO public.shopify_initial_confirmation_settings (account_id, shop_domain, enabled_at, generation)
    VALUES (p_account_id, p_expected_shop, NULL, pg_catalog.gen_random_uuid())
    ON CONFLICT (account_id, shop_domain) DO UPDATE SET
      enabled_at = NULL, generation = EXCLUDED.generation, catalog_client_id = NULL, shop_secret_fingerprint = NULL,
      whatsapp_config_id = NULL, whatsapp_phone_number_id = NULL, whatsapp_waba_id = NULL,
      whatsapp_token_fingerprint = NULL, meta_template_id = NULL
    RETURNING generation INTO v_generation;
    RETURN pg_catalog.jsonb_build_object('status', 'saved', 'enabled', FALSE, 'generation', v_generation);
  END IF;

  IF p_catalog_client_id IS NULL OR p_shop_secret_fingerprint IS NULL OR p_shop_secret_ciphertext IS NULL
     OR v_binding.confirmation_catalog_client_id IS DISTINCT FROM p_catalog_client_id
     OR v_binding.app_secret_fingerprint IS DISTINCT FROM p_shop_secret_fingerprint
     OR v_binding.confirmation_catalog_secret_fingerprint IS DISTINCT FROM v_binding.app_secret_fingerprint
     OR v_binding.app_secret_ciphertext IS DISTINCT FROM p_shop_secret_ciphertext THEN
    RETURN '{"status":"credentials_changed"}'::JSONB;
  END IF;

  SELECT w.* INTO v_whatsapp FROM public.whatsapp_config AS w
  WHERE w.account_id = p_account_id AND w.status = 'connected'
  FOR SHARE;
  IF NOT FOUND OR v_whatsapp.id IS DISTINCT FROM p_whatsapp_config_id
     OR v_whatsapp.phone_number_id IS DISTINCT FROM p_whatsapp_phone_number_id
     OR v_whatsapp.waba_id IS DISTINCT FROM p_whatsapp_waba_id
     OR COALESCE(p_whatsapp_waba_id, '') !~ '^[0-9]+$'
     OR COALESCE(p_whatsapp_phone_number_id, '') !~ '^[0-9]+$'
     OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_whatsapp.access_token, 'UTF8')), 'hex')
       IS DISTINCT FROM p_whatsapp_token_fingerprint
     OR COALESCE(p_meta_template_id, '') !~ '^[0-9]+$' THEN
    RETURN '{"status":"credentials_changed"}'::JSONB;
  END IF;

  IF v_settings.enabled_at IS NOT NULL
     AND v_settings.catalog_client_id = p_catalog_client_id
     AND v_settings.shop_secret_fingerprint = p_shop_secret_fingerprint
     AND v_settings.whatsapp_config_id = p_whatsapp_config_id
     AND v_settings.whatsapp_phone_number_id = p_whatsapp_phone_number_id
     AND v_settings.whatsapp_waba_id = p_whatsapp_waba_id
     AND v_settings.whatsapp_token_fingerprint = p_whatsapp_token_fingerprint
     AND v_settings.meta_template_id = p_meta_template_id THEN
    RETURN pg_catalog.jsonb_build_object('status', 'saved', 'enabled', TRUE, 'generation', v_settings.generation);
  END IF;

  INSERT INTO public.shopify_initial_confirmation_settings (
    account_id, shop_domain, enabled_at, generation, catalog_client_id, shop_secret_fingerprint,
    whatsapp_config_id, whatsapp_phone_number_id, whatsapp_waba_id, whatsapp_token_fingerprint, meta_template_id
  ) VALUES (
    p_account_id, p_expected_shop, pg_catalog.clock_timestamp(), pg_catalog.gen_random_uuid(),
    p_catalog_client_id, p_shop_secret_fingerprint, p_whatsapp_config_id,
    p_whatsapp_phone_number_id, p_whatsapp_waba_id, p_whatsapp_token_fingerprint, p_meta_template_id
  ) ON CONFLICT (account_id, shop_domain) DO UPDATE SET
    enabled_at = EXCLUDED.enabled_at, generation = EXCLUDED.generation,
    catalog_client_id = EXCLUDED.catalog_client_id, shop_secret_fingerprint = EXCLUDED.shop_secret_fingerprint,
    whatsapp_config_id = EXCLUDED.whatsapp_config_id, whatsapp_phone_number_id = EXCLUDED.whatsapp_phone_number_id,
    whatsapp_waba_id = EXCLUDED.whatsapp_waba_id, whatsapp_token_fingerprint = EXCLUDED.whatsapp_token_fingerprint,
    meta_template_id = EXCLUDED.meta_template_id
  RETURNING generation INTO v_generation;
  RETURN pg_catalog.jsonb_build_object('status', 'saved', 'enabled', TRUE, 'generation', v_generation);
END;
$$;

ALTER FUNCTION public.shopify_set_initial_confirmation(UUID, UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.shopify_set_initial_confirmation(UUID, UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.shopify_set_initial_confirmation(UUID, UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;
