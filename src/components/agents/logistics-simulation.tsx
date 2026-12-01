import { useTranslations } from 'next-intl';
import { ImageIcon } from 'lucide-react';
import { orderConfirmationPayload } from '@/lib/whatsapp/order-confirmation-preset';

export function LogisticsSimulation() {
  const t = useTranslations('AssistantHub');
  const preset = orderConfirmationPayload();
  const body = preset.body_text.replace(/\{\{([1-4])\}\}/g, (placeholder, index: string) =>
    preset.sample_values?.body?.[Number(index) - 1] ?? placeholder,
  );

  return (
    <section aria-labelledby="logistics-simulation-title" className="space-y-3 rounded-xl border border-border bg-card p-4">
      <h3 id="logistics-simulation-title" className="font-semibold">{t('simulation')}</h3>
      <p className="text-sm text-muted-foreground">{t('simulationNotice')}</p>
      <div className="max-w-lg space-y-3 rounded-lg border border-border bg-background p-3">
        <div className="flex items-center gap-2 rounded-md bg-muted p-3 text-sm text-muted-foreground">
          <ImageIcon className="size-4" aria-hidden="true" />
          {t('sampleImage')}
        </div>
        <p lang={preset.language} className="whitespace-pre-wrap break-words text-sm">{body}</p>
        <ul lang={preset.language} aria-label={t('previewReplies')} className="flex flex-wrap gap-2 text-sm">
          {preset.buttons?.map(button => (
            <li key={button.text} className="rounded-md border border-border px-2 py-1 text-muted-foreground">{button.text}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}
