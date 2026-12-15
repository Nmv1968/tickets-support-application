import { Permission, Prisma, SystemRole } from '@prisma/client';
import { PERMISSION_KEYS, SYSTEM_PERMISSIONS, normalizePermissions, permissionKey, permissionValue, rolePermissions } from './permissions';

/** What only an administrator could do in v1: the routes marked @AdminOnly, but the logo, which no permission gives (docs/multi-tenant.md 4, Q3). */
const ADMIN_ONLY = ['usuarios.gestionar', 'config.sla', 'config.ia'];

describe('the permissions', () => {
  it('are the 11 of the plan, in its order', () => {
    expect(PERMISSION_KEYS).toEqual([
      'casos.ver',
      'casos.editar',
      'casos.cerrar',
      'casos.archivar',
      'catalogos.editar',
      'usuarios.gestionar',
      'config.sla',
      'config.ia',
      'importar',
      'exportar',
      'dashboard.ver',
    ]);
  });

  it('are those of the schema, each key the text the database holds', () => {
    const inSchema = Prisma.dmmf.datamodel.enums.find((found) => found.name === 'Permission')?.values ?? [];

    expect(inSchema.map((value) => value.dbName)).toEqual(PERMISSION_KEYS);
    expect(inSchema.map((value) => permissionKey(value.name as Permission))).toEqual(PERMISSION_KEYS);
  });

  it('go from the name of Prisma to the key and back', () => {
    expect(permissionKey(Permission.CASOS_VER)).toBe('casos.ver');
    expect(permissionValue('usuarios.gestionar')).toBe(Permission.USUARIOS_GESTIONAR);
    for (const value of Object.values(Permission)) expect(permissionValue(permissionKey(value))).toBe(value);
    for (const key of PERMISSION_KEYS) expect(permissionKey(permissionValue(key))).toBe(key);
  });
});

describe('the permissions of the system roles', () => {
  it('give an administrator every one', () => {
    expect(SYSTEM_PERMISSIONS.ADMIN).toEqual(PERMISSION_KEYS);
  });

  // The assistant of the MCP server is an agent: it adds catalog entries and closes cases.
  it('give an agent what AGENT could do in v1: every one but the users, the SLA and the AI', () => {
    expect(SYSTEM_PERMISSIONS.AGENT).toEqual(PERMISSION_KEYS.filter((key) => !ADMIN_ONLY.includes(key)));
    expect(SYSTEM_PERMISSIONS.AGENT).toEqual(expect.arrayContaining(['catalogos.editar', 'casos.cerrar']));
  });

  it('already hold what they imply', () => {
    for (const key of Object.values(SystemRole)) expect(normalizePermissions(SYSTEM_PERMISSIONS[key])).toEqual(SYSTEM_PERMISSIONS[key]);
  });
});

describe('normalizePermissions', () => {
  it.each(['casos.editar', 'casos.cerrar', 'casos.archivar', 'importar'] as const)('adds casos.ver to %s, whose routes answer the case', (key) => {
    expect(normalizePermissions([key])).toEqual(['casos.ver', key]);
  });

  it.each(['catalogos.editar', 'usuarios.gestionar', 'config.sla', 'config.ia', 'exportar', 'dashboard.ver'] as const)('adds nothing to %s', (key) => {
    expect(normalizePermissions([key])).toEqual([key]);
  });

  it('answers each permission once, in the order of the list, and none for none', () => {
    expect(normalizePermissions(['dashboard.ver', 'importar', 'casos.ver', 'importar'])).toEqual(['casos.ver', 'importar', 'dashboard.ver']);
    expect(normalizePermissions([])).toEqual([]);
  });
});

describe('rolePermissions', () => {
  it('takes those of a system role from the code, whatever its row says', () => {
    expect(rolePermissions({ systemKey: 'ADMIN', permissions: [] })).toEqual(PERMISSION_KEYS);
    expect(rolePermissions({ systemKey: 'AGENT', permissions: [] })).toEqual(SYSTEM_PERMISSIONS.AGENT);
    expect(rolePermissions({ systemKey: 'AGENT', permissions: [Permission.USUARIOS_GESTIONAR] })).not.toContain('usuarios.gestionar');
  });

  it('takes those of any other role from its row, with what they imply', () => {
    expect(rolePermissions({ systemKey: null, permissions: [Permission.DASHBOARD_VER, Permission.CASOS_CERRAR] })).toEqual(['casos.ver', 'casos.cerrar', 'dashboard.ver']);
    expect(rolePermissions({ systemKey: null, permissions: [] })).toEqual([]);
  });

  // A caller that changed the answer would change the role for everyone.
  it('answers a list of its own each time', () => {
    rolePermissions({ systemKey: 'ADMIN', permissions: [] }).pop();
    expect(rolePermissions({ systemKey: 'ADMIN', permissions: [] })).toEqual(PERMISSION_KEYS);
  });
});
