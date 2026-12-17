import type { AuditActor, AuditRow } from './audit';
import { PERMISSION_LABEL, PRIORITIES, PRIORITY_LABEL, STATUS_LABEL, formatDateTime, formatDay } from './ui';

/*
 * What each action of the audit says, for a person. The details of each one are explained in
 * api/src/audit/actions.ts, and api/src/audit/sentences.spec.ts fails while an action has no entry here.
 * Only what the console does to a space says "espacio": with a single one, its administrators know of none
 * (docs/multi-tenant.md, Q16).
 * A row is kept for good, so it may have been written by another version: a detail that is not there
 * leaves an ellipsis, and nothing here fails for it.
 */

/** The kinds of event the filter puts together (docs/multi-tenant.md 5). */
const GROUPS = {
  sessions: 'Ingresos y contraseñas',
  entries: 'Entradas',
  members: 'Usuarios',
  roles: 'Roles',
  catalogs: 'Catálogos',
  settings: 'Configuración',
  files: 'Importar y exportar',
  cases: 'Casos',
  accounts: 'Cuentas de la instalación',
  spaces: 'Espacios',
  system: 'Servidor',
} as const;

/** Something else there is to say of a row, under its sentence. */
export interface AuditFact {
  label: string;
  value: string;
}

type Details = Readonly<Record<string, unknown>>;

interface ActionText {
  group: keyof typeof GROUPS;
  /** What the filter calls it. */
  name: string;
  /** Its rows are only of the whole installation: a space has none. */
  installation?: true;
  /** What happened. Its subject is who did it, who is named next to it. */
  says: (details: Details, row: AuditRow) => string;
  /** What the sentence leaves out. */
  facts?: (details: Details) => AuditFact[];
}

const text = (value: unknown): string => (typeof value === 'string' || typeof value === 'number' ? String(value) : '…');
const quoted = (value: unknown): string => `«${text(value)}»`;
const day = (value: unknown): string => (typeof value === 'string' && /^\d{4}-\d\d-\d\d/.test(value) ? formatDay(value) : text(value));
const moment = (value: unknown): string => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? formatDateTime(value) : text(value));
const isDetails = (value: unknown): value is Details => typeof value === 'object' && value !== null && !Array.isArray(value);
const detailsIn = (value: unknown): Details => (isDetails(value) ? value : {});
const listIn = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const countOf = (value: unknown, one: string, many: string): string => `${text(value)} ${value === 1 ? one : many}`;
/** "Alta", "Alta y Media", "Alta, Media y Baja". */
const joined = (parts: readonly string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`);
/** What `labels` calls a code, and the code itself when it is of a later version. */
const labelIn = (labels: Readonly<Record<string, string>>, code: unknown): string => (typeof code === 'string' && Object.hasOwn(labels, code) ? labels[code] : text(code));
const roleIn = (value: unknown): string => quoted(detailsIn(value)['name']);

/** None when there is nothing to say. */
const fact = (label: string, value: string): AuditFact[] => (value ? [{ label, value }] : []);
const permissionsFact = (label: string, permissions: unknown): AuditFact[] =>
  fact(
    label,
    listIn(permissions)
      .map((permission) => labelIn(PERMISSION_LABEL, permission))
      .join(' · '),
  );

/** How the value of a field is said. */
type Shows = (value: unknown) => string;
/** The same, for a field said with another one of its side of an edit (`before` or `after`), which `side` is. */
type ShowsWith = (value: unknown, side: Details) => string;

const before = (details: Details, field: string): unknown => detailsIn(details['before'])[field];
const after = (details: Details, field: string): unknown => detailsIn(details['after'])[field];
/** Whether the edit changed `field`: the details have only the ones it did. */
const edited = (details: Details, field: string): boolean => Object.hasOwn(detailsIn(details['after']), field);
const fromTo = (details: Details, field: string, shows: ShowsWith): string =>
  `de ${shows(before(details, field), detailsIn(details['before']))} a ${shows(after(details, field), detailsIn(details['after']))}`;
/** The fields the edit changed, as they were and as they are. */
const changes = (details: Details, fields: Readonly<Record<string, { label: string; shows: ShowsWith }>>): AuditFact[] =>
  Object.entries(fields)
    .filter(([field]) => edited(details, field))
    .map(([field, { label, shows }]) => ({ label, value: fromTo(details, field, shows) }));

const activeText = (value: unknown): string => (value === true ? 'activo' : 'inactivo');
/**
 * The user a responsible is linked to: by the name the details have next to the id (`userName`),
 * else by number. "ninguno" for none.
 */
const linkedUser = (userId: unknown, side: Details): string => {
  if (userId === null) return 'ninguno';
  const name = side['userName'];
  return typeof name === 'string' ? name : `n.º ${text(userId)}`;
};
/** The user a responsible was created or deleted with, when there was one. */
const linkFact = (details: Details): AuditFact[] => (details['userId'] === null || details['userId'] === undefined ? [] : fact('Usuario', linkedUser(details['userId'], details)));

/** A kind of entry of a catalog, as a sentence names it. */
interface Entry {
  the: string;
  of: string;
  to: string;
}

const COMPANY: Entry = { the: 'la empresa', of: 'de la empresa', to: 'a la empresa' };
const ASSIGNEE: Entry = { the: 'el responsable', of: 'del responsable', to: 'al responsable' };
const SUPPORT_TYPE: Entry = { the: 'el tipo de soporte', of: 'del tipo de soporte', to: 'al tipo de soporte' };
const MODULE: Entry = { the: 'el módulo', of: 'del módulo', to: 'al módulo' };

/** What may change in an entry of a catalog, what matters most first. `userId`: the user of the space a responsible is linked to. */
const ENTRY_FIELDS = {
  name: { label: 'Nombre', shows: quoted },
  active: { label: 'Estado', shows: activeText },
  userId: { label: 'Usuario', shows: linkedUser },
  parent: { label: 'Dentro de', shows: (parent: unknown) => (parent === null ? 'ninguno' : quoted(detailsIn(parent)['name'])) },
  color: { label: 'Color', shows: text },
} as const;

/** An edit of an entry says the first of the fields it changed; with more than one, they are all in its facts. */
function entryEdited({ the, of, to }: Entry, details: Details, { target }: AuditRow): string {
  const changed = Object.keys(ENTRY_FIELDS).filter((field) => edited(details, field)) as (keyof typeof ENTRY_FIELDS)[];
  const more = changed.length > 1 ? ', y otros datos' : '';
  // The details say its name only when that is what changed.
  const name = target?.name ? quoted(target.name) : `n.º ${target?.id ?? '…'}`;
  switch (changed[0]) {
    case 'name':
      return `Cambió el nombre ${of} ${fromTo(details, 'name', quoted)}${more}`;
    case 'active':
      return `${after(details, 'active') === true ? 'Activó' : 'Desactivó'} ${the} ${name}${more}`;
    case 'userId': {
      const user = (side: 'before' | 'after'): string => linkedUser(detailsIn(details[side])['userId'], detailsIn(details[side]));
      if (before(details, 'userId') === null) return `Le puso el usuario ${user('after')} ${to} ${name}${more}`;
      if (after(details, 'userId') === null) return `Le quitó el usuario ${user('before')} ${to} ${name}${more}`;
      return `Cambió el usuario ${of} ${name} ${fromTo(details, 'userId', linkedUser)}${more}`;
    }
    case 'parent':
      return `${after(details, 'parent') === null ? `Sacó ${the} ${name} de ${ENTRY_FIELDS.parent.shows(before(details, 'parent'))}` : `Puso ${the} ${name} dentro de ${ENTRY_FIELDS.parent.shows(after(details, 'parent'))}`}${more}`;
    case 'color':
      return `Cambió el color ${of} ${name}`;
    default:
      return `Editó ${the} ${name}`;
  }
}

/** A single change is already in the sentence whole, but for the color. */
function entryFacts(details: Details): AuditFact[] {
  const changed = changes(details, ENTRY_FIELDS);
  const reindexed = details['reindexedCases'];
  return [...(changed.length > 1 || edited(details, 'color') ? changed : []), ...fact('Casos de la empresa', reindexed ? text(reindexed) : '')];
}

const LOGIN_FAILURES: Readonly<Record<string, string>> = {
  inactive: 'está desactivado',
  no_password: 'no tiene contraseña',
  wrong_password: 'la contraseña no era la suya',
  no_space: 'no tiene acceso a ningún equipo',
};

/** Who a login was tried as. Of a name nobody has, the API says only how long it was: it may be anything, typed in the wrong box. */
const attempted = (details: Details): string =>
  typeof details['username'] === 'string' ? `el usuario ${quoted(details['username'])}` : `un usuario que no existe, de ${countOf(details['usernameLength'], 'carácter', 'caracteres')}`;

function loginFailed(details: Details): string {
  const reason = details['reason'] === 'unknown_user' ? '' : `: ${labelIn(LOGIN_FAILURES, details['reason'])}`;
  return `Ingreso fallido con ${attempted(details)}${reason}`;
}

const afterFailures = (details: Details): string => `tras ${countOf(details['failures'], 'ingreso fallido', 'ingresos fallidos')}`;

function userEdited(details: Details): string {
  const renamed = edited(details, 'name');
  const name = `Cambió el nombre de ${quoted(details['username'])} ${fromTo(details, 'name', quoted)}`;
  if (details['passwordReset'] !== true) return renamed ? name : `Editó a ${quoted(details['username'])}`;
  return renamed ? `${name}, y le puso otra contraseña` : `Le puso otra contraseña a ${quoted(details['username'])}`;
}

function roleEdited(details: Details): string {
  const granted = listIn(details['granted']).length;
  const revoked = listIn(details['revoked']).length;
  const permissions = joined([...(granted ? [`le dio ${countOf(granted, 'permiso', 'permisos')}`] : []), ...(revoked ? [`le quitó ${countOf(revoked, 'permiso', 'permisos')}`] : [])]);
  if (edited(details, 'name')) return `Cambió el nombre del rol ${fromTo(details, 'name', quoted)}${permissions && `, y ${permissions}`}`;
  return `Editó el rol ${quoted(details['name'])}${permissions && `: ${permissions}`}`;
}

const hours = (value: unknown): string => `${text(value)} h`;

function slaEdited(details: Details): string {
  const changed = [...PRIORITIES].reverse().filter((priority) => edited(details, priority));
  const terms = changed.map((priority, index) => `${index ? 'el' : 'el plazo'} de ${PRIORITY_LABEL[priority]} ${fromTo(details, priority, hours)}`);
  return `Cambió ${joined(terms) || 'los plazos del SLA'}`;
}

/** A setting of the reminders: 0 turns it off. */
const unlessOff =
  (one: string, many: string): Shows =>
  (value) =>
    value === 0 ? 'apagado' : countOf(value, one, many);

function remindersEdited(details: Details): string {
  const stale = edited(details, 'staleHours') ? [`el aviso de casos olvidados ${fromTo(details, 'staleHours', unlessOff('hora', 'horas'))}`] : [];
  const soon = edited(details, 'promiseSoonDays') ? [`el aviso antes de la fecha prometida ${fromTo(details, 'promiseSoonDays', unlessOff('día', 'días'))}`] : [];
  return `Cambió ${joined([...stale, ...soon]) || 'los recordatorios'}`;
}

/** The providers of AI there may be, by what the API calls them. */
export const AI_PROVIDERS: Readonly<Record<string, string>> = { anthropic: 'Anthropic', openai: 'OpenAI', gemini: 'Google Gemini', compatible: 'Compatible con OpenAI' };
const AI_FIELDS = {
  model: { label: 'Modelo', shows: (model: unknown) => (model === null ? 'ninguno' : text(model)) },
  baseUrl: { label: 'Dirección', shows: (url: unknown) => (url === null ? 'la del proveedor' : text(url)) },
} as const;
const AI_KEYS: Readonly<Record<string, string>> = { set: 'puso otra', removed: 'la quitó' };

function aiEdited(details: Details): string {
  const provider = `la IA de ${labelIn(AI_PROVIDERS, details['provider'])}`;
  if (edited(details, 'active')) return `${after(details, 'active') === true ? 'Activó' : 'Desactivó'} ${provider}`;
  if (details['keyChange'] === 'removed') return `Quitó la clave de ${provider}`;
  if (details['keyChange'] === 'set') return `Puso otra clave en ${provider}`;
  return `Cambió la configuración de ${provider}`;
}

const FORMATS: Readonly<Record<string, string>> = { xlsx: 'Excel', pdf: 'PDF' };
const numbered =
  (what: string): Shows =>
  (id) =>
    `${what} n.º ${text(id)}`;

const PROMISES: Readonly<Record<string, string>> = { any: 'con promesa de entrega', due: 'con promesa por atender', overdue: 'con promesa vencida', today: 'prometidos para hoy', soon: 'con promesa próxima' };

/** The filters an export of cases went with, as the list of cases calls them. The ones of a catalog are numbers: an export says no names of it. */
const EXPORT_FILTERS: Readonly<Record<string, Shows>> = {
  status: (status) =>
    `estado ${listIn(status)
      .map((one) => labelIn(STATUS_LABEL, one))
      .join(' o ')}`,
  assignee: (id) => (id === 'none' ? 'sin responsable' : numbered('responsable')(id)),
  companyId: numbered('empresa'),
  moduleId: numbered('módulo'),
  priority: (priority) => `prioridad ${labelIn(PRIORITY_LABEL, priority)}`,
  supportType: numbered('tipo de soporte'),
  createdBy: numbered('registrados por el usuario'),
  from: (value) => `desde ${day(value)}`,
  to: (value) => `hasta ${day(value)}`,
  promise: (promise) => labelIn(PROMISES, promise),
  overdue: () => 'vencidos',
  stale: () => 'olvidados',
  archived: (archived) => (archived === 'only' ? 'solo archivados' : 'también los archivados'),
  q: (words) => `búsqueda ${quoted(words)}`,
};
const filtersText = (filters: Details): string =>
  Object.entries(EXPORT_FILTERS)
    .filter(([name]) => filters[name] !== undefined && filters[name] !== null && filters[name] !== false)
    .map(([name, shows]) => shows(filters[name]))
    .join(' · ');

/** "del 05/10/2026 al 06/10/2026", or only the end there is. */
function periodText({ from, to }: { from?: unknown; to?: unknown }): string {
  if (from && to) return `del ${day(from)} al ${day(to)}`;
  if (from) return `desde el ${day(from)}`;
  return to ? `hasta el ${day(to)}` : 'todo';
}

const slugFact = (details: Details): AuditFact[] => fact('Código del espacio', text(details['slug']));

/** How many attachments went without their file, or came with another size than it had. Nothing when none did. */
const filesFact = (label: string, count: unknown): AuditFact[] => (count ? fact(label, text(count)) : []);

/** What an import was made from, as the sentence names it. */
const importSource = (details: Details): string => (details['source'] === 'v1' ? 'el respaldo de una instalación 1.0.0' : `el paquete de ${quoted(details['from'])}`);

/** Why an import did not end (`ImportFailureReason` of the API). */
const IMPORT_FAILURES: Readonly<Record<string, string>> = {
  restart: 'la aplicación se reinició en medio de la importación',
  cancelled: 'alguien la canceló',
  invalid: 'el archivo no tenía lo que decía',
  error: 'ocurrió un error, que está en el registro del servidor',
};

/** What the server does as it starts with the accounts its configuration names. */
const SUPERADMIN_RESTORED: Readonly<Record<string, string>> = { created: 'Creó el superadmin', marked: 'Hizo superadmin a', restored: 'Volvió a activar al superadmin' };

const ACTIONS: Readonly<Record<string, ActionText>> = {
  'auth.login_succeeded': { group: 'sessions', name: 'Ingreso', installation: true, says: () => 'Ingresó a Soporte' },
  'auth.login_failed': { group: 'sessions', name: 'Ingreso fallido', says: loginFailed },
  'auth.login_failed_summary': {
    group: 'sessions',
    name: 'Ingresos fallidos sin detallar',
    installation: true,
    says: (d) => `Hubo tantos ingresos fallidos en un minuto que estos solo se contaron: ${text(d['knownUsers'])} con usuarios que existen y ${text(d['unknownUsers'])} con usuarios que no`,
    facts: (d) => [
      { label: 'Minuto', value: moment(d['from']) },
      { label: 'Usuarios bloqueados', value: text(d['usernamesLocked']) },
      { label: 'Direcciones bloqueadas', value: text(d['addressesBlocked']) },
    ],
  },
  'auth.username_locked': { group: 'sessions', name: 'Usuario bloqueado', installation: true, says: (d) => `Quedó bloqueado por un tiempo ${attempted(d)}, ${afterFailures(d)}` },
  'auth.address_blocked': { group: 'sessions', name: 'Dirección bloqueada', installation: true, says: (d, { ip }) => `Quedó bloqueada por un tiempo la dirección ${text(ip)}, ${afterFailures(d)}` },
  'auth.password_changed': { group: 'sessions', name: 'Cambio de contraseña', installation: true, says: () => 'Cambió su contraseña' },
  'auth.password_change_failed': { group: 'sessions', name: 'Cambio de contraseña fallido', installation: true, says: () => 'Quiso cambiar su contraseña, pero la actual que escribió no era la suya' },
  'auth.space_entered': { group: 'entries', name: 'Entrada a trabajar', says: (d) => (d['viaSuperadmin'] === true ? 'Entró a trabajar como superadmin, sin ser miembro del equipo' : 'Entró a trabajar') },

  'users.created': { group: 'members', name: 'Usuario creado', says: (d) => `Creó el usuario ${quoted(d['username'])}, ${text(d['name'])}, con el rol ${roleIn(d['role'])}` },
  'users.updated': { group: 'members', name: 'Usuario editado', says: userEdited },
  'users.create_conflict': { group: 'members', name: 'Usuario que ya existía', says: (d) => `Quiso crear el usuario ${quoted(d['username'])}, que ya existe` },
  'memberships.added': { group: 'members', name: 'Usuario agregado', says: (d) => `Agregó a ${quoted(d['username'])}, con el rol ${roleIn(d['role'])}` },
  'memberships.removed': { group: 'members', name: 'Usuario quitado', says: (d) => `Quitó a ${quoted(d['username'])}, que tenía el rol ${roleIn(d['role'])}` },
  'memberships.role_changed': { group: 'members', name: 'Cambio de rol', says: (d) => `Cambió el rol de ${quoted(d['username'])} de ${roleIn(d['before'])} a ${roleIn(d['after'])}` },
  'memberships.deactivated': { group: 'members', name: 'Usuario desactivado', says: (d) => `Desactivó a ${quoted(d['username'])}` },
  'memberships.reactivated': { group: 'members', name: 'Usuario activado', says: (d) => `Activó a ${quoted(d['username'])}${d['accountActivated'] === true ? ', y también su cuenta' : ''}` },

  'roles.created': { group: 'roles', name: 'Rol creado', says: (d) => `Creó el rol ${quoted(d['name'])}`, facts: (d) => permissionsFact('Permisos', d['permissions']) },
  'roles.updated': { group: 'roles', name: 'Rol editado', says: roleEdited, facts: (d) => [...permissionsFact('Permisos que le dio', d['granted']), ...permissionsFact('Permisos que le quitó', d['revoked'])] },
  'roles.deleted': { group: 'roles', name: 'Rol eliminado', says: (d) => `Eliminó el rol ${quoted(d['name'])}`, facts: (d) => permissionsFact('Permisos que daba', d['permissions']) },

  'user.created': { group: 'accounts', name: 'Cuenta creada', installation: true, says: (d) => `Creó ${d['assistant'] === true ? 'el asistente MCP' : 'la cuenta'} ${quoted(d['username'])}, ${text(d['name'])}` },
  'user.updated': { group: 'accounts', name: 'Cuenta editada', installation: true, says: userEdited },
  'user.password_reset': { group: 'accounts', name: 'Contraseña restablecida', says: (d) => `Restableció la contraseña de ${quoted(d['username'])} desde la consola` },
  'user.deactivated': { group: 'accounts', name: 'Cuenta desactivada', installation: true, says: (d) => `Desactivó la cuenta ${quoted(d['username'])} en todos los espacios` },
  'user.reactivated': { group: 'accounts', name: 'Cuenta activada', installation: true, says: (d) => `Activó la cuenta ${quoted(d['username'])}` },
  'superadmin.granted': { group: 'accounts', name: 'Superadmin nuevo', installation: true, says: (d) => `Hizo superadmin a ${quoted(d['username'])}` },
  'superadmin.revoked': { group: 'accounts', name: 'Superadmin quitado', installation: true, says: (d) => `Le quitó el superadmin a ${quoted(d['username'])}` },

  'space.created': { group: 'spaces', name: 'Espacio creado', says: (d) => `Creó el espacio ${quoted(d['name'])}`, facts: slugFact },
  'space.renamed': { group: 'spaces', name: 'Cambio de nombre de un espacio', says: (d) => `Cambió el nombre del espacio ${fromTo(d, 'name', quoted)}`, facts: slugFact },
  'space.suspended': { group: 'spaces', name: 'Espacio suspendido', says: (d) => `Suspendió el espacio ${quoted(d['name'])}`, facts: slugFact },
  'space.reactivated': { group: 'spaces', name: 'Espacio reactivado', says: (d) => `Reactivó el espacio ${quoted(d['name'])}`, facts: slugFact },
  'space.default_changed': { group: 'spaces', name: 'Espacio predeterminado', says: (d) => `Hizo predeterminado el espacio ${quoted(d['name'])}`, facts: slugFact },
  'space.deleted': {
    group: 'spaces',
    name: 'Espacio eliminado',
    says: (d) => `Eliminó el espacio ${quoted(d['name'])}, con ${countOf(d['members'], 'miembro', 'miembros')} y ${countOf(d['cases'], 'caso', 'casos')}`,
    facts: slugFact,
  },
  'space.purged': { group: 'spaces', name: 'Datos de un espacio borrados', installation: true, says: (d) => `Terminó de borrar los datos del espacio ${quoted(d['name'])}`, facts: slugFact },
  'space.exported': {
    group: 'spaces',
    name: 'Espacio exportado',
    says: (d) => `Exportó una copia completa de los datos de ${quoted(d['name'])}, con ${countOf(d['cases'], 'caso', 'casos')}`,
    facts: (d) => [
      ...slugFact(d),
      ...fact('Adjuntos', text(d['attachments'])),
      ...filesFact('Adjuntos sin su archivo', d['missingFiles']),
      ...fact('Cifrado', d['encrypted'] === true ? 'Sí, con una frase de paso' : 'No'),
      ...fact('Contraseñas de los usuarios', d['passwords'] === true ? 'Incluidas' : 'No incluidas'),
    ],
  },
  'space.import_started': {
    group: 'spaces',
    name: 'Importación de una instalación',
    says: (d) => `Empezó a importar ${importSource(d)} en el espacio nuevo ${quoted(d['name'])}`,
    facts: (d) => [...slugFact(d), ...fact('Casos', text(d['cases'])), ...fact('Usuarios', text(d['users']))],
  },
  'space.import_completed': {
    group: 'spaces',
    name: 'Importación terminada',
    says: (d) => `Terminó de importar ${importSource(d)} en el espacio ${quoted(d['name'])}, con ${countOf(d['cases'], 'caso', 'casos')}`,
    facts: (d) => [
      ...slugFact(d),
      ...fact('Adjuntos', text(d['attachments'])),
      ...filesFact('Adjuntos sin su archivo', d['missingFiles']),
      ...filesFact('Adjuntos con el archivo incompleto o dañado', d['damagedFiles']),
      ...fact('Usuarios creados', text(d['usersCreated'])),
      ...fact('Usuarios vinculados', text(d['usersLinked'])),
    ],
  },
  'space.import_failed': {
    group: 'spaces',
    name: 'Importación sin terminar',
    says: (d) => `No se terminó de importar el espacio ${quoted(d['name'])}: ${IMPORT_FAILURES[String(d['reason'])] ?? 'falló'}`,
    facts: slugFact,
  },

  'catalog.company.created': { group: 'catalogs', name: 'Empresa creada', says: (d) => `Creó la empresa ${quoted(d['name'])}` },
  'catalog.company.updated': { group: 'catalogs', name: 'Empresa editada', says: (d, row) => entryEdited(COMPANY, d, row), facts: entryFacts },
  'catalog.company.deleted': { group: 'catalogs', name: 'Empresa eliminada', says: (d) => `Eliminó la empresa ${quoted(d['name'])}` },
  'catalog.assignee.created': { group: 'catalogs', name: 'Responsable creado', says: (d) => `Creó el responsable ${quoted(d['name'])}`, facts: linkFact },
  'catalog.assignee.updated': { group: 'catalogs', name: 'Responsable editado', says: (d, row) => entryEdited(ASSIGNEE, d, row), facts: entryFacts },
  'catalog.assignee.deleted': { group: 'catalogs', name: 'Responsable eliminado', says: (d) => `Eliminó el responsable ${quoted(d['name'])}`, facts: linkFact },
  'catalog.supportType.created': { group: 'catalogs', name: 'Tipo de soporte creado', says: (d) => `Creó el tipo de soporte ${quoted(d['name'])}` },
  'catalog.supportType.updated': { group: 'catalogs', name: 'Tipo de soporte editado', says: (d, row) => entryEdited(SUPPORT_TYPE, d, row), facts: entryFacts },
  'catalog.supportType.deleted': { group: 'catalogs', name: 'Tipo de soporte eliminado', says: (d) => `Eliminó el tipo de soporte ${quoted(d['name'])}` },
  'catalog.module.created': { group: 'catalogs', name: 'Módulo creado', says: (d) => `Creó el módulo ${quoted(d['name'])}${isDetails(d['parent']) ? ` dentro de ${quoted(d['parent']['name'])}` : ''}` },
  'catalog.module.updated': { group: 'catalogs', name: 'Módulo editado', says: (d, row) => entryEdited(MODULE, d, row), facts: entryFacts },

  'config.sla.updated': { group: 'settings', name: 'Plazos del SLA', says: slaEdited },
  'config.reminders.updated': { group: 'settings', name: 'Recordatorios', says: remindersEdited },
  'config.branding.logo_changed': { group: 'settings', name: 'Logo puesto', says: (d) => (d['before'] === null ? 'Puso un logo' : 'Cambió el logo') },
  'config.branding.logo_removed': { group: 'settings', name: 'Logo quitado', says: () => 'Quitó el logo' },
  'config.ai.updated': {
    group: 'settings',
    name: 'IA',
    says: aiEdited,
    facts: (d) => [
      ...changes(d, AI_FIELDS),
      ...fact('Clave', d['keyChange'] === 'unchanged' ? '' : labelIn(AI_KEYS, d['keyChange'])),
      ...fact('Dejó de estar activa', d['deactivatedProvider'] ? `la IA de ${labelIn(AI_PROVIDERS, d['deactivatedProvider'])}` : ''),
    ],
  },

  'import.completed': {
    group: 'files',
    name: 'Casos importados',
    says: (d) => `Importó ${countOf(d['created'], 'caso', 'casos')} del archivo ${quoted(d['file'])}`,
    facts: (d) => {
      const names = (catalog: string): string => listIn(detailsIn(d['newNames'])[catalog]).map(text).join(', ');
      return [
        { label: 'Filas del archivo', value: text(d['rows']) },
        { label: 'Con errores, sin importar', value: text(d['rejected']) },
        { label: 'Repetidas', value: text(d['duplicates']) },
        ...fact('Empresas nuevas', names('companies')),
        ...fact('Responsables nuevos', names('assignees')),
        ...fact('Tipos de soporte nuevos', names('supportTypes')),
      ];
    },
  },
  'export.cases': {
    group: 'files',
    name: 'Casos exportados',
    says: (d) => `Exportó ${countOf(d['count'], 'caso', 'casos')} a ${labelIn(FORMATS, d['format'])}`,
    facts: (d) => [{ label: 'Filtros', value: filtersText(detailsIn(d['filters'])) || 'ninguno' }],
  },
  'export.dashboard_report': {
    group: 'files',
    name: 'Dashboard exportado',
    says: (d) => `Exportó el dashboard a ${labelIn(FORMATS, d['format'])}, con ${countOf(d['count'], 'caso', 'casos')}`,
    facts: (d) => [
      { label: 'Período', value: periodText(detailsIn(d['period'])) },
      { label: 'Casos archivados', value: d['archived'] === 'exclude' ? 'sin incluir' : 'incluidos' },
    ],
  },

  'ticket.deleted': { group: 'cases', name: 'Caso eliminado', says: (d) => `Eliminó para siempre el caso ${text(d['code'])}` },

  'seed.superadmin_restored': {
    group: 'system',
    name: 'Superadmin del servidor',
    installation: true,
    says: (d) => `${labelIn(SUPERADMIN_RESTORED, d['how'])} ${quoted(d['username'])}, como dice la configuración del servidor`,
    facts: (d) => fact('Cuándo', d['inUse'] === true ? 'en un arranque posterior al primero: no había ningún superadmin que pudiera ingresar' : ''),
  },
  'seed.assistant_reset': {
    group: 'system',
    name: 'Asistente del servidor',
    installation: true,
    says: (d) => `Puso al asistente ${quoted(d['username'])} como dice la configuración del servidor`,
    facts: (d) => [
      ...fact('Contraseña', d['passwordReset'] === true ? 'le puso la de la configuración' : ''),
      ...fact('Rol', d['madeAgent'] === true ? 'lo dejó como Agente' : ''),
      ...fact('Cuenta', d['adopted'] === true ? 'hasta entonces era de otra persona' : ''),
    ],
  },
};

const actionText = (action: string): ActionText | undefined => (Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : undefined);

/** The details of an action that has no sentence here, a line for each: "after.name: Alta". */
function plainFacts(details: Details, path = ''): AuditFact[] {
  const plain = (value: unknown): string => (value === null ? 'ninguno' : value === true ? 'sí' : value === false ? 'no' : String(value));
  return Object.entries(details).flatMap(([name, value]) => {
    if (isDetails(value)) return plainFacts(value, `${path}${name}.`);
    if (!Array.isArray(value)) return fact(path + name, plain(value));
    const items = value.map((item) => (typeof item === 'object' && item !== null ? plainFacts(item as Details).map((one) => `${one.label}: ${one.value}`).join(', ') : plain(item)));
    return fact(path + name, items.join(' · '));
  });
}

/** What happened, in a sentence whose subject is who did it. An action of a later version says its code. */
export function auditSentence(row: AuditRow): string {
  return actionText(row.action)?.says(row.details ?? {}, row) ?? `Evento «${row.action}», que esta versión de Soporte no conoce`;
}

/** What else there is to say of a row: what its sentence leaves out, and where it came from. */
export function auditFacts(row: AuditRow): AuditFact[] {
  const details = row.details ?? {};
  const known = actionText(row.action);
  return [...(known ? (known.facts?.(details) ?? []) : plainFacts(details)), ...fact('Dirección IP', row.ip ?? ''), ...fact('Navegador', row.userAgent ?? ''), { label: 'Evento', value: `${row.action}, n.º ${row.id}` }];
}

/** Who did something, as the list and the filter name them. */
export function auditActorName({ id, username }: AuditActor): string {
  if (id === null && username === 'system') return 'El servidor';
  return id === null && username === 'anonymous' ? 'Alguien sin ingresar' : username;
}

/** A choice of the filter by action: one action, or all of a group. */
export interface AuditActionOption {
  id: string;
  label: string;
  group: string;
  /** The codes of the actions it stands for. */
  actions: readonly string[];
}

/**
 * What the filter by action offers, group by group: all of it, and then each of its actions. In a space, only the
 * ones a space has; and with a single one in the installation, nothing of the spaces.
 */
export function auditActionOptions({ installation, manySpaces }: { installation: boolean; manySpaces: boolean }): AuditActionOption[] {
  return Object.entries(GROUPS).flatMap(([key, group]) => {
    if (key === 'spaces' && !installation && !manySpaces) return [];
    const entries = Object.entries(ACTIONS).filter(([, action]) => action.group === key && (installation || !action.installation));
    const options = entries.map(([action, { name }]) => ({ id: action, label: name, group, actions: [action] }));
    // A group of one is that one.
    return entries.length > 1 ? [{ id: key, label: `${group}: todo`, group, actions: entries.map(([action]) => action) }, ...options] : options;
  });
}
