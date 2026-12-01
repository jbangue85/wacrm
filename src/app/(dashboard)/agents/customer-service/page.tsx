'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowLeft } from 'lucide-react';
import { AiUsageCard } from '@/components/agents/ai-usage';
import { AiConfig } from '@/components/settings/ai-config';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';

export default function CustomerServicePage() {
  const t = useTranslations('AssistantHub');
  const agents = useTranslations('Agents');
  const logistics = useTranslations('LogisticsAssistant');
  const { accountRole } = useAuth();
  const canViewUsage = !!accountRole && canEditSettings(accountRole);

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
        <Link href="/agents#playground" className="text-sm text-primary underline focus-visible:outline-2 focus-visible:outline-ring">{t('openPlayground')}</Link>
      </div>
      <Tabs defaultValue="setup" key={String(canViewUsage)}>
        <TabsList aria-label={t('customerService')}>
          <TabsTrigger value="setup">{agents('tabSetup')}</TabsTrigger>
          {canViewUsage && <TabsTrigger value="usage">{t('aiUsage')}</TabsTrigger>}
        </TabsList>
        <TabsContent value="setup" className="mt-3"><AiConfig /></TabsContent>
        {canViewUsage && <TabsContent value="usage" className="mt-3"><AiUsageCard /></TabsContent>}
      </Tabs>
    </div>
  );
}
