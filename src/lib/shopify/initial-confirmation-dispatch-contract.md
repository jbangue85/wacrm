# Shopify initial confirmation: dispatch database contract (071)

Apply 068–072 in order before enabling dispatch; 072 preserves attempt records during invitation redemption. These migrations do not depend on the unpublished 066. The RPCs are for a trusted server worker using `service_role`, not for browser or admin-session clients. The attempt table and eligibility view have no direct service or client grants. No sender, scheduler, callbacks, reminders, or production activation are included in 071.

## 1. List (no reservation)

`shopify_list_initial_confirmation(p_limit integer = 25, p_after_created_at timestamptz = null, p_after_account_id uuid = null, p_after_shop text = null, p_after_order_id text = null)` returns candidate rows in ascending `(shopify_created_at, account_id, shop_domain, shopify_order_id)` order. `null` limit uses 25; other limits clamp to 1–100. Omit all cursor arguments for the first page. For the next page pass all four values of the last row unchanged (preserve timestamp precision); an incomplete cursor returns no rows. Advance beyond rejected preflights when scanning a batch so they do not block newer orders. This is not a stable multi-call snapshot or a claim.

The trusted scheduler must store `x-shopify-dispatch-checkpoint` across runs and use a single non-overlapping schedule. Send `start` for the first POST, then persist the response header from each HTTP 200 and supply it unchanged on the next POST. `start` in a response means the scan reached the end and the next run wraps. A deadline yields the last visited cursor so slow orders do not monopolize the scan; visited rows can be reconsidered after wrapping. On HTTP 503 with valid partial progress, persist the returned checkpoint but still report failure. If an outage occurs on an exhausted tail, the route emits an authenticated opaque wrap marker rather than literal `start`, allowing the existing adapter to persist it on 503; the next run resumes from the beginning. A 503 without progress, other errors, or missing response headers preserve the previous checkpoint. The cursor is opaque authenticated ciphertext, not a send authorization or a tenant selector; never log it. Without this handoff, the route rejects a missing checkpoint rather than silently starting over. Do not pass `start` on every run.

Each row contains:

- `account_id`, `shop_domain`, `shopify_order_id`, `shopify_created_at`, `generation`: exact order and activation fence.
- `phone`, `confirmation_snapshot`: contact and signed data. The snapshot from 068 contains `first_name`, `product`, `total`, `address`, and `items` (`product_id`, `variant_id`). The first item must have a product ID so it can be used by the image resolver.
- `catalog_client_id`, `shop_secret_fingerprint`, `shop_secret_ciphertext_fingerprint`, `whatsapp_config_id`, `whatsapp_phone_number_id`, `whatsapp_waba_id`, `whatsapp_token_fingerprint`, `meta_template_id`: the local identities for preflight. The two ciphertext fingerprints are SHA-256 hex of the UTF-8 stored ciphertext (Shopify `app_secret_ciphertext`, WhatsApp `access_token`). `shop_secret_fingerprint` is the existing installation secret fingerprint, not the ciphertext hash.
- `input_fingerprint`: opaque fingerprint of the phone, snapshot and local credential/template identities. Echo it unchanged; it is not a credential or proof of remote checks.

The list only includes pending signed COD intake, usable phone and snapshot, current unambiguous binding and connected WhatsApp identity as recorded by activation, and signed creation time **strictly after** the current activation cutoff. Any prior authorization disqualifies the exact order key, even if disabled and re-enabled. CRM receipt time is not used. Treat candidate data as private; no raw secret or token is returned.

## 2. Preflight, then authorize immediately before the send

T10b must load credentials by the exact tenant and shop and verify they match the candidate identities before use. Use `resolveConfirmationProductImage` on the signed item data with those Shopify credentials and `verifyConfirmationTemplateApproval` with that WhatsApp configuration and `expectedTemplateId: meta_template_id`. Do not authorize on missing image, unapproved/drifted template, mismatched credentials, unavailable verification, or failed rendering. `preflightUnavailable` counts skipped candidates whose preflight could not complete because of a dependency error; it is included in `skipped` and makes the response 503. Ordinary ineligibility and definitive rejections remain skips, not outages. Provider helpers may classify some ambiguous upstream responses as unavailable; this is not a per-provider diagnostic. Render `confirmacion_con_imagen_v2` (`es`) with the checked image header, body values `first_name`, `product`, `total`, `address` in order, and quick replies `CONFIRMAR PEDIDO`, `Modificar Datos` in order. Keep the preset copy unchanged. The DB does not perform or verify these remote checks; authorization is a trusted worker attestation.

`shopify_authorize_initial_confirmation(p_account_id uuid, p_shop_domain text, p_shopify_order_id text, p_generation uuid, p_shopify_created_at timestamptz, p_input_fingerprint text)` takes the original row values. This locks account → installation → settings → WhatsApp config (same relative order as 070), then the order; it rechecks eligibility and records the first attempt in the same transaction. A committed, positively acknowledged UUID authorizes just one send by that caller. SQL `null` means stale, ineligible or already attempted. An error, timeout, or ambiguous/missing reply is not permission to send, even if the transaction might have committed. No authorization or send retries for an ambiguous outcome. Disable or credential drift committed before authorization blocks the stale candidate; after authorization the attempt cannot be revoked. Changes to provider approval outside the DB cannot be locked by this RPC.

## 3. Finish without releasing the fence

`shopify_finish_initial_confirmation(p_account_id uuid, p_shop_domain text, p_shopify_order_id text, p_attempt_id uuid, p_status text, p_provider_message_id text = null)` returns `true` for the first finalization of the matching `in_flight` attempt; otherwise `false`. It does not depend on current activation or credentials. Allowed outcomes:

| Status | Provider message ID | Meaning |
| --- | --- | --- |
| `accepted` | Required, 1–512 characters with no whitespace/control characters | Meta accepted the request; not proof of delivery |
| `failed` | Null | Definitive failure |
| `unknown` | Null | The provider outcome is uncertain |

Invalid status/ID pairs raise SQLSTATE `22023` (`Invalid initial confirmation outcome`) without a write. Absent a finish (crash, lost reply), `in_flight` is also an unknown outcome. None of these states permit a new attempt. There is no lease or automatic retry, including after failure, timeout, or reactivation. The ledger retains the unique `(account_id, shop_domain, shopify_order_id)` fence if an order or binding is recreated; deleting the owning account removes its ledger. It never changes Shopify or the CRM order status.
