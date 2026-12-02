'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowLeft } from 'lucide-react';
import { AiConfig } from '@/components/settings/ai-config';

export default function CustomerServicePage() {
  const t = useTranslations('AssistantHub');
  const agents = useTranslations('Agents');
  const logistics = useTranslations('LogisticsAssistant');

  return (
    <div className="space-y-4">
      <Link href="/agents" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        <ArrowLeft className="size-4" aria-hidden="true" />
        {logistics('assistants')}
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t('customerService')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{agents('description')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {/* The provider, key, model and token spend are account-wide and
              live in Settings → AI; only this assistant's behaviour is here. */}
          <Link href="/settings?tab=ai" className="text-sm text-primary underline focus-visible:outline-2 focus-visible:outline-ring">{t('aiProviderSettings')}</Link>
          <Link href="/agents#playground" className="text-sm text-primary underline focus-visible:outline-2 focus-visible:outline-ring">{t('openPlayground')}</Link>
        </div>
      </div>
      <AiConfig />
    </div>
  );
}
