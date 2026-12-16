import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Permission } from '@prisma/client';
import type { AuthUser } from '../common/auth';
import { PERMISSION_KEYS, SYSTEM_PERMISSIONS } from '../common/permissions';
import type { PermissionKey } from '../common/permissions';
import type { RequestSession } from '../common/session-token';
import { ADMIN_USER, TEST_SPACE, fakeAudit, inRequests, testUser } from '../common/testing';
import { validationPipe } from '../common/validation';
import type { RoleEvent } from '../events/events.service';
import { RolesController } from './roles.controller';
import { CreateRoleDto, MAX_ROLES, ROLE_NAME_MAX, RolesService, UpdateRoleDto } from './roles.service';
import { CUSTOM_ROLE, MANAGER_ROLE, fakeAccounts } from './testing';
import type { AccountRow, StoredRole } from './testing';

/** The administrator of the session, user 1. */
const me = ADMIN_USER;
/** User 3, who sees the cases and manages the users, and nothing else. */
const manager = testUser({ id: 3, username: 'coordina', role: null, spaceRole: { id: MANAGER_ROLE.id, name: MANAGER_ROLE.name, systemKey: null }, permissions: ['casos.ver', 'usuarios.gestionar'] });

const TEAM: AccountRow[] = [
  { id: 1, username: 'admin', passwordHash: 'x', role: 'ADMIN' },
  { id: 3, username: 'coordina', passwordHash: 'x', role: MANAGER_ROLE.id },
];

const sessionOf = (who: AuthUser): RequestSession => ({ sub: who.id, ver: 0, token: 'un-token' });

/** The controller and its service over the accounts `rows`, each call as a request of TEST_SPACE, and what the open streams were told of the roles. */
const setup = (rows: AccountRow[] = TEAM, moreRoles: StoredRole[] = []) => {
  const accounts = fakeAccounts(rows, TEST_SPACE, moreRoles);
  const audit = fakeAudit();
  const routes = inRequests(new RolesController(new RolesService(accounts.db.client, accounts.events, audit.service)));
  const told: RoleEvent[] = [];
  accounts.events.rolesChanged$.subscribe((event) => told.push(event));
  return {
    ...accounts,
    audit,
    told,
    list: () => routes.list(),
    create: (dto: CreateRoleDto, who: AuthUser = me) => routes.create(dto, sessionOf(who)),
    update: (id: number, dto: UpdateRoleDto, who: AuthUser = me) => routes.update(id, dto, sessionOf(who)),
    remove: (id: number, who: AuthUser = me) => routes.remove(id, sessionOf(who)),
  };
};

/** What `work` was refused with. */
const refusalOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** `work` is refused with `refusal`, and nothing is written, recorded nor told. */
async function expectRefused({ stored, audit, told }: ReturnType<typeof setup>, work: () => Promise<unknown>, refusal: Error): Promise<void> {
  const before = stored();
  expect(await refusalOf(work())).toEqual(refusal);
  expect(stored()).toEqual(before);
  expect(audit.events).toEqual([]);
  expect(told).toEqual([]);
}

const CONSULTA = { id: 7, name: 'Consulta', systemKey: null, permissions: ['casos.ver'] };

describe('the roles of the space', () => {
  it('are answered with their permissions by the keys of the API: the code gives those of the system roles', async () => {
    const { db, list } = setup(TEAM, [{ id: 12, name: 'Importador', systemKey: null, permissions: ['IMPORTAR'] }]);

    expect(await list()).toEqual([
      { id: 1, name: 'Administrador', systemKey: 'ADMIN', permissions: SYSTEM_PERMISSIONS.ADMIN },
      { id: 2, name: 'Agente', systemKey: 'AGENT', permissions: SYSTEM_PERMISSIONS.AGENT },
      CONSULTA,
      { id: 8, name: 'Coordinación', systemKey: null, permissions: ['casos.ver', 'usuarios.gestionar'] },
      // With what it implies.
      { id: 12, name: 'Importador', systemKey: null, permissions: ['casos.ver', 'importar'] },
    ]);
    // The system ones first, administrator and agent, then the ones of the team by name.
    expect(db.spaceRole.findMany.mock.calls[0][0]).toMatchObject({ orderBy: [{ systemKey: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }] });
  });
});

describe('a new role', () => {
  it('has its name without the spaces around it and its permissions in their order, once each, and the audit says so', async () => {
    const { role, audit, calls, create } = setup();

    const made = await create({ name: '  Mesa   de ayuda ', permissions: ['exportar', 'casos.editar', 'casos.ver', 'exportar'] });

    const permissions = ['casos.ver', 'casos.editar', 'exportar'];
    expect(made).toEqual({ id: 9, name: 'Mesa de ayuda', systemKey: null, permissions });
    expect(role('Mesa de ayuda')?.permissions).toEqual(['CASOS_VER', 'CASOS_EDITAR', 'EXPORTAR']);
    expect(audit.events).toEqual([{ action: 'roles.created', target: { type: 'role', id: 9 }, details: { name: 'Mesa de ayuda', permissions }, spaceId: TEST_SPACE }]);
    // Who asks and their role, held back; then the list of roles, which is counted.
    expect(calls).toEqual(['hold 7313 user:1', 'hold 7313 role:1:1', 'lock 7313 roles:1', 'create role Mesa de ayuda']);
  });

  // The routes of these answer the case they wrote (docs/multi-tenant.md 4). Nobody gets a permission that they were not told of.
  it.each([
    [['casos.editar'], 'Con casos.editar el rol necesita también casos.ver.'],
    [['casos.cerrar'], 'Con casos.cerrar el rol necesita también casos.ver.'],
    [['casos.archivar'], 'Con casos.archivar el rol necesita también casos.ver.'],
    [['importar'], 'Con importar el rol necesita también casos.ver.'],
    [['dashboard.ver', 'importar', 'casos.editar'], 'Con importar, casos.editar el rol necesita también casos.ver.'],
    [[], 'Elige al menos un permiso para el rol.'],
  ] as [PermissionKey[], string][])('is none with %j, which is not a whole set', async (permissions, message) => {
    const fake = setup();
    await expectRefused(fake, () => fake.create({ name: 'Mesa', permissions }), new BadRequestException(message));
    await expectRefused(fake, () => fake.update(CUSTOM_ROLE.id, { permissions }), new BadRequestException(message));
  });

  it('may have each of the other permissions alone', async () => {
    const { create } = setup();
    const alone = PERMISSION_KEYS.filter((key) => !['casos.editar', 'casos.cerrar', 'casos.archivar', 'importar'].includes(key));

    for (const key of alone) expect((await create({ name: `Solo ${key}`, permissions: [key] })).permissions).toEqual([key]);
  });

  it('is none with the name of another one, however it is written, a system one included', async () => {
    for (const name of ['Consulta', ' CONSÚLTA ', 'administrador', 'Agente']) {
      const fake = setup();
      await expectRefused(fake, () => fake.create({ name, permissions: ['casos.ver'] }), new ConflictException('Ya existe un rol con ese nombre'));
    }
  });

  it('is none once the space has the most it may have', async () => {
    const more = Array.from({ length: MAX_ROLES - 5 }, (_, index): StoredRole => ({ id: 100 + index, name: `Rol ${index}`, systemKey: null, permissions: ['CASOS_VER'] }));
    const fake = setup(TEAM, more);

    await fake.create({ name: 'El último', permissions: ['casos.ver'] });

    const refusal = new ConflictException('Ya hay 50 roles, que es el máximo. Elimina uno que nadie tenga para crear otro.');
    expect(await refusalOf(fake.create({ name: 'Uno más', permissions: ['casos.ver'] }))).toEqual(refusal);
    expect(fake.role('Uno más')).toBeUndefined();
  });

  it.each([
    [{ name: 'Mesa', permissions: ['casos.ver', 'casos.borrar'] }, /^Los permisos deben ser una lista de: casos\.ver, casos\.editar/],
    [{ name: 'Mesa', permissions: ['CASOS_VER'] }, /^Los permisos deben ser una lista de: /],
    [{ name: 'Mesa', permissions: 'casos.ver' }, /^Los permisos deben ser una lista de: /],
    [{ name: 'Mesa' }, /^El campo «permissions» es obligatorio$/],
    [{ permissions: ['casos.ver'] }, /^El campo «name» es obligatorio$/],
    [{ name: '', permissions: ['casos.ver'] }, /^El nombre es obligatorio$/],
    [{ name: 'x'.repeat(ROLE_NAME_MAX + 1), permissions: ['casos.ver'] }, /^El nombre no puede tener más de 60 caracteres$/],
    [{ name: 'Mesa\0', permissions: ['casos.ver'] }, /^El nombre tiene caracteres que no se admiten$/],
    [{ name: 'Mesa', permissions: ['casos.ver'], systemKey: 'ADMIN' }, /^El campo «systemKey» no se admite$/],
  ])('is refused in Spanish with the body %j', async (body, message) => {
    const error = await refusalOf(validationPipe().transform(body, { type: 'body', metatype: CreateRoleDto }) as Promise<unknown>);

    expect((error as BadRequestException).getResponse()).toMatchObject({ statusCode: 400, message: [expect.stringMatching(message)] });
  });

  it('is none with a name of spaces alone', async () => {
    const fake = setup();
    await expectRefused(fake, () => fake.create({ name: '   ', permissions: ['casos.ver'] }), new BadRequestException('El nombre es obligatorio'));
    await expectRefused(fake, () => fake.update(CUSTOM_ROLE.id, { name: '   ' }), new BadRequestException('El nombre es obligatorio'));
  });
});

describe('an edit of a role', () => {
  it('says what it gives and what it takes away, and the streams of who has it hear of it once it is written', async () => {
    const { role, audit, told, calls, events, update } = setup();
    const heard: unknown[] = [];
    events.rolesChanged$.subscribe(() => heard.push(role('Lectura')?.permissions));

    expect(await update(7, { name: 'Lectura', permissions: ['dashboard.ver', 'exportar'] })).toEqual({ id: 7, name: 'Lectura', systemKey: null, permissions: ['exportar', 'dashboard.ver'] });

    expect(audit.events).toEqual([
      {
        action: 'roles.updated',
        target: { type: 'role', id: 7 },
        details: { name: 'Consulta', before: { name: 'Consulta' }, after: { name: 'Lectura' }, granted: ['exportar', 'dashboard.ver'], revoked: ['casos.ver'] },
        spaceId: TEST_SPACE,
      },
    ]);
    expect(told).toEqual([{ roleId: 7, spaceId: TEST_SPACE }]);
    expect(heard).toEqual([['EXPORTAR', 'DASHBOARD_VER']]);
    // The role of who asks is held back, and the edited one is locked, before either is read.
    expect(calls).toEqual(['hold 7313 user:1', 'hold 7313 role:1:1', 'lock 7313 role:1:7', 'update role Consulta']);
  });

  it('is of the name alone, or of the permissions alone: what is not sent stays, a null too', async () => {
    const { role, audit, update } = setup();

    await update(7, { name: 'Lectura', permissions: null } as unknown as UpdateRoleDto);
    expect(role('Lectura')?.permissions).toEqual(['CASOS_VER']);
    await update(7, { name: null, permissions: ['casos.ver', 'exportar'] } as unknown as UpdateRoleDto);
    expect(role('Lectura')?.permissions).toEqual(['CASOS_VER', 'EXPORTAR']);

    expect(audit.events.map(({ details }) => details)).toEqual([
      { name: 'Consulta', before: { name: 'Consulta' }, after: { name: 'Lectura' }, granted: [], revoked: [] },
      { name: 'Lectura', before: {}, after: {}, granted: ['exportar'], revoked: [] },
    ]);
  });

  it('that changes nothing writes nothing, and nobody hears of it', async () => {
    const { audit, told, calls, update } = setup();

    for (const same of [{}, { name: ' Consulta ' }, { permissions: ['casos.ver', 'casos.ver'] }] as UpdateRoleDto[]) {
      expect(await update(7, same)).toEqual(CONSULTA);
    }

    expect(calls.filter((call) => call.startsWith('update'))).toEqual([]);
    expect(audit.events).toEqual([]);
    expect(told).toEqual([]);
  });

  it('may write its own name another way, and not take the one of another role', async () => {
    const { role, update } = setup();

    await update(7, { name: 'CONSULTA' });
    expect(role('CONSULTA')?.id).toBe(7);

    const fake = setup();
    await expectRefused(fake, () => fake.update(7, { name: 'coordinacion' }), new ConflictException('Ya existe un rol con ese nombre'));
  });

  it('is none of a system role nor of one that is not there', async () => {
    const fake = setup();
    const system = new ConflictException('Los roles Administrador y Agente son los mismos en todo el sistema: no se pueden cambiar ni eliminar.');

    for (const id of [1, 2]) {
      await expectRefused(fake, () => fake.update(id, { name: 'Otro' }), system);
      await expectRefused(fake, () => fake.remove(id), system);
    }
    await expectRefused(fake, () => fake.update(99, { name: 'Otro' }), new NotFoundException('El rol no existe'));
    await expectRefused(fake, () => fake.remove(99), new NotFoundException('El rol no existe'));
  });
});

describe('a role that is deleted', () => {
  it('is one nobody has, and the audit keeps what it let do', async () => {
    const { role, audit, told, calls, remove } = setup();

    await expect(remove(7)).resolves.toBeUndefined();

    expect(role('Consulta')).toBeUndefined();
    expect(audit.events).toEqual([{ action: 'roles.deleted', target: { type: 'role', id: 7 }, details: { name: 'Consulta', permissions: ['casos.ver'] }, spaceId: TEST_SPACE }]);
    expect(calls).toEqual(['hold 7313 user:1', 'hold 7313 role:1:1', 'lock 7313 role:1:7', 'delete role Consulta']);
    // Nobody has it: no stream is about it.
    expect(told).toEqual([]);
  });

  it.each([
    [1, '1 usuario tiene el rol «Consulta». Dale otro rol antes de eliminarlo.'],
    [3, '3 usuarios tienen el rol «Consulta». Dales otro rol antes de eliminarlo.'],
  ])('is none that %i users have: the answer says how many', async (count, message) => {
    // A deactivated one has it as well: they may be activated again.
    const holders = Array.from({ length: count }, (_, index): AccountRow => ({ id: 20 + index, username: `ana.${index}`, role: 'CUSTOM', member: { active: index > 0 } }));
    const fake = setup([...TEAM, ...holders]);

    await expectRefused(fake, () => fake.remove(7), new ConflictException(message));
  });

  // Their row stays, for their name as an author, and points at a role.
  it('leaves who was taken out of the space with it as an agent', async () => {
    const removedAt = new Date('2026-12-01T10:00:00Z');
    const { member, role, remove } = setup([...TEAM, { id: 5, username: 'ana', role: 'CUSTOM', member: { removedAt } }]);

    await remove(7);

    expect(role('Consulta')).toBeUndefined();
    expect(member('ana')).toEqual({ role: 'Agente', active: true, removedAt });
  });
});

// docs/multi-tenant.md 4: nobody gives themselves what they do not have, through a role either.
describe('who manages the users with a role of the team', () => {
  const REFUSAL = new ForbiddenException('No puedes crear, cambiar ni eliminar un rol con permisos que tú no tienes.');
  const AGENTS: StoredRole = { id: 12, name: 'Mesa', systemKey: null, permissions: ['CASOS_VER', 'CASOS_EDITAR'] };

  it('makes, changes and deletes roles that do no more than theirs', async () => {
    const { role, create, update, remove } = setup();

    const { id } = await create({ name: 'Recepción', permissions: ['casos.ver'] }, manager);
    await update(id, { permissions: ['casos.ver', 'usuarios.gestionar'] }, manager);
    expect(role('Recepción')?.permissions).toEqual(['CASOS_VER', 'USUARIOS_GESTIONAR']);

    await remove(id, manager);
    expect(role('Recepción')).toBeUndefined();
  });

  it('makes none with a permission they lack, and gives it to none, their own included', async () => {
    const fake = setup();
    for (const key of PERMISSION_KEYS.filter((each) => !manager.permissions.includes(each))) {
      await expectRefused(fake, () => fake.create({ name: 'Otro', permissions: ['casos.ver', key] }, manager), REFUSAL);
      await expectRefused(fake, () => fake.update(CUSTOM_ROLE.id, { permissions: ['casos.ver', key] }, manager), REFUSAL);
      await expectRefused(fake, () => fake.update(MANAGER_ROLE.id, { permissions: ['casos.ver', 'usuarios.gestionar', key] }, manager), REFUSAL);
    }
  });

  it('touches none that has one, neither to take it away nor to rename it', async () => {
    const fake = setup(TEAM, [AGENTS]);
    for (const changes of [{ permissions: ['casos.ver'] }, { name: 'Otra' }, {}] as UpdateRoleDto[]) {
      await expectRefused(fake, () => fake.update(AGENTS.id, changes, manager), REFUSAL);
    }
    await expectRefused(fake, () => fake.remove(AGENTS.id, manager), REFUSAL);
  });

  it('may take from their own role what they have, and then no longer manages them', async () => {
    const { told, role, update, create } = setup();

    await update(MANAGER_ROLE.id, { permissions: ['casos.ver'] }, manager);

    expect(told).toEqual([{ roleId: MANAGER_ROLE.id, spaceId: TEST_SPACE }]);
    expect(role(MANAGER_ROLE.name)?.permissions).toEqual(['CASOS_VER']);
    // The guard read the role of before: the transaction reads it again.
    expect(await refusalOf(create({ name: 'Otro', permissions: ['casos.ver'] }, manager))).toEqual(new ForbiddenException('No tienes permiso para hacer esto.'));
  });

  it('is nobody whose session ended or who left the space meanwhile', async () => {
    for (const [now, refusal] of [
      [{ tokenVersion: 1 }, { status: 401 }],
      [{ active: false }, { status: 401 }],
      [{ member: { active: false } }, { status: 403, message: 'Solo un administrador puede hacer esto.' }],
      [{ member: { removedAt: new Date() } }, { status: 403, message: 'Solo un administrador puede hacer esto.' }],
    ] as [Partial<AccountRow>, object][]) {
      const { stored, create, update, remove } = setup([TEAM[0], { ...TEAM[1], ...now }]);
      const before = stored();
      for (const work of [() => create({ name: 'Otro', permissions: ['casos.ver'] }, manager), () => update(7, { name: 'Otra' }, manager), () => remove(7, manager)]) {
        expect(await refusalOf(work())).toMatchObject(refusal);
      }
      expect(stored()).toEqual(before);
    }
  });

  it('is anybody who is a superadmin, whatever their role there', async () => {
    const visitor = testUser({ id: 9, username: 'raiz', superadmin: true, spaceRole: null, viaSuperadmin: true });
    const { role, create, update } = setup([...TEAM, { id: 9, username: 'raiz', isSuperadmin: true, role: null }]);

    const { id } = await create({ name: 'Todo', permissions: [...PERMISSION_KEYS] }, visitor);
    await update(id, { name: 'Todo lo del espacio' }, visitor);

    expect(role('Todo lo del espacio')?.permissions).toEqual(Object.values(Permission));
  });
});
