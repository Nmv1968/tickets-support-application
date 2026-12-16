import type { Request, Response } from 'express';
import { clearSessionCookie, credentialOf, sessionCookieName, setSessionCookie } from './session-cookie';

const NAME = 'st_session_0a1b2c3d';

describe('the name of the cookie of the session', () => {
  const name = (JWT_SECRET: string) => sessionCookieName({ JWT_SECRET });

  // A browser sends the cookies of a host to all its ports: the one in use on :4300 and one to try things
  // on :4310 would overwrite each other's session with the same name.
  it('is another one in each installation, and the same one whenever this one starts', () => {
    expect(name('secreto-de-una-instalacion-de-32-caracteres')).toMatch(/^st_session_[0-9a-f]{8}$/);
    expect(name('secreto-de-una-instalacion-de-32-caracteres')).toBe(name('secreto-de-una-instalacion-de-32-caracteres'));
    expect(name('secreto-de-una-instalacion-de-32-caracteres')).not.toBe(name('secreto-de-la-otra-instalacion-32-caracteres'));
  });
});

describe('the token a request comes with', () => {
  const credential = (headers: { authorization?: string; cookie?: string }) => credentialOf({ headers } as Pick<Request, 'headers'>, NAME);

  it.each([
    ['alone', `${NAME}=el.token`],
    ['among others', `tema=oscuro; ${NAME}=el.token; idioma=es`],
    ['without spaces', `tema=oscuro;${NAME}=el.token;idioma=es`],
    ['after one whose name ends the same', `x${NAME}=otro; ${NAME}=el.token`],
    ['first of two with its name', `${NAME}=el.token; ${NAME}=otro`],
  ])('is the one of the cookie: %s', (_case, cookie) => {
    expect(credential({ cookie })).toEqual({ token: 'el.token', from: 'cookie' });
  });

  it.each([
    ['nothing', undefined],
    ['an empty header', ''],
    ['the cookie of another installation', 'st_session_ffffffff=el.token'],
    ['one with nothing in it, as a browser may keep it', `${NAME}=`],
    ['its name without a value', NAME],
  ])('is none with %s', (_case, cookie) => {
    expect(credential({ cookie })).toBeNull();
  });

  // The web of before, the MCP server and the programs of the operator send it so.
  it('is the one of Authorization: Bearer first, however it is written, and a wrong one too', () => {
    const cookie = `${NAME}=el.token`;

    expect(credential({ authorization: 'Bearer otro.token', cookie })).toEqual({ token: 'otro.token', from: 'bearer' });
    expect(credential({ authorization: 'bearer  otro.token' })).toEqual({ token: 'otro.token', from: 'bearer' });
    for (const authorization of ['Bearer', 'Bearer ']) expect(credential({ authorization, cookie })).toEqual({ token: '', from: 'bearer' });
  });

  // A reverse proxy with a password of its own: the browser sends that one with every request.
  it('is still the one of the cookie next to the password a proxy asks for', () => {
    expect(credential({ authorization: 'Basic dXN1YXJpbzpjbGF2ZQ==', cookie: `${NAME}=el.token` })).toEqual({ token: 'el.token', from: 'cookie' });
    expect(credential({ authorization: 'Basic dXN1YXJpbzpjbGF2ZQ==' })).toBeNull();
  });
});

describe('the cookie of the session', () => {
  /** The cookie of a session that expires at `exp`, as it is given to express. */
  const given = (secure: boolean, exp: number): unknown[][] => {
    const cookie = jest.fn<Response, unknown[]>();
    setSessionCookie({ secure }, { cookie }, NAME, { sub: 5, ver: 0, exp, token: 'el.token' });
    return cookie.mock.calls;
  };

  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(1_000_000_000));
  afterEach(() => jest.restoreAllMocks());

  it('is out of reach of the scripts and of other sites, only for the API, and lasts what is left of the token', () => {
    const attributes = { httpOnly: true, sameSite: 'strict', path: '/api' };

    expect(given(false, 1_000_000 + 90)).toEqual([[NAME, 'el.token', { ...attributes, secure: false, maxAge: 90_000 }]]);
    // One that expired on the way leaves nothing behind.
    expect(given(false, 1_000_000 - 5)).toEqual([[NAME, 'el.token', { ...attributes, secure: false, maxAge: 0 }]]);
  });

  // Over HTTP, which is how it is installed, a browser refuses a Secure cookie and nobody could log in.
  it('is Secure only when the request came over HTTPS', () => {
    expect(given(true, 1_000_090)).toEqual([[NAME, 'el.token', expect.objectContaining({ secure: true })]]);
  });

  it('is taken out with the same attributes, or the browser would keep it', () => {
    const clearCookie = jest.fn<Response, unknown[]>();

    clearSessionCookie({ secure: true }, { clearCookie }, NAME);

    expect(clearCookie.mock.calls).toEqual([[NAME, { httpOnly: true, sameSite: 'strict', path: '/api', secure: true }]]);
  });
});
