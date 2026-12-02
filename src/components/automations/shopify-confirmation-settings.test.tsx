import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';

const auth = vi.hoisted(() => ({ profileLoading: false, accountRole: 'admin', accountId: 'workspace-1', accountStatus: 'ready' }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => auth }));

const endpoint = '/api/shopify/confirmation';
const shop = 'example.myshopify.com';
const initial = { shop_domain: shop, enabled: false, generation: null, ready: true, reasons: [] };
const clientId = 'example-catalog-client-id';
const toggle = { kind: 'toggle', shop, generation: null, enabled: true } as const;
const catalog = { kind: 'catalog', shop, clientId } as const;
const next = { ...initial, enabled: true, generation: 'opaque-new-generation' };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const write = (method: string, payload: object) => ({
  cache: 'no-store', mode: 'same-origin', redirect: 'error', method,
  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
});

function render(node: ReactNode) {
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
}

afterEach(() => vi.unstubAllGlobals());

describe('Shopify confirmation in the Logistics Assistant', () => {
  it('offers only General and Confirmations and starts with a read-only overview', async () => {
    const { ShopifyConfirmationSettings } = await import('./shopify-confirmation-settings');
    auth.accountRole = 'admin';
    const html = render(<ShopifyConfirmationSettings />);
    expect(html).toContain('>General<');
    expect(html).toContain('>Confirmations<');
    expect(html).not.toContain('>Tracking<');
    expect(html).not.toContain('>Exceptions<');
    expect(html).not.toContain('role="switch"');
  });

  it('shows the saved switch state and the next setup step on General', async () => {
    const { LogisticsOverview } = await import('./shopify-confirmation-settings');
    const html = render(<LogisticsOverview state={{ ...initial, ready: false, reasons: ['catalog_binding_required'] }}
      onOpenConfirmations={vi.fn()} />);
    expect(html).toContain(shop);
    expect(html).toContain('Off');
    expect(html).toContain('Authorize the Shopify catalog');
    expect(html).toContain('/settings?tab=shopify');
    expect(html).toContain('/settings?tab=whatsapp');
    expect(html.indexOf('>Shopify order confirmation · Off<')).toBeLessThan(html.indexOf('>Shopify<'));
    expect(html).not.toContain('role="switch"');
  });
  it.each(['owner', 'admin', 'agent', 'viewer'])('shows settings only for workspace administrators (%s)', async (role) => {
    const { ShopifyConfirmationSettings } = await import('./shopify-confirmation-settings');
    auth.accountRole = role;
    const html = render(<ShopifyConfirmationSettings />);
    expect(html.includes('Shopify order confirmation')).toBe(role === 'owner' || role === 'admin');
  });

  it('starts off, explains what enabling changes, and separates delivery and manual Meta setup', async () => {
    const { ConfirmationPanel, EnableConfirmationCopy } = await import('./shopify-confirmation-settings');
    const html = render(<ConfirmationPanel state={initial} busy={false} onToggle={vi.fn()} onCatalog={vi.fn()} />);
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain('Delivery not verified');
    expect(html).toContain('Catalog access is authorized.');
    expect(html).toContain('Leave this off until dispatch and test-mode prerequisites have been verified.');
    expect(html).toContain('/settings?tab=templates');
    expect(html).toContain('mokka_confirmacion_con_imagen_v2');
    const confirm = render(<EnableConfirmationCopy shop={shop} />);
    expect(confirm).toContain(shop);
    expect(confirm).toContain('new cash-on-delivery orders');
    expect(confirm).toContain('Existing orders will not be processed.');
    expect(confirm).toContain('The CRM checks approval with Meta before activation.');
  });

  it('groups the template, catalog and activation into distinct sections in reading order', async () => {
    const { ConfirmationPanel } = await import('./shopify-confirmation-settings');
    const html = render(<ConfirmationPanel state={{ ...initial, ready: false, reasons: ['catalog_binding_required'] }}
      busy={false} onToggle={vi.fn()} onCatalog={vi.fn()} />);
    const sections = [...html.matchAll(/<section[^>]*aria-labelledby="([^"]+)"/g)].map(match => match[1]);
    expect(sections).toEqual(['confirmation-template-heading', 'confirmation-catalog-heading', 'confirmation-activation-heading']);
    expect(html.indexOf('/settings?tab=templates')).toBeLessThan(html.indexOf('Shopify app client ID'));
    expect(html.indexOf('Shopify app client ID')).toBeLessThan(html.indexOf('role="switch"'));
  });

  it('leaves disable available with broken prerequisites, and shows Shopify catalog setup without a secret input', async () => {
    const { ConfirmationPanel } = await import('./shopify-confirmation-settings');
    const html = render(<ConfirmationPanel state={{ ...next, ready: false, reasons: ['catalog_binding_required', 'whatsapp_credentials_invalid'] }}
      busy={false} onToggle={vi.fn()} onCatalog={vi.fn()} />);
    const control = html.match(/<[^>]+role="switch"[^>]*>/)?.[0];
    expect(control).toContain('aria-checked="true"');
    expect(control).not.toContain(' aria-disabled="true"');
    expect(control).not.toContain(' data-disabled=');
    expect(html).toContain('Authorize catalog');
    expect(html).toContain('read_products');
    expect(html).toContain('Shopify app client ID');
    expect(html.match(/<input[^>]*id="shopify-confirmation-client-id"[^>]*>/)?.[0]).toContain('required');
    expect(html).not.toContain('type="password"');
    expect(html).toContain('/settings?tab=whatsapp');
  });

  it('points unbound shops and missing Shopify credentials to the existing setup', async () => {
    const { ConfirmationPanel } = await import('./shopify-confirmation-settings');
    for (const state of [
      { ...initial, shop_domain: null, ready: false, reasons: ['setup_required'] as const },
      { ...initial, ready: false, reasons: ['app_secret_required'] as const },
    ]) {
      const html = render(<ConfirmationPanel state={state} busy={false} onToggle={vi.fn()} onCatalog={vi.fn()} />);
      expect(html).toContain('/settings?tab=shopify');
      expect(html).toContain('Connect Shopify to set up catalog access.');
      expect(html).not.toContain('Authorize catalog');
      expect(html.match(/<[^>]+role="switch"[^>]*>/)?.[0]).toContain(' aria-disabled="true"');
    }
  });

  it('shows assistant cards and the shared assistant selector without inline settings', async () => {
    const { default: AgentsPage } = await import('@/app/(dashboard)/agents/page');
    for (const [role, showLogistics] of [['owner', true], ['admin', true], ['agent', false]] as const) {
      auth.accountRole = role;
      const html = render(<AgentsPage />);
      expect(html).toContain('Assistants');
      expect(html).toContain('href="/agents/customer-service"');
      expect(html.includes('href="/agents/logistics"')).toBe(showLogistics);
      expect(html.includes('<option value="logistics"')).toBe(showLogistics);
      expect(html).toContain('<option value="customer-service"');
      expect(html).not.toContain('>AI usage<');
      // The Playground sends admins to the central AI settings, not to the
      // assistant page, for provider/key/model setup.
      expect(html).toContain('href="/settings?tab=ai"');
    }
  });

  it('moves the provider, key and AI usage out of the assistant into Settings → AI', async () => {
    const { default: CustomerServicePage } = await import('@/app/(dashboard)/agents/customer-service/page');
    for (const role of ['owner', 'admin', 'agent'] as const) {
      auth.accountRole = role;
      const html = render(<CustomerServicePage />);
      expect(html).toContain('Customer Service Assistant');
      // The assistant keeps its own behaviour surface and points at the one
      // place that owns the provider, key, model and spend.
      expect(html).not.toContain('>Setup<');
      expect(html).not.toContain('>AI usage<');
      expect(html).toContain('href="/settings?tab=ai"');
    }
  });

  it('renders the real preset with fictional data without making a request or offering to send', async () => {
    const { LogisticsSimulation } = await import('@/components/agents/logistics-simulation');
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const html = render(<LogisticsSimulation />);
    expect(html).toContain('Producto de ejemplo');
    expect(html).toContain('Dirección ficticia');
    expect(html).toContain('CONFIRMAR PEDIDO');
    expect(html).toContain('Modificar Datos');
    expect(html).not.toContain('{{');
    expect(html).not.toContain('<button');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('covers the same UI strings in en, es, ko, and pt', async () => {
    await import('./shopify-confirmation-settings');
    const en = Object.keys(messages.Automations.shopifyConfirmation).sort();
    for (const locale of [es, ko, pt]) {
      expect(Object.keys(locale.Automations.shopifyConfirmation).sort()).toEqual(en);
      expect(Object.keys(locale.LogisticsAssistant).sort()).toEqual(Object.keys(messages.LogisticsAssistant).sort());
      expect(locale.Sidebar.aiAgents).toBe(locale.LogisticsAssistant.assistants);
      expect(locale.Header.logisticsAssistant).toBe(locale.LogisticsAssistant.title);
    }
  });
});

describe('Shopify confirmation UI API mapping', () => {
  it('reads the persisted switch and opaque generation without retaining extraneous fields', async () => {
    const { loadConfirmation } = await import('./shopify-confirmation-settings');
    const fetcher = vi.fn().mockResolvedValue(json({ ...next, extra: 'untrusted' }));
    vi.stubGlobal('fetch', fetcher);
    expect(await loadConfirmation()).toEqual({ state: next });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ cache: 'no-store' }));
  });

  it('does not commit until the PUT succeeds, then refreshes and uses the new generation for disabling', async () => {
    const { mutateConfirmation } = await import('./shopify-confirmation-settings');
    let respond!: (value: Response) => void;
    const stopped = { ...initial, generation: 'opaque-after-disable', ready: false, reasons: ['whatsapp_not_connected'] };
    const fetcher = vi.fn().mockReturnValueOnce(new Promise<Response>((resolve) => { respond = resolve; }))
      .mockResolvedValueOnce(json(next)).mockResolvedValueOnce(json(stopped)).mockResolvedValueOnce(json(stopped));
    vi.stubGlobal('fetch', fetcher);
    const commit = vi.fn();
    const pending = mutateConfirmation(toggle, commit);
    expect(commit).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpoint, write('PUT', { expected_shop: shop, expected_generation: null, enabled: true }));
    respond(json({ shop_domain: shop, enabled: true, generation: next.generation }));
    expect(await pending).toEqual({ notice: 'saved', refresh: { state: next } });
    expect(commit).toHaveBeenCalledExactlyOnceWith({ shop_domain: shop, enabled: true, generation: next.generation });
    expect(await mutateConfirmation({ ...toggle, generation: next.generation, enabled: false }, commit))
      .toEqual({ notice: 'saved', refresh: { state: stopped } });
    expect(fetcher).toHaveBeenNthCalledWith(3, endpoint, write('PUT', { expected_shop: shop, expected_generation: next.generation, enabled: false }));
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each(['generation_changed', 'binding_changed', 'credentials_changed', 'catalog_binding_required'])('refreshes on %s without writing again or committing stale state', async (error) => {
    const { mutateConfirmation } = await import('./shopify-confirmation-settings');
    const fetcher = vi.fn().mockResolvedValueOnce(json({ error }, 409)).mockResolvedValueOnce(json(next));
    vi.stubGlobal('fetch', fetcher);
    const commit = vi.fn();
    expect(await mutateConfirmation(toggle, commit)).toEqual({
      notice: error === 'catalog_binding_required' ? error : 'changed', refresh: { state: next },
    });
    expect(commit).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, endpoint, expect.not.objectContaining({ method: 'PUT' }));
  });

  it('sends catalog authorization with the expected shop and client ID only, then refreshes', async () => {
    const { mutateConfirmation } = await import('./shopify-confirmation-settings');
    const fetcher = vi.fn().mockResolvedValueOnce(json({ configured: true, shop_domain: shop })).mockResolvedValueOnce(json(initial));
    vi.stubGlobal('fetch', fetcher);
    const commit = vi.fn();
    expect(await mutateConfirmation(catalog, commit)).toEqual({ notice: 'catalogSaved', refresh: { state: initial } });
    expect(commit).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenNthCalledWith(1, `${endpoint}/catalog`, write('POST', { expected_shop: shop, client_id: clientId }));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    [toggle, 422, 'template_not_approved', 'templateNotApproved'],
    [toggle, 503, 'meta_unavailable', 'metaUnavailable'],
    [catalog, 422, 'shopify_catalog_scopes_required', 'catalogScopeRequired'],
    [catalog, 422, 'shopify_verification_failed', 'catalogRejected'],
    [catalog, 503, 'shopify_unavailable', 'shopifyUnavailable'],
    [catalog, 400, 'invalid_settings', 'invalidSettings'],
    [toggle, 429, 'untrusted value', 'rateLimited'],
    [toggle, 403, 'forbidden', 'forbidden'],
  ] as const)('shows a safe notice for %j, %s, %s without committing', async (action, status, error, notice) => {
    const { mutateConfirmation } = await import('./shopify-confirmation-settings');
    const fetcher = vi.fn().mockResolvedValueOnce(json({ error }, status));
    vi.stubGlobal('fetch', fetcher);
    const commit = vi.fn();
    expect(await mutateConfirmation(action, commit)).toEqual({ notice });
    expect(commit).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reconciles an uncertain write with a GET, never a second write', async () => {
    const { mutateConfirmation } = await import('./shopify-confirmation-settings');
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('untrusted')).mockResolvedValueOnce(json(next));
    vi.stubGlobal('fetch', fetcher);
    const commit = vi.fn();
    expect(await mutateConfirmation(toggle, commit)).toEqual({ notice: 'saveUncertain', refresh: { state: next } });
    expect(commit).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, endpoint, expect.not.objectContaining({ method: 'PUT' }));
  });
});
