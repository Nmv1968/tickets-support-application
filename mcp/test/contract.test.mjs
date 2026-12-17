// Keeps server.mjs and the fake API of these tests honest against the real API: reads the source of
// api/src as text and checks that the routes, parameters, fields and answer shapes they rely on are
// still there. A change in the API that breaks the MCP server fails here instead of in use.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { FIRST_SPACE, TEST_PASSWORD, TEST_USERNAME, listItem, seed, startFakeApi } from './fake-api.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');
const API_SRC = join(ROOT, 'api', 'src');
/** A file of the repository, its line ends turned into \n whatever the checkout left. */
const read = (...path) => readFileSync(join(ROOT, ...path), 'utf8').replace(/\r\n/g, '\n');
const SERVER = read('mcp', 'server.mjs');
const FAKE = read('mcp', 'test', 'fake-api.mjs');
/**
 * The source of the cases in the API, file after file: the input of a case, the filters of the
 * list and the shapes of its answers are each in a file of their own in api/src/tickets.
 */
const TICKETS_SOURCES = readdirSync(join(API_SRC, 'tickets'))
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
  .sort()
  .map((file) => read('api', 'src', 'tickets', file));
const TICKETS = TICKETS_SOURCES.join('\n');

/** The text from `start` up to the first `end` after it. */
function block(text, start, end) {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `"${start}" not found`);
  const to = text.indexOf(end, from + start.length);
  assert.ok(to >= 0, `end of "${start}" not found`);
  return text.slice(from + start.length, to);
}

const all = (text, regex) => [...text.matchAll(regex)].map((m) => m[1]);
const sorted = (values) => [...new Set(values)].sort();

/**
 * A route with its parameters unnamed, so that routes written in different places compare: the
 * "tickets/by-code/:code" of the API is the "tickets/by-code/${encodeURIComponent(code)}" of server.mjs.
 */
const unnamed = (route) => route.replace(/\$\{[^}]+\}|:\w+/g, ':param');

/** "METHOD path" of every route of the API with its parameters unnamed, e.g. "POST tickets/:param/notes". */
function apiRoutes() {
  const routes = new Set();
  const files = readdirSync(API_SRC, { recursive: true }).filter((file) => String(file).endsWith('.controller.ts'));
  for (const file of files) {
    const source = read('api', 'src', String(file));
    for (const part of source.split('@Controller(').slice(1)) {
      const prefix = /^\s*(?:'([^']*)')?\s*\)/.exec(part)?.[1] ?? '';
      for (const [, method, sub = ''] of part.matchAll(/@(Get|Post|Patch|Put|Delete)\(\s*(?:'([^']*)')?\s*\)/g)) {
        routes.add(`${method.toUpperCase()} ${unnamed([prefix, sub].filter(Boolean).join('/'))}`);
      }
    }
  }
  return routes;
}

/**
 * Field names of a TypeScript class, interface or object type: the `name?:`, `name!:` or `name:`
 * whose type closes the line, after any decorators (whose messages may hold colons too).
 */
const fields = (source) => sorted(all(source, /(\w+)[?!]?:[^:\n]*;[ \t]*$/gm));

/** The keys of the object a DTO function of api/src/tickets returns, without the nested ones. */
const dtoKeys = (name) => all(block(TICKETS, `function ${name}(`, '\n}\n'), /^ {4}(\w+):/gm);

/** Values of a `const NAME = { label: 'VALUE', ... }` of server.mjs. */
const serverValues = (name) => all(block(SERVER, `const ${name} = {`, '};'), /:\s*'(\w+)'/g);

describe('routes', () => {
  const routes = apiRoutes();

  test('the API source has the routes it is expected to have', () => {
    assert.ok(routes.size > 20, `only ${routes.size} routes read from api/src: the reading broke`);
  });

  test('every route server.mjs calls exists in the API', () => {
    const used = all(SERVER, /api\('(\w+',\s*['`][^'`]+)['`]/g).map((call) => {
      const [method, path] = call.split(/',\s*['`]/);
      return `${method} ${unnamed(path)}`;
    });
    const login = /request\(`\$\{API_URL\}\/([^`]+)`,\s*\{\s*method: '(\w+)'/.exec(SERVER);
    used.push(`${login[2]} ${login[1]}`);
    assert.ok(used.length >= 14, `only ${used.length} calls read from server.mjs: the reading broke`);
    for (const route of used) assert.ok(routes.has(route), `server.mjs calls ${route}, which is not in api/src`);
  });

  test('every route the fake API answers exists in the API', () => {
    const answered = all(FAKE, /case '((?:GET|POST|PATCH|PUT|DELETE) [^']+)'/g);
    assert.ok(answered.length >= 15);
    for (const route of answered) assert.ok(routes.has(unnamed(route)), `the fake answers ${route}, which is not in api/src`);
  });

  test('a case is looked up by its code, with the answer of GET /tickets/:id', () => {
    assert.ok(routes.has('GET tickets/by-code/:param'));
    const controller = read('api', 'src', 'tickets', 'tickets.controller.ts');
    assert.match(controller, /@Get\('by-code\/:code'\)\s+getByCode\(.*\): Promise<TicketDetailDto> \{/);
    assert.match(controller, /@Get\(':id'\)\s+get\(.*\): Promise<TicketDetailDto> \{/);
    assert.match(SERVER, /api\('GET', `tickets\/by-code\/\$\{encodeURIComponent\(code\)\}`\)/);
  });

  test('server.mjs writes a code as the API does, and knows the 404 of a route the API does not have', () => {
    /** The template literal a function `name(number)` of `source` returns. */
    const template = (source, name) => {
      const found = new RegExp(`function ${name}\\(number(?:: number)?\\)(?:: string)? \\{\\s*return (\`[^\`]+\`);`).exec(source)?.[1];
      assert.ok(found, `${name} not found`);
      return found;
    };
    const labels = read('api', 'src', 'common', 'labels.ts');
    const api = template(labels, 'ticketCode');
    assert.equal(template(SERVER, 'caseCode'), api);
    assert.equal(template(FAKE, 'ticketCode'), api);
    // The fake reads a code as the route by code does.
    const parser = (source) => /function parseTicketCode\(text(?:: string)?\)(?:: number \| null)? \{\s*const match = (\/.+\/\w*)\.exec\(/.exec(source)?.[1];
    assert.ok(parser(labels), 'parseTicketCode not found');
    assert.equal(parser(FAKE), parser(labels));

    // An API from before spaces answers it for the route by code: server.mjs then reads the case by its id.
    const noRoute = /export const NO_ROUTE_MESSAGE = ('[^']+');/.exec(read('api', 'src', 'common', 'route-errors.filter.ts'))?.[1];
    assert.ok(noRoute, 'NO_ROUTE_MESSAGE not found');
    assert.ok(SERVER.includes(`const NO_ROUTE = ${noRoute};`));
    assert.ok(FAKE.includes(`const NO_ROUTE_MESSAGE = ${noRoute};`));
  });
});

describe('permissions', () => {
  // The assistant is always an agent (docs/multi-tenant.md 4): without one of these, a tool would be
  // refused what it has always done.
  test('the role of the assistant may do what the tools do', () => {
    const agent = all(block(read('api', 'src', 'common', 'permissions.ts'), '  AGENT: [', ']'), /'([\w.]+)'/g);
    assert.ok(agent.length >= 5, 'the reading of SYSTEM_PERMISSIONS broke');
    for (const permission of ['casos.ver', 'casos.editar', 'casos.cerrar', 'casos.archivar', 'catalogos.editar']) {
      assert.ok(agent.includes(permission), `Agente has no "${permission}"`);
    }
  });

  test('the refusal GUIA.md quotes is the one the API gives an agent', () => {
    const message = /ADMIN_ONLY_MESSAGE = '([^']+)'/.exec(read('api', 'src', 'common', 'auth.ts'))?.[1];
    assert.ok(message, 'ADMIN_ONLY_MESSAGE not found');
    assert.ok(read('mcp', 'GUIA.md').includes(`"${message}"`), `GUIA.md does not quote "${message}"`);
  });
});

describe('the space of a request', () => {
  const errors = read('api', 'src', 'spaces', 'space-errors.ts');
  const session = read('api', 'src', 'auth', 'session.dto.ts');
  /** What an `export const NAME = '...'` of space-errors.ts holds. */
  const value = (name) => {
    const found = new RegExp(`export const ${name} = '([^']+)';`).exec(errors)?.[1];
    assert.ok(found, `${name} not found`);
    return found;
  };

  test('the login takes it by its slug, and every other route in X-Space', () => {
    assert.ok(fields(block(read('api', 'src', 'auth', 'auth.controller.ts'), 'class LoginDto {', '\n}\n')).includes('space'));
    assert.match(SERVER, /JSON\.stringify\(\{ username: USERNAME, password: PASSWORD, space: SPACE \}\)/);
    assert.match(read('api', 'src', 'common', 'auth.ts'), /req\.headers\['x-space'\]/);
    assert.match(SERVER, /'X-Space': space/);
    assert.match(SERVER, /space: requestSpace\(\)/);
  });

  test('server.mjs takes for a slug what the API does', () => {
    const slug = (source) => /const SLUG = (\/.+\/);/.exec(source)?.[1];
    assert.ok(slug(SERVER));
    assert.equal(slug(SERVER), slug(read('api', 'src', 'admin', 'admin.dto.ts')));
  });

  test('the answers that need a space, or have none to give, keep their code', () => {
    for (const name of ['SPACE_REQUIRED', 'SPACE_NOT_FOUND']) {
      assert.ok(SERVER.includes(`const ${name} = '${value(name)}';`), name);
      assert.ok(FAKE.includes(`const ${name}_MESSAGE = '${value(`${name}_MESSAGE`)}';`), `${name}_MESSAGE`);
      assert.ok(FAKE.includes(`${name}_MESSAGE, '${value(name)}'`), `the fake answers ${name}_MESSAGE with its code`);
    }
    assert.match(errors, /class SpaceRequiredException extends ConflictException/);
    assert.match(errors, /class SpaceNotFoundException extends NotFoundException/);
    assert.match(errors, /\(\{ message, error, statusCode, code \}\)/);
  });

  test('the login of the fake answers what the API does, with one space and with several', async () => {
    const api = await startFakeApi();
    try {
      const login = async () => {
        const body = JSON.stringify({ username: TEST_USERNAME, password: TEST_PASSWORD });
        return (await fetch(`${api.url}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).json();
      };
      const one = await login();
      api.addSpace('acme', 'Acme Norte');
      api.addMember('acme');
      const several = await login();
      const declared = fields(block(session, 'export interface SessionAnswer {', '\n}\n'));
      assert.deepEqual(sorted(Object.keys(several)), declared);
      assert.deepEqual(sorted(Object.keys(one)), declared.filter((key) => key !== 'spaces'));
      assert.deepEqual([one.space.slug, one.multiSpace, several.space, several.multiSpace], [FIRST_SPACE, false, null, true]);
      const access = read('api', 'src', 'spaces', 'access.ts');
      assert.deepEqual(sorted(Object.keys(several.spaces[0])), fields(block(access, 'export interface SpaceSummary {', '\n}\n')));
      assert.match(access, /space: \{ id: number; slug: string; name: string \} \| null;/);
      assert.deepEqual(sorted(Object.keys(one.space)), ['id', 'name', 'slug']);
    } finally {
      await api.close();
    }
  });

  // Which style guide `leer_guia` gives (docs/multi-tenant.md, Q11).
  test('the login says whether the space is the default one', () => {
    assert.match(SERVER, /answer\.defaultSpace/);
    assert.ok(fields(block(session, 'export interface SessionAnswer {', '\n}\n')).includes('defaultSpace'));
  });

  // "Mis casos": the login says who its user is, and a responsible which user it is linked to, by the same id.
  test('the login answers the id of its user, and a responsible the id of the user it is linked to', () => {
    assert.match(block(session, 'export interface SessionAnswer {', '\n}\n'), /^\s+user: AuthUser;$/m);
    assert.ok(fields(block(read('api', 'src', 'common', 'auth.ts'), 'export interface AuthUser extends SpaceAccess {', '\n}\n')).includes('id'));
    // Of a superadmin who is not a member of the space, no link counts, as in the web (`Catalogs.mine`).
    assert.match(SERVER, /userId = answer\.user\?\.viaSuperadmin \? undefined : answer\.user\?\.id;/);
    assert.ok(fields(block(read('api', 'src', 'spaces', 'access.ts'), 'export interface SpaceAccess {', '\n}\n')).includes('viaSuperadmin'));
    assert.match(block(read('api', 'src', 'assignees', 'assignees.service.ts'), 'export interface AssigneeDto ', '\n}'), /^\s+userId: number \| null;$/m);
    assert.match(SERVER, /person\.userId === userId/);
  });

  test('server.mjs reads the file the console gives for the assistant of a space', () => {
    const file = read('web', 'src', 'app', 'pages', 'console', 'assistant-credentials-dialog.ts');
    const names = all(file, /(MCP_[A-Z]+)=\$\{/g);
    assert.deepEqual(sorted(names), ['MCP_PASSWORD', 'MCP_SPACE', 'MCP_USERNAME']);
    for (const name of names) assert.ok(SERVER.includes(`fileEnv.${name}`), `server.mjs does not read ${name}`);
  });
});

describe('parameters and bodies', () => {
  test('the query parameters of buscar_casos are filters of the list of cases', () => {
    const sent = all(block(SERVER, "api('GET', 'tickets', {", '});'), /^\s+(\w+)[,:]/gm).filter((name) => name !== 'query');
    assert.ok(sent.length >= 12, `only ${sent.length} parameters read from server.mjs`);
    const filters = fields(block(TICKETS, 'export type TicketFilters = {', '\n};'));
    const parse = block(TICKETS, 'export function parseTicketFilters(', '\n}\n');
    for (const name of sent) {
      assert.ok(filters.includes(name), `buscar_casos sends "${name}", not a field of TicketFilters`);
      assert.ok(parse.includes(`'${name}'`) || parse.includes(`query.${name}`), `parseTicketFilters does not read "${name}"`);
    }
  });

  test('the values server.mjs sends for those parameters are the ones the API takes', () => {
    const promises = all(block(TICKETS, 'const PROMISE_FILTERS', ';'), /'(\w+)'/g);
    assert.deepEqual(sorted(serverValues('PROMISE_FILTER')), sorted(promises));
    const archived = all(block(TICKETS, 'const ARCHIVED_FILTERS', ';'), /'(\w+)'/g);
    assert.deepEqual(sorted(serverValues('ARCHIVED_FILTER')), sorted(archived));
    const parse = block(TICKETS, 'export function parseTicketFilters(', '\n}\n');
    assert.match(parse, /oneOf\('assignee', \['none'\]/);
    // `mios` sends the id of a responsible: the API has no word of its own for "mine", and drops a value it does not know.
    assert.match(parse, /assignee: oneOf\('assignee', \['none'\] as const\) \?\? int\('assignee'\),/);
    assert.match(parse, /text\('overdue'\) === '1'/);
    assert.match(parse, /text\('stale'\) === '1'/);
    assert.match(SERVER, /overdue: args\.solo_vencidos \? '1'/);
  });

  test('the modules are read with ?all=1 for the inactive ones', () => {
    const catalog = read('api', 'src', 'catalog', 'catalog.controller.ts');
    assert.match(catalog, /@Query\('all'\) all/);
    assert.match(catalog, /all === '1'/);
    assert.match(SERVER, /api\('GET', 'modules', \{ query: \{ all: 1 \} \}\)/);
  });

  test('the fields server.mjs writes on a case are fields of TicketInput', () => {
    const input = fields(block(TICKETS, 'export class TicketInput {', '\n}\n'));
    const created = all(block(SERVER, "api('POST', 'tickets', {", '});'), /^\s+(\w+):/gm).filter((name) => name !== 'body');
    const updated = all(SERVER, /body\.(\w+) = /g);
    const closed = all(block(SERVER, "body: { status: 'RESOLVED'", '}'), /(\w+):/g);
    assert.ok(created.length >= 12 && updated.length >= 12, 'the reading of server.mjs broke');
    for (const name of [...created, ...updated, 'status', ...closed]) assert.ok(input.includes(name), `server.mjs writes "${name}", not a field of TicketInput`);
  });

  test('the bodies of the catalogs, the notes, the files and the login', () => {
    const expected = [
      ['api/src/companies/companies.service.ts', 'export class CompanyInput {', ['name']],
      ['api/src/assignees/assignees.service.ts', 'export class AssigneeInput {', ['name']],
      ['api/src/support-types/support-types.service.ts', 'export class SupportTypeInput {', ['name', 'color']],
      ['api/src/catalog/modules.service.ts', 'export class ModuleInput {', ['name', 'parentId']],
      ['api/src/tickets/tickets.controller.ts', 'export class NoteDto {', ['text']],
      ['api/src/auth/auth.controller.ts', 'class LoginDto {', ['username', 'password']],
    ];
    for (const [file, start, names] of expected) {
      const declared = fields(block(read(...file.split('/')), start, '\n}\n'));
      for (const name of names) assert.ok(declared.includes(name), `${start} has no "${name}"`);
    }
    // The login answers with the token who does not say it is the web (`X-Soporte-Client: web`), as server.mjs does not.
    assert.match(read('api', 'src', 'auth', 'auth.controller.ts'), /async login\(.*\): Promise<SessionAnswer> \{/);
    assert.ok(fields(block(read('api', 'src', 'auth', 'session.dto.ts'), 'export interface SessionAnswer {', '\n}\n')).includes('token'));
    assert.match(read('api', 'src', 'common', 'own-site.ts'), /WEB_CLIENT = 'web'/);
    assert.match(SERVER, /^const CLIENT = 'mcp\/2';/m);
    assert.match(read('api', 'src', 'tickets', 'attachments.controller.ts'), /FilesInterceptor\('files'/);
    assert.match(SERVER, /form\.append\('files'/);
  });

  test('the files server.mjs attaches fit the limits of the API, per file and per request', () => {
    const controller = read('api', 'src', 'tickets', 'attachments.controller.ts');
    // The constants of the limits may live in another file of the module.
    const tickets = TICKETS_SOURCES;
    /** The number `expression` stands for in `sources`: `15 * 1024 * 1024`, or a `const` set to one. */
    const number = (sources, expression) => {
      const constant = new RegExp(`const ${expression}(?::\\s*\\w+)?\\s*=\\s*([\\d\\s*_]+);`);
      const text = /^[A-Za-z_]\w*$/.test(expression) ? sources.map((source) => constant.exec(source)?.[1]).find(Boolean) : expression;
      assert.ok(text, `the value of ${expression} not found`);
      const factors = text.split('*').map((factor) => Number(factor.trim().replace(/_/g, '')));
      assert.ok(factors.every(Number.isFinite), `${expression} is not a number: ${text}`);
      return factors.reduce((product, factor) => product * factor, 1);
    };
    const size = /fileSize:\s*([\w\s*]+?)\s*[,}]/.exec(controller)?.[1];
    const count = /FilesInterceptor\('files',\s*([\w\s*]+?)\s*[,)]/.exec(controller)?.[1];
    assert.ok(size && count, 'the limits of FilesInterceptor not found in attachments.controller.ts');
    assert.equal(number([SERVER], 'MAX_FILE_BYTES'), number([controller, ...tickets], size));
    assert.equal(number([SERVER], 'MAX_FILES'), number([controller, ...tickets], count));
    assert.match(SERVER, /rutas: z\.array\(z\.string\(\)\)\.min\(1\)\.max\(MAX_FILES\)/);
  });

  test('the status and priority values are the enums of the database', () => {
    const schema = read('api', 'prisma', 'schema.prisma');
    const enumValues = (name) => all(block(schema, `enum ${name} {`, '}'), /^\s*(\w+)\s*$/gm);
    assert.deepEqual(sorted(serverValues('STATUS')), sorted(enumValues('TicketStatus')));
    assert.deepEqual(sorted(serverValues('PRIORITY')), sorted(enumValues('Priority')));
  });
});

describe('answers of the fake API', () => {
  const data = seed();
  const [detail] = data.tickets;

  test('a case has the fields of detailDto, and in a list those of listDto', () => {
    assert.deepEqual(sorted(Object.keys(detail)), sorted([...dtoKeys('baseDto'), ...dtoKeys('detailDto')]));
    assert.deepEqual(sorted(Object.keys(listItem(detail))), sorted([...dtoKeys('baseDto'), ...dtoKeys('listDto')]));
  });

  // The routes go by the id, people by the code: the tests of the tools would not tell one from the
  // other if they were the same.
  test('a case has a number apart from its id, and its code is made of the number', () => {
    assert.match(block(TICKETS, 'function baseDto(', '\n}\n'), /number: t\.number,\s+(?:\/\*\*.*\*\/\s+)?code: ticketCode\(t\.number\),/);
    for (const t of data.tickets) {
      assert.notEqual(t.id, t.number);
      assert.equal(t.code, `SOP-${String(t.number).padStart(5, '0')}`);
    }
    assert.notEqual(data.nextId, data.nextNumber);
  });

  // As its support types: the server sends their ids, and reads their names.
  test('the responsibles of a case are a list: ids in TicketInput, entries with their name in the answer', () => {
    const input = block(TICKETS, 'export class TicketInput {', '\n}\n');
    assert.match(input, /@IsArray\(\)[^;]*?assigneeIds\?: number\[\];/);
    assert.doesNotMatch(input, /assigneeId\?:/);
    assert.match(TICKETS, /assignees: \{ select: \{ assignee: \{ select: \{ id: true, name: true \} \} \} \}/);
    assert.match(block(TICKETS, 'function baseDto(', '\n}\n'), /assignees: byName\(/);
    assert.deepEqual(sorted(Object.keys(detail.assignees[0])), ['id', 'name']);
    assert.match(SERVER, /responsables: t\.assignees\.map\(\(person\) => person\.name\)/);
  });

  test('the notes and attachments of a case have the fields of detailDto', () => {
    const detailDto = block(TICKETS, 'function detailDto(', '\n}\n');
    const notes = all(block(detailDto, 'notes: t.notes.map((n) => ({', '}))'), /(\w+):/g);
    const attachments = all(block(detailDto, 'attachments: t.attachments.map((a) => ({', '}))'), /(\w+):/g);
    assert.deepEqual(sorted(Object.keys(detail.notes[0])), sorted(notes));
    assert.deepEqual(sorted(Object.keys(detail.attachments[0])), sorted(attachments));
  });

  test('the catalogs have the fields of their DTOs', () => {
    // The companies, the responsibles and the support types answer an entry of a catalog of names,
    // the support types with fields of their own besides.
    const NAMED = 'common/named-catalog.ts';
    /** The fields of the DTO `name` of a file of api/src: its own, and those of the DTO it is or extends. */
    const dto = (file, name) => {
      const source = read('api', 'src', ...file.split('/'));
      const alias = `export type ${name} = `;
      if (source.includes(alias)) return dto(NAMED, block(source, alias, ';'));
      const head = block(source, `export interface ${name} `, '{');
      const base = head.replace('extends', '').trim();
      const own = fields(block(source, `export interface ${name} ${head}{`, '\n}'));
      return sorted([...own, ...(base ? dto(NAMED, base) : [])]);
    };
    assert.deepEqual(dto('companies/companies.service.ts', 'CompanyDto'), dto(NAMED, 'NamedEntryDto'));
    assert.deepEqual(sorted(Object.keys(data.companies[0])), dto('companies/companies.service.ts', 'CompanyDto'));
    assert.deepEqual(sorted(Object.keys(data.assignees[0])), dto('assignees/assignees.service.ts', 'AssigneeDto'));
    assert.deepEqual(sorted(Object.keys(data.supportTypes[0])), dto('support-types/support-types.service.ts', 'SupportTypeDto'));
    assert.ok(dto('support-types/support-types.service.ts', 'SupportTypeDto').includes('color'));
    assert.deepEqual(sorted(Object.keys(data.modules[0])), dto('catalog/modules.service.ts', 'ModuleDto'));
  });
});
