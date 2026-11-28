import { afterEach, expect, it, vi } from 'vitest'
import { verifyShopOwnership } from './shop-ownership'

const credentials = {
  shop: 'fixture.myshopify.com', clientId: '11112222333344445555666677778888',
  appSecret: 'synthetic-shopify-ownership-secret-for-tests-only',
}

afterEach(() => vi.unstubAllGlobals())

it('returns only the proof outcome, not the Shopify token or upstream payload', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({
    access_token: 'fixture-token', scope: 'read_products, read_orders', expires_in: 86399,
  })))
  await expect(verifyShopOwnership(credentials)).resolves.toBe('verified')
})

it('fails closed on malformed successful responses', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{', { status: 200 })))
  await expect(verifyShopOwnership(credentials)).resolves.toBe('unavailable')
})
