# Install the order confirmation preset

From the template manager, issue a same-origin `POST /api/whatsapp/templates/install` with the normal admin session and no request body. It installs only `mokka_confirmacion_con_imagen_v2` (`es`, `UTILITY`) on the signed-in workspace's connected WhatsApp Business Account (WABA). It uploads a bundled synthetic image for review, never sends messages, and does not use the manual editor. A new submission requires `META_APP_ID` and is disabled under `WHATSAPP_TEMPLATES_DRY_RUN`.

| HTTP | Result for the UI |
| --- | --- |
| `201` | `outcome: "submitted"`: a new template was sent to Meta. Use `template.status` (normally `PENDING`) to show the review state. |
| `200` | `outcome: "existing"`: Meta already has the matching approved or pending definition. No replacement or second submission was made after discovering it. Use the returned Meta status; a preexisting local row is not rewritten and may need Sync from Meta to refresh. |
| `400` | `whatsapp_not_connected`: ask the admin to connect WhatsApp. |
| `401` / `403` / `429` | Existing session, authorization, or WhatsApp admin rate-limit errors; `cross_origin_request` means the install was not requested from the CRM origin. |
| `409` | `local_conflict`: check the existing local row manually. `remote_conflict`: use Sync from Meta and verify the definition; do not replace it. |
| `502` | `meta_lookup_failed` or `submission_unconfirmed`: use Sync from Meta and verify manually before trying again. `sample_upload_failed`: nothing was submitted; check the connection. |
| `500` | `local_save_failed`: the template exists in Meta; use Sync from Meta rather than retrying. `installation_failed`: the workspace/connection could not be read or prepared. |
| `503` | `meta_app_id_missing` or `dry_run_enabled`: installation is not configured/enabled. |

Success body: `{ success: true, outcome, template: { id, name, language, meta_template_id, status } }`. For errors, display `error` (or localize using `code` if present); `meta_template_id` is included when the error needs reconciliation and Meta returned a known id. Do not automatically retry this POST. An uncertain create is reconciled by a read only; if the result is still unclear, the admin must check Meta first.
