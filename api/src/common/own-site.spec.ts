import { ForbiddenException, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { OTHER_SITE_MESSAGE, WARN_EVERY_MS, changesSomething, isWebClient, requireOwnSite, siteVerdict } from './own-site';

type Headers = Record<string, string>;
const WEB: Headers = { 'x-soporte-client': 'web' };
const asked = (headers: Headers) => ({ headers }) as unknown as Pick<Request, 'headers'>;
/** What is made of a request of the web with `headers`, with so many proxies in front of the API (one, the nginx of the web, as it is installed). */
const verdict = (headers: Headers, proxies = 1) => siteVerdict(asked({ ...WEB, ...headers }), proxies);

describe('whether a request is of the web of this API', () => {
  // What each way of installing it makes of a request of the web, over plain HTTP: no Sec-Fetch-Site. A wrong
  // answer to one of these leaves a whole team out.
  it.each([
    ['the Compose one, by the name of the machine and its port', { origin: 'http://servidor:4300', host: 'servidor:4300', 'x-forwarded-for': '10.0.0.5' }],
    ['the Compose one on port 80, which the browser writes in neither', { origin: 'http://servidor', host: 'servidor' }],
    ['by its address', { origin: 'http://192.168.1.20:4300', host: '192.168.1.20:4300' }],
    ['by an IPv6 one', { origin: 'http://[fd00::1]:4300', host: '[fd00::1]:4300' }],
    ['with capital letters in the Host', { origin: 'http://servidor:4300', host: 'SERVIDOR:4300' }],
    ['ng serve, whose proxy passes the Host of the browser', { origin: 'http://localhost:4200', host: 'localhost:4200' }],
    ['a proxy with HTTPS that passes the Host, written without the port or with it', { origin: 'https://soporte.example.com', host: 'soporte.example.com:443' }],
    [
      'a proxy that changes the Host and says the one of the browser',
      { origin: 'https://soporte.example.com', host: 'web:80', 'x-forwarded-host': 'soporte.example.com' },
    ],
    ['two proxies that add to X-Forwarded-Host', { origin: 'https://soporte.example.com', host: 'web', 'x-forwarded-host': 'soporte.example.com, interno:8080' }],
  ])('is: %s', (_case, headers) => {
    expect(verdict(headers)).toBe('own');
  });

  // Without an Origin there is nothing to compare: some browsers do not send it in a request to their own site.
  it('is without an Origin, as a form of another site cannot send the header of the web', () => {
    expect(verdict({ host: 'servidor:4300' })).toBe('own');
  });

  // A proxy that keeps the Host to itself: there is nothing to compare with, and the header is what protects.
  it('is with another Host when a proxy hides it, which its address in X-Forwarded-For or TRUST_PROXY_HOPS tells', () => {
    const hidden = { origin: 'https://soporte.example.com', host: 'web:80' };

    expect(verdict({ ...hidden, 'x-forwarded-for': '203.0.113.7, 10.0.0.2' })).toBe('own');
    expect(verdict(hidden, 2)).toBe('own');
    expect(verdict({ ...hidden, 'x-forwarded-for': '203.0.113.7' })).toBe('otherHost');
    // Hidden or not, one that says it is believed.
    expect(verdict({ ...hidden, 'x-forwarded-host': 'otra.example.com' }, 2)).toBe('otherHost');
  });

  it.each([
    ['another site', { origin: 'https://malo.example.com', host: 'servidor:4300' }],
    ['another port of the same machine', { origin: 'http://servidor:8080', host: 'servidor:4300' }],
    ['a name that ends like this one', { origin: 'http://otro-servidor:4300', host: 'servidor:4300' }],
  ])('is not from %s', (_case, headers) => {
    expect(verdict(headers)).toBe('otherHost');
  });

  it.each(['null', 'basura'])('is not from a page whose Origin is %s', (origin) => {
    expect(verdict({ origin, host: 'servidor:4300' })).toBe('otherSite');
  });

  // Over HTTPS and to localhost the browser says it, and no page can write that header.
  it('is what Sec-Fetch-Site says when the browser sends it, whatever the proxies did to the Host', () => {
    expect(verdict({ 'sec-fetch-site': 'same-origin', origin: 'https://soporte.example.com', host: 'web:80' })).toBe('own');
    for (const site of ['same-site', 'cross-site', 'none']) {
      expect(verdict({ 'sec-fetch-site': site, origin: 'http://localhost:4300', host: 'localhost:4300' })).toBe('otherSite');
    }
  });

  it('is never without X-Soporte-Client: web, not even from this site', () => {
    const own = { 'sec-fetch-site': 'same-origin', origin: 'http://servidor:4300', host: 'servidor:4300' };

    for (const client of [{}, { 'x-soporte-client': 'mcp' }, { 'x-soporte-client': '' }]) {
      expect(isWebClient(asked({ ...own, ...client } as Headers))).toBe(false);
      expect(siteVerdict(asked({ ...own, ...client } as Headers), 1)).toBe('notTheWeb');
    }
  });

  it('is asked of every method that may change something', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(changesSomething(method)).toBe(true);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) expect(changesSomething(method)).toBe(false);
  });
});

describe('a request that is not of the web of this API', () => {
  let now = 1_000_000;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    now += 10 * WARN_EVERY_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const refused = (headers: Headers) => () => requireOwnSite(asked(headers), 1);

  it('is a 403 that says what to do', () => {
    expect(refused({ origin: 'http://servidor:4300', host: 'servidor:4300' })).toThrow(new ForbiddenException(OTHER_SITE_MESSAGE));
    expect(refused({ ...WEB, 'sec-fetch-site': 'cross-site' })).toThrow(ForbiddenException);
    expect(refused({ ...WEB, origin: 'http://servidor:4300', host: 'servidor:4300' })).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  // An operator whose proxy changes the Host sees everybody refused: the log says what to change, once a minute.
  it('whose host is another one leaves in the log how to fix a proxy, at most once a minute', () => {
    const headers = { ...WEB, origin: 'https://soporte.example.com', host: 'web:80\n[Nest] LOG falso' };

    for (let i = 0; i < 5; i++) expect(refused(headers)).toThrow(ForbiddenException);
    expect(warn).toHaveBeenCalledTimes(1);
    const [[text]] = warn.mock.calls as [[string]];
    expect(text).toContain('Origin ("https://soporte.example.com")');
    expect(text).toContain('X-Forwarded-Host');
    // What somebody sends does not write lines of its own in the log.
    expect(text).not.toContain('\n');

    now += WARN_EVERY_MS;
    expect(refused(headers)).toThrow(ForbiddenException);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
