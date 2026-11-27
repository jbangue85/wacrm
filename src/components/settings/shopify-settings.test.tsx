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

afterEach(() => vi.unstubAllGlobals());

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
