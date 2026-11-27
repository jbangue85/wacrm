# Connect a company's Shopify COD webhook

Each Shopify shop sends orders to the same CRM endpoint, but authenticates with its own app secret. The saved shop-to-workspace binding determines which company receives the order and which payment gateway counts as COD. This release records orders only; it doesn't send messages or call Shopify.

## Before enabling deliveries

1. Apply migrations `061_shopify_cod_orders.sql`, `062_shopify_cod_invitation_guard.sql`, `063_shopify_company_installations.sql`, `064_shopify_installation_settings.sql`, and `065_shopify_order_created_at.sql` in order. The CRM server needs its existing Supabase URL and service-role settings, plus a stable, securely stored 32-byte `ENCRYPTION_KEY` (64 hex characters). Deployment-wide `SHOPIFY_*` settings no longer configure intake.
2. Confirm the workspace with its owner. Collect its canonical lowercase account UUID, the exact lowercase `*.myshopify.com` hostname, and the exact case-sensitive value in `payment_gateway_names` for that shop's COD orders. Generic `manual` is not accepted. Use a **dedicated Shopify app that serves only this shop**, with its high-entropy Shopify-issued client secret (32–256 printable, non-whitespace ASCII characters). Never reuse a secret, substitute a password, or expose the stored secret in browser responses.
3. Have a trusted operator assign the shop to the verified workspace. A workspace admin can then supply the COD gateway and Shopify-issued secret through the settings endpoint below, or the operator can use the manual procedure. Legacy rows protect their workspaces but cannot authenticate until provisioned. Pause delivery and drain in-flight requests before cutover or rotation.
4. Subscribe only `orders/create` to `https://<crm-host>/api/shopify/webhook`. Keep the raw body bytes unmodified in transit. Confirm the subscription can deliver the order and shipping phone fields if needed.

## Workspace settings endpoint (admin only)

A trusted database operator must first create a binding containing the verified `account_id` and `shop_domain`. `GET /api/shopify/config` reports the caller's workspace configuration without exposing the secret or its stored representation. After assignment, a workspace admin can open **Settings → Shopify** to edit the integration. `PUT /api/shopify/config` requires `expected_shop` (the `shop_domain` shown when settings loaded), an exact `cod_gateway`, and `app_secret` for initial setup or rotation. Omit `app_secret` to keep the existing secret. If the binding changed, reload settings before saving again. Send API requests from the CRM origin with an authenticated admin session and `Content-Type: application/json`. The endpoint cannot add, move, or remove bindings.

Before resuming delivery, check that `GET` reports `configured: true` from the running CRM. This confirms the server can open the stored credential; it does not verify that Shopify uses the matching secret or that the webhook subscription is active.

## Manual operator provisioning

- On a trusted server-side operator workstation with the repo's TypeScript tooling, call `prepareInstallation(account, shop, gateway, secret)` from `src/lib/shopify/installation.ts`. Load the same `ENCRYPTION_KEY` from protected configuration **before** importing the module. Supply the client secret through a protected input; never put it in source, SQL, shell arguments or history, or logs. The helper does not contact Shopify or the database. It returns `cod_gateway`, authenticated ciphertext bound to the specified account and shop, and a deterministic SHA-256 fingerprint of the secret. Use those fields as a set; don't make or edit the fingerprint separately.
- In a trusted database client's parameterized query facility, bind the verified account and shop as `$1` and `$2`, and the three returned values (in that order) as `$3`–`$5`. Use a privileged database operator identity, not the webhook's service role. For a new shop:

  ```sql
  INSERT INTO public.shopify_cod_installations
    (account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint)
  VALUES ($1, $2, $3, $4, $5);
  ```

  For an existing binding, first verify it belongs to the intended workspace. With delivery paused and in-flight requests drained, set all three values together without changing its ownership:

  ```sql
  UPDATE public.shopify_cod_installations
  SET cod_gateway = $3, app_secret_ciphertext = $4, app_secret_fingerprint = $5
  WHERE account_id = $1 AND shop_domain = $2;
  ```

- Check that exactly one intended row changed; stop on a conflict or mismatch. The database rejects a duplicate fingerprint across shops. Verify account, shop, and configuration presence without printing ciphertext or fingerprints. Keep the row in place so the workspace remains protected even before its first order. Encryption-key changes require re-provisioning with the new key before resuming delivery.

## Intake behavior

- The shop header selects a candidate binding; the shop and topic headers are not HMAC-signed. The endpoint verifies the HMAC over at most 1 MiB of raw body bytes using the binding's checked secret before parsing anything. Missing or unusable bindings and invalid signatures return `401`; lookup or write failures return retryable `503` responses. Logs contain fixed error labels, not credentials or customer data.
- Only an order with a single exact configured gateway is COD. Other well-formed orders are acknowledged without a write. The first write wins for the same workspace, shop and `admin_graphql_api_id`; retries never overwrite it. The payload cannot select a workspace.
- For accepted COD intake, the signed Shopify `created_at` is saved separately as `shopify_created_at` in UTC if it is a timezone-bearing RFC 3339 timestamp with a valid calendar date. A missing or malformed timestamp is stored as null without rejecting the order. The CRM's `created_at` still records receipt time and is never substituted. Existing rows are not backfilled, and retries do not fill a null timestamp. Null means ineligible for future automation; this release still only records orders.
- The phone comes from `phone`, or from `shipping_address.phone` when order `phone` is null or absent. The phone must have an explicit `+` and 7–15 ASCII digits (first digit nonzero); only ordinary spaces between digit groups are removed. No country inference, billing/customer-profile fallback, or reachability check. Missing or unusable numbers produce an `uncontactable` row with a null phone. `pending` does not imply consent to message.
- Client roles cannot access either table. The service role can read bindings, update only their three settings columns, and insert orders; it cannot create, move, or delete a binding. Workspace retirement and single-workspace invitation rules are unchanged.

Run `npm test -- src/app/api/shopify/config/route.test.ts src/app/api/shopify/webhook/route.test.ts src/lib/auth/redeem-invitation-migration.test.ts` for the settings and signed intake endpoints and the invitation contract. These checks don't apply migrations or verify database RLS, real concurrency, or Shopify delivery.
