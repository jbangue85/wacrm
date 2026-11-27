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

export function ShopifySettings() {
  const t = useTranslations('Settings.shopify');
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [gateway, setGateway] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Notice | 'saved' | null>(null);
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
      ) : result.kind !== 'bound' ? (
        <Alert>
          <AlertDescription>{t(result.kind)}</AlertDescription>
          <Button type="button" variant="outline" size="sm" onClick={() => {
            setResult(null);
            setAttempt((previous) => previous + 1);
          }}>
            {t('reload')}
          </Button>
        </Alert>
      ) : (
        <Card>
          <CardContent>
            <form onSubmit={save} className="space-y-4">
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
              {feedback === 'saved' ? <p role="status" className="text-sm">{t('saved')}</p> : feedback && (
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
