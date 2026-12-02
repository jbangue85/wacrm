# Install the WhatsApp order confirmation template

In a workspace with WhatsApp connected, open [Settings → Templates](/settings?tab=templates) as a workspace admin or owner. Select **Install templates** (**Instalar plantillas** in Spanish) once. The button installs only the Spanish (`es`) order confirmation preset, `mokka_confirmacion_con_imagen_v2`. It uses a synthetic sample image for Meta's review; it does not send WhatsApp messages to customers. **New Template** still opens the manual editor.

- **Pending:** Meta has the template and approval is still pending. Wait for review, then use **Sync from Meta** to refresh the list.
- **Approved:** Meta returned an approved status.
- **Already exists:** Meta already has the matching preset, either pending or approved. No second template was submitted. Use **Sync from Meta** if the local list still shows an older status.
- **Error:** The manager does not retry automatically. If it could not confirm the result, use **Sync from Meta** and verify the template in Meta before selecting **Install templates** again. Do not replace a conflicting template.

## Verify without contacting Meta

Run `npm test -- src/components/settings/template-manager.test.tsx` to exercise the manager's install action with mocked responses. To exercise the screen itself in a local test workspace, sign in as an admin, open **Settings → Templates**, and intercept `POST /api/whatsapp/templates/install` before clicking the button. Fulfill it locally with the pending, existing, or error fixtures described in the [install API contract](../src/app/api/whatsapp/templates/install/README.md). Do not let the install request reach the real route, and do not click **Sync from Meta** during an offline check. Confirm that one click issues one bodyless POST, that the feedback matches the mocked status, and that **New Template** still opens the manual editor.
