-- No default or backfill; use the existing server-only order table grants and RLS.
-- A snapshot contains template body values and catalog identifiers, not a verified image.
ALTER TABLE public.shopify_cod_orders
  ADD COLUMN confirmation_snapshot JSONB,
  ADD CONSTRAINT shopify_cod_orders_confirmation_snapshot_check CHECK (
    confirmation_snapshot IS NULL OR (
      status = 'pending' AND phone IS NOT NULL AND shopify_created_at IS NOT NULL
      AND CASE WHEN jsonb_typeof(confirmation_snapshot) = 'object'
        AND jsonb_typeof(confirmation_snapshot->'items') = 'array' THEN
        confirmation_snapshot ?& ARRAY['first_name', 'product', 'total', 'address', 'items']
        AND confirmation_snapshot - ARRAY['first_name', 'product', 'total', 'address', 'items'] = '{}'::jsonb
        AND jsonb_typeof(confirmation_snapshot->'first_name') = 'string'
        AND char_length(confirmation_snapshot->>'first_name') BETWEEN 1 AND 64
        AND jsonb_typeof(confirmation_snapshot->'product') = 'string'
        AND char_length(confirmation_snapshot->>'product') BETWEEN 1 AND 256
        AND jsonb_typeof(confirmation_snapshot->'total') = 'string'
        AND confirmation_snapshot->>'total' ~ '^(0|[1-9][0-9]{0,15})([.][0-9]{1,4})? [A-Z]{3}$'
        AND jsonb_typeof(confirmation_snapshot->'address') = 'string'
        AND char_length(confirmation_snapshot->>'address') BETWEEN 1 AND 384
        AND jsonb_array_length(confirmation_snapshot->'items') BETWEEN 1 AND 10
        AND NOT (confirmation_snapshot @? '$.items[*] ? (
          @.type() != "object"
          || !exists(@.product_id) || !exists(@.variant_id)
          || exists(@.keyvalue() ? (@.key != "product_id" && @.key != "variant_id"))
          || (@.product_id.type() != "null" && (@.product_id.type() != "string"
            || !(@.product_id like_regex "^gid://shopify/Product/[1-9][0-9]{0,19}$")))
          || (@.variant_id.type() != "null" && (@.variant_id.type() != "string"
            || !(@.variant_id like_regex "^gid://shopify/ProductVariant/[1-9][0-9]{0,19}$")))
        )')
      ELSE false END
    )
  );
