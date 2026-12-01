import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { ArrowLeft } from 'lucide-react';
import { ShopifyConfirmationSettings } from '@/components/automations/shopify-confirmation-settings';

export default async function LogisticsAssistantPage() {
  const t = await getTranslations('LogisticsAssistant');

  return (
    <div className="max-w-3xl space-y-4">
      <Link href="/agents" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        <ArrowLeft className="size-4" aria-hidden="true" />
        {t('assistants')}
      </Link>
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t('title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t('description')}</p>
      </div>
      <ShopifyConfirmationSettings />
    </div>
  );
}
