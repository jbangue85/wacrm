import { createHash, timingSafeEqual } from 'node:crypto'
import { decrypt, encrypt } from '@/lib/whatsapp/encryption'

export const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/
const ACCOUNT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const APP_SECRET = /^[!-~]{32,256}$/
const FINGERPRINT = /^[0-9a-f]{64}$/
const GCM = /^[0-9a-f]{24}:(?:[0-9a-f]{2}){32,512}:[0-9a-f]{32}$/
// The shared encryption module captures the key at load too. Reject keys the
// permissive hex decoder might otherwise truncate and never accept legacy CBC.
const encryptionKey = process.env.ENCRYPTION_KEY
const hasKey = typeof encryptionKey === 'string' && /^[0-9a-fA-F]{64}$/.test(encryptionKey)

function isGateway(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value === value.trim() && !value.includes('\0') && value.toLowerCase() !== 'manual'
}

function context(account: string, shop: string) {
  return `${JSON.stringify(['shopify-cod-v1', account, shop])}\n`
}

function fingerprint(secret: string) {
  return createHash('sha256').update(secret).digest('hex')
}

// Operator-only preparation, with no database or network access. The caller must
// supply a high-entropy Shopify-issued app secret, never a human-chosen password.
export function prepareInstallation(account: string, shop: string, gateway: string, secret: string) {
  if (!hasKey || !ACCOUNT.test(account) || !SHOP_DOMAIN.test(shop) || !isGateway(gateway) || !APP_SECRET.test(secret)) {
    throw new Error('Invalid Shopify installation inputs or encryption key')
  }
  return {
    cod_gateway: gateway,
    app_secret_ciphertext: encrypt(context(account, shop) + secret),
    app_secret_fingerprint: fingerprint(secret),
  }
}

export function openInstallation(row: Record<string, unknown>, shop: string) {
  const { account_id: account, shop_domain: domain, cod_gateway: gateway,
    app_secret_ciphertext: ciphertext, app_secret_fingerprint: storedFingerprint } = row
  if (
    !hasKey || domain !== shop || typeof account !== 'string' || !ACCOUNT.test(account) || !isGateway(gateway) ||
    typeof ciphertext !== 'string' || !GCM.test(ciphertext) ||
    typeof storedFingerprint !== 'string' || !FINGERPRINT.test(storedFingerprint)
  ) return null

  try {
    const plaintext = decrypt(ciphertext)
    const prefix = context(account, shop)
    if (!plaintext.startsWith(prefix)) return null
    const secret = plaintext.slice(prefix.length)
    if (!APP_SECRET.test(secret) || !timingSafeEqual(Buffer.from(storedFingerprint, 'hex'), Buffer.from(fingerprint(secret), 'hex'))) {
      return null
    }
    return { account, shop, gateway, secret }
  } catch {
    return null
  }
}
