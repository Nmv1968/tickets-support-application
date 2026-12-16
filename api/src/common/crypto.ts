import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/** Bytes of the GCM tag, written whole and required whole. */
const TAG_BYTES = 16;

let cachedKey: Buffer | undefined;

function key(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = process.env.APP_SECRET;
  if (!secret) throw new Error('APP_SECRET is not set');
  cachedKey = scryptSync(secret, 'support-tickets-ai-keys', 32);
  return cachedKey;
}

/** What a value tied to its place starts with. The ones of v1, tied to none, have no prefix: a dot is in no base64. */
const V2 = 'v2.';

/**
 * AES-256-GCM. Output: `v2.` and the base64 `iv.tag.ciphertext`. `place` says what the value is and of
 * whom (`ai-key:<space>:<provider>`): it goes in the tag and not in the value, and whoever reads it has to
 * give the same one. So a value copied to another row, of another space, does not read there.
 */
export function encryptSecret(plain: string, place: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(place, 'utf8'));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return V2 + [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64')).join('.');
}

/**
 * Throws when APP_SECRET changed since the value was stored, when the value was changed, and when it was
 * stored for another `place`. The tag length is fixed: without it Node takes a tag cut down to 4 bytes,
 * and checks only those. A value of v1 reads whatever the place: the start of the API stores those again
 * (`AiKeysUpgrade`).
 */
export function decryptSecret(stored: string, place: string): string {
  const tied = isTiedToPlace(stored);
  const [iv, tag, data] = (tied ? stored.slice(V2.length) : stored).split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key(), iv, { authTagLength: TAG_BYTES });
  if (tied) decipher.setAAD(Buffer.from(place, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** Whether a stored value is tied to its place, and not one of v1. */
export const isTiedToPlace = (stored: string): boolean => stored.startsWith(V2);
