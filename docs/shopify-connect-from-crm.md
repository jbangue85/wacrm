# Connect your Shopify store from the CRM

A CRM workspace admin can connect the workspace’s first Shopify store from **Settings → Shopify**. No SQL or database access is needed. Each company uses its own dedicated app and credentials. The CRM deployment must already support Shopify onboarding; workspace admins do not need to change deployment settings.

## Prepare your Shopify app

1. In the Shopify Dev Dashboard, create a dedicated app in the **same Shopify organization** that owns your store. Use this app only for that store. This setup does not support an app owned by a different Shopify organization.
2. Configure and release an app version with the **`read_orders`** Admin API scope, then install that version on your store and authorize the permission. If you add the permission later, make sure the installed app on the store receives it.
3. In the app’s settings, locate its **client ID** and **client secret**. You do not need to generate or paste an Admin API access token. Enter the secret only in the CRM’s password field. Do not put it in a ticket, chat, screenshot, logs or command line.
4. Find the store’s canonical lowercase `*.myshopify.com` hostname (for example, `example.myshopify.com`), not its custom storefront URL. Find the exact case-sensitive value Shopify reports in `payment_gateway_names` for an order paid by cash on delivery. The gateway name may differ from its checkout label. Do not use the generic value `manual`.

## Connect in the correct workspace

1. As a workspace admin, open **Settings → Shopify** in the workspace that should receive the orders.
2. Enter the store hostname without `https://` or a path, the exact cash-on-delivery gateway, and the Shopify app’s client ID and secret.
3. Select **Connect store**. The CRM verifies the installed app and its order-read permission with Shopify before saving the store to this workspace. The form clears the secret when submitted and does not show back the stored secret.
4. If verification is rejected, check the app credentials, organization, installation and order-read permission. If the CRM cannot confirm the result or reports a conflict, select **Reload settings** before retrying. If the assigned store is not the one you expected or a conflict persists, contact your deployment operator instead of trying to replace the binding.

If a store is already assigned, the panel shows its hostname as read-only and opens the existing settings form, not first-time setup. You can edit the gateway and leave the secret field blank to keep the current secret, or enter a replacement app secret. Coordinate any secret rotation with your deployment operator to avoid disrupting existing webhooks.

## Saved settings are not a webhook delivery check

**Shopify store connected** means the CRM verified app access and saved the settings. It does not mean a webhook was subscribed, a delivery was received, or order confirmations are active. **Webhook delivery: not verified** is not a claim that an existing subscription is missing or broken.

Connection does not create or change any webhook subscriptions. If you plan to enable intake later, coordinate a separate setup with your deployment operator. Use the same dedicated app to subscribe to `orders/create` at `https://<crm-host>/api/shopify/webhook`, and verify a controlled COD order is delivered and recorded in the intended workspace before relying on it. Connecting or testing delivery does not activate WhatsApp order confirmations.
