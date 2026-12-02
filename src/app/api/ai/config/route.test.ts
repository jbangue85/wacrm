import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  stored: null as Record<string, unknown> | null,
  validateCalls: [] as { provider: string; apiKey: string; baseUrl: string | null }[],
  embedCalls: [] as string[],
  updates: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  getCurrentAccount: async () => {
    throw new Error('not used')
  },
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'admin',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: h.stored, error: null }),
          }),
        }),
        update: (patch: Record<string, unknown>) => ({
          eq: async () => {
            h.updates.push(patch)
            return { error: null }
          },
        }),
        insert: async (row: Record<string, unknown>) => {
          h.inserts.push(row)
          return { error: null }
        },
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => `plain:${value}`,
  encrypt: (value: string) => `enc:${value}`,
}))

vi.mock('@/lib/ai/validate', () => ({
  validateAiCredentials: async (cfg: { provider: string; apiKey: string; baseUrl: string | null }) => {
    h.validateCalls.push({ provider: cfg.provider, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl })
  },
}))

vi.mock('@/lib/ai/embeddings', () => ({
  embedTexts: async (key: string) => {
    h.embedCalls.push(key)
    return []
  },
}))

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: Record<string, unknown>) {
  return POST(
    new Request('http://t/api/ai/config', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

beforeEach(() => {
  __resetRateLimitForTests()
  h.validateCalls = []
  h.embedCalls = []
  h.updates = []
  h.inserts = []
  h.stored = {
    id: 'cfg-1',
    provider: 'openai_compatible',
    model: 'm',
    base_url: 'https://8.8.8.8/v1',
    api_key: 'enc-key',
  }
})

describe('POST /api/ai/config stored key reuse', () => {
  it('keeps the stored key when only non-credential fields change', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://8.8.8.8/v1',
      system_prompt: 'Be brief',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0]).not.toHaveProperty('api_key')
  })

  it('reuses the stored key when the model changes on the same endpoint', async () => {
    const res = await post({ provider: 'openai_compatible', model: 'm2', base_url: 'https://8.8.8.8/v1/' })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toEqual([
      { provider: 'openai_compatible', apiKey: 'plain:enc-key', baseUrl: 'https://8.8.8.8/v1/' },
    ])
  })

  it('refuses to move the stored key to a new base URL', async () => {
    const res = await post({ provider: 'openai_compatible', model: 'm', base_url: 'https://1.1.1.1/v1' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('refuses to move the stored key to a new provider', async () => {
    const res = await post({ provider: 'anthropic', model: 'claude' })
    expect(res.status).toBe(400)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it('saves a new base URL together with a freshly entered key', async () => {
    const res = await post({
      provider: 'openai_compatible',
      model: 'm',
      base_url: 'https://1.1.1.1/v1',
      api_key: 'new-key',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toEqual([
      { provider: 'openai_compatible', apiKey: 'new-key', baseUrl: 'https://1.1.1.1/v1' },
    ])
    expect(h.updates[0]).toMatchObject({ base_url: 'https://1.1.1.1/v1', api_key: 'enc:new-key' })
  })
})

// The settings screen owns the provider/key surface and the assistant owns
// the behaviour surface. A `fields` scope lets each side write only the
// columns it renders, so neither panel can clobber the other's saved values
// with a stale copy.
const PROVIDER_FIELDS = ['provider', 'model', 'base_url', 'api_key', 'embeddings_api_key']
const BEHAVIOUR_FIELDS = [
  'system_prompt',
  'is_active',
  'auto_reply_enabled',
  'auto_reply_max_per_conversation',
  'handoff_agent_id',
]

const storedBehaviour = {
  system_prompt: 'Keep me',
  is_active: true,
  auto_reply_enabled: true,
  auto_reply_max_per_conversation: 7,
  handoff_agent_id: 'user-9',
}

describe('POST /api/ai/config scoped writes', () => {
  it('writes only the behaviour columns the assistant owns', async () => {
    h.stored = { id: 'cfg-1', provider: 'openai', model: 'gpt-4o', base_url: null, api_key: 'enc-key', ...storedBehaviour }
    const res = await post({
      fields: BEHAVIOUR_FIELDS,
      provider: 'openai',
      model: 'gpt-4o',
      system_prompt: 'Be brief',
      is_active: true,
      auto_reply_enabled: true,
      auto_reply_max_per_conversation: 5,
      handoff_agent_id: null,
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(1)
    expect(Object.keys(h.updates[0]).sort()).toEqual([...BEHAVIOUR_FIELDS].sort())
    expect(h.updates[0]).toMatchObject({ system_prompt: 'Be brief', auto_reply_max_per_conversation: 5, handoff_agent_id: null })
  })

  it('keeps the stored behaviour when only the provider panel saves', async () => {
    h.stored = { id: 'cfg-1', provider: 'openai', model: 'gpt-4o', base_url: null, api_key: 'enc-key', ...storedBehaviour }
    const res = await post({
      fields: PROVIDER_FIELDS,
      provider: 'anthropic',
      model: 'claude-3-5-sonnet',
      api_key: 'new-key',
    })
    expect(res.status).toBe(200)
    // `base_url` is the endpoint the key belongs to, so the provider panel
    // owns it too and clears it when moving to a non-compatible provider.
    expect(Object.keys(h.updates[0]).sort()).toEqual(['api_key', 'base_url', 'model', 'provider'])
    expect(h.updates[0]).toMatchObject({
      provider: 'anthropic',
      model: 'claude-3-5-sonnet',
      base_url: null,
      api_key: 'enc:new-key',
    })
    expect(h.validateCalls).toEqual([
      { provider: 'anthropic', apiKey: 'new-key', baseUrl: null },
    ])
  })

  it('ignores an out-of-scope provider left stale by another panel', async () => {
    h.stored = { id: 'cfg-1', provider: 'openai_compatible', model: 'm', base_url: 'https://8.8.8.8/v1', api_key: 'enc-key', ...storedBehaviour }
    const res = await post({
      fields: ['system_prompt'],
      provider: 'openai',
      model: 'gpt-4o',
      system_prompt: 'Only this changes',
    })
    expect(res.status).toBe(200)
    expect(h.updates).toHaveLength(1)
    expect(Object.keys(h.updates[0])).toEqual(['system_prompt'])
    expect(h.validateCalls).toHaveLength(0)
  })

  it('never touches credentials when a behaviour-only save submits a key', async () => {
    h.stored = { id: 'cfg-1', provider: 'openai', model: 'gpt-4o', base_url: null, api_key: 'enc-key', ...storedBehaviour }
    const res = await post({
      fields: BEHAVIOUR_FIELDS,
      provider: 'openai',
      model: 'gpt-4o',
      system_prompt: 'Be brief',
      is_active: true,
      auto_reply_enabled: false,
      auto_reply_max_per_conversation: 3,
      handoff_agent_id: null,
      // Injected out-of-scope replacements: neither may be selected,
      // probed against the provider, or encrypted into the stored row.
      api_key: 'sk-injected',
      embeddings_api_key: 'sk-embed-injected',
    })
    expect(res.status).toBe(200)
    expect(h.validateCalls).toHaveLength(0)
    expect(h.embedCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(1)
    expect(h.updates[0]).not.toHaveProperty('api_key')
    expect(h.updates[0]).not.toHaveProperty('embeddings_api_key')
    expect(Object.keys(h.updates[0]).sort()).toEqual([...BEHAVIOUR_FIELDS].sort())
  })

  it('rejects a scope naming a column that does not exist', async () => {
    const res = await post({ fields: ['system_prompt', 'password'], provider: 'openai', model: 'gpt-4o' })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Invalid request body' })
    expect(h.updates).toHaveLength(0)
    expect(h.inserts).toHaveLength(0)
  })

  it('creates the first row with legacy defaults for the columns it does not own', async () => {
    h.stored = null
    const res = await post({
      fields: PROVIDER_FIELDS,
      provider: 'openai',
      model: 'gpt-4o',
      api_key: 'sk-new',
    })
    expect(res.status).toBe(200)
    expect(h.inserts).toHaveLength(1)
    expect(h.inserts[0]).toMatchObject({
      provider: 'openai',
      model: 'gpt-4o',
      base_url: null,
      api_key: 'enc:sk-new',
      system_prompt: null,
      is_active: false,
      auto_reply_enabled: false,
      auto_reply_max_per_conversation: 3,
      handoff_agent_id: null,
    })
    expect(h.inserts[0]).not.toHaveProperty('embeddings_api_key')
  })

  it('still writes every column for a request without a scope', async () => {
    const res = await post({ provider: 'openai', model: 'gpt-4o', api_key: 'sk-new', system_prompt: 'Be brief' })
    expect(res.status).toBe(200)
    expect(Object.keys(h.updates[0]).sort()).toEqual([
      'api_key',
      'auto_reply_enabled',
      'auto_reply_max_per_conversation',
      'base_url',
      'is_active',
      'model',
      'provider',
      'system_prompt',
    ])
  })
})
