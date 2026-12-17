import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { HttpException } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Permission, Prisma } from '@prisma/client';
import { compareSync } from 'bcryptjs';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { ClassConstructor } from 'class-transformer';
import request from 'supertest';
import type { AuthUser } from '../common/auth';
import { SYSTEM_PERMISSIONS } from '../common/permissions';
import { TooManyAttemptsException } from '../common/retry-after';
import type { RequestSession } from '../common/session-token';
import { ADMIN_USER, AGENT_USER, TEST_SPACE, fakeAudit, fakeTenantPrisma, inRequests, spaceGuard, startedApp, testUser, uniqueViolation } from '../common/testing';
import { EventsService } from '../events/events.service';
import { readTransaction } from '../spaces/tenant-prisma';
import { ADMINS_LOCK, WORKING_SUPERADMIN, workingSpaceAdmin } from './admins';
import { CONFLICT_WINDOW_MS } from './create-conflicts';
import { CUSTOM_ROLE, MANAGER_ROLE, fakeAccounts } from './testing';
import type { AccountRow, StoredRole } from './testing';
import { UsersController } from './users.controller';
import { TOO_MANY_CONFLICTS_MESSAGE, UsersService } from './users.service';
import type { CreateUserDto, UserDto } from './users.service';

type UserChanges = Parameters<UsersController['update']>[1];

/** The administrator of the session, user 1. */
const me = ADMIN_USER;
/** The superadmin of the session, the same user 1: an administrator of the space, as the one of the .env is. */
const superadmin = testUser({ superadmin: true });

/** The user of the session, with what `admin` says, and ana, who is user 5: an agent unless `ana` says otherwise. */
const people = (ana: Partial<AccountRow> = {}, admin: Partial<AccountRow> = {}): AccountRow[] => [
  { id: 1, username: 'admin', name: 'Admin', passwordHash: 'x', role: 'ADMIN', ...admin },
  { id: 5, username: 'ana', name: 'Ana', passwordHash: 'x', ...ana },
];

/** The locks of the roles an edit of ana rests on: the one of who asks and hers, an administrator and an agent, after the ones of the users. */
const ROLES_HELD = ['hold 7313 role:1:1', 'hold 7313 role:1:2'];

/** The session of `who`, from before anything ended it. */
const sessionOf = (who: AuthUser): RequestSession => ({ sub: who.id, ver: 0, token: 'un-token' });

/** The controller and its service over the accounts `rows`, each call as a request of TEST_SPACE with the session of who makes it. */
const setup = (rows: AccountRow[] = people(), moreRoles: StoredRole[] = []) => {
  const accounts = fakeAccounts(rows, TEST_SPACE, moreRoles);
  const audit = fakeAudit();
  const routes = inRequests(new UsersController(new UsersService(accounts.db.client, accounts.events, audit.service)));
  const controller = {
    list: (who: AuthUser) => routes.list(who),
    create: (dto: CreateUserDto, who: AuthUser) => routes.create(dto, who, sessionOf(who)),
    update: (id: number, changes: UserChanges, who: AuthUser) => routes.update(id, changes, who, sessionOf(who)),
    removeMembership: (id: number, who: AuthUser) => routes.removeMembership(id, who, sessionOf(who)),
  };
  return { ...accounts, audit, controller };
};

/** What `work` was refused with. */
const refusalOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

const saved = { ...process.env };
beforeEach(() => {
  process.env.ADMIN_USERNAME = 'admin';
  process.env.MCP_USERNAME = 'claude';
});
afterEach(() => {
  process.env = { ...saved };
});

describe('user edit', () => {
  // The checks of the request body let a null through, and the database does not take it in "active".
  it('reads a null as "not sent"', async () => {
    const { calls, stored, controller } = setup();
    const before = stored();

    await controller.update(5, { name: null, active: null, password: null, roleId: null } as unknown as UserChanges, me);

    expect(calls).toEqual(['hold 7313 user:1', 'lock 7313 user:5', ...ROLES_HELD]);
    expect(stored()).toEqual(before);
  });

  // In this space: the block of the user, which would be for every space, stays as it was.
  it('deactivates and reactivates a person in the space, on their membership', async () => {
    const { user, member, controller } = setup();

    expect(await controller.update(5, { active: false }, me)).toMatchObject({ active: false });
    expect(member('ana')).toMatchObject({ active: false });
    expect(user('ana')).toMatchObject({ active: true, tokenVersion: 0 });

    expect(await controller.update(5, { active: true }, me)).toMatchObject({ active: true });
    expect(member('ana')).toMatchObject({ active: true });
    expect(user('ana')).toMatchObject({ active: true, tokenVersion: 0 });
  });

  // The update from v1 leaves both inactive for somebody who was deactivated there.
  it('reactivates the user too, when it was the whole user that was deactivated', async () => {
    const { user, member, controller } = setup(people({ active: false, member: { active: false } }));

    expect(await controller.update(5, { active: true }, me)).toMatchObject({ active: true });

    expect(user('ana')).toMatchObject({ active: true, tokenVersion: 0 });
    expect(member('ana')).toMatchObject({ active: true });
  });

  // A user is somebody who logs in. Who attends the cases is the catalog of responsibles, which says the user of each one.
  it('answers with the user alone and their role: nothing says which responsible they are', async () => {
    const { controller } = setup(people({ passwordHash: null }));

    expect(await controller.update(5, { name: ' Ana María ' }, me)).toEqual({
      id: 5,
      username: 'ana',
      name: 'Ana María',
      active: true,
      accountActive: true,
      accountEditable: true,
      canLogin: false,
      superadmin: false,
      assistant: false,
      spaceRole: { id: 2, name: 'Agente', systemKey: 'AGENT' },
      role: 'AGENT',
    });
    expect(await controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, me)).toEqual({
      id: 6,
      username: 'luis',
      name: 'Luis',
      active: true,
      accountActive: true,
      accountEditable: true,
      canLogin: true,
      superadmin: false,
      assistant: false,
      spaceRole: { id: 2, name: 'Agente', systemKey: 'AGENT' },
      role: 'AGENT',
    });
  });

  it('finds only who is in the space: for anybody else, 404 before anything is written', async () => {
    const { calls, controller } = setup([
      ...people({ member: { removedAt: new Date('2026-12-01T10:00:00Z') } }),
      { id: 6, username: 'luis', role: null, otherSpaces: 1 },
    ]);

    for (const id of [5, 6, 99]) {
      for (const changes of [{ name: 'Otro' }, { active: false }, { roleId: 1 }] as UserChanges[]) {
        await expect(controller.update(id, changes, me)).rejects.toMatchObject({ code: 'P2025' });
      }
    }
    expect(calls.filter((call) => !/^(lock|hold) /.test(call))).toEqual([]);
  });

  it('does not let a person deactivate their own user', async () => {
    const { calls, controller } = setup();

    await expect(controller.update(1, { active: false }, me)).rejects.toThrow('No puedes desactivar tu propio usuario');
    expect(calls).toEqual([]);
  });
});

describe('a new user', () => {
  it('has the username in lowercase and the name without the spaces around it', async () => {
    const { db, user, controller } = setup();

    await controller.create({ username: 'Luis', name: ' Luis ', password: 'secreto1' }, me);

    expect(user('luis')).toMatchObject({ username: 'luis', name: 'Luis' });
    // Only these columns are written: the password goes in hashed, never as it was typed.
    const [{ data }] = db.user.createMany.mock.calls[0];
    expect(data.map((row) => Object.keys(row).sort())).toEqual([['id', 'name', 'passwordHash', 'username']]);
    expect(user('luis')?.passwordHash).not.toContain('secreto1');
    expect(compareSync('secreto1', user('luis')!.passwordHash!)).toBe(true);
  });

  // With the policies of the database no space sees a user without a membership, and an INSERT that
  // answers the row (the `create` of Prisma) fails: the id goes first, and nothing is read back.
  it('is written with its membership in one transaction, with an id taken from the sequence first', async () => {
    const { db, calls, controller } = setup();

    await controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, me);

    expect(calls).toEqual(['hold 7313 user:1', 'hold 7313 role:1:1', 'create user luis', 'create membership of luis']);
    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(db.membership.create).toHaveBeenCalledWith({ data: { userId: 6, spaceId: TEST_SPACE, roleId: 2 } });
  });

  it('is refused with a username that is already taken, and the audit is told', async () => {
    const { audit, calls, controller } = setup();

    const refused = await refusalOf(controller.create({ username: 'ANA', name: 'Ana', password: 'secreto1' }, me));

    expect(refused).toBeInstanceOf(ConflictException);
    expect(refused).toHaveProperty('message', 'Ya existe un usuario con ese nombre de usuario');
    expect(calls).toEqual([]);
    expect(audit.events).toEqual([{ action: 'users.create_conflict', details: { username: 'ana' }, spaceId: TEST_SPACE, detached: true }]);
  });

  // As every 429 of the API: the README says so. Also the one of a password that finds no place to be hashed (credentials.ts).
  it('says in Retry-After how long to wait, when it answers a 429', async () => {
    const refuse = (): Promise<never> => Promise.reject(new TooManyAttemptsException(TOO_MANY_CONFLICTS_MESSAGE, 900_000));
    const moduleRef = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: UsersService, useValue: { create: refuse } },
        { provide: APP_GUARD, useValue: spaceGuard() },
      ],
    }).compile();
    const app = await startedApp(moduleRef);
    try {
      const answer = await request(app.getHttpServer()).post('/api/users').send({ username: 'ana', name: 'Ana', password: 'clave-de-prueba' });
      expect([answer.status, answer.headers['retry-after'], answer.body]).toEqual([429, '900', { statusCode: 429, message: TOO_MANY_CONFLICTS_MESSAGE }]);
    } finally {
      await app.close();
    }
  });

  // The 409 tells that somebody has that name, in another space too (docs/multi-tenant.md, Q5).
  describe('after ten taken usernames in a quarter of an hour', () => {
    const attempt = (controller: ReturnType<typeof setup>['controller'], username: string, who: AuthUser): Promise<unknown> =>
      refusalOf(controller.create({ username, name: 'Otra', password: 'secreto1' }, who));

    beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }));
    afterEach(() => jest.useRealTimers());

    it('is refused whoever has the name, to who tried them and to nobody else, until the time is over', async () => {
      const { audit, user, controller } = setup();
      const other = { ...me, id: 5 };

      // At once: no more than ten of them are told.
      const answers = await Promise.all(Array.from({ length: 12 }, () => attempt(controller, 'ana', me)));
      expect(answers.map((answer) => (answer as HttpException).getStatus()).sort()).toEqual([...Array<number>(10).fill(409), 429, 429]);

      const refused = await attempt(controller, 'nadie', me);
      expect(refused).toBeInstanceOf(TooManyAttemptsException);
      expect(refused).toMatchObject({ message: TOO_MANY_CONFLICTS_MESSAGE, retryAfter: 900 });
      expect(user('nadie')).toBeUndefined();
      // The refusals over the limit leave no row: they tell nothing.
      expect(audit.events).toHaveLength(10);

      expect(await attempt(controller, 'ana', other)).toBeInstanceOf(ConflictException);

      jest.advanceTimersByTime(CONFLICT_WINDOW_MS);
      expect(await attempt(controller, 'nadie', me)).toBeUndefined();
      expect(user('nadie')).toBeDefined();
    });
  });

  it('gets the same answer when somebody takes the username in the meantime', async () => {
    const { audit, db, stored, controller } = setup();
    const before = stored();
    db.user.createMany.mockRejectedValueOnce(uniqueViolation('User'));

    await expect(controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, me)).rejects.toThrow('Ya existe un usuario con ese nombre de usuario');
    expect(stored()).toEqual(before);
    expect(audit.events).toEqual([expect.objectContaining({ action: 'users.create_conflict', details: { username: 'luis' } })]);

    // Any other failure is not said to be that.
    db.user.createMany.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('x', { code: 'P2028', clientVersion: 'x' }));
    await expect(controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, me)).rejects.toMatchObject({ code: 'P2028' });
  });

  // Whoever made them would know the password of a user the start-up makes superadmin or assistant.
  it.each([
    ['ADMIN_USERNAME', 'jefa', 'Jefa'],
    ['MCP_USERNAME', 'asistente', ' Asistente '],
  ])('cannot have the username of %s, which answers as one that is taken', async (variable, name, written) => {
    process.env[variable] = written;
    const { calls, controller } = setup();

    const refused = await refusalOf(controller.create({ username: name.toUpperCase(), name: 'Otra', password: 'secreto1' }, me));

    expect(refused).toBeInstanceOf(ConflictException);
    expect(refused).toHaveProperty('message', 'Ya existe un usuario con ese nombre de usuario');
    expect(calls).toEqual([]);
  });

  it('cannot have the ones the start-up uses when the .env names none', async () => {
    delete process.env.ADMIN_USERNAME;
    delete process.env.MCP_USERNAME;
    const { controller } = setup([{ id: 1, username: 'jefa', passwordHash: 'x', role: 'ADMIN' }]);

    for (const username of ['admin', 'claude']) {
      await expect(controller.create({ username, name: 'Otra', password: 'secreto1' }, me)).rejects.toBeInstanceOf(ConflictException);
    }
  });
});

describe('the list of users', () => {
  const rows: AccountRow[] = [
    { id: 1, username: 'admin', name: 'Admin', passwordHash: 'x', role: 'ADMIN', isSuperadmin: true },
    { id: 2, username: 'zoe', name: 'Zoe', passwordHash: 'x' },
    { id: 3, username: 'blas', name: 'Blas', member: { active: false } },
    { id: 4, username: 'eva', name: 'Eva', role: 'CUSTOM' },
    { id: 5, username: 'aldo', name: 'Aldo', active: false, isAssistant: true },
    { id: 6, username: 'ida', name: 'Ida', member: { removedAt: new Date('2026-12-01T10:00:00Z') } },
    { id: 7, username: 'otra', name: 'Otra', role: null, otherSpaces: 1 },
  ];

  it('is the members of the space, the active ones first, for who manages them', async () => {
    const { controller } = setup(rows);

    const agent = { id: 2, name: 'Agente', systemKey: 'AGENT' };
    const account = { accountActive: true, accountEditable: true };
    expect(await controller.list(me)).toEqual([
      {
        id: 1,
        username: 'admin',
        name: 'Admin',
        active: true,
        accountActive: true,
        accountEditable: false,
        canLogin: true,
        superadmin: true,
        assistant: false,
        role: 'ADMIN',
        spaceRole: { id: 1, name: 'Administrador', systemKey: 'ADMIN' },
      },
      {
        id: 4,
        username: 'eva',
        name: 'Eva',
        active: true,
        ...account,
        canLogin: false,
        superadmin: false,
        assistant: false,
        role: null,
        spaceRole: { id: 7, name: 'Consulta', systemKey: null },
      },
      { id: 2, username: 'zoe', name: 'Zoe', active: true, ...account, canLogin: true, superadmin: false, assistant: false, role: 'AGENT', spaceRole: agent },
      {
        id: 5,
        username: 'aldo',
        name: 'Aldo',
        active: false,
        ...account,
        accountActive: false,
        canLogin: false,
        superadmin: false,
        assistant: true,
        role: 'AGENT',
        spaceRole: agent,
      },
      { id: 3, username: 'blas', name: 'Blas', active: false, ...account, canLogin: false, superadmin: false, assistant: false, role: 'AGENT', spaceRole: agent },
    ]);
  });

  // What an edit of their name or their password is refused for, said before it (`refuseProtectedAccount`).
  it('says whose account is not for who reads it: a superadmin and somebody who is in other spaces too, except to a superadmin', async () => {
    const some = [...rows, { id: 8, username: 'dos', name: 'Dos', otherSpaces: 1 }, { id: 9, username: 'jefa', name: 'Jefa', role: 'ADMIN' as const, otherSpaces: 2 }];
    const closed = async (who: AuthUser): Promise<string[]> =>
      ((await setup(some).controller.list(who)) as UserDto[]).filter(({ accountEditable }) => !accountEditable).map(({ username }) => username);

    expect(await closed(me)).toEqual(['admin', 'dos', 'jefa']);
    expect(await closed(testUser({ role: null, permissions: ['usuarios.gestionar'] }))).toEqual(['admin', 'dos', 'jefa']);
    expect(await closed(testUser({ superadmin: true }))).toEqual([]);
  });

  it('says it in the answer of an edit too', async () => {
    for (const [otherSpaces, accountEditable] of [
      [0, true],
      [1, false],
    ] as const) {
      expect(await setup(people({ otherSpaces })).controller.update(5, { roleId: 1 }, me)).toMatchObject({ role: 'ADMIN', accountEditable });
    }
  });

  // The list of cases says who registered each one: the names, and nothing else.
  it('is only their names, in the same order, for who does not', async () => {
    const { controller } = setup(rows);
    const names = [
      { id: 1, name: 'Admin' },
      { id: 4, name: 'Eva' },
      { id: 2, name: 'Zoe' },
      { id: 5, name: 'Aldo' },
      { id: 3, name: 'Blas' },
    ];

    expect(await controller.list(AGENT_USER)).toEqual(names);
    // It is the permission that counts, not the name of the role.
    expect(await controller.list(testUser({ role: null, permissions: ['casos.ver'] }))).toEqual(names);
    expect((await controller.list(testUser({ role: null, permissions: ['usuarios.gestionar'] })))[0]).toHaveProperty('username', 'admin');
  });
});

// The filter "Registrado por" of the list offers who registered a case of the space, members or not.
describe('the authors of the cases', () => {
  /** The service over cases registered by `authors` (null: by nobody any more), and over the users the database shows the space. */
  const setup = (authors: (number | null)[], users: { id: number; name: string }[]) => {
    const db = fakeTenantPrisma({
      ticket: { groupBy: jest.fn().mockResolvedValue([...new Set(authors)].map((createdById) => ({ createdById }))) },
      user: {
        findMany: jest.fn(({ where }: { where: { id: { in: number[] } } }) =>
          Promise.resolve(users.filter(({ id }) => where.id.in.includes(id)).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)),
        ),
      },
    });
    return { db, service: inRequests(new UsersService(db.client, new EventsService(), fakeAudit().service)) };
  };

  it('are everyone who registered a case of the space, by name, also who left it and a superadmin who is not in it', async () => {
    // 3 is a member; 8 was taken out of the space; 9, a superadmin who never was in it. 4 registered none.
    const { db, service } = setup([8, 3, 9, 3], [
      { id: 3, name: 'Zoe' },
      { id: 4, name: 'Ana' },
      { id: 8, name: 'Bruno' },
      { id: 9, name: 'Carla' },
    ]);

    expect(await service.creators()).toEqual([
      { id: 8, name: 'Bruno' },
      { id: 9, name: 'Carla' },
      { id: 3, name: 'Zoe' },
    ]);
    expect(db.ticket.groupBy).toHaveBeenCalledWith({ by: ['createdById'], where: { spaceId: TEST_SPACE, createdById: { not: null } } });
    // Only those ids: the database shows a space every superadmin, also the ones who registered nothing in it.
    expect(db.user.findMany).toHaveBeenCalledWith({ where: { id: { in: [8, 3, 9] } }, select: { id: true, name: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    // Two reads, one connection, with the 30 s each had on its own.
    expect(db.tenantTransaction.mock.calls.map(([, options]) => options)).toEqual([readTransaction(2)]);
  });

  // A case whose author was deleted (an import undone) has none: nobody to offer for it.
  it('leave out a case without an author, and are nobody in a space without cases', async () => {
    expect(await setup([null, 3], [{ id: 3, name: 'Zoe' }]).service.creators()).toEqual([{ id: 3, name: 'Zoe' }]);
    expect(await setup([], [{ id: 3, name: 'Zoe' }]).service.creators()).toEqual([]);
  });
});

describe('role of a user', () => {
  // Nobody loses or gains power by being created: an administrator says who else is one.
  it('is agent for a new user unless the administrator says otherwise', async () => {
    const { member, controller } = setup();

    await controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, me);
    await controller.create({ username: 'marta', name: 'Marta', password: 'secreto1', roleId: 1 }, me);
    await controller.create({ username: 'olga', name: 'Olga', password: 'secreto1', roleId: CUSTOM_ROLE.id }, me);

    expect(['luis', 'marta', 'olga'].map((username) => member(username)?.role)).toEqual(['Agente', 'Administrador', 'Consulta']);
  });

  it('is any role of the space, changed by an administrator for someone else', async () => {
    const { member, controller } = setup();

    expect(await controller.update(5, { roleId: 1 }, me)).toMatchObject({ role: 'ADMIN', spaceRole: { id: 1, name: 'Administrador' } });
    expect(member('ana')?.role).toBe('Administrador');

    expect(await controller.update(5, { roleId: 2 }, me)).toMatchObject({ role: 'AGENT', spaceRole: { id: 2, name: 'Agente' } });
    expect(member('ana')?.role).toBe('Agente');

    // One of the team has no name of v1, and the answer says nothing of what it lets do: that is of GET /roles.
    expect(await controller.update(5, { roleId: CUSTOM_ROLE.id }, me)).toMatchObject({ role: null, spaceRole: { id: 7, name: 'Consulta', systemKey: null } });
  });

  it('is none that the space does not have', async () => {
    const { stored, controller } = setup();
    const before = stored();

    for (const work of [controller.update(5, { roleId: 99 }, me), controller.create({ username: 'luis', name: 'Luis', password: 'secreto1', roleId: 99 }, me)]) {
      const refused = await refusalOf(work);
      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', 'El rol no existe');
    }
    expect(stored()).toEqual(before);
  });

  // Whoever does it would lose the screen to undo it, and may be the last administrator.
  it('is never changed by the person themselves', async () => {
    const { user, member, controller } = setup();

    for (const changes of [{ roleId: 2 }, { roleId: CUSTOM_ROLE.id }] as UserChanges[]) {
      const refused = await refusalOf(controller.update(1, changes, me));
      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', 'No puedes cambiar tu propio rol. Otro administrador puede hacerlo.');
    }
    expect(member('admin')?.role).toBe('Administrador');
    // Their own name, or the role they already have, are still theirs to send.
    await controller.update(1, { name: 'Jefa', roleId: 1 }, me);
    expect(user('admin')).toMatchObject({ name: 'Jefa', tokenVersion: 0 });
  });

  it('is named by its id, and refused in Spanish when no role can have it', async () => {
    const errors = async <T extends object>(type: ClassConstructor<T>, body: Record<string, unknown>): Promise<string[]> =>
      (await validate(plainToInstance(type, body), { whitelist: true, forbidNonWhitelisted: true })).flatMap((error) => Object.values(error.constraints ?? {}));
    // The classes of the two bodies, as Nest finds them to check a request.
    const bodyOf = (method: 'create' | 'update', index: number): ClassConstructor<object> =>
      (Reflect.getMetadata('design:paramtypes', UsersController.prototype, method) as ClassConstructor<object>[])[index];
    const [createDto, updateDto] = [bodyOf('create', 0), bodyOf('update', 1)];

    // The name v1 gave it is not an answer any more.
    expect(await errors(createDto, { username: 'luis', name: 'Luis', password: 'clave-de-luis', role: 'AGENT' })).toEqual(['property role should not exist']);
    expect(await errors(updateDto, { role: 'AGENT' })).toEqual(['property role should not exist']);
    // An id that no role can have: the database would not take the number.
    for (const roleId of [0, 2_147_483_648]) expect(await errors(updateDto, { roleId })).toEqual(['El rol no existe']);
    expect(await errors(createDto, { username: 'luis', name: 'Luis', password: 'clave-de-luis', roleId: 7 })).toEqual([]);
  });
});

// The user the MCP server logs in with works the cases, never the users or the settings. The
// start-up would make it an agent again; until then it would have been something else.
describe('the role of the assistant', () => {
  it.each([
    ['administrator', { roleId: 1 }],
    ['a role of the team', { roleId: CUSTOM_ROLE.id }],
  ] as [string, UserChanges][])('cannot be %s: 409, also to a superadmin', async (_case, changes) => {
    for (const who of [me, superadmin]) {
      const { stored, ended, controller } = setup(people({ isAssistant: true }, { isSuperadmin: who.superadmin }));
      const before = stored();
      const refused = await refusalOf(controller.update(5, changes, who));
      expect(refused).toBeInstanceOf(ConflictException);
      expect(refused).toHaveProperty('message', 'El usuario del asistente siempre tiene el rol Agente.');
      expect(stored()).toEqual(before);
      expect(ended).toEqual([]);
    }
  });

  it('may be sent as it is, and the rest of it is edited as of anybody', async () => {
    const { user, member, controller } = setup(people({ isAssistant: true }));

    await controller.update(5, { roleId: 2, name: 'Asistente' }, me);
    await controller.update(5, { active: false }, me);

    expect(user('ana')?.name).toBe('Asistente');
    expect(member('ana')).toMatchObject({ role: 'Agente', active: false });
  });
});

// Q5 of docs/multi-tenant.md: with the password of one of these accounts, an administrator of a space
// would enter the console, or another space.
describe('the accounts an administrator of the space does not edit', () => {
  const expectRefused = async (rows: AccountRow[], changes: UserChanges, who: AuthUser = me): Promise<void> => {
    const { stored, ended, controller } = setup(rows);
    const before = stored();
    const refused = await refusalOf(controller.update(5, changes, who));
    expect(refused).toBeInstanceOf(ForbiddenException);
    expect(refused).toHaveProperty('message', 'Solo un superadministrador puede cambiar esta cuenta.');
    expect(stored()).toEqual(before);
    expect(ended).toEqual([]);
  };

  it.each([
    ['a new password', { password: 'secreto2' }],
    ['a new name', { name: 'Otra' }],
    ['a deactivation', { active: false }],
    ['an activation', { active: true }],
    ['another role', { roleId: 2 }],
  ] as [string, UserChanges][])('are a superadmin, with %s', async (_case, changes) => {
    await expectRefused(people({ isSuperadmin: true, role: 'ADMIN' }), changes);
    // Whatever their role in the space is.
    await expectRefused(people({ isSuperadmin: true, role: 'AGENT' }), changes);
    // Every permission of the space does not make a superadmin of who asks.
    await expectRefused(people({ isSuperadmin: true, role: 'ADMIN' }), changes, testUser({ role: null, permissions: [...SYSTEM_PERMISSIONS.ADMIN] }));
    // Nor does having been one as the request came in.
    await expectRefused(people({ isSuperadmin: true, role: 'ADMIN' }), changes, superadmin);
  });

  it.each([
    ['a new password', { password: 'secreto2' }],
    ['a new name', { name: 'Otra' }],
    ['a new name and another role', { name: 'Otra', roleId: 1 }],
  ] as [string, UserChanges][])('are somebody who is in other spaces too, with %s', async (_case, changes) => {
    await expectRefused(people({ otherSpaces: 1 }), changes);
  });

  // "Activar" would take away a block that is for every space.
  it('are somebody of other spaces deactivated in all of them, with an activation', async () => {
    await expectRefused(people({ otherSpaces: 2, active: false, member: { active: false } }), { active: true });
  });

  // What they are in this space is still of its administrators.
  it('are still given another role, deactivated and activated in this space when they are in others', async () => {
    const { user, member, controller } = setup(people({ otherSpaces: 1 }));

    await controller.update(5, { roleId: 1 }, me);
    await controller.update(5, { active: false }, me);
    expect(member('ana')).toMatchObject({ role: 'Administrador', active: false });
    await controller.update(5, { active: true }, me);

    expect(member('ana')).toMatchObject({ role: 'Administrador', active: true });
    expect(user('ana')).toMatchObject({ active: true, tokenVersion: 0 });
  });

  it('are open to a superadmin', async () => {
    for (const ana of [{ isSuperadmin: true, role: 'ADMIN' }, { otherSpaces: 2 }] as Partial<AccountRow>[]) {
      const { user, member, controller } = setup(people({ ...ana, active: false, member: { active: false } }, { isSuperadmin: true }));

      await controller.update(5, { password: 'secreto2', name: 'Otra', active: true }, superadmin);
      await controller.update(5, { roleId: 2 }, superadmin);

      expect(user('ana')).toMatchObject({ name: 'Otra', active: true });
      expect(compareSync('secreto2', user('ana')!.passwordHash!)).toBe(true);
      expect(member('ana')).toMatchObject({ role: 'Agente', active: true });
    }
  });

  // The administrator of a team of one space, superadmin or not, still changes their own name here, as in v1.
  it('are not their own, for their name', async () => {
    for (const [isSuperadmin, who] of [
      [false, me],
      [true, superadmin],
    ] as const) {
      const { user, controller } = setup([{ id: 1, username: 'admin', name: 'Admin', passwordHash: 'x', role: 'ADMIN', isSuperadmin }]);
      await controller.update(1, { name: 'Jefa' }, who);
      expect(user('admin')?.name).toBe('Jefa');
    }
  });
});

// The guard let their request in, and then it hashed a password or waited for a lock: what somebody else changed
// meanwhile counts, or an account made then would let them back in.
describe('who manages the users no longer, by the time of the change', () => {
  const OVER = { status: 401, message: 'La sesión terminó o no es válida. Vuelve a ingresar.' };
  const NOT_ADMIN = { status: 403, message: 'Solo un administrador puede hacer esto.' };

  it.each([
    ['an administrator demoted', me, { role: 'AGENT' }, NOT_ADMIN],
    ['an administrator deactivated in the space', me, { member: { active: false } }, NOT_ADMIN],
    ['an administrator taken out of the space', me, { member: { removedAt: new Date() } }, NOT_ADMIN],
    ['an administrator deactivated', me, { active: false }, OVER],
    ['an administrator given another password', me, { tokenVersion: 1 }, OVER],
    ['a superadmin revoked, who is an administrator of the space too', superadmin, { tokenVersion: 1 }, OVER],
    ['a superadmin deactivated', superadmin, { isSuperadmin: true, active: false }, OVER],
    // README, Usuarios y roles: revoked in the database, which ends no session.
    ['a superadmin revoked by hand, who is not a member', superadmin, { role: null }, NOT_ADMIN],
  ] as [string, AuthUser, Partial<AccountRow>, object][])('makes and changes nothing: %s', async (_case, who, now, refusal) => {
    const { stored, ended, audit, controller } = setup(people({}, now));
    const before = stored();

    for (const work of [
      () => controller.create({ username: 'luis', name: 'Luis', password: 'secreto1', roleId: 1 }, who),
      () => controller.update(5, { password: 'secreto2' }, who),
      () => controller.update(5, { roleId: 1 }, who),
    ]) {
      expect(await refusalOf(work())).toMatchObject(refusal);
    }

    expect(stored()).toEqual(before);
    expect(audit.events).toEqual([]);
    expect(ended).toEqual([]);
  });

  it('is not a superadmin revoked by hand who is an administrator of the space: they go on as one', async () => {
    const { user, controller } = setup();

    await controller.update(5, { name: 'Ana María' }, superadmin);
    await controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, superadmin);

    expect([user('ana')?.name, user('luis')?.name]).toEqual(['Ana María', 'Luis']);
  });

  // Whatever takes the users away from somebody is an edit of their account, so it waits for this or this for it.
  it('is looked at with the edits of their own account held back, in the order of the ids', async () => {
    const { db, calls, controller } = setup([...people(), { id: 8, username: 'jefa', passwordHash: 'x', role: 'ADMIN' }]);
    const jefa = testUser({ id: 8, username: 'jefa' });
    const lookedAt = () => db.user.findUnique.mock.calls.findIndex(([{ where }]) => 'id' in where);

    await controller.update(5, { name: 'Ana María' }, jefa);
    expect(calls).toEqual(['lock 7313 user:5', 'hold 7313 user:8', ...ROLES_HELD, 'update user ana']);
    expect(db.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(db.user.findUnique.mock.invocationCallOrder[lookedAt()]);

    calls.length = 0;
    await controller.update(8, { name: 'Jefa' }, jefa);
    expect(calls).toEqual(['lock 7313 user:8', 'hold 7313 role:1:1', 'update user jefa']);
  });
});

// docs/multi-tenant.md 4: with the permission to manage the users and no more, somebody could give themselves the
// rest, through a user they make or whose password they change.
describe('who manages the users with a role of the team', () => {
  /** User 3, who sees the cases and manages the users. */
  const manager = testUser({
    id: 3,
    username: 'coordina',
    role: null,
    spaceRole: { id: MANAGER_ROLE.id, name: MANAGER_ROLE.name, systemKey: null },
    permissions: ['casos.ver', 'usuarios.gestionar'],
  });
  const EVERYTHING: StoredRole = { id: 20, name: 'Todo', systemKey: null, permissions: [...Object.values(Permission)] };
  const team = (ana: Partial<AccountRow> = {}, role: number = MANAGER_ROLE.id): AccountRow[] => [
    ...people(ana),
    { id: 3, username: 'coordina', name: 'Coordina', passwordHash: 'x', role },
  ];
  const GIVE = 'No puedes dar a alguien un rol con permisos que tú no tienes.';
  const CHANGE = 'No puedes cambiar a alguien cuyo rol tiene permisos que tú no tienes.';

  it('makes, changes and takes out who does no more than them', async () => {
    const { user, member, controller } = setup(team({ role: 'CUSTOM' }));

    await controller.create({ username: 'luis', name: 'Luis', password: 'secreto1', roleId: CUSTOM_ROLE.id }, manager);
    expect(member('luis')?.role).toBe('Consulta');

    await controller.update(5, { name: 'Ana María', password: 'secreto2', roleId: MANAGER_ROLE.id }, manager);
    expect(user('ana')?.name).toBe('Ana María');
    expect(member('ana')?.role).toBe('Coordinación');

    // Somebody with the same role as theirs, too.
    await controller.update(5, { active: false }, manager);
    await controller.removeMembership(5, manager);
    expect(member('ana')).toMatchObject({ active: false, removedAt: expect.any(Date) as Date });
  });

  it.each([
    ['Administrador', 1],
    ['Agente', 2],
    // The role a new user gets when none is named.
    ['none, which is Agente,', undefined],
  ])('gives nobody a role that does more than theirs: %s', async (_case, roleId) => {
    const { stored, audit, controller } = setup(team({ role: 'CUSTOM' }));
    const before = stored();

    expect(await refusalOf(controller.create({ username: 'luis', name: 'Luis', password: 'secreto1', roleId }, manager))).toEqual(new ForbiddenException(GIVE));
    if (roleId !== undefined) expect(await refusalOf(controller.update(5, { roleId }, manager))).toEqual(new ForbiddenException(GIVE));

    expect(stored()).toEqual(before);
    expect(audit.events).toEqual([]);
  });

  it.each([
    ['another password', { password: 'secreto2' }],
    ['another name', { name: 'Otra' }],
    ['a role of theirs', { roleId: CUSTOM_ROLE.id }],
    ['a deactivation', { active: false }],
    ['an activation', { active: true }],
  ] as [string, UserChanges][])('changes nothing of who does more than them: %s', async (_case, changes) => {
    for (const role of ['ADMIN', 'AGENT'] as const) {
      const { stored, ended, controller } = setup(team({ role }));
      const before = stored();

      expect(await refusalOf(controller.update(5, changes, manager))).toEqual(new ForbiddenException(CHANGE));
      expect(await refusalOf(controller.removeMembership(5, manager))).toEqual(new ForbiddenException(CHANGE));

      expect(stored()).toEqual(before);
      expect(ended).toEqual([]);
    }
  });

  // The logo and the audit are of the administrators, whatever the permissions of a role are.
  it('does not reach Administrador with the 11 permissions, and does reach any other role', async () => {
    const { stored, member, controller } = setup([...team({ role: 'AGENT' }, EVERYTHING.id)], [EVERYTHING]);
    const everything = testUser({ ...manager, spaceRole: { id: EVERYTHING.id, name: EVERYTHING.name, systemKey: null }, permissions: [...SYSTEM_PERMISSIONS.ADMIN] });

    await controller.update(5, { password: 'secreto2', roleId: CUSTOM_ROLE.id }, everything);
    expect(member('ana')?.role).toBe('Consulta');

    const before = stored();
    expect(await refusalOf(controller.update(5, { roleId: 1 }, everything))).toEqual(new ForbiddenException(GIVE));
    expect(await refusalOf(controller.update(1, { password: 'secreto2' }, everything))).toEqual(new ForbiddenException(CHANGE));
    expect(stored()).toEqual(before);
  });

  it('changes their own name, and neither their role nor whether they are in the space', async () => {
    const { user, member, controller } = setup(team());

    await controller.update(3, { name: 'Coordinadora' }, manager);
    expect(user('coordina')?.name).toBe('Coordinadora');

    expect(await refusalOf(controller.update(3, { roleId: CUSTOM_ROLE.id }, manager))).toHaveProperty(
      'message',
      'No puedes cambiar tu propio rol. Otro administrador puede hacerlo.',
    );
    expect(await refusalOf(controller.removeMembership(3, manager))).toHaveProperty(
      'message',
      'No puedes quitarte del espacio a ti mismo. Otro administrador puede hacerlo.',
    );
    expect(member('coordina')).toEqual({ role: 'Coordinación', active: true, removedAt: null });
  });

  // What the role lets do now, and not as the request came in: the permission was taken from it meanwhile.
  it('is whoever the role makes one by the time of the change, with the text of a role of the team', async () => {
    const { db, stored, controller } = setup(team({ role: 'CUSTOM' }, CUSTOM_ROLE.id));
    const before = stored();

    for (const [spaces, message] of [
      [1, 'No tienes permiso para hacer esto.'],
      [2, 'No tienes permiso para hacer esto en este espacio.'],
    ] as const) {
      db.space.count.mockResolvedValue(spaces);
      expect(await refusalOf(controller.update(5, { name: 'Otra' }, manager))).toEqual(new ForbiddenException(message));
    }
    expect(stored()).toEqual(before);
  });

  // Nobody is given a role that is being deleted or changed, nor by who is losing the permission.
  it('rests on the roles it read: they are held back after the users, in the order of their ids, before they are read', async () => {
    const { db, calls, controller } = setup(team({ role: 'CUSTOM' }));

    await controller.update(5, { roleId: MANAGER_ROLE.id }, manager);

    expect(calls).toEqual([
      `lock ${ADMINS_LOCK} ${TEST_SPACE}`,
      'hold 7313 user:3',
      'lock 7313 user:5',
      // Hers, and the one of who asks, which is the one she gets too: once each.
      'hold 7313 role:1:7',
      'hold 7313 role:1:8',
      'update membership of ana',
    ]);
    expect(db.$executeRaw.mock.invocationCallOrder[4]).toBeLessThan(db.spaceRole.findUnique.mock.invocationCallOrder[0]);
    expect(db.$executeRaw.mock.invocationCallOrder[4]).toBeLessThan(db.membership.findUniqueOrThrow.mock.invocationCallOrder[0]);
  });
});

describe('a user taken out of the space', () => {
  it('keeps their account and their row, marked, and their streams there end once it is written', async () => {
    const { user, member, events, audit, calls, controller } = setup();
    const ended: string[] = [];
    events.membershipEnded$.subscribe(({ userId, spaceId }) => ended.push(`${userId} in ${spaceId}: ${member('ana')?.removedAt ? 'out' : 'still in'}`));

    await expect(controller.removeMembership(5, me)).resolves.toBeUndefined();

    expect(member('ana')).toEqual({ role: 'Agente', active: true, removedAt: expect.any(Date) as Date });
    expect(user('ana')).toMatchObject({ active: true, tokenVersion: 0 });
    expect((await controller.list(me)).map(({ name }) => name)).toEqual(['Admin']);
    expect(ended).toEqual(['5 in 1: out']);
    expect(audit.events).toEqual([
      { action: 'memberships.removed', target: { type: 'user', id: 5 }, details: { username: 'ana', role: { id: 2, name: 'Agente' } }, spaceId: TEST_SPACE },
    ]);
    expect(calls).toEqual([`lock ${ADMINS_LOCK} ${TEST_SPACE}`, 'hold 7313 user:1', 'lock 7313 user:5', ...ROLES_HELD, 'update membership of ana']);
  });

  it('is neither oneself, nor who is not in it, nor the last administrator, nor a superadmin', async () => {
    const root = { id: 1, username: 'raiz', passwordHash: 'x', isSuperadmin: true, role: null };
    const cases: [AccountRow[], number, AuthUser, object][] = [
      [people(), 1, me, { status: 400, message: 'No puedes quitarte del espacio a ti mismo. Otro administrador puede hacerlo.' }],
      [people({ role: null, otherSpaces: 1 }), 5, me, { code: 'P2025' }],
      [people({ member: { removedAt: new Date() } }), 5, me, { code: 'P2025' }],
      [
        [root, { id: 5, username: 'ana', passwordHash: 'x', role: 'ADMIN' }],
        5,
        superadmin,
        { status: 400, message: 'Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.' },
      ],
      [people({ role: 'ADMIN', isSuperadmin: true }), 5, me, { status: 403, message: 'Solo un superadministrador puede cambiar esta cuenta.' }],
    ];
    for (const [rows, id, who, refusal] of cases) {
      const { stored, events, audit, controller } = setup(rows);
      const before = stored();
      const ended = jest.fn();
      events.membershipEnded$.subscribe(ended);

      expect(await refusalOf(controller.removeMembership(id, who))).toMatchObject(refusal);

      expect(stored()).toEqual(before);
      expect(audit.events).toEqual([]);
      expect(ended).not.toHaveBeenCalled();
    }
  });

  // Their account is not touched: only where it may come in.
  it('may be somebody of other spaces, and an administrator when there is another one', async () => {
    const { member, controller } = setup(people({ role: 'ADMIN', otherSpaces: 2 }));

    await controller.removeMembership(5, me);

    expect(member('ana')?.removedAt).toBeInstanceOf(Date);
  });
});

// The tokens signed before carry the old version of the user and are refused (JwtGuard): a session
// open with a password that is no longer the one ends there.
describe('the sessions a user has open', () => {
  it.each([
    ['a password reset by an administrator', { password: 'secreto2' }],
    ['several changes at once', { password: 'secreto2', active: false, roleId: 1 }],
  ] as [string, UserChanges][])('end with %s, once, in the transaction that writes it', async (_case, changes) => {
    const { db, user, calls, controller } = setup();

    await controller.update(5, changes, me);

    expect(user('ana')?.tokenVersion).toBe(1);
    expect(calls).toContain('update user ana');
    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
  });

  // As in v1, they log in with it and go on: the one that a superadmin gave in the console, and had to be changed, is no more.
  it.each([
    ['nothing to change', { password: 'secreto2' }, false],
    ['what it had to change', { name: 'Otra', roleId: 1 }, true],
  ] as [string, UserChanges, boolean][])('leave %s in the password with %j', async (_case, changes, pending) => {
    const { user, controller } = setup(people({ mustChangePassword: true }));

    await controller.update(5, changes, me);

    expect(user('ana')?.mustChangePassword).toBe(pending);
  });

  it('are not touched by a demotion, whose membership alone is written, before the last administrator is looked for', async () => {
    const { user, calls, controller } = setup(people({ role: 'ADMIN' }));

    await controller.update(5, { roleId: 2 }, me);

    expect(user('ana')?.tokenVersion).toBe(0);
    expect(calls).toEqual([
      `lock ${ADMINS_LOCK} ${TEST_SPACE}`,
      'hold 7313 user:1',
      'lock 7313 user:5',
      ...ROLES_HELD,
      'update membership of ana',
      'count administrators',
    ]);
  });

  // Each request reads the membership again (docs/multi-tenant.md, phase 2): there is nothing to end.
  it.each([
    ['a new name', { name: 'Ana María' }],
    ['a deactivation', { active: false }],
    ['a promotion to administrator', { roleId: 1 }],
    ['the user active again', { active: true }],
    ['the role the user already has', { roleId: 2 }],
  ] as [string, UserChanges][])('go on with %s', async (_case, changes) => {
    const { user, controller } = setup();

    await controller.update(5, changes, me);

    expect(user('ana')?.tokenVersion).toBe(0);
  });

  it('go on when the administrator sends their own name and role', async () => {
    const { user, controller } = setup();

    await controller.update(1, { name: 'Jefa', roleId: 1 }, me);

    expect(user('admin')).toMatchObject({ name: 'Jefa', tokenVersion: 0 });
  });

  // Written here, it would end the very session that sent it. Mi cuenta asks for the current one
  // and answers the token this session goes on with.
  it('are not ended by an administrator resetting their own password here: that is done in Mi cuenta', async () => {
    const { calls, controller } = setup();

    for (const who of [me, superadmin]) {
      const refused = await refusalOf(controller.update(1, { password: 'secreto2' }, who));

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', 'Tu propia contraseña se cambia en Configuración > Mi cuenta, con la contraseña actual.');
    }
    expect(calls).toEqual([]);
  });
});

describe('the audit of the users', () => {
  const ana = { target: { type: 'user', id: 5 }, spaceId: TEST_SPACE };
  const AGENT = { id: 2, name: 'Agente' };
  const ADMIN = { id: 1, name: 'Administrador' };

  it('has a row for a new user, with their role and nothing of their password', async () => {
    const { audit, controller } = setup();

    await controller.create({ username: 'Luis', name: ' Luis ', password: 'secreto1' }, me);
    await controller.create({ username: 'marta', name: 'Marta', password: 'secreto1', roleId: CUSTOM_ROLE.id }, me);

    expect(audit.events).toEqual([
      { action: 'users.created', target: { type: 'user', id: 6 }, details: { username: 'luis', name: 'Luis', role: AGENT }, spaceId: TEST_SPACE },
      { action: 'users.created', target: { type: 'user', id: 7 }, details: { username: 'marta', name: 'Marta', role: { id: 7, name: 'Consulta' } }, spaceId: TEST_SPACE },
    ]);
  });

  it.each([
    ['a new name', { name: ' Ana María ' }, [{ action: 'users.updated', details: { username: 'ana', before: { name: 'Ana' }, after: { name: 'Ana María' } } }]],
    ['a new password, without it', { password: 'secreto2' }, [{ action: 'users.updated', details: { username: 'ana', before: {}, after: {}, passwordReset: true } }]],
    ['another role', { roleId: 1 }, [{ action: 'memberships.role_changed', details: { username: 'ana', before: AGENT, after: ADMIN } }]],
    ['a deactivation', { active: false }, [{ action: 'memberships.deactivated', details: { username: 'ana' } }]],
    [
      'several changes at once, one for each',
      { name: 'Anita', password: 'secreto2', roleId: 1, active: false },
      [
        { action: 'users.updated', details: { username: 'ana', before: { name: 'Ana' }, after: { name: 'Anita' }, passwordReset: true } },
        { action: 'memberships.role_changed', details: { username: 'ana', before: AGENT, after: ADMIN } },
        { action: 'memberships.deactivated', details: { username: 'ana' } },
      ],
    ],
  ] as [string, UserChanges, object[]][])('has a row for %s', async (_case, changes, rows) => {
    const { audit, controller } = setup();

    await controller.update(5, changes, me);

    expect(audit.events).toEqual(rows.map((row) => ({ ...row, ...ana })));
    // Neither what was typed nor what is stored of it.
    expect(JSON.stringify(audit.record.mock.calls.map(([, event]) => event))).not.toMatch(/secreto|hash|\$2/i);
  });

  it('says of an activation whether it opened the whole account too', async () => {
    const here = setup(people({ member: { active: false } }));
    await here.controller.update(5, { active: true }, me);
    expect(here.audit.events).toEqual([{ action: 'memberships.reactivated', details: { username: 'ana' }, ...ana }]);

    for (const member of [{ active: false }, { active: true }]) {
      const everywhere = setup(people({ active: false, member }));
      await everywhere.controller.update(5, { active: true }, me);
      expect(everywhere.audit.events).toEqual([{ action: 'memberships.reactivated', details: { username: 'ana', accountActivated: true }, ...ana }]);
    }
  });

  // What the screen sends with something else, or twice.
  it('has none for what was already so', async () => {
    const { audit, controller } = setup();
    const same: UserChanges[] = [{}, { name: 'Ana' }, { name: ' Ana ' }, { roleId: 2 }, { active: true }, { name: 'Ana', roleId: 2, active: true }];
    for (const changes of same) await controller.update(5, changes, me);
    expect(audit.events).toEqual([]);

    const inactive = setup(people({ member: { active: false } }));
    await inactive.controller.update(5, { active: false }, me);
    expect(inactive.audit.events).toEqual([]);
  });

  // A username that is taken has a row of its own, `users.create_conflict`.
  it('has none for what is refused', async () => {
    const { audit, controller } = setup([...people(), { id: 8, username: 'jefa', role: 'ADMIN', isSuperadmin: true }, { id: 9, username: 'claude', isAssistant: true }]);

    for (const work of [
      () => controller.create({ username: 'luis', name: 'Luis', password: 'secreto1', roleId: 99 }, me),
      () => controller.update(99, { name: 'Nadie' }, me),
      () => controller.update(5, { name: 'Otra', roleId: 99 }, me),
      () => controller.update(1, { roleId: 2 }, me),
      () => controller.update(1, { active: false }, me),
      () => controller.update(8, { name: 'Otra' }, me),
      () => controller.update(9, { roleId: 1 }, me),
      () => controller.update(5, { active: false }, AGENT_USER),
    ]) {
      expect(await refusalOf(work())).toBeInstanceOf(Error);
    }

    expect(audit.events).toEqual([]);
  });

  it('has none of an edit that would leave no administrator', async () => {
    const { audit, controller } = setup([
      { id: 1, username: 'raiz', isSuperadmin: true, role: null },
      { id: 5, username: 'ana', passwordHash: 'x', role: 'ADMIN' },
    ]);
    const visitor = testUser({ superadmin: true, viaSuperadmin: true, spaceRole: null });

    for (const changes of [{ name: 'Otra', roleId: 2 }, { active: false }] as UserChanges[]) {
      expect(await refusalOf(controller.update(5, changes, visitor))).toBeInstanceOf(BadRequestException);
    }

    expect(audit.events).toEqual([]);
  });

  // Both or neither: no user is made or changed behind its back, and the sessions go on.
  it('undoes the change when its row cannot be written', async () => {
    const { audit, ended, stored, controller } = setup();
    const before = stored();
    const failure = new Error('sin auditoría');

    audit.record.mockRejectedValueOnce(failure);
    expect(await refusalOf(controller.create({ username: 'luis', name: 'Luis', password: 'secreto1' }, me))).toBe(failure);
    // The second row of the two: the first one goes too.
    audit.record.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
    expect(await refusalOf(controller.update(5, { password: 'secreto2', active: false }, me))).toBe(failure);

    expect(stored()).toEqual(before);
    expect(audit.events).toEqual([]);
    expect(ended).toEqual([]);
  });
});

// JwtGuard looks at who a stream is for only when it opens: the stream has to hear what changed, from
// the write that changed it.
describe('the open streams of events of a user', () => {
  /** Each thing the streams are told, in order. */
  const toldBy = (events: EventsService): string[] => {
    const told: string[] = [];
    events.sessionsEnded$.subscribe((userId) => told.push(`sessions of ${userId} ended`));
    events.membershipChanged$.subscribe(({ userId, spaceId }) => told.push(`${userId} changed in ${spaceId}`));
    events.membershipEnded$.subscribe(({ userId, spaceId }) => told.push(`${userId} out of ${spaceId}`));
    return told;
  };
  const inactive: Partial<AccountRow> = { member: { active: false } };

  it.each([
    ['a password reset by an administrator', {}, { password: 'secreto2' }, ['sessions of 5 ended']],
    ['a deactivation', {}, { active: false }, ['5 out of 1']],
    ['a promotion to administrator', {}, { roleId: 1 }, ['5 changed in 1']],
    ['a demotion to agent', { role: 'ADMIN' }, { roleId: 2 }, ['5 changed in 1']],
    ['an activation', inactive, { active: true }, ['5 changed in 1']],
    ['the activation of the whole user', { active: false }, { active: true }, ['5 changed in 1']],
    ['another role and a deactivation', {}, { roleId: 1, active: false }, ['5 out of 1']],
    ['another password and another role', {}, { password: 'secreto2', roleId: 1 }, ['sessions of 5 ended', '5 changed in 1']],
    ['a new name', {}, { name: 'Ana María' }, []],
    ['the role and the state the user already has', {}, { roleId: 2, active: true }, []],
    ['a deactivation of who is inactive already', inactive, { active: false }, []],
  ] as [string, Partial<AccountRow>, UserChanges, string[]][])('hear of %s, once the transaction is done', async (_case, ana, changes, heard) => {
    const { db, events, controller } = setup(people(ana));
    const told = toldBy(events);
    // Committed: the transaction done, a moment after its last write, as a database does.
    const run = db.tenantTransaction.getMockImplementation()!;
    db.tenantTransaction.mockImplementationOnce(async (work, options) => {
      const result = await run(work, options);
      await new Promise((done) => setImmediate(done));
      expect(told).toEqual([]);
      return result;
    });

    await controller.update(5, changes, me);

    expect(told).toEqual(heard);
  });

  it('hear nothing when the edit is refused', async () => {
    const { events, controller } = setup();
    const told = toldBy(events);

    for (const [id, changes] of [
      [1, { password: 'secreto2' }],
      [1, { active: false }],
      [1, { roleId: 2 }],
      [5, { roleId: 99 }],
    ] as [number, UserChanges][]) {
      expect(await refusalOf(controller.update(id, changes, me))).toBeInstanceOf(BadRequestException);
    }

    expect(told).toEqual([]);
  });
});

// Without an administrator nobody can manage the users or the settings of the space again, but a superadmin.
describe('the last administrator', () => {
  /** Who asks, a superadmin who is not a member of the space, and who cannot log in, or is out of it. */
  const others: AccountRow[] = [
    { id: 1, username: 'raiz', passwordHash: 'x', isSuperadmin: true, role: null },
    { id: 6, username: 'sin.clave', role: 'ADMIN' },
    { id: 7, username: 'inactiva', role: 'ADMIN', passwordHash: 'x', member: { active: false } },
    { id: 8, username: 'bloqueada', role: 'ADMIN', passwordHash: 'x', active: false },
    { id: 9, username: 'quitada', role: 'ADMIN', passwordHash: 'x', member: { removedAt: new Date('2026-12-01T10:00:00Z') } },
    { id: 10, username: 'agente', passwordHash: 'x' },
  ];
  /** With ana, the only administrator who can log in. */
  const alone: AccountRow[] = [{ id: 5, username: 'ana', name: 'Ana', passwordHash: 'x', role: 'ADMIN' }, ...others];
  const visitor = testUser({ superadmin: true, viaSuperadmin: true, spaceRole: null });

  it.each([
    ['made an agent', { roleId: 2 }],
    ['given a role of the team', { roleId: CUSTOM_ROLE.id }],
    ['deactivated', { active: false }],
  ] as [string, UserChanges][])('cannot be %s: the edit is undone and the person is told why', async (_case, changes) => {
    const { stored, ended, calls, controller } = setup(alone);
    const before = stored();

    const refused = await refusalOf(controller.update(5, changes, visitor));

    expect(refused).toBeInstanceOf(BadRequestException);
    expect(refused).toHaveProperty('message', 'Debe quedar al menos un administrador activo. Haz administrador a otra persona antes.');
    // Asked inside the transaction that wrote the edit, after it: thrown there, it undoes the edit, and the sessions go on.
    expect(calls.slice(-2)).toEqual(['update membership of ana', 'count administrators']);
    expect(stored()).toEqual(before);
    expect(ended).toEqual([]);
  });

  it('may stop being one once there is another who can log in', async () => {
    const { member, controller } = setup(alone);

    await controller.update(10, { roleId: 1 }, visitor);
    await controller.update(5, { roleId: 2 }, visitor);

    expect(member('ana')?.role).toBe('Agente');
  });

  // A superadmin may put in order a space that has no administrator left.
  it('is not asked for by an edit that takes no administrator away', async () => {
    const { calls, member, controller } = setup(others);

    await controller.update(10, { active: false }, visitor);
    await controller.update(7, { roleId: 2 }, visitor);

    expect(member('agente')?.active).toBe(false);
    expect(calls).not.toContain('count administrators');
  });

  // Two administrators who demote each other at once would each still see the other. The lock is
  // the one of the space of the request (docs/multi-tenant.md 3.3): another space's edits do not wait.
  it.each([
    ['another role', { roleId: 2 }],
    ['a deactivation', { active: false }],
    ['an activation', { active: true }],
  ] as [string, UserChanges][])('is counted under a lock that %s takes before it reads anything', async (_case, changes) => {
    const { db, calls, controller } = setup(people({ role: 'ADMIN' }));

    await controller.update(5, changes, me);

    expect(ADMINS_LOCK).toBe(7310);
    expect(calls[0]).toBe(`lock 7310 ${TEST_SPACE}`);
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.membership.findUniqueOrThrow.mock.invocationCallOrder[0]);
    // With the time a transaction has unless it says otherwise.
    expect(db.tenantTransaction.mock.calls.map(([, options]) => options)).toEqual([undefined]);
  });

  // Nothing of these takes an administrator away.
  it.each([
    ['a new name', { name: 'Ana María' }],
    ['a new password', { password: 'secreto2' }],
  ] as [string, UserChanges][])(
    'is not looked for, nor the lock taken, to write %s: only the one of the edits of the user, with the ones of who asks held back, before they are read',
    async (_case, changes) => {
      const { db, calls, controller } = setup();

      await controller.update(5, changes, me);

      expect(calls).toEqual(['hold 7313 user:1', 'lock 7313 user:5', ...ROLES_HELD, 'update user ana']);
      expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.membership.findUniqueOrThrow.mock.invocationCallOrder[0]);
    },
  );

  it('counts only the active administrators who can log in', () => {
    expect(workingSpaceAdmin(3)).toEqual({
      spaceId: 3,
      active: true,
      removedAt: null,
      role: { systemKey: 'ADMIN' },
      user: { active: true, passwordHash: { not: null } },
    });
    expect(WORKING_SUPERADMIN).toEqual({ isSuperadmin: true, active: true, passwordHash: { not: null } });
  });
});
