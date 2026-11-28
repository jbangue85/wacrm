-- Preserve existing bindings, including legacy workspaces with multiple shops.
-- The partial index protects new first bindings without adding a uniqueness
-- requirement to legacy rows. Existing unique keys protect the shop and secret.
ALTER TABLE public.shopify_cod_installations
  ADD COLUMN self_service BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX shopify_cod_installations_self_service_account_key
  ON public.shopify_cod_installations (account_id) WHERE self_service;

CREATE FUNCTION public.shopify_bind_installation(
  p_actor_id UUID,
  p_account_id UUID,
  p_shop_domain TEXT,
  p_cod_gateway TEXT,
  p_app_secret_ciphertext TEXT,
  p_app_secret_fingerprint TEXT
) RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- The service attests Shopify proof; recheck its session actor at write time
  -- and prevent membership changes until the binding transaction completes.
  PERFORM 1 FROM public.profiles AS p
  WHERE p.user_id = p_actor_id AND p.account_id = p_account_id
    AND p.account_role IN ('admin', 'owner')
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN 'forbidden';
  END IF;

  -- Serialize first binds and synchronize with redeem_invitation's account lock.
  PERFORM 1 FROM public.accounts AS a WHERE a.id = p_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'forbidden';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.shopify_cod_installations AS i WHERE i.account_id = p_account_id
  ) THEN
    RETURN 'conflict';
  END IF;

  -- The existing credentials CHECK also permits a null legacy triple. Do not
  -- permit creating one through this RPC.
  IF p_shop_domain IS NULL OR p_cod_gateway IS NULL OR p_app_secret_ciphertext IS NULL
     OR p_app_secret_fingerprint IS NULL THEN
    RAISE EXCEPTION 'Invalid installation data' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.shopify_cod_installations (
    account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint, self_service
  ) VALUES (
    p_account_id, p_shop_domain, p_cod_gateway, p_app_secret_ciphertext, p_app_secret_fingerprint, TRUE
  ) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'conflict';
  END IF;

  RETURN 'bound';
END;
$$;

ALTER FUNCTION public.shopify_bind_installation(UUID, UUID, TEXT, TEXT, TEXT, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.shopify_bind_installation(UUID, UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.shopify_bind_installation(UUID, UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;
