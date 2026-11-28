import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import { SettingsRail } from './settings-rail';
import { resolveSection } from './settings-sections';

const existingSections = {
  overview: 'Overview', profile: 'Your profile', security: 'Login & security',
  appearance: 'Appearance', whatsapp: 'WhatsApp', templates: 'Templates',
  'quick-replies': 'Quick replies', inbox: 'Inbox', fields: 'Fields & tags',
  deals: 'Deals & currency', members: 'Team members', api: 'API keys',
};

function renderRail(canEditSettings: boolean) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <SettingsRail active="overview" onSelect={() => {}} canEditSettings={canEditSettings} />
    </NextIntlClientProvider>,
  );
}

describe('Shopify settings navigation', () => {
  it('shows and resolves Shopify only at admin access or above', () => {
    expect(resolveSection('shopify', false)).toBe('overview');
    expect(resolveSection('shopify')).toBe('overview');
    expect(renderRail(false)).not.toContain('>Shopify</span>');
    expect(resolveSection('shopify', true)).toBe('shopify');
    expect(renderRail(true)).toContain('>Shopify</span>');
  });

  it.each([false, true])('preserves existing navigation with admin access %s', (admin) => {
    const html = renderRail(admin);
    for (const [section, label] of Object.entries(existingSections)) {
      expect(resolveSection(section, admin)).toBe(section);
      expect(html).toContain(`>${label.replaceAll('&', '&amp;')}</span>`);
    }
    for (const alias of ['tags', 'custom-fields']) expect(resolveSection(alias, admin)).toBe('fields');
    for (const unknown of [null, '', 'unknown']) expect(resolveSection(unknown, admin)).toBe('overview');
  });
});

const shop = { configured: true, shop_domain: 'example.myshopify.com', cod_gateway: 'Cash on Delivery' };
const credentials = {
  shop_domain: shop.shop_domain, cod_gateway: shop.cod_gateway,
  client_id: 'example-client-id', app_secret: 'example-secret-not-for-a-real-shop',
};

afterEach(() => vi.unstubAllGlobals());

describe('Shopify onboarding', () => {
  it('renders the dedicated-app instructions, exact gateway hint, and write-only credential field', async () => {
    const { ShopifyConnectForm } = await import('./shopify-settings');
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <ShopifyConnectForm onConnected={() => {}} onReload={() => {}} />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('Create a dedicated app');
    expect(html).toContain('same Shopify organization');
    expect(html).toContain('exact gateway name reported by Shopify');
    expect(html).toContain('Shopify app client ID');
    expect(html).toContain('Webhook delivery: not verified.');
    expect(html).toContain('Connect store');
    const secret = html.match(/<input[^>]*id="shopify-connect-secret"[^>]*>/)?.[0];
    expect(secret).toContain('type="password"');
    expect(secret).toContain('required');
    expect(secret).not.toMatch(/\b(?:name|value)=/);
  });

  it('accepts only the safe fields from the verified first connection and does not trigger another request', async () => {
    const { requestShopifyConnect } = await import('./shopify-settings');
    const fetchConnect = vi.fn().mockResolvedValue(Response.json({ ...shop, ...credentials }, { status: 201 }));
    vi.stubGlobal('fetch', fetchConnect);
    expect(await requestShopifyConnect(credentials)).toEqual({ kind: 'bound', ...shop });
    expect(fetchConnect).toHaveBeenCalledExactlyOnceWith('/api/shopify/connect', {
      cache: 'no-store', method: 'POST', mode: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials),
    });
  });

  it.each([
    [400, 'invalid_settings', 'connectInvalid'],
    [401, 'unexpected-value', 'connectForbidden'],
    [403, 'membership_changed', 'connectForbidden'],
    [409, 'binding_conflict', 'connectConflict'],
    [422, 'shopify_verification_failed', 'connectVerificationFailed'],
    [422, 'shopify_read_orders_required', 'connectScopeRequired'],
    [429, 'unexpected-value', 'connectRateLimited'],
    [503, 'shopify_unavailable', 'connectShopifyUnavailable'],
    [503, 'settings_unavailable', 'connectUncertain'],
    [422, 'unexpected-value', 'connectUncertain'],
  ] as const)('handles POST %i / %s with a safe notice', async (status, error, kind) => {
    const { requestShopifyConnect } = await import('./shopify-settings');
    const fetchConnect = vi.fn().mockResolvedValue(Response.json({ error, ...credentials }, { status }));
    vi.stubGlobal('fetch', fetchConnect);
    expect(await requestShopifyConnect(credentials)).toEqual({ kind });
    expect(fetchConnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => Response.json(shop),
    () => Response.json({ ...shop, shop_domain: 'other.myshopify.com' }, { status: 201 }),
    () => Response.json({ ...shop, cod_gateway: 'other' }, { status: 201 }),
    () => new Response('non-JSON response', { status: 201 }),
    () => { throw new Error('network error'); },
  ])('does not claim the store was connected when POST is uncertain (%#)', async (reply) => {
    const { requestShopifyConnect } = await import('./shopify-settings');
    const fetchConnect = vi.fn().mockImplementation(async () => reply());
    vi.stubGlobal('fetch', fetchConnect);
    expect(await requestShopifyConnect(credentials)).toEqual({ kind: 'connectUncertain' });
    expect(fetchConnect).toHaveBeenCalledTimes(1);
  });
});

describe('Shopify settings requests', () => {
  it('loads only safe settings for the assigned shop', async () => {
    const { requestShopifyConfig } = await import('./shopify-settings');
    const fetchConfig = vi.fn().mockResolvedValue(Response.json({ ...shop, app_secret: 'unexpected-value' }));
    vi.stubGlobal('fetch', fetchConfig);
    const signal = new AbortController().signal;
    expect(await requestShopifyConfig({ signal })).toEqual({ kind: 'bound', ...shop });
    expect(fetchConfig).toHaveBeenCalledExactlyOnceWith('/api/shopify/config', { cache: 'no-store', signal });
  });

  it.each(['', 'replacement-app-secret-example-0001'])('sends the displayed shop and only an entered secret (%j)', async (secret) => {
    const { requestShopifyConfig } = await import('./shopify-settings');
    const fetchConfig = vi.fn().mockResolvedValue(Response.json({ ...shop, app_secret: 'unexpected-value' }));
    vi.stubGlobal('fetch', fetchConfig);
    const save = { expectedShop: shop.shop_domain, gateway: shop.cod_gateway, secret };
    expect(await requestShopifyConfig(save)).toEqual({ kind: 'bound', ...shop });
    expect(fetchConfig).toHaveBeenCalledExactlyOnceWith('/api/shopify/config', {
      cache: 'no-store', method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_shop: shop.shop_domain, cod_gateway: shop.cod_gateway, ...(secret ? { app_secret: secret } : {}) }),
    });
  });

  it.each([
    [200, { configured: false, reason: 'setup_required' }, false, { kind: 'setupRequired' }],
    [200, { ...shop, configured: false, cod_gateway: null }, false, { kind: 'bound', ...shop, configured: false, cod_gateway: null }],
    [409, { error: 'setup_required' }, true, { kind: 'setupRequired' }],
    [409, { error: 'binding_changed' }, true, { kind: 'bindingChanged' }],
    [409, { error: 'app_secret_required' }, true, { kind: 'secretRequired' }],
    [400, { error: 'invalid_settings' }, true, { kind: 'invalidSettings' }],
    [409, { error: 'ambiguous_binding' }, false, { kind: 'bindingChanged' }],
    [503, { error: 'unexpected-value' }, false, { kind: 'loadFailed' }],
    [503, { error: 'unexpected-value' }, true, { kind: 'saveFailed' }],
  ] as const)('handles status %i / %j without leaking API details', async (status, data, save, expected) => {
    const { requestShopifyConfig } = await import('./shopify-settings');
    const fetchConfig = vi.fn().mockResolvedValue(Response.json(data, { status }));
    vi.stubGlobal('fetch', fetchConfig);
    const edit = { expectedShop: shop.shop_domain, gateway: shop.cod_gateway, secret: '' };
    expect(await requestShopifyConfig(save ? edit : {})).toEqual(expected);
    expect(fetchConfig).toHaveBeenCalledTimes(1);
  });
});
