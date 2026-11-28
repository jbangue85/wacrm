'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SettingsPanelHead } from './settings-panel-head';

type Binding = {
  kind: 'bound';
  configured: boolean;
  shop_domain: string;
  cod_gateway: string | null;
};
type Notice = 'setupRequired' | 'bindingChanged' | 'secretRequired' | 'invalidSettings' | 'loadFailed' | 'saveFailed';
type Result = Binding | { kind: Notice };
type ConnectInput = { shop_domain: string; cod_gateway: string; client_id: string; app_secret: string };
type ConnectNotice = 'connectInvalid' | 'connectForbidden' | 'connectConflict' | 'connectVerificationFailed' |
  'connectScopeRequired' | 'connectRateLimited' | 'connectShopifyUnavailable' | 'connectUncertain';

export async function requestShopifyConfig(options: { signal?: AbortSignal } | { expectedShop: string; gateway: string; secret: string }): Promise<Result> {
  const save = 'gateway' in options;
  const failure = { kind: save ? 'saveFailed' : 'loadFailed' } as const;
  try {
    const response = await fetch('/api/shopify/config', {
      cache: 'no-store',
      ...(save ? {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expected_shop: options.expectedShop,
          cod_gateway: options.gateway,
          ...(options.secret ? { app_secret: options.secret } : {}),
        }),
      } : { signal: options.signal }),
    });
    const data = await response.json();
    if (!response.ok) {
      switch (data?.error) {
        case 'setup_required': return { kind: 'setupRequired' };
        case 'ambiguous_binding':
        case 'binding_changed': return { kind: 'bindingChanged' };
        case 'app_secret_required': return { kind: 'secretRequired' };
        case 'invalid_settings': return { kind: 'invalidSettings' };
        default: return failure;
      }
    }
    if (!save && data?.configured === false && data.reason === 'setup_required') return { kind: 'setupRequired' };
    if (typeof data?.shop_domain === 'string' && (
      (data.configured === true && typeof data.cod_gateway === 'string') ||
      (!save && data.configured === false && data.cod_gateway === null)
    )) {
      // Retain only fields the settings form needs, never a credential from the response.
      return { kind: 'bound', configured: data.configured, shop_domain: data.shop_domain, cod_gateway: data.cod_gateway };
    }
  } catch {
    // Never surface raw response bodies or network errors.
  }
  return failure;
}

export async function requestShopifyConnect(input: ConnectInput): Promise<Binding | { kind: ConnectNotice }> {
  try {
    const response = await fetch('/api/shopify/connect', {
      cache: 'no-store', method: 'POST', mode: 'same-origin', redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const { status } = response;
    if (status === 401 || status === 403) return { kind: 'connectForbidden' };
    if (status === 429) return { kind: 'connectRateLimited' };
    const data = await response.json();
    if (status === 201 && data?.configured === true &&
      data.shop_domain === input.shop_domain && data.cod_gateway === input.cod_gateway) {
      return { kind: 'bound', configured: true, shop_domain: data.shop_domain, cod_gateway: data.cod_gateway };
    }
    if (status === 400 && data?.error === 'invalid_settings') return { kind: 'connectInvalid' };
    if (status === 409 && data?.error === 'binding_conflict') return { kind: 'connectConflict' };
    if (status === 422 && data?.error === 'shopify_verification_failed') return { kind: 'connectVerificationFailed' };
    if (status === 422 && data?.error === 'shopify_read_orders_required') return { kind: 'connectScopeRequired' };
    if (status === 503 && data?.error === 'shopify_unavailable') return { kind: 'connectShopifyUnavailable' };
  } catch {
    // Never display response bodies or exceptions. A lost reply may follow a successful write.
  }
  return { kind: 'connectUncertain' };
}

export function ShopifyConnectForm({ onConnected, onReload }: { onConnected: (binding: Binding) => void; onReload: () => void }) {
  const t = useTranslations('Settings.shopify');
  const [notice, setNotice] = useState<ConnectNotice | null>(null);
  const [connecting, setConnecting] = useState(false);
  const shopInput = useRef<HTMLInputElement>(null);
  const gatewayInput = useRef<HTMLInputElement>(null);
  const clientIdInput = useRef<HTMLInputElement>(null);
  const secretInput = useRef<HTMLInputElement>(null);
  const mustReload = notice === 'connectConflict' || notice === 'connectUncertain';
  const disabled = connecting || mustReload;

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const shop = shopInput.current;
    const gateway = gatewayInput.current;
    const clientId = clientIdInput.current;
    const secret = secretInput.current;
    if (disabled || !shop || !gateway || !clientId || !secret || !secret.value) return;
    setConnecting(true);
    setNotice(null);
    const pending = requestShopifyConnect({
      shop_domain: shop.value,
      cod_gateway: gateway.value,
      client_id: clientId.value,
      app_secret: secret.value,
    });
    secret.value = '';
    const response = await pending;
    if (response.kind === 'bound') onConnected(response);
    else setNotice(response.kind);
    setConnecting(false);
  }

  return (
    <Card>
      <CardContent className="space-y-4">
        <p className="text-sm">{t('setupRequired')}</p>
        <p className="text-sm text-muted-foreground">{t('connectInstructions')}</p>
        <p className="text-sm text-muted-foreground">{t('webhookNotVerified')}</p>
        <form onSubmit={connect} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="shopify-connect-shop">{t('connectShop')}</Label>
            <Input id="shopify-connect-shop" ref={shopInput} autoCapitalize="none" spellCheck={false}
              placeholder="example.myshopify.com" aria-describedby="shopify-connect-shop-hint" maxLength={77} required disabled={disabled} />
            <p id="shopify-connect-shop-hint" className="text-xs text-muted-foreground">{t('connectShopHint')}</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="shopify-connect-gateway">{t('gateway')}</Label>
            <Input id="shopify-connect-gateway" ref={gatewayInput}
              aria-describedby="shopify-connect-gateway-hint" maxLength={128} required disabled={disabled} />
            <p id="shopify-connect-gateway-hint" className="text-xs text-muted-foreground">{t('gatewayHint')}</p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="shopify-connect-client-id">{t('connectClientId')}</Label>
            <Input id="shopify-connect-client-id" ref={clientIdInput} autoCapitalize="none" spellCheck={false}
              autoComplete="off" maxLength={128} required disabled={disabled} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="shopify-connect-secret">{t('secret')}</Label>
            <Input id="shopify-connect-secret" ref={secretInput} type="password" autoComplete="new-password"
              aria-describedby="shopify-connect-secret-hint" maxLength={256} required disabled={disabled} />
            <p id="shopify-connect-secret-hint" className="text-xs text-muted-foreground">{t('connectSecretHint')}</p>
          </div>
          {notice && <Alert variant="destructive"><AlertDescription>{t(notice)}</AlertDescription></Alert>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={disabled}>{t(connecting ? 'connecting' : 'connect')}</Button>
            <Button type="button" variant="outline" onClick={onReload} disabled={connecting}>{t('reload')}</Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

export function ShopifySettings() {
  const t = useTranslations('Settings.shopify');
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [gateway, setGateway] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Notice | 'saved' | 'connected' | null>(null);
  const secretInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void requestShopifyConfig({ signal: controller.signal }).then((response) => {
      if (controller.signal.aborted) return;
      setResult(response);
      if (response.kind === 'bound') setGateway(response.cod_gateway ?? '');
    });
    return () => controller.abort();
  }, [attempt]);

  function reload() {
    setResult(null);
    setFeedback(null);
    setAttempt((previous) => previous + 1);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || result?.kind !== 'bound' || !secretInput.current) return;
    setSaving(true);
    setFeedback(null);
    const response = await requestShopifyConfig({ expectedShop: result.shop_domain, gateway, secret: secretInput.current.value });
    if (response.kind === 'bound') {
      if (secretInput.current) secretInput.current.value = '';
      setResult(response);
      setGateway(response.cod_gateway ?? '');
      setFeedback('saved');
    } else if (response.kind === 'setupRequired' || response.kind === 'bindingChanged') {
      setResult(response);
    } else {
      setFeedback(response.kind);
    }
    setSaving(false);
  }

  return (
    <section>
      <SettingsPanelHead title={t('title')} description={t('description')} />
      {!result ? (
        <p role="status" className="text-sm text-muted-foreground">{t('loading')}</p>
      ) : result.kind === 'setupRequired' ? (
        <ShopifyConnectForm onReload={reload} onConnected={(binding) => {
          setResult(binding);
          setGateway(binding.cod_gateway ?? '');
          setFeedback('connected');
        }} />
      ) : result.kind !== 'bound' ? (
        <Alert>
          <AlertDescription>{t(result.kind)}</AlertDescription>
          <Button type="button" variant="outline" size="sm" onClick={reload}>
            {t('reload')}
          </Button>
        </Alert>
      ) : (
        <Card>
          <CardContent>
            <form onSubmit={save} className="space-y-4">
              <p className="text-sm text-muted-foreground">{t('webhookNotVerified')}</p>
              <div className="space-y-2">
                <Label htmlFor="shopify-shop-domain">{t('shopDomain')}</Label>
                <Input id="shopify-shop-domain" value={result.shop_domain} readOnly />
              </div>
              <div className="space-y-2">
                <Label htmlFor="shopify-cod-gateway">{t('gateway')}</Label>
                <Input id="shopify-cod-gateway" value={gateway} onChange={(e) => setGateway(e.target.value)}
                  aria-describedby="shopify-gateway-hint" maxLength={128} required disabled={saving} />
                <p id="shopify-gateway-hint" className="text-xs text-muted-foreground">{t('gatewayHint')}</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="shopify-app-secret">{t('secret')}</Label>
                <Input id="shopify-app-secret" ref={secretInput} type="password" autoComplete="new-password"
                  aria-describedby="shopify-secret-hint" maxLength={256} required={!result.configured} disabled={saving} />
                <p id="shopify-secret-hint" className="text-xs text-muted-foreground">
                  {t(result.configured ? 'secretKeep' : 'secretRequired')}
                </p>
              </div>
              {feedback === 'saved' || feedback === 'connected' ? (
                <p role="status" className="text-sm">{t(feedback)}</p>
              ) : feedback && (
                <Alert variant="destructive"><AlertDescription>{t(feedback)}</AlertDescription></Alert>
              )}
              <Button type="submit" disabled={saving}>{t(saving ? 'saving' : 'save')}</Button>
            </form>
          </CardContent>
        </Card>
      )}
    </section>
  );
}
