// In which space server.mjs works, where an installation has several (docs/multi-tenant.md, phase 7):
// the one of SUPPORT_SPACE or MCP_SPACE, the only one its user is in, or none until somebody says which.
// Each space of the fake API has a case SOP-00007: a request that reached another one would show it.
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { FIRST_SPACE, TEST_PASSWORD, TEST_USERNAME, startFakeApi } from './fake-api.mjs';
import { startMcp, startMcpOn } from './mcp-client.mjs';

let api;
let dir;
const started = [];

before(async () => {
  api = await startFakeApi();
  dir = await mkdtemp(join(tmpdir(), 'soporte-mcp-espacios-'));
});

after(async () => {
  await Promise.all(started.map((mcp) => mcp.close()));
  await api?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** An installation with three spaces; the user of the tests is in the first one, as before there were more. */
beforeEach(() => {
  api.reset();
  api.addSpace('acme', 'Acme Norte');
  api.addSpace('beta', 'Equipo Beta');
});

/** A server of its own over the fake API, as its user, plus `env`. */
async function mcpWith(env = {}) {
  const mcp = await startMcpOn(api, env);
  started.push(mcp);
  return mcp;
}

/** The file the console gives for the assistant of a space, and a server that reads it. */
async function mcpOfFile(name, lines, env = {}) {
  const file = join(dir, name);
  await writeFile(file, `${lines.join('\n')}\n`);
  const mcp = await startMcp({ SUPPORT_API_URL: api.url, SUPPORT_ENV_FILE: file, ...env });
  started.push(mcp);
  return mcp;
}

function ok(result) {
  assert.equal(result.isError, false, result.text);
  return result.json();
}

function fails(result, ...fragments) {
  assert.equal(result.isError, true, `expected an error, got: ${result.text}`);
  for (const fragment of fragments) assert.ok(result.text.includes(fragment), `"${fragment}" missing in: ${result.text}`);
}

const paths = () => api.requests.map((r) => `${r.method} ${r.path}`);

describe('the space of the configuration', () => {
  test('SUPPORT_SPACE goes in the login and in every request, and only its data comes back', async () => {
    api.addMember('acme');
    api.addMember('beta');
    const mcp = await mcpWith({ SUPPORT_SPACE: 'acme' });
    const shown = ok(await mcp.call('ver_caso', { caso: 'SOP-00007' }));
    assert.equal(shown.empresa, 'Cliente de Acme Norte');
    assert.deepEqual(api.calls('POST', 'auth/login')[0].body, { username: TEST_USERNAME, password: TEST_PASSWORD, space: 'acme' });

    ok(await mcp.call('cerrar_caso', { caso: '7', respuesta_cliente: 'Listo.', solucion: 'Se corrigió.' }));
    const catalogs = ok(await mcp.call('listar_catalogos'));
    assert.deepEqual([catalogs.espacio, catalogs.empresas, catalogs.responsables], ['Acme Norte', ['Cliente de Acme Norte'], ['Técnico de Acme Norte']]);
    assert.deepEqual([...new Set(api.requests.map((r) => `${r.space} ${r.client}`))], ['acme mcp/2']);
    assert.equal(api.dataOf('acme').tickets[0].status, 'RESOLVED');
    assert.equal(api.dataOf('beta').tickets[0].status, 'PENDING');
    assert.equal(api.dataOf(FIRST_SPACE).tickets[0].status, 'UNRESOLVED');
  });

  test('MCP_SPACE of the file of SUPPORT_ENV_FILE does the same, and SUPPORT_SPACE wins over it', async () => {
    api.addMember('acme');
    api.addMember('beta');
    const lines = ['# Asistente MCP del espacio beta de Soporte.', `MCP_USERNAME=${TEST_USERNAME}`, `MCP_PASSWORD=${TEST_PASSWORD}`, 'MCP_SPACE=beta'];
    const fromFile = await mcpOfFile('soporte-beta.env', lines);
    assert.equal(ok(await fromFile.call('listar_catalogos')).espacio, 'Equipo Beta');

    const overridden = await mcpOfFile('soporte-beta.env', lines, { SUPPORT_SPACE: 'acme' });
    assert.equal(ok(await overridden.call('listar_catalogos')).espacio, 'Acme Norte');

    // A variable some clients pass empty says nothing.
    const blank = await mcpOfFile('soporte-beta.env', lines, { SUPPORT_SPACE: ' ' });
    assert.equal(ok(await blank.call('listar_catalogos')).espacio, 'Equipo Beta');
  });

  test('a new login goes back to the same space', async () => {
    api.addMember('acme');
    const mcp = await mcpWith({ SUPPORT_SPACE: 'acme' });
    ok(await mcp.call('ver_caso', { caso: '7' }));
    api.expireTokens();
    api.requests.length = 0;
    assert.equal(ok(await mcp.call('ver_caso', { caso: '7' })).empresa, 'Cliente de Acme Norte');
    assert.deepEqual(paths(), ['GET tickets/by-code/SOP-00007', 'POST auth/login', 'GET tickets/by-code/SOP-00007']);
    assert.deepEqual(api.requests.map((r) => r.space), ['acme', 'acme', 'acme']);
    assert.equal(api.requests[1].body.space, 'acme');
  });

  test('what is not the slug of a space is told before anything is asked', async () => {
    for (const wrong of ['Acme Norte', 'acme/', 'equipo_norte', 'añejo']) {
      const mcp = await mcpWith({ SUPPORT_SPACE: wrong });
      fails(await mcp.call('buscar_casos'), `"${wrong}" no es el identificador de un espacio`, 'SUPPORT_SPACE');
    }
    assert.deepEqual(paths(), []);
  });

  test('the instructions say the space only when it is named', async () => {
    const named = await mcpWith({ SUPPORT_SPACE: 'acme' });
    assert.match(named.client.getInstructions(), /trabaja solo en el espacio "acme"/);
    assert.equal(named.client.getServerVersion().version, '2.0.0');
    const plain = await mcpWith();
    assert.doesNotMatch(plain.client.getInstructions(), /espacio/);
    assert.ok(named.client.getInstructions().startsWith(plain.client.getInstructions()));
  });
});

describe('without a space in the configuration', () => {
  test('in an installation with one, no answer names it, and every request does since the login said which', async () => {
    api.reset();
    const mcp = await mcpWith();
    assert.equal('espacio' in ok(await mcp.call('listar_catalogos')), false);
    ok(await mcp.call('cerrar_caso', { caso: '7', respuesta_cliente: 'Listo.' }));
    const [login, ...rest] = api.requests;
    assert.deepEqual([login.path, login.space, login.body], ['auth/login', null, { username: TEST_USERNAME, password: TEST_PASSWORD }]);
    assert.deepEqual([...new Set(rest.map((r) => r.space))], [FIRST_SPACE]);
    assert.equal(api.calls('POST', 'auth/login').length, 1);

    api.state.rejectLogin = true;
    api.expireTokens();
    const refused = await mcp.call('buscar_casos');
    fails(refused, 'Revisa MCP_PASSWORD y que el usuario esté activo.');
    assert.doesNotMatch(refused.text, /espacio/);
  });

  test('an API from before spaces is never sent one', async () => {
    api.reset();
    api.state.beforeSpaces = true;
    const mcp = await mcpWith();
    ok(await mcp.call('crear_empresa', { nombre: 'Cliente nuevo' }));
    assert.deepEqual(api.requests.map((r) => [r.path, r.space]), [['auth/login', null], ['companies', null]]);
  });

  test('who is in several, with a session from before the API knew of spaces, is asked which one', async () => {
    api.reset();
    api.state.beforeSpaces = true;
    const mcp = await mcpWith();
    ok(await mcp.call('buscar_casos'));
    api.state.beforeSpaces = false;
    api.addSpace('acme', 'Acme Norte');
    api.addMember('acme');
    api.requests.length = 0;
    fails(await mcp.call('crear_empresa', { nombre: 'Cliente nuevo' }), 'puede trabajar en varios espacios', 'espacio-1 (Espacio 1), acme (Acme Norte).');
    assert.deepEqual(paths(), ['POST companies', 'POST auth/login']);
    assert.ok(!api.dataOf('acme').companies.some((company) => company.name === 'Cliente nuevo'));
  });

  // The API says the same 401 to everyone, and whoever has one space never reads about them.
  test('whose only space is suspended before it starts is told what a wrong password is', async () => {
    api.removeMembership(FIRST_SPACE);
    api.addMember('acme');
    api.suspendSpace('acme');
    const refused = await (await mcpWith()).call('buscar_casos');
    fails(refused, '(HTTP 401)', 'Revisa MCP_PASSWORD y que el usuario esté activo.');
    assert.doesNotMatch(refused.text, /espacio/);
    assert.deepEqual(paths(), ['POST auth/login']);
  });

  test('who is in only one of several works there, names it in every request, and the catalogs say which', async () => {
    const mcp = await mcpWith();
    assert.equal(ok(await mcp.call('listar_catalogos')).espacio, 'Espacio 1');
    assert.equal(ok(await mcp.call('ver_caso', { caso: '7' })).empresa, 'Acme Industrial S.A.');
    const [login, ...rest] = api.requests;
    assert.deepEqual([login.path, login.space, login.body], ['auth/login', null, { username: TEST_USERNAME, password: TEST_PASSWORD }]);
    assert.deepEqual([...new Set(rest.map((r) => r.space))], [FIRST_SPACE]);
  });

  test('who is in several gets the ones they may go in to, and nothing is asked of any', async () => {
    api.addMember('acme');
    api.addMember('beta');
    api.suspendSpace('beta');
    const mcp = await mcpWith();
    for (const [name, args] of [['listar_catalogos', {}], ['crear_caso', { empresa: 'Cliente de Acme Norte', descripcion: 'Algo' }]]) {
      const result = await mcp.call(name, args);
      fails(result, 'puede trabajar en varios espacios', 'espacio-1 (Espacio 1), acme (Acme Norte).', 'SUPPORT_SPACE', 'MCP_SPACE', 'pregunta a la persona');
      assert.ok(!result.text.includes('beta'), result.text);
    }
    assert.deepEqual([...new Set(paths())], ['POST auth/login']);
  });

  test('who is put in a second one while it runs goes on where it was, also after a new login', async () => {
    const mcp = await mcpWith();
    ok(await mcp.call('ver_caso', { caso: '7' }));
    api.addMember('acme');
    ok(await mcp.call('crear_empresa', { nombre: 'Cliente nuevo' }));
    api.expireTokens();
    api.requests.length = 0;
    ok(await mcp.call('crear_empresa', { nombre: 'Otro cliente' }));
    assert.deepEqual(paths(), ['POST companies', 'POST auth/login', 'POST companies']);
    const names = (slug) => api.dataOf(slug).companies.map((company) => company.name);
    for (const name of ['Cliente nuevo', 'Otro cliente']) assert.deepEqual([names(FIRST_SPACE).includes(name), names('acme').includes(name)], [true, false]);
    // Started again, it has to be told.
    fails(await (await mcpWith()).call('buscar_casos'), 'espacio-1 (Espacio 1), acme (Acme Norte).', 'SUPPORT_SPACE');
  });

  test('so it does when the second one is made while it runs, and names it from its next login on', async () => {
    api.reset();
    const mcp = await mcpWith();
    ok(await mcp.call('ver_caso', { caso: '7' }));
    api.addSpace('acme', 'Acme Norte');
    api.addMember('acme');
    api.requests.length = 0;
    ok(await mcp.call('crear_empresa', { nombre: 'Cliente nuevo' }));
    assert.deepEqual(api.requests.map((r) => [r.path, r.space]), [['companies', FIRST_SPACE]]);
    assert.ok(!api.dataOf('acme').companies.some((company) => company.name === 'Cliente nuevo'));
    api.expireTokens();
    assert.equal(ok(await mcp.call('listar_catalogos')).espacio, 'Espacio 1');
  });

  // What was read in one space is never written in the other: both have a SOP-00007.
  describe('who is moved to another one while it runs is told so, and nothing is done in it', () => {
    const CLOSE = { caso: '7', respuesta_cliente: 'Listo.', solucion: 'Se corrigió.' };
    const move = () => {
      api.removeMembership(FIRST_SPACE);
      api.addMember('acme');
      api.requests.length = 0;
    };
    /** Every tool, from then on, and nothing written anywhere. */
    async function stopped(mcp, ...fragments) {
      for (const [name, args] of [['cerrar_caso', CLOSE], ['crear_empresa', { nombre: 'Cliente nuevo' }], ['listar_catalogos', {}]]) {
        fails(await mcp.call(name, args), ...fragments, 'No se hizo nada en otro espacio', 'reinicie el servidor MCP');
      }
      for (const slug of [FIRST_SPACE, 'acme']) {
        assert.equal(api.dataOf(slug).tickets[0].customerReply, null);
        assert.ok(!api.dataOf(slug).companies.some((company) => company.name === 'Cliente nuevo'));
      }
      const again = ok(await (await mcpWith()).call('listar_catalogos'));
      assert.equal(again.espacio, 'Acme Norte');
    }

    test('with the session it has', async () => {
      const mcp = await mcpWith();
      ok(await mcp.call('ver_caso', { caso: '7' }));
      move();
      fails(await mcp.call('cerrar_caso', CLOSE), 'ya no puede trabajar en el espacio "espacio-1" (Espacio 1)');
      assert.deepEqual(paths(), ['GET tickets/by-code/SOP-00007']);
      await stopped(mcp, 'ya no puede trabajar en el espacio "espacio-1" (Espacio 1)');
    });

    test('when its session is over, and it logs in again', async () => {
      const mcp = await mcpWith();
      ok(await mcp.call('ver_caso', { caso: '7' }));
      move();
      api.expireTokens();
      fails(await mcp.call('cerrar_caso', CLOSE), 'cambió de espacio', '"espacio-1" (Espacio 1)', '"acme" (Acme Norte)');
      assert.deepEqual(paths(), ['GET tickets/by-code/SOP-00007', 'POST auth/login']);
      await stopped(mcp, 'cambió de espacio');
    });

    // The one a team starts with: nothing had told it yet that there are more.
    for (const { session, expired, says, asked } of [
      { session: 'with the session it has', expired: false, says: ['ya no puede trabajar en el espacio "espacio-1" (Espacio 1)'], asked: ['GET tickets/by-code/SOP-00007'] },
      { session: 'when its session is over', expired: true, says: ['cambió de espacio', '"espacio-1" (Espacio 1)', '"acme" (Acme Norte)'], asked: ['GET tickets/by-code/SOP-00007', 'POST auth/login'] },
    ]) {
      test(`also when there was only one as it began, ${session}`, async () => {
        api.reset();
        const mcp = await mcpWith();
        ok(await mcp.call('ver_caso', { caso: '7' }));
        api.addSpace('acme', 'Acme Norte');
        move();
        if (expired) api.expireTokens();
        fails(await mcp.call('cerrar_caso', CLOSE), ...says);
        assert.deepEqual(paths(), asked);
        assert.deepEqual(api.writes(), []);
        await stopped(mcp, says[0]);
      });
    }
  });
});

describe('a space that closes', () => {
  /** A tool asked of a server whose user can no longer work in "acme": the text of the refusal, and what was asked of the API. */
  async function refusedAfter(close, others = []) {
    api.removeMembership(FIRST_SPACE);
    for (const slug of ['acme', ...others]) api.addMember(slug);
    const mcp = await mcpWith({ SUPPORT_SPACE: 'acme' });
    ok(await mcp.call('ver_caso', { caso: '7' }));
    close();
    api.requests.length = 0;
    const result = await mcp.call('actualizar_caso', { caso: '7', estado: 'Resuelto' });
    assert.equal(result.isError, true, result.text);
    assert.deepEqual(api.writes(), []);
    return result;
  }

  test('a member taken out of it, who is in another, is told so once and never goes to the other', async () => {
    fails(await refusedAfter(() => api.removeMembership('acme'), ['beta']), `El usuario "${TEST_USERNAME}" no puede trabajar en el espacio "acme"`, 'ya no pertenece a él', 'suspendido', 'No reintentes');
    assert.deepEqual(paths(), ['GET tickets/by-code/SOP-00007']);
  });

  test('one suspended is told the same way', async () => {
    fails(await refusedAfter(() => api.suspendSpace('acme'), ['beta']), 'no puede trabajar en el espacio "acme"', 'suspendido');
    assert.deepEqual(paths(), ['GET tickets/by-code/SOP-00007']);
  });

  // What an assistant is, of one space only: the API refuses its session and then its login, as with a wrong password.
  test('when it was the only one of the user, the refused login says it may be that', async () => {
    fails(await refusedAfter(() => api.suspendSpace('acme')), 'rechazó el ingreso', '(HTTP 401)', 'siga en el espacio "acme"', 'suspendido');
    assert.deepEqual(paths(), ['GET tickets/by-code/SOP-00007', 'POST auth/login']);
  });

  test('a space its user is not in is told at the login', async () => {
    const mcp = await mcpWith({ SUPPORT_SPACE: 'acme' });
    fails(await mcp.call('buscar_casos'), 'no puede trabajar en el espacio "acme"', 'mal escrito', 'SUPPORT_SPACE');
    assert.deepEqual(paths(), ['POST auth/login']);
  });
});

test('a 403 is passed on as it is and never asked again', async () => {
  const mcp = await mcpWith();
  ok(await mcp.call('ver_caso', { caso: '7' }));
  api.requests.length = 0;
  api.answerNext('POST', 'companies', 403, { message: 'Solo un administrador puede hacer esto.', error: 'Forbidden', statusCode: 403 });
  const result = await mcp.call('crear_empresa', { nombre: 'Cliente nuevo' });
  assert.deepEqual([result.isError, result.text], [true, 'Error: Solo un administrador puede hacer esto.']);
  assert.deepEqual(paths(), ['POST companies']);
});

test('two servers at once, each with the file of its space, never see nor touch the other one', async () => {
  const servers = [];
  for (const [slug, name] of [['acme', 'Acme Norte'], ['beta', 'Equipo Beta']]) {
    const username = `asistente-${slug}`;
    api.addMember(slug, username, `clave-${slug}`);
    servers.push({ slug, name, mcp: await mcpOfFile(`soporte-${slug}.env`, [`MCP_USERNAME=${username}`, `MCP_PASSWORD=clave-${slug}`, `MCP_SPACE=${slug}`]) });
  }
  await Promise.all(
    servers.map(async ({ name, mcp }) => {
      const own = `Cliente de ${name}`;
      assert.equal(ok(await mcp.call('ver_caso', { caso: 'SOP-00007' })).empresa, own);
      const created = ok(await mcp.call('crear_caso', { empresa: own, descripcion: `Registrado en ${name}` }));
      assert.deepEqual([created.codigo, created.empresa], ['SOP-00008', own]);
      ok(await mcp.call('cerrar_caso', { caso: 'SOP-00008', respuesta_cliente: `Para ${name}` }));
      assert.deepEqual(ok(await mcp.call('buscar_casos')).casos.map((c) => c.empresa), [own, own]);
    }),
  );
  for (const { slug, name } of servers) {
    assert.deepEqual(
      api.dataOf(slug).tickets.map((t) => [t.code, t.status, t.customerReply]),
      [
        ['SOP-00007', 'PENDING', null],
        ['SOP-00008', 'RESOLVED', `Para ${name}`],
      ],
    );
  }
  assert.deepEqual(api.dataOf(FIRST_SPACE).tickets.map((t) => t.code), ['SOP-00007', 'SOP-00012']);
  // A company of one space is not there for the other.
  const [acme] = servers;
  fails(await acme.mcp.call('crear_caso', { empresa: 'Cliente de Equipo Beta', descripcion: 'Algo' }), 'No existe la empresa "Cliente de Equipo Beta"');
});

test('a file of SUPPORT_ENV_FILE that is not there is told, not taken for one without a password', async () => {
  const missing = join(dir, 'no-existe.env');
  const mcp = await startMcp({ SUPPORT_API_URL: api.url, SUPPORT_ENV_FILE: missing });
  started.push(mcp);
  fails(await mcp.call('buscar_casos'), 'Falta la contraseña', `El archivo de SUPPORT_ENV_FILE no existe: "${missing}"`);
  assert.deepEqual(paths(), []);
});

// The own guide of a team is not under version control: these servers run from a copy of the folders
// they read it from, with the dependencies of this one.
describe('the style guide of leer_guia', () => {
  const MCP_DIR = resolve(import.meta.dirname, '..');
  let copy;

  before(async () => {
    copy = join(dir, 'proyecto');
    await mkdir(join(copy, 'mcp'), { recursive: true });
    await mkdir(join(copy, 'api', 'assets'), { recursive: true });
    for (const name of ['server.mjs', 'GUIA.md', 'package.json']) await cp(join(MCP_DIR, name), join(copy, 'mcp', name));
    await symlink(join(MCP_DIR, 'node_modules'), join(copy, 'mcp', 'node_modules'), 'junction');
    await writeFile(join(copy, 'api', 'assets', 'estilo-respuestas.md'), 'Guía general del proyecto.');
  });

  const ownGuide = (text) => writeFile(join(copy, 'api', 'assets', 'estilo-respuestas.local.md'), text);
  /** What follows the rules in `leer_guia`, of a server of the copy. */
  async function styleOf(env = {}) {
    const mcp = await startMcpOn(api, env, join(copy, 'mcp'));
    started.push(mcp);
    const result = await mcp.call('leer_guia');
    assert.equal(result.isError, false, result.text);
    const resource = await mcp.client.readResource({ uri: 'soporte://guia' });
    assert.equal(resource.contents[0].text, result.text);
    return result.text.split('\n\n---\n\n').at(-1);
  }
  const TITLE = '# Guía de estilo para mensajes al cliente';

  test('with no guide of the team, it is the general one everywhere and nothing is asked', async () => {
    await ownGuide(' \n');
    for (const env of [{}, { SUPPORT_SPACE: 'acme' }]) assert.equal(await styleOf(env), `${TITLE}\n\nGuía general del proyecto.`);
    assert.deepEqual(paths(), []);
  });

  test('with a single space, the one of the team is read as always, also while the API is off', async () => {
    await ownGuide('Guía del equipo anfitrión.');
    api.reset();
    assert.equal(await styleOf(), `${TITLE}\n\nGuía del equipo anfitrión.`);
    assert.equal(await styleOf({ SUPPORT_API_URL: 'http://127.0.0.1:9/api' }), `${TITLE}\n\nGuía del equipo anfitrión.`);
    api.state.beforeSpaces = true;
    assert.equal(await styleOf(), `${TITLE}\n\nGuía del equipo anfitrión.`);
    // The web of the application is there, and answers for an API that is not.
    const proxy = createServer((_, res) => res.writeHead(502, { 'Content-Type': 'text/html' }).end('<h1>502</h1>'));
    await new Promise((ready) => proxy.listen(0, '127.0.0.1', ready));
    try {
      assert.equal(await styleOf({ SUPPORT_API_URL: `http://127.0.0.1:${proxy.address().port}/api` }), `${TITLE}\n\nGuía del equipo anfitrión.`);
    } finally {
      proxy.closeAllConnections();
      await new Promise((closed) => proxy.close(closed));
    }
  });

  test('the one of the team is only for the default space, and the answer says which one applies', async () => {
    await ownGuide('Guía del equipo anfitrión.');
    api.addMember('acme');
    const other = await styleOf({ SUPPORT_SPACE: 'acme' });
    assert.match(other, /En este espacio vale la guía general/);
    assert.ok(other.endsWith('Guía general del proyecto.'), other);
    assert.ok(!other.includes('Guía del equipo anfitrión.'), other);
    // An API that cannot say it: a space that was named may be another one.
    const unknown = await styleOf({ SUPPORT_SPACE: 'acme', SUPPORT_API_URL: 'http://127.0.0.1:9/api' });
    assert.match(unknown, /No se pudo saber si este espacio es el predeterminado/);
    assert.ok(unknown.endsWith('Guía general del proyecto.'), unknown);

    const host = await styleOf({ SUPPORT_SPACE: FIRST_SPACE });
    assert.match(host, /vale solo en este espacio, el predeterminado/);
    assert.ok(host.endsWith('Guía del equipo anfitrión.'), host);
  });

  /** The general guide, with the notice of a login that says no space. */
  function unknownSpace(text) {
    assert.match(text, /No se pudo saber si este espacio es el predeterminado.*lee esta guía otra vez/);
    assert.ok(text.endsWith('Guía general del proyecto.'), text);
    assert.ok(!text.includes('Guía del equipo anfitrión.'), text);
  }

  test('who is in several spaces and named none does not get the one of the host, whose space may not be any of them', async () => {
    await ownGuide('Guía del equipo anfitrión.');
    api.removeMembership(FIRST_SPACE);
    api.addMember('acme');
    api.addMember('beta');
    unknownSpace(await styleOf());
  });

  test('nor does who is refused: one whose space is suspended, or with a wrong password', async () => {
    await ownGuide('Guía del equipo anfitrión.');
    api.removeMembership(FIRST_SPACE);
    api.addMember('acme');
    api.suspendSpace('acme');
    unknownSpace(await styleOf());
    unknownSpace(await styleOf({ SUPPORT_PASSWORD: 'otra-clave' }));
  });

  test('who is moved to another space never gets the one of the host there, nor loses it where it was', async () => {
    await ownGuide('Guía del equipo anfitrión.');
    api.removeMembership(FIRST_SPACE);
    api.addMember('beta');
    const mcp = await startMcpOn(api, {}, join(copy, 'mcp'));
    started.push(mcp);
    ok(await mcp.call('buscar_casos'));
    api.removeMembership('beta');
    api.addMember('acme');
    api.expireTokens();
    fails(await mcp.call('buscar_casos'), 'cambió de espacio');
    const { text } = await mcp.call('leer_guia');
    assert.ok(text.endsWith('Guía general del proyecto.'), text);
  });

  test('so it is for who did not name the space', async () => {
    await ownGuide('Guía del equipo anfitrión.');
    assert.ok((await styleOf()).endsWith('Guía del equipo anfitrión.'));
    api.removeMembership(FIRST_SPACE);
    api.addMember('beta');
    assert.ok((await styleOf()).endsWith('Guía general del proyecto.'));
  });
});
