'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';

const endpoint = '/api/shopify/confirmation';
const reasons = ['setup_required', 'app_secret_required', 'catalog_binding_required', 'whatsapp_not_connected', 'whatsapp_credentials_invalid'] as const;
type Reason = typeof reasons[number];
type State = {
  shop_domain: string | null;
  enabled: boolean;
  generation: string | null;
  ready: boolean;
  reasons: readonly Reason[];
};
type SavedSwitch = { shop_domain: string; enabled: boolean; generation: string };
type Load = { state: State } | { notice: 'loadFailed' | 'forbidden' | 'ambiguousBinding' | 'rateLimited' };
type Notice = Reason | 'saved' | 'catalogSaved' | 'changed' | 'ambiguousBinding' | 'saveUncertain' | 'templateNotApproved' |
  'metaUnavailable' | 'catalogScopeRequired' | 'catalogRejected' | 'shopifyUnavailable' | 'invalidSettings' | 'rateLimited' | 'forbidden';
type Toggle = { kind: 'toggle'; shop: string; generation: string | null; enabled: boolean };
type Action = Toggle | { kind: 'catalog'; shop: string; clientId: string };

function isReason(value: unknown): value is Reason {
  return reasons.some(reason => reason === value);
}

export async function loadConfirmation(signal?: AbortSignal): Promise<Load> {
  try {
    const response = await fetch(endpoint, { cache: 'no-store', mode: 'same-origin', redirect: 'error', signal });
    if (response.status === 401 || response.status === 403) return { notice: 'forbidden' };
    if (response.status === 429) return { notice: 'rateLimited' };
    const data = await response.json();
    if (response.status === 409 && data?.error === 'ambiguous_binding') return { notice: 'ambiguousBinding' };
    if (response.ok && data && (data.shop_domain === null || typeof data.shop_domain === 'string') &&
      typeof data.enabled === 'boolean' && (data.generation === null || typeof data.generation === 'string') &&
      typeof data.ready === 'boolean' && Array.isArray(data.reasons) && data.reasons.every(isReason)) {
      const { shop_domain, enabled, generation, ready, reasons } = data;
      return { state: { shop_domain, enabled, generation, ready, reasons } };
    }
  } catch {
    // Only translated notices, never upstream payloads or exceptions.
  }
  return { notice: 'loadFailed' };
}

export async function mutateConfirmation(action: Action, onSaved: (state: SavedSwitch) => void): Promise<{ notice: Notice; refresh?: Load }> {
  const toggle = action.kind === 'toggle';
  const refresh = async (notice: Notice) => ({ notice, refresh: await loadConfirmation() });
  try {
    const response = await fetch(toggle ? endpoint : `${endpoint}/catalog`, {
      cache: 'no-store', mode: 'same-origin', redirect: 'error', method: toggle ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toggle
        ? { expected_shop: action.shop, expected_generation: action.generation, enabled: action.enabled }
        : { expected_shop: action.shop, client_id: action.clientId }),
    });
    if (response.status === 401 || response.status === 403) return { notice: 'forbidden' };
    if (response.status === 429) return { notice: 'rateLimited' };
    const data = await response.json();
    if (response.ok && data?.shop_domain === action.shop) {
      if (toggle && data.enabled === action.enabled && typeof data.generation === 'string') {
        onSaved({ shop_domain: action.shop, enabled: action.enabled, generation: data.generation });
        return refresh('saved');
      }
      if (!toggle && data.configured === true) return refresh('catalogSaved');
    }
    if (response.status === 409) {
      if (data?.error === 'ambiguous_binding') return refresh('ambiguousBinding');
      // Refresh before offering another write; in particular, never reuse a stale enable confirmation.
      return refresh(isReason(data?.error) ? data.error : 'changed');
    }
    if (response.status === 400 || response.status === 413 || response.status === 415) return { notice: 'invalidSettings' };
    if (toggle && response.status === 422 && data?.error === 'template_not_approved') return { notice: 'templateNotApproved' };
    if (toggle && response.status === 503 && data?.error === 'meta_unavailable') return { notice: 'metaUnavailable' };
    if (!toggle && response.status === 422 && data?.error === 'shopify_catalog_scopes_required') return { notice: 'catalogScopeRequired' };
    if (!toggle && response.status === 422 && data?.error === 'shopify_verification_failed') return { notice: 'catalogRejected' };
    if (!toggle && response.status === 503 && data?.error === 'shopify_unavailable') return { notice: 'shopifyUnavailable' };
  } catch {
    // The server may have committed before a reply was lost. Read back, never replay the write.
  }
  return refresh('saveUncertain');
}

const setupLinks: Partial<Record<Reason, { href: string; label: 'shopifySettings' | 'whatsappSettings' }>> = {
  setup_required: { href: '/settings?tab=shopify', label: 'shopifySettings' },
  app_secret_required: { href: '/settings?tab=shopify', label: 'shopifySettings' },
  whatsapp_not_connected: { href: '/settings?tab=whatsapp', label: 'whatsappSettings' },
  whatsapp_credentials_invalid: { href: '/settings?tab=whatsapp', label: 'whatsappSettings' },
};

export function LogisticsOverview({ state, onOpenConfirmations }: {
  state: State;
  onOpenConfirmations: () => void;
}) {
  const t = useTranslations('LogisticsAssistant');
  const confirmation = useTranslations('Automations.shopifyConfirmation');

  return (
    <div className="space-y-4 text-sm">
      <section className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold">{confirmation('title')} · {confirmation(state.enabled ? 'on' : 'off')}</h2>
          {state.reasons[0] && <p className="text-muted-foreground">{confirmation(state.reasons[0])}</p>}
        </div>
        <Button type="button" variant="outline" className="min-h-11 w-full whitespace-normal sm:w-auto" onClick={onOpenConfirmations}>{t('openConfirmations')}</Button>
      </section>
      <dl className="grid gap-4 sm:grid-cols-2">
        <div className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4 sm:p-6">
          <dt className="font-medium">Shopify</dt>
          <dd className="break-all text-muted-foreground">{state.shop_domain ?? confirmation('setup_required')}</dd>
          <dd><Link className="underline" href="/settings?tab=shopify">{confirmation('shopifySettings')}</Link></dd>
        </div>
        <div className="min-w-0 space-y-2 rounded-xl border border-border bg-card p-4 sm:p-6">
          <dt className="font-medium">WhatsApp</dt>
          {state.reasons.filter(reason => setupLinks[reason]?.label === 'whatsappSettings').map(reason => (
            <dd key={reason} className="text-muted-foreground">{confirmation(reason)}</dd>
          ))}
          <dd><Link className="underline" href="/settings?tab=whatsapp">{confirmation('whatsappSettings')}</Link></dd>
        </div>
      </dl>

    </div>
  );
}

export function ConfirmationPanel({ state, busy, onToggle, onCatalog }: {
  state: State;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onCatalog: (clientId: string) => void;
}) {
  const t = useTranslations('Automations.shopifyConfirmation');
  const clientId = useRef<HTMLInputElement>(null);
  const showCatalog = state.shop_domain && state.reasons.includes('catalog_binding_required') && !state.reasons.includes('app_secret_required');

  function authorize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && clientId.current?.value) {
      onCatalog(clientId.current.value);
      clientId.current.value = '';
    }
  }

  return (
    <div className="grid gap-4 text-sm lg:grid-cols-2">
      <section aria-labelledby="confirmation-template-heading" className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6">
        <h2 id="confirmation-template-heading" className="text-base font-semibold">{t('templateHeading')}</h2>
        <p className="text-muted-foreground">{t('templateHint')}</p>
        <Link className="inline-flex min-h-11 items-center underline" href="/settings?tab=templates">{t('templateSettings')}</Link>
      </section>
      <section aria-labelledby="confirmation-catalog-heading" className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6">
        <h2 id="confirmation-catalog-heading" className="text-base font-semibold">{t('catalogHeading')}</h2>
        {state.shop_domain && <p className="break-all text-muted-foreground">{state.shop_domain}</p>}
        {!showCatalog && (
          !state.shop_domain || state.reasons.includes('setup_required') || state.reasons.includes('app_secret_required') ? (
            <div className="space-y-2">
              <p className="text-muted-foreground">{t('catalogSetup')}</p>
              <Link className="inline-flex min-h-11 items-center underline" href="/settings?tab=shopify">{t('shopifySettings')}</Link>
            </div>
          ) : <p className="text-muted-foreground">{t('catalogReady')}</p>
        )}
        {showCatalog && (
          <form onSubmit={authorize} className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="shopify-confirmation-client-id">{t('clientId')}</Label>
              <Input id="shopify-confirmation-client-id" className="h-11" ref={clientId} required minLength={16} maxLength={128}
                disabled={busy} autoCapitalize="none" autoComplete="off" spellCheck={false} aria-describedby="shopify-catalog-hint" />
              <p id="shopify-catalog-hint" className="text-muted-foreground">{t('catalogHint')}</p>
            </div>
            <Button type="submit" className="min-h-11 w-full whitespace-normal sm:w-auto" disabled={busy}>{t('authorizeCatalog')}</Button>
          </form>
        )}
      </section>
      <section aria-labelledby="confirmation-activation-heading" className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6 lg:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="confirmation-activation-heading" className="text-base font-semibold">{t('activationHeading')}</h2>
          <div className="flex min-h-11 items-center gap-3">
            <Switch checked={state.enabled} onCheckedChange={onToggle} aria-label={t('switchLabel')}
              disabled={busy || !state.shop_domain || (!state.enabled && !state.ready)} />
            <span>{t(state.enabled ? 'on' : 'off')}</span>
          </div>
        </div>
        <p className="text-muted-foreground">{t('deliveryUnverified')}</p>
        <p className="text-muted-foreground">{t('dispatchWarning')}</p>
        <p className="font-medium">{t(state.ready ? 'localReady' : 'localNotReady')}</p>
        {state.reasons.length > 0 && (
          <ul className="list-disc space-y-1 pl-5">
            {state.reasons.map(reason => {
              const link = setupLinks[reason];
              return <li key={reason}>{t(reason)}{link && <> <Link className="underline" href={link.href}>{t(link.label)}</Link></>}</li>;
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

export function EnableConfirmationCopy({ shop }: { shop: string }) {
  const t = useTranslations('Automations.shopifyConfirmation');
  return <>{t('confirmDescription', { shop })}</>;
}

export function ShopifyConfirmationSettings() {
  const { accountId, accountStatus, accountRole, profileLoading } = useAuth();
  if (profileLoading || accountStatus !== 'ready' || !accountId || !accountRole || !canEditSettings(accountRole)) return null;
  return <WorkspaceConfirmation key={accountId} />;
}

function WorkspaceConfirmation() {
  const t = useTranslations('Automations.shopifyConfirmation');
  const logistics = useTranslations('LogisticsAssistant');
  const [tab, setTab] = useState<'general' | 'confirmations'>('general');
  const [result, setResult] = useState<Load | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [pendingEnable, setPendingEnable] = useState<Toggle | null>(null);
  const state = result && 'state' in result ? result.state : null;
  const loadNotice = result && 'notice' in result ? result.notice : null;

  useEffect(() => {
    const controller = new AbortController();
    void loadConfirmation(controller.signal).then(loaded => {
      if (!controller.signal.aborted) setResult(loaded);
    });
    return () => controller.abort();
  }, [attempt]);

  async function save(action: Action) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setPendingEnable(null);
    setNotice(null);
    const response = await mutateConfirmation(action, saved => {
      if (state) setResult({ state: { ...state, ...saved } });
    });
    if (response.refresh) setResult(response.refresh);
    else if (response.notice === 'forbidden') setResult({ notice: 'forbidden' });
    if (response.notice !== 'forbidden') setNotice(response.notice);
    writing.current = false;
    setBusy(false);
  }

  function toggle(enabled: boolean) {
    if (!state?.shop_domain || busy || enabled === state.enabled || (enabled && !state.ready)) return;
    const action: Toggle = { kind: 'toggle', shop: state.shop_domain, generation: state.generation, enabled };
    if (enabled) setPendingEnable(action);
    else void save(action);
  }

  function reload() {
    setPendingEnable(null);
    setResult(null);
    setNotice(null);
    setAttempt(previous => previous + 1);
  }

  return (
    <section className="min-w-0 space-y-4" aria-label={t('title')} aria-busy={!result || busy}>
      <Tabs value={tab} onValueChange={value => {
        if (value === 'general' || value === 'confirmations') setTab(value);
      }}>
        <TabsList aria-label={logistics('title')} className="grid w-full grid-cols-2 group-data-horizontal/tabs:h-auto sm:w-fit">
          <TabsTrigger value="general" className="min-h-10 whitespace-normal">{logistics('general')}</TabsTrigger>
          <TabsTrigger value="confirmations" className="min-h-10 whitespace-normal">{logistics('confirmations')}</TabsTrigger>
        </TabsList>
        <TabsContent value="general" className="mt-4">
          {state && <LogisticsOverview state={state} onOpenConfirmations={() => setTab('confirmations')} />}
        </TabsContent>
        <TabsContent value="confirmations" className="mt-4">
          {state && <ConfirmationPanel key={state.shop_domain} state={state} busy={busy} onToggle={toggle}
            onCatalog={clientId => { if (state.shop_domain) void save({ kind: 'catalog', shop: state.shop_domain, clientId }); }} />}
        </TabsContent>
      </Tabs>
      {!result && <p role="status" className="text-sm text-muted-foreground">{t('loading')}</p>}
      {busy && <p role="status" className="text-sm text-muted-foreground">{t('checking')}</p>}
      {loadNotice && <Alert variant="destructive"><AlertDescription>{t(loadNotice)}</AlertDescription></Alert>}
      {notice && notice !== loadNotice && (notice === 'saved' || notice === 'catalogSaved'
        ? <p role="status" className="text-sm">{t(notice)}</p>
        : <Alert variant="destructive"><AlertDescription>{t(notice)}</AlertDescription></Alert>)}
      {result && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={reload}>{t('reload')}</Button>}
      <Dialog open={!!pendingEnable} onOpenChange={open => { if (!open) setPendingEnable(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('confirmTitle')}</DialogTitle>
            {pendingEnable && <DialogDescription><EnableConfirmationCopy shop={pendingEnable.shop} /></DialogDescription>}
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingEnable(null)}>{t('cancel')}</Button>
            <Button onClick={() => { if (pendingEnable) void save(pendingEnable); }}>{t('confirmEnable')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
