// A stand-in for the support API, for the tests of the MCP server. It answers the routes
// server.mjs uses with data kept in memory, in the shapes of the real DTOs (api/src), and records
// every request so a test can check what the MCP server sent. contract.test.mjs checks that the
// shapes and the routes still match the API.
//
// It starts with one space, as an installation does, and the user of the tests is in it, with a person
// of the team whom a responsible is linked to (PERSON_USERNAME). `addSpace`
// makes more, each with data of its own, `addMember` and `removeMembership` say who is in each, and
// `suspendSpace` closes one. As in the API, a token says who the user is and never where: the space of a
// request is the one of `X-Space`, or the only one its user can go in to.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

export const TEST_USERNAME = 'asistente-pruebas';
export const TEST_PASSWORD = 'clave-de-pruebas';
/**
 * A person of the team who gives the MCP server their own account instead of the one of the assistant: the
 * user the responsible "Mario Ruiz" of the first space is linked to. The user of the tests is linked to none.
 */
export const PERSON_USERNAME = 'mario.ruiz';
export const PERSON_PASSWORD = 'clave-de-mario';
/** The space the fake starts with: the one of an installation that never made another. */
export const FIRST_SPACE = 'espacio-1';

/** Lowercase without accents, as the API compares catalog names (`searchKey`). */
function key(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const byActiveThenName = (a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, 'es');

/** A real PNG of one pixel: what the seed case keeps as its screenshot. */
export const PNG_PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

/** The code of the case with this number, as the API writes it (`ticketCode` of api/src/common/labels.ts). */
function ticketCode(number) {
  return `SOP-${String(number).padStart(5, '0')}`;
}

/**
 * The number a code names, or null for a text that is not a code, as the API reads it
 * (`parseTicketCode` of api/src/common/labels.ts).
 */
function parseTicketCode(text) {
  const match = /^(?:sop-?)?0*(\d{1,9})$/i.exec(text.trim());
  const number = match ? Number(match[1]) : 0;
  return number > 0 ? number : null;
}

/** The 404 of the API for a path it has no route for (`NO_ROUTE_MESSAGE` of api/src/common/route-errors.filter.ts). */
const NO_ROUTE_MESSAGE = 'La ruta no existe.';

/** The answers of the API about the space of a request (api/src/spaces/space-errors.ts). */
const SPACE_REQUIRED_MESSAGE = 'Elige un espacio para continuar.';
const SPACE_NOT_FOUND_MESSAGE = 'Ese espacio no existe o no tienes acceso a él.';

/**
 * The catalogs and cases every test starts from. Invented names only. The id of a case and its
 * number are never the same, as in a space that numbers its cases with a counter: SOP-00007 has the
 * id 107, SOP-00012 the id 112, and the next case is SOP-00021 with the id 121.
 */
export function seed() {
  const modules = [
    { id: 1, name: 'Ventas', parentId: null, active: true },
    { id: 2, name: 'Notas de crédito', parentId: 1, active: true },
    { id: 3, name: 'Inventario', parentId: null, active: true },
    { id: 4, name: 'Nómina', parentId: null, active: false },
    { id: 5, name: 'Cotizaciones', parentId: 1, active: false },
  ];
  const data = {
    // CompanyDto
    companies: [
      { id: 1, name: 'Acme Industrial S.A.', active: true, tickets: 1 },
      { id: 2, name: 'Acme Logística', active: true, tickets: 0 },
      { id: 3, name: 'Ferretería Andina', active: true, tickets: 1 },
      { id: 4, name: 'Acme Antigua', active: false, tickets: 0 },
      { id: 5, name: 'Panadería El Trigo', active: true, tickets: 0 },
    ],
    // AssigneeDto. Mario Ruiz is linked to the user of PERSON_USERNAME.
    assignees: [
      { id: 1, name: 'María Pérez', userId: null, userName: null, active: true, tickets: 1 },
      { id: 2, name: 'Mario Ruiz', userId: 12, userName: 'Mario Ruiz', active: true, tickets: 0 },
      { id: 3, name: 'Lucía Gómez', userId: null, userName: null, active: false, tickets: 0 },
      { id: 4, name: 'Cliente', userId: null, userName: null, active: true, tickets: 0 },
    ],
    // SupportTypeDto
    supportTypes: [
      { id: 1, name: 'Falla del sistema', color: '#dc2626', active: true, tickets: 1 },
      { id: 2, name: 'Capacitación', color: '#2563eb', active: true, tickets: 0 },
      { id: 3, name: 'Migración', color: '#64748b', active: false, tickets: 1 },
    ],
    // ModuleDto
    modules: modules.map((m) => ({ ...m, fullName: m.parentId ? `${modules.find((p) => p.id === m.parentId).name} > ${m.name}` : m.name })),
    tickets: [],
    // Two counters, as the API has: the id comes from the sequence of the table, the number from the space.
    nextId: 121,
    nextNumber: 21,
    // The content of each attachment, by its id: what GET attachments/:id answers.
    files: new Map([[1, { mime: 'image/png', bytes: PNG_PIXEL }]]),
  };
  data.tickets.push(
    ticket(data, {
      id: 107,
      number: 7,
      date: '2026-11-10',
      time: '09:15',
      companyId: 1,
      description: 'No se puede emitir una nota de crédito.',
      status: 'UNRESOLVED',
      assigneeIds: [1],
      supportTypeIds: [1, 3],
      priority: 'HIGH',
      estimatedMinutes: 60,
      moduleId: 2,
      dueAt: '2026-11-11T09:15:00.000Z',
      promisedDate: '2026-11-13',
      promiseState: 'today',
      overdue: true,
      notes: [
        { id: 2, text: 'Se revisó el log del servidor.', authorName: 'Ana Torres', createdAt: '2026-11-11T10:00:00.000Z' },
        { id: 1, text: 'El error aparece al guardar.', authorName: 'Ana Torres', createdAt: '2026-11-10T09:20:00.000Z' },
      ],
      attachments: [{ id: 1, filename: 'captura.png', mime: 'image/png', size: PNG_PIXEL.length, createdAt: '2026-11-10T09:20:00.000Z' }],
    }),
    ticket(data, {
      id: 112,
      number: 12,
      date: '2026-10-02',
      companyId: 3,
      description: 'Consulta sobre el cierre de caja.',
      status: 'RESOLVED',
      resolvedAt: '2026-10-03T15:00:00.000Z',
      customerReply: 'El cierre ya cuadra.',
      archivedAt: '2026-10-20T08:00:00.000Z',
      stale: false,
    }),
  );
  return data;
}

/**
 * What the space number `id` (from 2) has, with the names ending in its own: one company, one
 * responsible and one case, `SOP-00007` like one of the first space. The ids are of the whole
 * installation, so none of them is in another space.
 */
function seedOther(id, name) {
  const first = id * 1000;
  const data = {
    companies: [{ id: first + 1, name: `Cliente de ${name}`, active: true, tickets: 1 }],
    assignees: [{ id: first + 1, name: `Técnico de ${name}`, userId: null, userName: null, active: true, tickets: 0 }],
    supportTypes: [],
    modules: [{ id: first + 1, name: `Módulo de ${name}`, parentId: null, active: true, fullName: `Módulo de ${name}` }],
    tickets: [],
    nextId: first + 108,
    nextNumber: 8,
    files: new Map([[first + 1, { mime: 'text/plain', bytes: Buffer.from(`Adjunto de ${name}`) }]]),
  };
  data.tickets.push(
    ticket(data, {
      id: first + 107,
      number: 7,
      companyId: first + 1,
      description: `Caso de ${name}.`,
      attachments: [{ id: first + 1, filename: 'nota.txt', mime: 'text/plain', size: 30, createdAt: '2026-11-10T09:20:00.000Z' }],
    }),
  );
  return data;
}

/** A case as the API answers it (detailDto of api/src/tickets/ticket-mappers.ts). */
function ticket(data, fields) {
  const company = data.companies.find((c) => c.id === fields.companyId);
  // By name, as the API orders them.
  const assignees = (fields.assigneeIds ?? [])
    .map((id) => data.assignees.find((person) => person.id === id))
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const module = data.modules.find((m) => m.id === fields.moduleId);
  const supportTypes = (fields.supportTypeIds ?? [])
    .map((id) => data.supportTypes.find((type) => type.id === id))
    .map(({ id, name, color }) => ({ id, name, color }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  const notes = fields.notes ?? [];
  const attachments = fields.attachments ?? [];
  const now = new Date().toISOString();
  return {
    id: fields.id,
    number: fields.number,
    code: ticketCode(fields.number),
    date: fields.date ?? now.slice(0, 10),
    time: fields.time ?? null,
    companyId: fields.companyId,
    company: company?.name,
    description: fields.description,
    status: fields.status ?? 'PENDING',
    assignees,
    supportTypes,
    priority: fields.priority ?? null,
    estimatedMinutes: fields.estimatedMinutes ?? null,
    spentMinutes: fields.spentMinutes ?? 0,
    timerStartedAt: null,
    moduleId: fields.moduleId ?? null,
    moduleName: module?.fullName ?? null,
    dueAt: fields.dueAt ?? null,
    promisedDate: fields.promisedDate ?? null,
    promiseState: fields.promiseState ?? null,
    resolvedAt: fields.resolvedAt ?? null,
    overdue: fields.overdue ?? false,
    lastActivityAt: fields.lastActivityAt ?? now,
    stale: fields.stale ?? false,
    aiGenerated: fields.aiGenerated ?? false,
    customerReply: fields.customerReply ?? null,
    createdById: 1,
    createdAt: fields.createdAt ?? now,
    archivedAt: fields.archivedAt ?? null,
    createdByName: 'Ana Torres',
    lastNote: notes[0]?.text ?? null,
    notesCount: notes.length,
    attachmentsCount: attachments.length,
    notes,
    attachments,
    history: [],
  };
}

/** A case as a list answers it (listDto): the detail without its notes, attachments and history. */
export function listItem(detail) {
  const { notes: _notes, attachments: _attachments, history: _history, ...item } = detail;
  return item;
}

/** The body of an error, as NestJS writes it. */
function nestError(status, message, code) {
  const error = { 400: 'Bad Request', 401: 'Unauthorized', 404: 'Not Found', 409: 'Conflict' }[status];
  return { message, ...(error ? { error } : {}), statusCode: status, ...(code ? { code } : {}) };
}

class HttpError extends Error {
  constructor(status, message, code) {
    super(typeof message === 'string' ? message : 'error');
    this.status = status;
    this.body = nestError(status, message, code);
  }
}

const spaceNotFound = () => new HttpError(404, SPACE_NOT_FOUND_MESSAGE, 'SPACE_NOT_FOUND');
/** The API's 401 for a token it no longer accepts, and for a user without a space to work in (api/src/common/auth.ts). */
const sessionOver = () => new HttpError(401, 'La sesión terminó o no es válida. Vuelve a ingresar.');

/**
 * The route of a path, written as api/src declares it ("tickets/:id/notes"), and its parameters:
 * the segment after the resource is its id, except in `tickets/by-code/:code`.
 */
function routeOf(path) {
  const [resource, ...rest] = path.split('/');
  if (rest[0] === 'by-code' && rest.length === 2) return { route: `${resource}/by-code/:code`, params: { code: decodeURIComponent(rest[1]) } };
  if (!rest.length) return { route: resource, params: {} };
  const [id, ...tail] = rest;
  return { route: [resource, ':id', ...tail].join('/'), params: { id } };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** The body as the test will look at it: parsed JSON, the files of a multipart form, or null. */
async function parseBody(req, raw) {
  if (!raw.length) return null;
  const type = req.headers['content-type'] ?? '';
  if (type.startsWith('multipart/form-data')) {
    const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
    const files = [];
    for (const [field, value] of form.entries()) {
      files.push({ field, name: value.name, type: value.type, size: value.size, text: await value.text() });
    }
    return { files };
  }
  return JSON.parse(raw.toString('utf8'));
}

export async function startFakeApi() {
  /** Slug → `{ id, slug, name, status, data }`. */
  let spaces;
  /** Username → its id, its name, its password and the slugs of the spaces it is in. */
  let users;
  const startAgain = () => {
    spaces = new Map([[FIRST_SPACE, { id: 1, slug: FIRST_SPACE, name: 'Espacio 1', status: 'ACTIVE', data: seed() }]]);
    users = new Map([
      [TEST_USERNAME, { id: 9, name: 'Asistente', password: TEST_PASSWORD, spaces: new Set([FIRST_SPACE]) }],
      [PERSON_USERNAME, { id: 12, name: 'Mario Ruiz', password: PERSON_PASSWORD, spaces: new Set([FIRST_SPACE]) }],
    ]);
  };
  startAgain();
  const requests = [];
  /** Token → its username. */
  const tokens = new Map();
  let issued = 0;
  /** Answers set by a test for the next request to a route, before the route itself. */
  let overrides = [];
  // `beforeSpaces`: an API of v1.0.0, which has no route by code and a login that knows of no spaces.
  // `viaSuperadmin`: the user logs in as a superadmin who is not a member of the space.
  const state = { rejectLogin: false, beforeSpaces: false, viaSuperadmin: false };

  const spaceOf = (slug) => {
    const space = spaces.get(slug);
    assert.ok(space, `the fake has no space "${slug}"`);
    return space;
  };

  /**
   * The space `username` works in, as `spaceAccess` of api/src/spaces/access.ts for who is not a
   * superadmin: the one named, or the only one they can go in to, or null when there is more than one.
   * Undefined when they can go in to none, whether one is named or not.
   */
  const workingSpace = (username, named) => {
    const usable = [...(users.get(username)?.spaces ?? [])].map(spaceOf).filter((space) => space.status === 'ACTIVE');
    if (!usable.length) return undefined;
    if (named === undefined) return usable.length === 1 ? usable[0] : null;
    const space = usable.find(({ slug }) => slug === named);
    if (!space) throw spaceNotFound();
    return space;
  };

  /** The login, as `AuthController.login` answers it to who is not the web. */
  const login = (body) => {
    if (state.beforeSpaces && body?.space !== undefined) throw new HttpError(400, ['El campo «space» no se admite']);
    const user = users.get(body?.username);
    const space = !state.rejectLogin && user && user.password === body.password ? workingSpace(body.username, body.space) : undefined;
    if (space === undefined) throw new HttpError(401, 'Usuario o contraseña incorrectos');
    const token = `token-${++issued}`;
    tokens.set(token, body.username);
    const known = { id: user.id, username: body.username, name: user.name };
    if (state.beforeSpaces) return { token, user: known };
    const given = space && { id: space.id, slug: space.slug, name: space.name };
    const choice = space ? {} : { spaces: [...user.spaces].map(spaceOf).map(({ id, slug, name, status }) => ({ id, slug, name, status, role: 'Agente', enter: status === 'ACTIVE' })) };
    return { token, user: { ...known, viaSuperadmin: state.viaSuperadmin, space: given }, space: given, ...choice, multiSpace: spaces.size > 1, defaultSpace: space?.slug === FIRST_SPACE };
  };

  const findTicket = (data, id) => {
    const found = data.tickets.find((t) => t.id === Number(id));
    if (!found) throw new HttpError(404, 'El caso no existe');
    return found;
  };

  /** The case of a code, by its number, as `TicketsService.getByCode`: 404 too for a text that is not a code. */
  const findByCode = (data, code) => {
    const number = parseTicketCode(code);
    const found = number === null ? undefined : data.tickets.find((t) => t.number === number);
    if (!found) throw new HttpError(404, 'El caso no existe');
    return found;
  };

  /** Adds a name to a catalog the way the API does: refused when another entry has it. */
  const addToCatalog = (list, name, article, extra = {}) => {
    const tidy = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!tidy) throw new HttpError(400, 'El nombre es obligatorio');
    const taken = list.find((entry) => key(entry.name) === key(tidy));
    if (taken) throw new HttpError(409, `Ya existe ${article} con ese nombre${taken.active ? '' : ', pero está inactivo.'}`);
    const created = { id: Math.max(0, ...list.map((entry) => entry.id)) + 1, name: tidy, ...extra, active: true, tickets: 0 };
    list.push(created);
    return created;
  };

  /** A stored case as the fields `ticket()` builds one from: its responsibles and its support types by id. */
  const fieldsOf = (current) => ({ ...current, assigneeIds: current.assignees.map((person) => person.id), supportTypeIds: current.supportTypes.map((type) => type.id) });

  /** Applies a TicketInput to a stored case, as `TicketsService.update` reads its fields. */
  const applyInput = (data, current, body) => {
    const fields = fieldsOf(current);
    for (const name of ['date', 'time', 'companyId', 'description', 'status', 'priority', 'estimatedMinutes', 'spentMinutes', 'moduleId', 'promisedDate']) {
      if (body[name] !== undefined) fields[name] = body[name];
    }
    if (body.assigneeIds !== undefined) fields.assigneeIds = [...new Set(body.assigneeIds)];
    if (body.supportTypeIds !== undefined) fields.supportTypeIds = [...new Set(body.supportTypeIds)];
    if (body.customerReply !== undefined) fields.customerReply = body.customerReply || null;
    if (body.archived !== undefined) fields.archivedAt = body.archived ? new Date().toISOString() : null;
    if (body.status === 'RESOLVED' && current.status !== 'RESOLVED') fields.resolvedAt = new Date().toISOString();
    return ticket(data, fields);
  };

  const replace = (data, updated) => {
    data.tickets = data.tickets.map((t) => (t.id === updated.id ? updated : t));
    return updated;
  };

  async function route(method, path, query, body, req) {
    if (method === 'POST' && path === 'auth/login') return [200, login(body)];
    const auth = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!auth || !tokens.has(auth[1])) throw sessionOver();
    const space = workingSpace(tokens.get(auth[1]), req.headers['x-space']);
    if (space === undefined) throw sessionOver();
    if (space === null) throw new HttpError(409, SPACE_REQUIRED_MESSAGE, 'SPACE_REQUIRED');
    const { data } = space;

    const { route: shape, params } = routeOf(path);
    switch (`${method} ${shape}`) {
      case 'GET companies':
        return [200, [...data.companies].sort(byActiveThenName)];
      case 'POST companies':
        return [201, addToCatalog(data.companies, body?.name, 'una empresa')];
      case 'GET assignees':
        return [200, [...data.assignees].sort(byActiveThenName)];
      case 'POST assignees':
        // Linked to nobody: a user is chosen for a responsible only in the web.
        return [201, addToCatalog(data.assignees, body?.name, 'un responsable', { userId: null, userName: null })];
      case 'GET support-types':
        return [200, [...data.supportTypes].sort(byActiveThenName)];
      case 'POST support-types':
        if (!body?.color) throw new HttpError(400, 'El color debe ser un código hexadecimal como #1a2b3c');
        return [201, addToCatalog(data.supportTypes, body?.name, 'un tipo de soporte', { color: body.color.toLowerCase() })];
      case 'GET modules':
        // Active modules by default; `?all=1` also the deactivated ones.
        return [200, data.modules.filter((m) => query.all === '1' || m.active).sort((a, b) => a.fullName.localeCompare(b.fullName, 'es'))];
      case 'POST modules': {
        const id = Math.max(...data.modules.map((m) => m.id)) + 1;
        const parent = data.modules.find((m) => m.id === body.parentId);
        // As the unique index of the API: no two modules with the same name in the same place (ModulesService).
        const taken = data.modules.find((m) => m.parentId === (body.parentId ?? null) && key(m.name) === key(body.name));
        if (taken) {
          const where = parent ? `Ya existe un módulo con ese nombre en ${parent.name}` : 'Ya existe un módulo principal con ese nombre';
          throw new HttpError(409, taken.active ? where : `${where}, pero está inactivo. Actívalo en Configuración > Módulos.`);
        }
        data.modules.push({ id, name: body.name, parentId: body.parentId ?? null, active: true, fullName: parent ? `${parent.name} > ${body.name}` : body.name });
        return [201, { id }];
      }
      case 'GET tickets': {
        const items = data.tickets.filter((t) => (query.archived === 'all' ? true : query.archived === 'only' ? t.archivedAt : !t.archivedAt));
        return [200, { items: items.map(listItem), total: items.length, page: 1, pageSize: Number(query.pageSize) || 50 }];
      }
      case 'GET tickets/by-code/:code':
        if (state.beforeSpaces) throw new HttpError(404, NO_ROUTE_MESSAGE);
        return [200, findByCode(data, params.code)];
      case 'GET tickets/:id':
        return [200, findTicket(data, params.id)];
      case 'POST tickets': {
        if (!data.companies.some((c) => c.id === body.companyId)) throw new HttpError(400, 'La empresa no existe');
        const note = body.note?.trim();
        const created = ticket(data, {
          ...body,
          id: data.nextId++,
          number: data.nextNumber++,
          assigneeIds: [...new Set(body.assigneeIds ?? [])],
          supportTypeIds: [...new Set(body.supportTypeIds ?? [])],
          notes: note ? [{ id: 100, text: note, authorName: 'Asistente', createdAt: new Date().toISOString() }] : [],
        });
        data.tickets.push(created);
        return [201, created];
      }
      case 'PATCH tickets/:id':
        return [200, replace(data, applyInput(data, findTicket(data, params.id), body ?? {}))];
      case 'POST tickets/:id/notes': {
        const current = findTicket(data, params.id);
        const note = { id: 200 + current.notes.length, text: body.text, authorName: 'Asistente', createdAt: new Date().toISOString() };
        return [201, replace(data, ticket(data, { ...fieldsOf(current), notes: [note, ...current.notes] }))];
      }
      case 'POST tickets/:id/attachments': {
        const current = findTicket(data, params.id);
        if (!body?.files?.length) throw new HttpError(400, 'No se recibió ningún archivo');
        const added = body.files.map((file, index) => ({ id: 300 + index, filename: file.name, mime: file.type, size: file.size, createdAt: new Date().toISOString() }));
        body.files.forEach((file, index) => data.files.set(300 + index, { mime: file.type, bytes: Buffer.from(file.text, 'utf8') }));
        return [201, replace(data, ticket(data, { ...fieldsOf(current), attachments: [...current.attachments, ...added] }))];
      }
      case 'GET attachments/:id': {
        // The file itself, with the type it was stored with (AttachmentsController.download).
        const file = data.files.get(Number(params.id));
        if (!file) throw new HttpError(404, 'El adjunto no existe');
        return [200, file.bytes, file.mime];
      }
      default:
        // The API's 404 for a method and path without a route (api/src/common/route-errors.filter.ts).
        throw new HttpError(404, NO_ROUTE_MESSAGE);
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    const path = url.pathname.replace(/^\/api\//, '');
    const raw = await readBody(req);
    let body;
    try {
      body = await parseBody(req, raw);
    } catch {
      body = raw.toString('utf8');
    }
    const record = {
      method: req.method,
      path,
      query: Object.fromEntries(url.searchParams),
      body,
      authorization: req.headers.authorization ?? null,
      client: req.headers['x-soporte-client'] ?? null,
      space: req.headers['x-space'] ?? null,
    };
    requests.push(record);

    let status;
    let answer;
    let fileType;
    const override = overrides.find((o) => o.method === req.method && o.path === path);
    if (override) {
      overrides = overrides.filter((o) => o !== override);
      status = override.status;
      answer = override.body;
    } else {
      try {
        [status, answer, fileType] = await route(req.method, path, record.query, body, req);
      } catch (error) {
        status = error instanceof HttpError ? error.status : 500;
        answer = error instanceof HttpError ? error.body : nestError(500, 'Internal server error');
      }
    }
    if (Buffer.isBuffer(answer)) {
      res.writeHead(status, { 'Content-Type': fileType }).end(answer);
    } else if (typeof answer === 'string') {
      res.writeHead(status, { 'Content-Type': 'text/html' }).end(answer);
    } else if (answer === undefined || answer === null) {
      res.writeHead(status).end();
    } else {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
    }
  });

  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/api`,
    requests,
    state,
    /** The data of the first space. */
    get data() {
      return spaceOf(FIRST_SPACE).data;
    },
    /** The data of the space `slug`. */
    dataOf: (slug) => spaceOf(slug).data,
    /** Back to one space with the seed data, with no requests recorded. Logins stay valid. */
    reset() {
      startAgain();
      requests.length = 0;
      overrides = [];
      state.rejectLogin = false;
      state.beforeSpaces = false;
      state.viaSuperadmin = false;
    },
    /** One more space, with data of its own (`seedOther`) and nobody in it. From then on, the installation has several. */
    addSpace(slug, name) {
      const id = Math.max(...[...spaces.values()].map((space) => space.id)) + 1;
      spaces.set(slug, { id, slug, name, status: 'ACTIVE', data: seedOther(id, name) });
    },
    /** Puts `username` in the space `slug`, with `password` when they are new. */
    addMember(slug, username = TEST_USERNAME, password = TEST_PASSWORD) {
      const id = Math.max(...[...users.values()].map((user) => user.id)) + 1;
      if (!users.has(username)) users.set(username, { id, name: username, password, spaces: new Set() });
      users.get(username).spaces.add(spaceOf(slug).slug);
    },
    /** Takes `username` out of the space `slug`. Their session goes on. */
    removeMembership(slug, username = TEST_USERNAME) {
      users.get(username).spaces.delete(slug);
    },
    /** Closes the space `slug` to its members. */
    suspendSpace(slug) {
      spaceOf(slug).status = 'SUSPENDED';
    },
    /** Adds to case `ticketId` of the first space an attachment with this content, as if someone had uploaded it from the web. */
    addAttachment(ticketId, filename, mime, bytes) {
      const { data } = spaceOf(FIRST_SPACE);
      const current = findTicket(data, ticketId);
      const id = Math.max(0, ...data.files.keys()) + 1;
      data.files.set(id, { mime, bytes });
      const attachment = { id, filename, mime, size: bytes.length, createdAt: new Date().toISOString() };
      replace(data, ticket(data, { ...fieldsOf(current), attachments: [...current.attachments, attachment] }));
    },
    /** Every token stops being valid, as when the API restarts with a new secret. */
    expireTokens() {
      tokens.clear();
    },
    /** The next request to `method path` gets this answer: an object as JSON, a string as HTML, null as an empty body. */
    answerNext(method, path, status, body) {
      overrides.push({ method, path, status, body });
    },
    /** The requests to a route, without the logins unless asked for. */
    calls(method, path) {
      return requests.filter((r) => (!method || r.method === method) && (!path || r.path === path));
    },
    /** The requests that change something: anything but a read or a login. */
    writes() {
      return requests.filter((r) => r.method !== 'GET' && r.path !== 'auth/login');
    },
    close() {
      server.closeAllConnections();
      return new Promise((done) => server.close(done));
    },
  };
}
