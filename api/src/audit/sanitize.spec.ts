import { MAX_ITEMS, MAX_TEXT, cleanText, sanitizeDetails } from './sanitize';

describe('sanitizeDetails', () => {
  it('keeps what an event says, and answers null for one that says nothing', () => {
    const details = { provider: 'openai', before: { active: false, model: null }, after: { active: true, model: 'gpt-x' }, keyChange: 'set', count: 3 };

    expect(sanitizeDetails(details)).toEqual(details);
    expect(sanitizeDetails(undefined)).toBeNull();
  });

  // The types keep these out of an event: this is for what they do not see, such as a whole row.
  it('leaves out, at any depth, what a password, a key, a token or a file could be under', () => {
    const row = {
      username: 'ana',
      password: 'p',
      passwordHash: '$2b$10$x',
      apiKey: 'k',
      apiKeyEnc: 'e',
      keyHint: '…abcd',
      tokenVersion: 4,
      authorization: 'Bearer x',
      data: 'iVBORw0KGgo=',
      logo: Buffer.from('bytes'),
      view: new Uint8Array(4),
    };

    expect(sanitizeDetails({ ...row, list: [{ clientSecret: 's', name: 'Acme' }] })).toEqual({ username: 'ana', list: [{ name: 'Acme' }] });
    // A true or a false says that something happened, not what the secret is.
    expect(sanitizeDetails({ passwordReset: true })).toEqual({ passwordReset: true });
  });

  it('hides who uses a URL, wherever it is', () => {
    expect(sanitizeDetails({ after: { baseUrl: 'https://ana:cl@ve@ia.ejemplo.test/v1?api_key=sk-123&region=sur#x' } })).toEqual({
      after: { baseUrl: 'https://***@ia.ejemplo.test/v1?api_key=***&region=sur#x' },
    });
    expect(sanitizeDetails({ baseUrl: 'http://127.0.0.1:11434/v1?region=sur' })).toEqual({ baseUrl: 'http://127.0.0.1:11434/v1?region=sur' });
  });

  it('cuts a long text and a long list, and says so', () => {
    const names = Array.from({ length: MAX_ITEMS + 12 }, (_, i) => `Empresa ${i}`);

    const clean = sanitizeDetails({ text: 'a'.repeat(MAX_TEXT * 4), names }) as { text: string; names: string[] };

    expect(clean.text).toHaveLength(MAX_TEXT);
    expect(clean.text.endsWith('a…')).toBe(true);
    expect(clean.names).toHaveLength(MAX_ITEMS + 1);
    expect(clean.names.at(-1)).toBe('… y 12 más');
  });

  it('gives JSON: dates and big numbers as text, no undefined, nothing without end', () => {
    const loop: Record<string, unknown> = { name: 'a' };
    loop.self = loop;

    const clean = sanitizeDetails({ at: new Date('2026-12-15T10:00:00Z'), id: 12n, none: undefined, nan: Number.NaN, loop });

    expect(clean).toMatchObject({ at: '2026-12-15T10:00:00.000Z', id: '12', nan: null });
    expect(clean).not.toHaveProperty('none');
    expect(() => JSON.stringify(clean)).not.toThrow();
  });
});

describe('cleanText', () => {
  it('takes out what PostgreSQL refuses in a text, the half of an emoji the cut leaves included', () => {
    expect(cleanText('a\0b\ud800c')).toBe('ab\ufffdc');
    expect(cleanText('Ana 🙂')).toBe('Ana 🙂');
    expect(cleanText('abc🙂def', 5)).toBe('abc\ufffd…');
  });
});
