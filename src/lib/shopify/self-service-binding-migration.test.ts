import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const migration = join(process.cwd(), 'supabase/migrations/067_shopify_self_service_binding.sql')
const signature = 'public.shopify_bind_installation(UUID, UUID, TEXT, TEXT, TEXT, TEXT)'

function sql() {
  expect(existsSync(migration), '067 must publish the first-binding RPC').toBe(true)
  return readFileSync(migration, 'utf8').replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()
}

function body(text: string) {
  const result = text.match(/AS \$\$\s*(.*?)\s*\$\$;/)?.[1]
  expect(result, 'expected a static PL/pgSQL function body').toBeDefined()
  return result ?? ''
}

describe('Shopify self-service binding migration contract (static SQL)', () => {
  it('only exposes a narrow service-role RPC without granting direct writes', () => {
    const text = sql()
    const grant = `GRANT EXECUTE ON FUNCTION ${signature} TO service_role;`
    expect(text).toMatch(/CREATE FUNCTION public\.shopify_bind_installation\(\s*p_actor_id UUID, p_account_id UUID, p_shop_domain TEXT, p_cod_gateway TEXT, p_app_secret_ciphertext TEXT, p_app_secret_fingerprint TEXT\s*\) RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''/)
    expect(text).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC, anon, authenticated, service_role; ${grant}`)
    expect(text.match(/\bGRANT [^;]+;/g)).toEqual([grant])
    expect(text).not.toMatch(/\bCREATE (?:POLICY|TRIGGER)\b|\bDISABLE ROW LEVEL SECURITY\b/)
  })

  it('rechecks the verified actor and serializes against competing binds and account retirement before checking existing bindings', () => {
    expect(body(sql())).toMatch(/FROM public\.profiles AS p WHERE p\.user_id = p_actor_id AND p\.account_id = p_account_id AND p\.account_role IN \('admin', 'owner'\) FOR SHARE; IF NOT FOUND THEN RETURN 'forbidden'; END IF; .*FROM public\.accounts AS a WHERE a\.id = p_account_id FOR UPDATE; IF NOT FOUND THEN RETURN 'forbidden'; END IF; .*FROM public\.shopify_cod_installations AS i WHERE i\.account_id = p_account_id\s*\) THEN RETURN 'conflict'; END IF; .*INSERT INTO public\.shopify_cod_installations/)
  })

  it('enforces one self-service binding per workspace without rewriting or forbidding legacy rows', () => {
    const text = sql()
    expect(text).toContain('ADD COLUMN self_service BOOLEAN NOT NULL DEFAULT FALSE;')
    expect(text).toMatch(/CREATE UNIQUE INDEX \w+ ON public\.shopify_cod_installations\s*\(account_id\) WHERE self_service;/)
    expect(text).not.toMatch(/\b(?:UPDATE|DELETE FROM|TRUNCATE)\s+public\.shopify_cod_(?:orders|installations)\b/)
    expect(text).not.toMatch(/\bDROP\s+(?:CONSTRAINT|COLUMN|TABLE)\b/)
  })

  it('inserts just one binding with no order or delivery writes, never reassigning on uniqueness conflict', () => {
    const statement = body(sql()).match(/INSERT INTO public\.shopify_cod_installations[^;]+;/g)
    expect(statement).toHaveLength(1)
    expect(statement?.[0]).toMatch(/^INSERT INTO public\.shopify_cod_installations\s*\(\s*account_id, shop_domain, cod_gateway, app_secret_ciphertext, app_secret_fingerprint, self_service\s*\) VALUES \(\s*p_account_id, p_shop_domain, p_cod_gateway, p_app_secret_ciphertext, p_app_secret_fingerprint, TRUE\s*\) ON CONFLICT DO NOTHING;$/)
    const text = body(sql())
    expect(text).toContain("ON CONFLICT DO NOTHING; IF NOT FOUND THEN RETURN 'conflict'; END IF; RETURN 'bound';")
    expect(text).not.toMatch(/\b(?:shopify_cod_orders|confirmation_activated_at|confirmation_waba_id|confirmation_template_id)\b/)
  })
})
