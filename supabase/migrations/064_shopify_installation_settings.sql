-- The server may configure existing bindings, but may not create, move, or remove them.
GRANT UPDATE (cod_gateway, app_secret_ciphertext, app_secret_fingerprint)
  ON TABLE public.shopify_cod_installations TO service_role;
