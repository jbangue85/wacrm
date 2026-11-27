-- Registered by a database operator before enabling webhook delivery.
CREATE TABLE public.shopify_cod_installations (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
  shop_domain TEXT PRIMARY KEY CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.]myshopify[.]com$'),
  UNIQUE (account_id, shop_domain)
);

ALTER TABLE public.shopify_cod_installations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shopify_cod_installations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.shopify_cod_installations TO service_role;

CREATE TABLE public.shopify_cod_orders (
  account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  shop_domain TEXT NOT NULL,
  shopify_order_id TEXT NOT NULL CHECK (shopify_order_id ~ '^gid://shopify/Order/[1-9][0-9]{0,19}$'),
  order_reference TEXT NOT NULL CHECK (char_length(order_reference) BETWEEN 1 AND 128),
  phone TEXT CHECK (phone ~ '^[+][1-9][0-9]{6,14}$'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'uncontactable')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, shop_domain, shopify_order_id),
  FOREIGN KEY (account_id, shop_domain)
    REFERENCES public.shopify_cod_installations(account_id, shop_domain) ON DELETE RESTRICT,
  CHECK ((status = 'uncontactable') = (phone IS NULL))
);

-- No client-side reads or writes in T1; the intake uses a server-only service role.
ALTER TABLE public.shopify_cod_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.shopify_cod_orders FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.shopify_cod_orders TO service_role;
