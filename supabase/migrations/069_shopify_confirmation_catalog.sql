-- Existing installations remain unbound until Shopify grants catalog access.
-- Do not require equality with the current app secret fingerprint here:
-- rotations must still succeed, and readers reject proof for the old secret.
ALTER TABLE public.shopify_cod_installations
  ADD COLUMN confirmation_catalog_client_id TEXT,
  ADD COLUMN confirmation_catalog_secret_fingerprint TEXT,
  ADD CONSTRAINT shopify_cod_installations_catalog_proof_check CHECK (
    (confirmation_catalog_client_id IS NULL AND confirmation_catalog_secret_fingerprint IS NULL) OR (
      confirmation_catalog_client_id IS NOT NULL AND confirmation_catalog_secret_fingerprint IS NOT NULL
      AND confirmation_catalog_client_id ~ '^[A-Za-z0-9_-]{16,128}$'
      AND confirmation_catalog_secret_fingerprint ~ '^[0-9a-f]{64}$'
    )
  );

GRANT UPDATE (confirmation_catalog_client_id, confirmation_catalog_secret_fingerprint)
  ON TABLE public.shopify_cod_installations TO service_role;
