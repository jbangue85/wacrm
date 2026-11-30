-- Apply after 068-070, through the transactional migration runner. No backfill.
CREATE TABLE public.shopify_initial_confirmation_attempts (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  shop_domain TEXT NOT NULL,
  shopify_order_id TEXT NOT NULL,
  attempt_id UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  generation UUID NOT NULL,
  authorized_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  status TEXT NOT NULL DEFAULT 'in_flight',
  finished_at TIMESTAMPTZ,
  provider_message_id TEXT,
  -- Keep the fence even if an order or binding is removed and recreated.
  PRIMARY KEY (account_id, shop_domain, shopify_order_id),
  CHECK (
    (status = 'in_flight' AND finished_at IS NULL AND provider_message_id IS NULL)
    OR (status IN ('failed', 'unknown') AND finished_at IS NOT NULL AND provider_message_id IS NULL)
    OR (status = 'accepted' AND finished_at IS NOT NULL AND provider_message_id IS NOT NULL
      AND pg_catalog.char_length(provider_message_id) BETWEEN 1 AND 512
      AND provider_message_id !~ '[[:space:][:cntrl:]]')
  )
);

ALTER TABLE public.shopify_initial_confirmation_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shopify_initial_confirmation_attempts FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX shopify_cod_orders_initial_dispatch_idx
  ON public.shopify_cod_orders (shopify_created_at, account_id, shop_domain, shopify_order_id)
  WHERE status = 'pending' AND confirmation_snapshot IS NOT NULL AND shopify_created_at IS NOT NULL;

-- Private, shared eligibility predicate: listing and last authorization must agree.
-- 068 enforces the complete body and item shape; image lookup also needs item 0's product ID.
CREATE VIEW public.shopify_initial_confirmation_dispatch_eligible AS
SELECT o.account_id, o.shop_domain, o.shopify_order_id, o.shopify_created_at,
  o.phone, o.confirmation_snapshot, s.generation, s.catalog_client_id, s.shop_secret_fingerprint,
  catalog.ciphertext_fingerprint AS shop_secret_ciphertext_fingerprint,
  s.whatsapp_config_id, s.whatsapp_phone_number_id, s.whatsapp_waba_id, s.whatsapp_token_fingerprint,
  s.meta_template_id,
  pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    pg_catalog.jsonb_build_array(o.phone, o.confirmation_snapshot, s.catalog_client_id, s.shop_secret_fingerprint,
      s.whatsapp_config_id, s.whatsapp_phone_number_id, s.whatsapp_waba_id, s.whatsapp_token_fingerprint,
      s.meta_template_id, catalog.ciphertext_fingerprint)::TEXT, 'UTF8')), 'hex') AS input_fingerprint
FROM public.shopify_cod_orders AS o
JOIN public.shopify_initial_confirmation_settings AS s
  ON s.account_id = o.account_id AND s.shop_domain = o.shop_domain
JOIN public.shopify_cod_installations AS i
  ON i.account_id = s.account_id AND i.shop_domain = s.shop_domain
  AND i.confirmation_catalog_client_id = s.catalog_client_id
  AND i.app_secret_fingerprint = s.shop_secret_fingerprint
  AND i.confirmation_catalog_secret_fingerprint = i.app_secret_fingerprint
CROSS JOIN LATERAL (
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(i.app_secret_ciphertext, 'UTF8')), 'hex')
    AS ciphertext_fingerprint
) AS catalog
JOIN public.whatsapp_config AS w
  ON w.account_id = s.account_id AND w.status = 'connected' AND w.id = s.whatsapp_config_id
  AND w.phone_number_id = s.whatsapp_phone_number_id AND w.waba_id = s.whatsapp_waba_id
  AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(w.access_token, 'UTF8')), 'hex') = s.whatsapp_token_fingerprint
WHERE s.enabled_at IS NOT NULL AND o.shopify_created_at IS NOT NULL AND o.shopify_created_at > s.enabled_at
  AND o.status = 'pending' AND o.phone ~ '^[+][1-9][0-9]{6,14}$' AND o.confirmation_snapshot IS NOT NULL
  AND o.confirmation_snapshot #>> '{items,0,product_id}' IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.shopify_cod_installations AS other
    WHERE other.account_id = i.account_id AND other.shop_domain <> i.shop_domain
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.shopify_initial_confirmation_attempts AS a
    WHERE a.account_id = o.account_id AND a.shop_domain = o.shop_domain AND a.shopify_order_id = o.shopify_order_id
  );

ALTER VIEW public.shopify_initial_confirmation_dispatch_eligible OWNER TO postgres;
REVOKE ALL ON TABLE public.shopify_initial_confirmation_dispatch_eligible FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.shopify_list_initial_confirmation(
  p_limit INTEGER DEFAULT 25,
  p_after_created_at TIMESTAMPTZ DEFAULT NULL,
  p_after_account_id UUID DEFAULT NULL,
  p_after_shop TEXT DEFAULT NULL,
  p_after_order_id TEXT DEFAULT NULL
) RETURNS SETOF public.shopify_initial_confirmation_dispatch_eligible
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT e.* FROM public.shopify_initial_confirmation_dispatch_eligible AS e
  WHERE CASE pg_catalog.num_nonnulls(p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id)
    WHEN 0 THEN TRUE
    WHEN 4 THEN (e.shopify_created_at, e.account_id, e.shop_domain, e.shopify_order_id) >
      (p_after_created_at, p_after_account_id, p_after_shop, p_after_order_id)
    ELSE FALSE
  END
  ORDER BY e.shopify_created_at, e.account_id, e.shop_domain, e.shopify_order_id
  LIMIT LEAST(100, GREATEST(1, COALESCE(p_limit, 25)))
$$;

-- Only invoke after read-only remote preflight. Commit the returned fence
-- before attempting the send. No positive reply means no permission to send.
CREATE FUNCTION public.shopify_authorize_initial_confirmation(
  p_account_id UUID,
  p_shop_domain TEXT,
  p_shopify_order_id TEXT,
  p_generation UUID,
  p_shopify_created_at TIMESTAMPTZ,
  p_input_fingerprint TEXT
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_attempt_id UUID;
BEGIN
  -- Same relative lock order as 070: account, binding, settings, WhatsApp.
  PERFORM 1 FROM public.accounts AS a WHERE a.id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  PERFORM 1 FROM public.shopify_cod_installations AS i
  WHERE i.account_id = p_account_id AND i.shop_domain = p_shop_domain FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  PERFORM 1 FROM public.shopify_initial_confirmation_settings AS s
  WHERE s.account_id = p_account_id AND s.shop_domain = p_shop_domain AND s.generation = p_generation
    AND s.enabled_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  PERFORM 1 FROM public.whatsapp_config AS w
  WHERE w.account_id = p_account_id AND w.status = 'connected' FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  PERFORM 1 FROM public.shopify_cod_orders AS o
  WHERE o.account_id = p_account_id AND o.shop_domain = p_shop_domain AND o.shopify_order_id = p_shopify_order_id
  FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  PERFORM 1 FROM public.shopify_initial_confirmation_dispatch_eligible AS e
  WHERE e.account_id = p_account_id AND e.shop_domain = p_shop_domain AND e.shopify_order_id = p_shopify_order_id
    AND e.generation = p_generation AND e.shopify_created_at = p_shopify_created_at
    AND e.input_fingerprint = p_input_fingerprint;
  IF NOT FOUND THEN RETURN NULL; END IF;

  INSERT INTO public.shopify_initial_confirmation_attempts (account_id, shop_domain, shopify_order_id, generation)
  VALUES (p_account_id, p_shop_domain, p_shopify_order_id, p_generation)
  ON CONFLICT (account_id, shop_domain, shopify_order_id) DO NOTHING
  RETURNING attempt_id INTO v_attempt_id;
  RETURN v_attempt_id;
END;
$$;

CREATE FUNCTION public.shopify_finish_initial_confirmation(
  p_account_id UUID,
  p_shop_domain TEXT,
  p_shopify_order_id TEXT,
  p_attempt_id UUID,
  p_status TEXT,
  p_provider_message_id TEXT DEFAULT NULL
) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('accepted', 'failed', 'unknown')
    OR (p_status = 'accepted' AND NOT (p_provider_message_id IS NOT NULL
      AND pg_catalog.char_length(p_provider_message_id) BETWEEN 1 AND 512
      AND p_provider_message_id !~ '[[:space:][:cntrl:]]'))
    OR (p_status <> 'accepted' AND p_provider_message_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Invalid initial confirmation outcome' USING ERRCODE = '22023';
  END IF;

  UPDATE public.shopify_initial_confirmation_attempts AS a
  SET status = p_status, provider_message_id = p_provider_message_id, finished_at = pg_catalog.clock_timestamp()
  WHERE a.account_id = p_account_id AND a.shop_domain = p_shop_domain AND a.shopify_order_id = p_shopify_order_id
    AND a.attempt_id = p_attempt_id AND a.status = 'in_flight';
  RETURN FOUND;
END;
$$;

ALTER FUNCTION public.shopify_list_initial_confirmation(INTEGER, TIMESTAMPTZ, UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.shopify_list_initial_confirmation(INTEGER, TIMESTAMPTZ, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.shopify_list_initial_confirmation(INTEGER, TIMESTAMPTZ, UUID, TEXT, TEXT) TO service_role;

ALTER FUNCTION public.shopify_authorize_initial_confirmation(UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.shopify_authorize_initial_confirmation(UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.shopify_authorize_initial_confirmation(UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, TEXT) TO service_role;

ALTER FUNCTION public.shopify_finish_initial_confirmation(UUID, TEXT, TEXT, UUID, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.shopify_finish_initial_confirmation(UUID, TEXT, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.shopify_finish_initial_confirmation(UUID, TEXT, TEXT, UUID, TEXT, TEXT) TO service_role;
