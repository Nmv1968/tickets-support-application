import type { Prisma } from '@prisma/client';

// What goes into a row of the audit, whoever wrote the event (docs/multi-tenant.md 5): a row is never
// changed nor deleted, so a secret that got in would stay for ever.

/** The longest text of a detail: more than any name of the app, less than the text of a case. */
export const MAX_TEXT = 300;

/** The longest text of a column that the client of the API sends: an address, a User-Agent. */
export const MAX_ORIGIN = 256;

/** The most items of a list: the names an import created may be hundreds. */
export const MAX_ITEMS = 100;

/** How deep the details go: nothing of `AuditDetails` is this deep. */
const MAX_DEPTH = 6;

/**
 * A key whose value is left out, at any depth: a password, a key of an AI provider or the hint of one,
 * a token, the bytes of a file. The types of the events have none of them; this is for what TypeScript
 * does not see, such as a whole row of the database given as a detail. Not for a true or a false, which
 * tells nothing of a secret (`passwordReset`).
 */
const SECRET_KEY = /pass(word|wd|phrase|code)|secret|token|api_?key|key_?(hint|enc)|credential|authorization|cookie|^(data|bytes|buffer|content)$/i;

/** What a URL says of who uses it, in the middle of any text: `https://user:password@host`, `?api_key=…`. */
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#]+@/gi;
const URL_SECRET = /([?&][^=&#\s]{0,60}?(?:key|token|secret|password|pwd|signature)[^=&#\s]{0,60}=)[^&#\s]+/gi;

/** Half of a character of two (an emoji cut in the middle), which PostgreSQL refuses in a text. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `text` as PostgreSQL takes it, cut at `max` characters with an ellipsis that says so. No NUL, which neither a text nor a jsonb holds. */
export function cleanText(text: string, max = MAX_TEXT): string {
  const whole = text.replaceAll('\0', '');
  return (whole.length > max ? `${whole.slice(0, max - 1)}…` : whole).replace(LONE_SURROGATE, '\ufffd');
}

/** `text`, a detail, without what a URL in it says of who uses it. */
const cleanDetail = (text: string): string => cleanText(text.replace(URL_CREDENTIALS, '$1***@').replace(URL_SECRET, '$1***'));

/** One value of the details as JSON, or undefined for one that is left out. */
function cleanValue(value: unknown, depth: number): Prisma.InputJsonValue | null | undefined {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
      return cleanDetail(value);
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'object':
      break;
    default:
      return undefined;
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  // The bytes of a file, under whatever name.
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined;
  if (depth >= MAX_DEPTH) return '…';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => cleanValue(item, depth + 1) ?? null);
    return value.length > MAX_ITEMS ? [...items, `… y ${value.length - MAX_ITEMS} más`] : items;
  }
  return cleanObject(value, depth);
}

function cleanObject(value: object, depth: number): Prisma.InputJsonObject {
  const fields: [string, Prisma.InputJsonValue | null][] = [];
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key) && typeof child !== 'boolean') continue;
    const clean = cleanValue(child, depth + 1);
    if (clean !== undefined) fields.push([cleanText(key), clean]);
  }
  return Object.fromEntries(fields);
}

/** The details of an event as the row keeps them: JSON without secrets, files nor long texts; null when the event has none. */
export function sanitizeDetails(details: object | undefined): Prisma.InputJsonObject | null {
  return details ? cleanObject(details, 0) : null;
}
