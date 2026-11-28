import { SHOP_DOMAIN } from '@/lib/shopify/installation'

type ProofResult = 'verified' | 'rejected' | 'missing_scope' | 'unavailable'

export function isShopifyClientId(value: unknown): value is string {
  // Shopify issues a client identifier, not a URL, token, or whitespace-bearing value.
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(value)
}

/** Shopify issues this grant only for an installed app in the same organization. */
export async function verifyShopOwnership({ shop, clientId, appSecret }: {
  shop: string
  clientId: string
  appSecret: string
}): Promise<ProofResult> {
  // Keep the outbound destination invariant local to the fetch as well.
  if (!SHOP_DOMAIN.test(shop)) return 'rejected'
  try {
    const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: appSecret }),
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok || response.redirected) {
      // Ignore the upstream body: it is not part of the CRM error contract.
      void response.body?.cancel().catch(() => {})
      return response.status === 429 || response.status >= 500 ? 'unavailable' : 'rejected'
    }
    const grant: unknown = await response.json()
    if (!grant || typeof grant !== 'object' || Array.isArray(grant)) return 'rejected'
    const { access_token: token, scope } = grant as Record<string, unknown>
    if (typeof token !== 'string' || !token.trim()) return 'rejected'
    const scopes = typeof scope === 'string' ? scope.split(',').map(value => value.trim()) : []
    // Shopify's write_orders grant also includes order read access.
    return scopes.includes('read_orders') || scopes.includes('write_orders') ? 'verified' : 'missing_scope'
  } catch {
    // Do not preserve, log, or return network exceptions or token payloads.
    return 'unavailable'
  }
}
