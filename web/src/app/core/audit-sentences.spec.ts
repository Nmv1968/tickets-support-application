import type { AuditRow } from './audit';
import { auditActionOptions, auditActorName, auditFacts, auditSentence } from './audit-sentences';

// That every action of the API has a sentence is for api/src/audit/sentences.spec.ts. Here, what they say.

function row(action: string, details: AuditRow['details'] = null, more: Partial<AuditRow> = {}): AuditRow {
  return { id: '120', createdAt: '2026-12-16T15:00:00.000Z', action, actor: { id: 1, username: 'ana', asSuperadmin: false }, target: null, details, ip: null, userAgent: null, ...more };
}
const company = (id: string, name: string | null): Partial<AuditRow> => ({ target: { type: 'company', id, name } });
const says = (action: string, details: AuditRow['details'] = null, more: Partial<AuditRow> = {}): string => auditSentence(row(action, details, more));
/** What a row says under its sentence, without where it came from. */
const facts = (action: string, details: AuditRow['details']): string[] =>
  auditFacts(row(action, details))
    .slice(0, -1)
    .map(({ label, value }) => `${label}: ${value}`);

/** Who the filter by action is for: a superadmin in the console, and an administrator of one of several spaces. */
const CONSOLE = { installation: true, manySpaces: true };
const AMONG_OTHERS = { installation: false, manySpaces: true };

const agent = { id: 2, name: 'Agente' };
const administrator = { id: 1, name: 'Administrador' };

describe('The sentences of the audit', () => {
  it('say what happened to the plans of the space', () => {
    expect(says('config.sla.updated', { before: { HIGH: 8 }, after: { HIGH: 4 } })).toBe('Cambió el plazo de Alta de 8 h a 4 h');
    expect(says('config.sla.updated', { before: { LOW: 72, HIGH: 8, CRITICAL: 4 }, after: { LOW: 48, HIGH: 6, CRITICAL: 2 } })).toBe(
      'Cambió el plazo de Crítica de 4 h a 2 h, el de Alta de 8 h a 6 h y el de Baja de 72 h a 48 h',
    );
    expect(says('config.reminders.updated', { before: { staleHours: 48 }, after: { staleHours: 0 } })).toBe('Cambió el aviso de casos olvidados de 48 horas a apagado');
    expect(says('config.reminders.updated', { before: { promiseSoonDays: 0, staleHours: 1 }, after: { promiseSoonDays: 1, staleHours: 2 } })).toBe(
      'Cambió el aviso de casos olvidados de 1 hora a 2 horas y el aviso antes de la fecha prometida de apagado a 1 día',
    );
    expect(says('config.branding.logo_changed', { before: null, after: 'v1' })).toBe('Puso un logo');
    expect(says('config.branding.logo_changed', { before: 'v1', after: 'v2' })).toBe('Cambió el logo');
  });

  it('say what happened to its users and its roles', () => {
    expect(says('users.created', { username: 'luis', name: 'Luis Mora', role: agent })).toBe('Creó el usuario «luis», Luis Mora, con el rol «Agente»');
    expect(says('users.updated', { username: 'luis', before: { name: 'Luis' }, after: { name: 'Luis Mora' } })).toBe('Cambió el nombre de «luis» de «Luis» a «Luis Mora»');
    expect(says('users.updated', { username: 'luis', before: {}, after: {}, passwordReset: true })).toBe('Le puso otra contraseña a «luis»');
    expect(says('users.updated', { username: 'luis', before: { name: 'Luis' }, after: { name: 'Lucho' }, passwordReset: true })).toBe('Cambió el nombre de «luis» de «Luis» a «Lucho», y le puso otra contraseña');
    expect(says('memberships.role_changed', { username: 'luis', before: agent, after: administrator })).toBe('Cambió el rol de «luis» de «Agente» a «Administrador»');
    expect(says('memberships.reactivated', { username: 'luis' })).toBe('Activó a «luis»');
    expect(says('memberships.reactivated', { username: 'luis', accountActivated: true })).toBe('Activó a «luis», y también su cuenta');
    expect(says('auth.space_entered', { viaSuperadmin: true })).toBe('Entró a trabajar como superadmin, sin ser miembro del equipo');

    const edit = { name: 'Nivel 2', before: {}, after: {}, granted: ['casos.archivar', 'exportar'], revoked: ['importar'] };
    expect(says('roles.updated', edit)).toBe('Editó el rol «Nivel 2»: le dio 2 permisos y le quitó 1 permiso');
    expect(facts('roles.updated', edit)).toEqual(['Permisos que le dio: Archivar y eliminar casos · Exportar', 'Permisos que le quitó: Importar casos']);
    expect(says('roles.updated', { name: 'Nivel 2', before: { name: 'Nivel 2' }, after: { name: 'Nivel 3' }, granted: [], revoked: [] })).toBe('Cambió el nombre del rol de «Nivel 2» a «Nivel 3»');
    // A permission of a later version, by its code.
    expect(facts('roles.created', { name: 'Nivel 2', permissions: ['casos.ver', 'casos.delegar'] })).toEqual(['Permisos: Ver los casos · casos.delegar']);
  });

  // An edit keeps only what changed: the name of the entry comes apart, the one it has now.
  it('say which entry of a catalog was edited, also when its name is not what changed', () => {
    const off = { before: { active: true }, after: { active: false } };
    expect(says('catalog.company.updated', { before: { name: 'Acme' }, after: { name: 'Acme Sur' }, reindexedCases: 12 }, company('4', 'Acme Sur'))).toBe('Cambió el nombre de la empresa de «Acme» a «Acme Sur»');
    expect(facts('catalog.company.updated', { before: { name: 'Acme' }, after: { name: 'Acme Sur' }, reindexedCases: 12 })).toEqual(['Casos de la empresa: 12']);
    expect(says('catalog.company.updated', off, company('4', 'Acme'))).toBe('Desactivó la empresa «Acme»');
    expect(says('catalog.company.updated', off, company('4', null))).toBe('Desactivó la empresa n.º 4');
    expect(says('catalog.supportType.updated', { before: { color: '#0c7beb' }, after: { color: '#12b76a' } }, { target: { type: 'supportType', id: '3', name: 'Visita' } })).toBe('Cambió el color del tipo de soporte «Visita»');

    const both = { before: { name: 'Ana', active: false }, after: { name: 'Ana Ruiz', active: true } };
    expect(says('catalog.assignee.updated', both)).toBe('Cambió el nombre del responsable de «Ana» a «Ana Ruiz», y otros datos');
    expect(facts('catalog.assignee.updated', both)).toEqual(['Nombre: de «Ana» a «Ana Ruiz»', 'Estado: de inactivo a activo']);

    const sales = { id: 1, name: 'Ventas' };
    const module = { target: { type: 'module', id: '8', name: 'Cobros' } };
    expect(says('catalog.module.created', { name: 'Cobros', active: true, parent: sales })).toBe('Creó el módulo «Cobros» dentro de «Ventas»');
    expect(says('catalog.module.updated', { before: { parent: null }, after: { parent: sales } }, module)).toBe('Puso el módulo «Cobros» dentro de «Ventas»');
    expect(says('catalog.module.updated', { before: { parent: sales }, after: { parent: null } }, module)).toBe('Sacó el módulo «Cobros» de «Ventas»');
  });

  // The user a responsible is linked to, by the name the details keep next to its id; by number in a row without it.
  it('say which user a responsible was linked to, and that the link was undone', () => {
    const ana = { target: { type: 'assignee', id: '5', name: 'Ana Torres' } };
    expect(says('catalog.assignee.updated', { before: { userId: null, userName: null }, after: { userId: 7, userName: 'Ana' } }, ana)).toBe('Le puso el usuario Ana al responsable «Ana Torres»');
    expect(says('catalog.assignee.updated', { before: { userId: 7, userName: 'Ana' }, after: { userId: null, userName: null } }, ana)).toBe('Le quitó el usuario Ana al responsable «Ana Torres»');
    expect(says('catalog.assignee.updated', { before: { userId: 7, userName: 'Ana' }, after: { userId: 8, userName: 'Luis' } }, ana)).toBe('Cambió el usuario del responsable «Ana Torres» de Ana a Luis');
    expect(says('catalog.assignee.updated', { before: { userId: null }, after: { userId: 7 } }, ana)).toBe('Le puso el usuario n.º 7 al responsable «Ana Torres»');

    const renamedAndLinked = { before: { name: 'Ana', userId: null, userName: null }, after: { name: 'Ana Torres', userId: 7, userName: 'Ana' } };
    expect(says('catalog.assignee.updated', renamedAndLinked)).toBe('Cambió el nombre del responsable de «Ana» a «Ana Torres», y otros datos');
    expect(facts('catalog.assignee.updated', renamedAndLinked)).toEqual(['Nombre: de «Ana» a «Ana Torres»', 'Usuario: de ninguno a Ana']);

    expect(facts('catalog.assignee.created', { name: 'Ana Torres', active: true, userId: 7, userName: 'Ana' })).toEqual(['Usuario: Ana']);
    expect(facts('catalog.assignee.created', { name: 'Luis', active: true, userId: null, userName: null })).toEqual([]);
    expect(facts('catalog.assignee.deleted', { name: 'Ana Torres', active: false, userId: 7, userName: 'Ana' })).toEqual(['Usuario: Ana']);
  });

  it('say what went in and out in files, and with which filters', () => {
    const sheet = { file: 'casos.xlsx', rows: 12, created: 1, rejected: 2, duplicates: 9, newNames: { companies: ['Acme', 'Beta'], assignees: [], supportTypes: [] } };
    expect(says('import.completed', sheet)).toBe('Importó 1 caso del archivo «casos.xlsx»');
    expect(facts('import.completed', sheet)).toEqual(['Filas del archivo: 12', 'Con errores, sin importar: 2', 'Repetidas: 9', 'Empresas nuevas: Acme, Beta']);

    const filters = { status: ['PENDING', 'UNRESOLVED'], companyId: 4, from: '2026-10-05', overdue: true, stale: false, q: 'factura', sort: 'date', dir: 'desc' };
    expect(says('export.cases', { format: 'xlsx', filters, count: 120 })).toBe('Exportó 120 casos a Excel');
    expect(facts('export.cases', { format: 'xlsx', filters, count: 120 })).toEqual(['Filtros: estado Pendiente o Sin resolver · empresa n.º 4 · desde 05/10/2026 · vencidos · búsqueda «factura»']);
    expect(facts('export.cases', { format: 'pdf', filters: { sort: 'date' }, count: 1 })).toEqual(['Filtros: ninguno']);
    expect(facts('export.dashboard_report', { format: 'pdf', period: { from: '2026-10-05', to: null }, archived: 'exclude', count: 3 })).toEqual(['Período: desde el 05/10/2026', 'Casos archivados: sin incluir']);
    expect(says('ticket.deleted', { code: 'SOP-00012' })).toBe('Eliminó para siempre el caso SOP-00012');
  });

  // The API does not even say the hash of what was typed: it may be a password in the wrong box.
  it('say of a login with a name nobody has only how long it was', () => {
    expect(says('auth.login_failed', { username: 'luis', reason: 'wrong_password' })).toBe('Ingreso fallido con el usuario «luis»: la contraseña no era la suya');
    expect(says('auth.login_failed', { usernameLength: 9, reason: 'unknown_user' })).toBe('Ingreso fallido con un usuario que no existe, de 9 caracteres');
    expect(says('auth.username_locked', { usernameLength: 1, failures: 5 })).toBe('Quedó bloqueado por un tiempo un usuario que no existe, de 1 carácter, tras 5 ingresos fallidos');
    expect(says('auth.address_blocked', { failures: 30 }, { ip: '10.0.0.7' })).toBe('Quedó bloqueada por un tiempo la dirección 10.0.0.7, tras 30 ingresos fallidos');
  });

  it('say what was done to the installation', () => {
    expect(says('user.created', { username: 'asistente-sur', name: 'Asistente', assistant: true })).toBe('Creó el asistente MCP «asistente-sur», Asistente');
    expect(says('superadmin.revoked', { username: 'luis' })).toBe('Le quitó el superadmin a «luis»');
    expect(says('space.renamed', { slug: 'sur', before: { name: 'Sur' }, after: { name: 'Equipo Sur' } })).toBe('Cambió el nombre del espacio de «Sur» a «Equipo Sur»');
    expect(says('space.deleted', { slug: 'sur', name: 'Equipo Sur', members: 1, cases: 42 })).toBe('Eliminó el espacio «Equipo Sur», con 1 miembro y 42 casos');
    expect(says('seed.superadmin_restored', { username: 'admin', how: 'restored' })).toBe('Volvió a activar al superadmin «admin», como dice la configuración del servidor');
    expect(facts('seed.superadmin_restored', { username: 'admin', how: 'marked' })).toEqual([]);
    expect(facts('seed.superadmin_restored', { username: 'admin', how: 'marked', inUse: true })).toEqual(['Cuándo: en un arranque posterior al primero: no había ningún superadmin que pudiera ingresar']);

    const ai = { provider: 'openai', before: { active: false, model: null }, after: { active: true, model: 'modelo-uno' }, keyChange: 'set', deactivatedProvider: 'gemini' };
    expect(says('config.ai.updated', ai)).toBe('Activó la IA de OpenAI');
    expect(facts('config.ai.updated', ai)).toEqual(['Modelo: de ninguno a modelo-uno', 'Clave: puso otra', 'Dejó de estar activa: la IA de Google Gemini']);
    expect(says('config.ai.updated', { provider: 'openai', before: {}, after: {}, keyChange: 'removed', deactivatedProvider: null })).toBe('Quitó la clave de la IA de OpenAI');
  });

  it('say what left the installation whole, and what came to it', () => {
    const exported = { slug: 'sur', name: 'Equipo Sur', cases: 42, attachments: 7, missingFiles: 0, encrypted: true, passwords: false };
    expect(says('space.exported', exported)).toBe('Exportó una copia completa de los datos de «Equipo Sur», con 42 casos');
    expect(facts('space.exported', exported)).toEqual(['Código del espacio: sur', 'Adjuntos: 7', 'Cifrado: Sí, con una frase de paso', 'Contraseñas de los usuarios: No incluidas']);

    const imported = { slug: 'centro', name: 'Equipo Centro', cases: 1 };
    expect(says('space.import_started', { ...imported, source: 'package', from: 'Centro' })).toBe('Empezó a importar el paquete de «Centro» en el espacio nuevo «Equipo Centro»');
    expect(says('space.import_completed', { ...imported, source: 'v1', from: null })).toBe('Terminó de importar el respaldo de una instalación 1.0.0 en el espacio «Equipo Centro», con 1 caso');
    expect(facts('space.import_completed', { ...imported, attachments: 3, missingFiles: 2, damagedFiles: 1, usersCreated: 4, usersLinked: 1 })).toEqual([
      'Código del espacio: centro',
      'Adjuntos: 3',
      'Adjuntos sin su archivo: 2',
      'Adjuntos con el archivo incompleto o dañado: 1',
      'Usuarios creados: 4',
      'Usuarios vinculados: 1',
    ]);
    expect(facts('space.import_completed', { ...imported, attachments: 3, missingFiles: 0, damagedFiles: 0, usersCreated: 0, usersLinked: 1 })).toEqual(['Código del espacio: centro', 'Adjuntos: 3', 'Usuarios creados: 0', 'Usuarios vinculados: 1']);
    expect(says('space.import_failed', { ...imported, reason: 'cancelled' })).toBe('No se terminó de importar el espacio «Equipo Centro»: alguien la canceló');
  });

  // A row is kept for good: an update may be undone, and what an action says may change.
  it('show the code and the details, in lines, of an action they do not know', () => {
    const later = { file: 'norte.zip', cases: 12, withLogo: true, kept: null, spaces: ['norte', 'sur'], after: { name: 'Norte' }, people: [{ username: 'ana' }, { username: 'luis' }] };
    expect(says('space.merged', later)).toBe('Evento «space.merged», que esta versión de Soporte no conoce');
    expect(facts('space.merged', later)).toEqual(['file: norte.zip', 'cases: 12', 'withLogo: sí', 'kept: ninguno', 'spaces: norte · sur', 'after.name: Norte', 'people: username: ana · username: luis']);
    expect(says('constructor')).toContain('«constructor»');
  });

  it('never fail for details that are missing or are something else', () => {
    const actions = auditActionOptions(CONSOLE).flatMap((option) => (option.actions.length === 1 ? option.actions : []));
    expect(actions.length).toBeGreaterThan(50);
    for (const details of [null, {}, { before: null, after: 3, filters: { from: 3, to: 'x', status: 3, promise: 'x' }, newNames: [], period: { from: {}, to: 3 }, from: 'x', granted: 'x', name: {}, role: 4 }, { before: {}, after: { name: null, active: null, parent: 3, HIGH: null } }]) {
      for (const action of actions) {
        const sentence = says(action, details);
        expect(sentence).withContext(action).not.toMatch(/undefined|null|NaN|\[object|no conoce/);
        for (const { label, value } of auditFacts(row(action, details))) expect(`${label}: ${value}`).withContext(action).not.toMatch(/undefined|null|NaN|\[object/);
      }
    }
  });

  it('say where it came from, and which event it is', () => {
    expect(auditFacts(row('auth.password_changed', null, { ip: '10.0.0.7', userAgent: 'Navegador/1.0' }))).toEqual([
      { label: 'Dirección IP', value: '10.0.0.7' },
      { label: 'Navegador', value: 'Navegador/1.0' },
      { label: 'Evento', value: 'auth.password_changed, n.º 120' },
    ]);
    expect([{ id: null, username: 'system' }, { id: null, username: 'anonymous' }, { id: 4, username: 'system' }].map(auditActorName)).toEqual(['El servidor', 'Alguien sin ingresar', 'system']);
  });
});

describe('auditActionOptions', () => {
  it('has each group whole and then its actions, and a group of one as that one', () => {
    const options = auditActionOptions(CONSOLE);
    const roles = options.filter(({ group }) => group === 'Roles');
    expect(roles.map(({ label }) => label)).toEqual(['Roles: todo', 'Rol creado', 'Rol editado', 'Rol eliminado']);
    expect(roles[0].actions).toEqual(['roles.created', 'roles.updated', 'roles.deleted']);
    expect(options.filter(({ group }) => group === 'Casos').map(({ label }) => label)).toEqual(['Caso eliminado']);
    expect(new Set(options.map(({ id }) => id)).size).toBe(options.length);
    expect(new Set(options.map(({ label }) => label)).size).toBe(options.length);
  });

  it('leaves out of a space what is only of the installation', () => {
    const labels = auditActionOptions(AMONG_OTHERS).map(({ label }) => label);
    expect(labels).toContain('Ingreso fallido');
    expect(labels).toContain('Contraseña restablecida');
    expect(labels).not.toContain('Ingreso');
    expect(labels.filter((label) => /Superadmin|servidor/.test(label))).toEqual([]);
    expect(labels).toContain('Espacio suspendido');
  });

  // The administrators of an installation with a single space never hear of one (docs/multi-tenant.md, Q16).
  it('names no space where there is only one, and neither do the sentences of what happens in it', () => {
    const options = auditActionOptions({ installation: false, manySpaces: false });
    expect(options.length).toBeGreaterThan(30);
    expect(options.filter(({ group, label }) => /espacio/i.test(`${group} ${label}`))).toEqual([]);
    for (const action of options.flatMap(({ actions }) => actions)) {
      for (const details of [null, { viaSuperadmin: true }, { accountActivated: true }, { username: 'luis', reason: 'no_space' }]) expect(says(action, details)).not.toMatch(/espacio/i);
    }
  });
});
