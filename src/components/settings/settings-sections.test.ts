import { createElement, type ComponentType, type PropsWithChildren } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import messages from '../../../messages/en.json';
import { SettingsRail } from './settings-rail';
import { resolveSection } from './settings-sections';

// This file stays `.ts` (it is the module under test's sibling), so the
// provider is built with createElement instead of JSX. The cast just makes
// `children` optional for the props object.
const Provider = NextIntlClientProvider as unknown as ComponentType<
  PropsWithChildren<{ locale: string; messages: typeof messages; timeZone: string }>
>;

function renderRail(canEditSettings: boolean) {
  return renderToStaticMarkup(
    createElement(
      Provider,
      { locale: 'en', messages, timeZone: 'UTC' },
      createElement(SettingsRail, { active: 'ai', onSelect: () => {}, canEditSettings }),
    ),
  );
}

// Sections that existed before the AI panel moved out of the assistant, plus
// the legacy `?tab=` aliases they resolve from.
const existingSections = {
  overview: 'Overview',
  profile: 'Your profile',
  security: 'Login &amp; security',
  appearance: 'Appearance',
  whatsapp: 'WhatsApp',
  templates: 'Templates',
  'quick-replies': 'Quick replies',
  inbox: 'Inbox',
  fields: 'Fields &amp; tags',
  deals: 'Deals &amp; currency',
  members: 'Team members',
  api: 'API keys',
};

describe('AI settings section', () => {
  it.each([false, true])(
    'deep-links and lists the account AI configuration at ?tab=ai (admin access %s)',
    (admin) => {
      expect(resolveSection('ai', admin)).toBe('ai');
      expect(renderRail(admin)).toContain('>AI</span>');
    },
  );

  it.each([false, true])(
    'preserves every pre-existing section and alias (admin access %s)',
    (admin) => {
      const html = renderRail(admin);
      for (const [section, label] of Object.entries(existingSections)) {
        expect(resolveSection(section, admin)).toBe(section);
        expect(html).toContain(`>${label}</span>`);
      }
      for (const alias of ['tags', 'custom-fields']) {
        expect(resolveSection(alias, admin)).toBe('fields');
      }
      for (const unknown of [null, '', 'unknown']) {
        expect(resolveSection(unknown, admin)).toBe('overview');
      }
    },
  );
});
