import { describe, expect, it } from 'vitest';
import { aiBehaviourBody, aiProviderBody } from './ai-config';

// The provider/key surface lives in Settings → AI; the behaviour surface
// stays in the customer-service assistant. Each panel sends an explicit
// `fields` scope so the API only writes the columns that panel renders.
const PROVIDER_SCOPE = [
  'provider',
  'model',
  'base_url',
  'api_key',
  'embeddings_api_key',
];
const BEHAVIOUR_SCOPE = [
  'system_prompt',
  'is_active',
  'auto_reply_enabled',
  'auto_reply_max_per_conversation',
  'handoff_agent_id',
];

const providerState = {
  provider: 'openai' as const,
  model: 'gpt-4o',
  baseUrl: '',
  apiKey: '',
  keyEdited: false,
  embeddingsKey: '',
  embeddingsKeyEdited: false,
};

const behaviourState = {
  provider: 'openai' as const,
  model: 'gpt-4o',
  systemPrompt: 'We are Acme',
  isActive: true,
  autoReplyEnabled: true,
  maxPerConversation: 5,
  handoffAgentId: '',
};

describe('AI settings panel scope', () => {
  it('claims exactly the provider, model, endpoint and key columns', () => {
    const body = aiProviderBody(providerState);
    expect(body.fields).toEqual(PROVIDER_SCOPE);
    expect(JSON.stringify(body)).not.toMatch(/system_prompt|is_active|auto_reply_enabled|handoff_agent_id/);
  });

  it('claims exactly the behaviour columns and never a secret', () => {
    const body = aiBehaviourBody(behaviourState);
    expect(body.fields).toEqual(BEHAVIOUR_SCOPE);
    expect(JSON.stringify(body)).not.toMatch(/api_key|embeddings_api_key|base_url/);
  });

  it('hands the API one non-overlapping scope set that covers the whole row', () => {
    const provider = aiProviderBody(providerState).fields;
    const behaviour = aiBehaviourBody(behaviourState).fields;
    expect(provider.filter((field) => behaviour.includes(field))).toEqual([]);
    expect([...provider, ...behaviour].sort()).toEqual([...PROVIDER_SCOPE, ...BEHAVIOUR_SCOPE].sort());
  });
});

describe('AI provider panel payload', () => {
  it('leaves both keys untouched when the admin did not retype them', () => {
    const body = aiProviderBody({ ...providerState, apiKey: 'sk-stale', embeddingsKey: 'sk-stale' });
    expect(body).not.toHaveProperty('api_key');
    expect(body).not.toHaveProperty('embeddings_api_key');
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('api_key');
  });

  it('sends a retyped key and clears the embeddings key when emptied', () => {
    const body = aiProviderBody({
      ...providerState,
      apiKey: ' sk-new ',
      keyEdited: true,
      embeddingsKey: '   ',
      embeddingsKeyEdited: true,
    });
    expect(body.api_key).toBe('sk-new');
    expect(body.embeddings_api_key).toBeNull();
  });

  it('sends the base URL only for an OpenAI-compatible provider', () => {
    expect(
      aiProviderBody({ ...providerState, provider: 'anthropic', baseUrl: 'https://x/v1' }).base_url,
    ).toBeNull();
    expect(
      aiProviderBody({
        ...providerState,
        provider: 'openai_compatible',
        model: 'llama',
        baseUrl: ' https://8.8.8.8/v1 ',
      }).base_url,
    ).toBe('https://8.8.8.8/v1');
  });
});

describe('AI behaviour panel payload', () => {
  it('routes the queue choice to an unassigned handoff', () => {
    expect(aiBehaviourBody({ ...behaviourState, handoffAgentId: '' }).handoff_agent_id).toBeNull();
    expect(aiBehaviourBody({ ...behaviourState, handoffAgentId: 'user-9' }).handoff_agent_id).toBe('user-9');
  });

  it('sends a null prompt when the field is cleared and keeps the toggles', () => {
    const body = aiBehaviourBody({ ...behaviourState, systemPrompt: '   ', isActive: false, autoReplyEnabled: false });
    expect(body.system_prompt).toBeNull();
    expect(body.is_active).toBe(false);
    expect(body.auto_reply_enabled).toBe(false);
    expect(body.auto_reply_max_per_conversation).toBe(5);
  });

  it('still carries the stored provider and model the API validates', () => {
    const body = aiBehaviourBody({ ...behaviourState, provider: 'anthropic', model: 'claude-3-5-sonnet' });
    expect(body.provider).toBe('anthropic');
    expect(body.model).toBe('claude-3-5-sonnet');
    expect(body.fields).not.toContain('provider');
    expect(body.fields).not.toContain('model');
  });
});
