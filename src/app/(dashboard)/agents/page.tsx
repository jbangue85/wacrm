'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowRight, Headphones, Truck } from 'lucide-react';
import { AiPlayground } from '@/components/agents/ai-playground';
import { LogisticsSimulation } from '@/components/agents/logistics-simulation';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';

type Assistant = 'customer-service' | 'logistics';

export default function AgentsPage() {
  const t = useTranslations('AssistantHub');
  const logistics = useTranslations('LogisticsAssistant');
  const { accountRole, accountStatus, accountId, profileLoading } = useAuth();
  const showLogistics = !!accountRole && canEditSettings(accountRole) && accountStatus === 'ready' && !!accountId && !profileLoading;
  const [selected, setSelected] = useState<Assistant>('customer-service');
  const assistant = showLogistics ? selected : 'customer-service';
  const cards = [
    { href: '/agents/customer-service', icon: Headphones, title: t('customerService'), description: t('customerDescription') },
    ...(showLogistics ? [{ href: '/agents/logistics', icon: Truck, title: logistics('title'), description: logistics('description') }] : []),
  ];

  return (
    <div className="max-w-5xl space-y-6">
      <h1 className="text-2xl font-bold tracking-tight">{logistics('assistants')}</h1>
      <div className="grid gap-3 sm:grid-cols-2">
        {cards.map(({ href, icon: Icon, title, description }) => (
          <Link key={href} href={href} className="flex items-center gap-3 rounded-xl border border-border bg-card p-4 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <Icon className="size-5 shrink-0 text-primary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h2 className="font-semibold">{title}</h2>
              <p className="text-sm text-muted-foreground">{description}</p>
            </div>
            <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Link>
        ))}
      </div>

      <section id="playground" aria-labelledby="assistant-playground-title" className="space-y-3 scroll-mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="assistant-playground-title" className="text-lg font-semibold">{t('playground')}</h2>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            {t('selectAssistant')}
            <select value={assistant} onChange={event => setSelected(event.target.value === 'logistics' ? 'logistics' : 'customer-service')}
              className="min-h-10 max-w-full rounded-md border border-input bg-background px-3 focus-visible:outline-2 focus-visible:outline-ring">
              <option value="customer-service">{t('customerService')}</option>
              {showLogistics && <option value="logistics">{logistics('title')}</option>}
            </select>
          </label>
        </div>
        <div key={accountId ?? 'no-workspace'} hidden={assistant !== 'customer-service'}>
          <AiPlayground setupHref="/agents/customer-service" />
        </div>
        {assistant === 'logistics' && <LogisticsSimulation />}
      </section>
    </div>
  );
}
