# Shopify COD webhook intake

Use one Shopify app installation, one shop and one CRM account per deployment. Apply `supabase/migrations/061_shopify_cod_orders.sql` and `supabase/migrations/062_shopify_cod_invitation_guard.sql` in order, then set these **server-side** variables:

| Variable | Value |
| --- | --- |
| `SHOPIFY_APP_SECRET` | Client secret of the Shopify app dedicated to this installation. Do not reuse the app/secret across shops or expose it to the browser. |
| `SHOPIFY_SHOP_DOMAIN` | Exact lowercase shop hostname (e.g. `your-store.myshopify.com`), without a scheme or path. |
| `SHOPIFY_CRM_ACCOUNT_ID` | UUID of the existing CRM account that owns every order from this shop. |
| `SHOPIFY_COD_GATEWAY` | Exact, case-sensitive value observed in `payment_gateway_names` for this shop's COD orders. Configure a COD-specific value; generic `manual` is refused. |

Before enabling webhook delivery, verify the workspace with its owner and register the exact account UUID and shop hostname as a privileged database operator. Replace both example values with the ones from the server configuration:

```sql
INSERT INTO public.shopify_cod_installations (account_id, shop_domain)
VALUES ('00000000-0000-0000-0000-000000000000', 'your-store.myshopify.com');
```

Confirm that the committed row matches both values before enabling delivery. A shop can be registered to only one account; if it is already registered, verify the existing binding rather than overwriting it. This row contains no credentials and protects the workspace from retirement, including during invitation redemption, even before the first order. An unbound workspace still follows the existing invitation rules.

The existing Supabase URL and service-role settings are required. Subscribe only `orders/create` to `https://<crm-host>/api/shopify/webhook` for this endpoint, and leave the raw bytes unmodified in transit. Shopify's HMAC covers the body, not the shop or topic headers; the exact header checks supplement the dedicated app and subscription rather than authenticating those headers independently. Ensure the subscription can deliver the order and shipping phone fields if needed.

- The endpoint caps intake at 1 MiB, validates the raw-body HMAC, and expects `admin_graphql_api_id` for the order ID and `name` for its reference. Only a single exact configured gateway classifies an order as COD. Other well-formed orders are acknowledged without a write.
- The phone comes from order `phone`, or `shipping_address.phone` only if order `phone` is null or absent. An invalid non-null order phone does not trigger fallback. The phone must start with an explicit `+` and contain 7–15 ASCII digits (first digit nonzero). Only ordinary spaces between digit groups are removed: `+57 300 123 4567` is stored as `+573001234567`. Local numbers, other punctuation, and extensions are not accepted. There is no country inference, billing/customer-profile fallback, or validation of ownership or reachability. Missing or unusable numbers create an `uncontactable` row with a null phone. `pending` means intake recorded a plausible phone, not consent to message.
- The first write wins for the same CRM account, shop and order ID, including simultaneous deliveries. Retries never replace the phone or status. This release stores no raw payload, makes no Shopify API calls and sends no messages. Unconfigured intake, a missing or mismatched binding for a COD order, or a database failure returns a retryable `503`. Client roles have no access to either table in T1; the intake service role can read, but not change, the binding.

Run `npm test -- src/app/api/shopify/webhook/route.test.ts` for the signed public handler fixtures. They mock Supabase; they do not apply the migration or verify RLS, real concurrency, or Shopify delivery.
