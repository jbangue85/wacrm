import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import es from '../../../messages/es.json';
import ko from '../../../messages/ko.json';
import pt from '../../../messages/pt.json';
import { canEditSettings, type AccountRole } from '@/lib/auth/roles';
import type { Button } from '@/components/ui/button';
import * as manager from './template-manager';

const { captureButton, useAuth, successToast, errorToast } = vi.hoisted(() => ({
  captureButton: vi.fn<(props: ComponentProps<typeof Button>) => void>(),
  useAuth: vi.fn(),
  successToast: vi.fn(),
  errorToast: vi.fn(),
}));

vi.mock('@/hooks/use-auth', () => ({ useAuth }));
vi.mock('sonner', () => ({ toast: { success: successToast, error: errorToast } }));
vi.mock('@/components/ui/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/button')>();
  return {
    ...actual,
    // Render the real button and capture its public click callback in the Node runner.
    Button: (props: ComponentProps<typeof Button>) => {
      captureButton(props);
      return <actual.Button {...props} />;
    },
  };
});

const catalogs = { en, es, ko, pt };
const install = '/api/whatsapp/templates/install';
const fetchInstall = vi.fn<typeof fetch>();
const refreshCatalog = vi.fn<(id: string) => Promise<void>>();

function setAccount(role: AccountRole | null, ready = true) {
  useAuth.mockReturnValue({
    user: { id: 'tester' }, accountId: 'workspace-1',
    accountStatus: ready ? 'ready' : 'loading',
    canEditSettings: role !== null && canEditSettings(role),
  });
}

function renderAction(locale: keyof typeof catalogs = 'en') {
  expect(manager).toHaveProperty('InstallTemplatesAction');
  const { InstallTemplatesAction } = manager;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale={locale} messages={catalogs[locale]} timeZone="UTC">
      <InstallTemplatesAction onInstalled={refreshCatalog} />
    </NextIntlClientProvider>,
  );
}

function click() {
  const handler = captureButton.mock.lastCall?.[0].onClick;
  expect(handler).toBeTypeOf('function');
  // This action does not depend on the mouse event.
  return (handler as () => void)();
}

function successfulInstall(outcome: 'submitted' | 'existing', status?: string) {
  return Response.json({
    success: true, outcome,
    template: { id: 'local-id', meta_template_id: 'meta-id', name: 'mokka_confirmacion_con_imagen_v2', language: 'es', status },
  }, { status: outcome === 'submitted' ? 201 : 200 });
}

beforeEach(() => {
  setAccount('admin');
  fetchInstall.mockReset();
  refreshCatalog.mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetchInstall);
});

afterEach(() => vi.unstubAllGlobals());

describe('Install templates in settings', () => {
  it.each(['admin', 'owner'] as const)('shows the Spanish action for %s without installing on render', (role) => {
    setAccount(role);
    const html = renderAction('es');
    expect(html).toContain('Instalar plantillas');
    expect(html).toContain('mokka_confirmacion_con_imagen_v2');
    expect(fetchInstall).not.toHaveBeenCalled();
  });

  it.each([['viewer', true], ['agent', true], [null, false], ['admin', false]] as const)(
    'hides the action for %s when ready=%s', (role, ready) => {
      setAccount(role, ready);
      expect(renderAction()).toBe('');
      expect(captureButton).not.toHaveBeenCalled();
      expect(fetchInstall).not.toHaveBeenCalled();
    },
  );

  it('makes one bodyless POST while a submission is in flight and reports pending review', async () => {
    const response = Promise.withResolvers<Response>();
    fetchInstall.mockReturnValueOnce(response.promise);
    renderAction();
    const pending = click();
    await click();
    expect(fetchInstall).toHaveBeenCalledExactlyOnceWith(install, {
      method: 'POST', mode: 'same-origin', redirect: 'error',
    });
    expect(successToast).not.toHaveBeenCalled();
    expect(refreshCatalog).not.toHaveBeenCalled();
    response.resolve(successfulInstall('submitted', 'PENDING'));
    await pending;
    expect(successToast).toHaveBeenCalledExactlyOnceWith('Template submitted to Meta. Approval is pending.');
    expect(errorToast).not.toHaveBeenCalled();
    expect(refreshCatalog).toHaveBeenCalledExactlyOnceWith('workspace-1');
    expect(fetchInstall).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['existing', 'PENDING', 'Template already exists in Meta and is pending approval. Use Sync from Meta to refresh the list.'],
    ['existing', 'APPROVED', 'Template already exists in Meta and is approved. Use Sync from Meta to refresh the list.'],
    ['submitted', 'APPROVED', 'Template submitted and approved by Meta.'],
  ] as const)('reports %s / %s based on the API result', async (outcome, status, message) => {
    fetchInstall.mockResolvedValueOnce(successfulInstall(outcome, status));
    renderAction();
    await click();
    expect(successToast).toHaveBeenCalledExactlyOnceWith(message);
    expect(errorToast).not.toHaveBeenCalled();
    expect(refreshCatalog).toHaveBeenCalledExactlyOnceWith('workspace-1');
    expect(fetchInstall).toHaveBeenCalledTimes(1);
  });

  it.each([
    () => Response.json({ error: 'Unlocalized server details', code: 'local_save_failed' }, { status: 500 }),
    () => Response.json({ error: 'Unlocalized server details', code: 'submission_unconfirmed' }, { status: 502 }),
    () => new Response('unexpected response', { status: 502 }),
    () => successfulInstall('submitted'),
    () => successfulInstall('submitted', 'REJECTED'),
    () => { throw new Error('lost response'); },
  ])('never assumes approval or retries an unconfirmed result (%#)', async (reply) => {
    fetchInstall.mockImplementationOnce(async () => reply());
    renderAction();
    await click();
    expect(errorToast).toHaveBeenCalledExactlyOnceWith(
      'Could not confirm the template installation. Use Sync from Meta and verify before trying again.',
    );
    expect(successToast).not.toHaveBeenCalled();
    expect(refreshCatalog).not.toHaveBeenCalled();
    expect(fetchInstall).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['es', 'Instalar plantillas', 'La plantilla ya existe en Meta y está aprobada.', 'Conecta WhatsApp antes de instalar la plantilla.'],
    ['ko', '템플릿 설치', '템플릿이 이미 Meta에 있으며 승인되었습니다.', '템플릿을 설치하기 전에 WhatsApp을 연결하세요.'],
    ['pt', 'Instalar modelos', 'O modelo já existe na Meta e está aprovado.', 'Conecte o WhatsApp antes de instalar o modelo.'],
  ] as const)('localizes install feedback in %s', async (locale, label, approved, error) => {
    fetchInstall.mockResolvedValueOnce(successfulInstall('existing', 'APPROVED'));
    const html = renderAction(locale);
    expect(html).toContain(label);
    expect(html).toContain('mokka_confirmacion_con_imagen_v2');
    await click();
    expect(successToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(approved));
    fetchInstall.mockResolvedValueOnce(Response.json({ code: 'whatsapp_not_connected' }, { status: 400 }));
    await click();
    expect(errorToast).toHaveBeenCalledExactlyOnceWith(error);
    expect(refreshCatalog).toHaveBeenCalledTimes(1);
    expect(fetchInstall).toHaveBeenCalledTimes(2);
  });
});
