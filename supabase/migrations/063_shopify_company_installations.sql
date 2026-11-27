-- Extend the existing binding in place: even a legacy row with no credentials
-- must still protect its workspace from retirement. Keep its RLS, ACLs and FKs.
ALTER TABLE public.shopify_cod_installations
  ADD COLUMN cod_gateway TEXT,
  ADD COLUMN app_secret_ciphertext TEXT,
  ADD COLUMN app_secret_fingerprint TEXT,
  ADD CONSTRAINT shopify_cod_installations_unique_secret UNIQUE (app_secret_fingerprint),
  ADD CONSTRAINT shopify_cod_installations_credentials_check CHECK (
    (cod_gateway IS NULL AND app_secret_ciphertext IS NULL AND app_secret_fingerprint IS NULL)
    OR (
      cod_gateway IS NOT NULL AND app_secret_ciphertext IS NOT NULL AND app_secret_fingerprint IS NOT NULL
      AND char_length(cod_gateway) BETWEEN 1 AND 128
      AND cod_gateway = btrim(cod_gateway) AND lower(cod_gateway) <> 'manual'
      AND char_length(app_secret_ciphertext) BETWEEN 122 AND 1082
      AND app_secret_ciphertext ~ '^[0-9a-f]{24}:([0-9a-f]{2})+:[0-9a-f]{32}$'
      AND app_secret_fingerprint ~ '^[0-9a-f]{64}$'
    )
  );
