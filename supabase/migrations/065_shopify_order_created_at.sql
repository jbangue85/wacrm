-- Keep receipt time separate. Historical rows have no authenticated Shopify creation time.
ALTER TABLE public.shopify_cod_orders
  ADD COLUMN shopify_created_at TIMESTAMPTZ;
