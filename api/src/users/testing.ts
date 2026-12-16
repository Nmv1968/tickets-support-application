import type { Permission, SystemRole } from '@prisma/client';
import { searchKey } from '../common/labels';
import { EDIT_LOCK, HOLD_EDITS, TEST_SPACE, fakeTenantPrisma, missingRow, sqlText, systemRole, uniqueViolation } from '../common/testing';
import { EventsService } from '../events/events.service';
import { spaceContext } from '../spaces/space-context';
import { WORKING_SUPERADMIN, workingSpaceAdmin } from './admins';

// What the tests of the users and of the seed share: their accounts and their memberships in memory.
// Only tests load this file: the build leaves it out (tsconfig.build.json).

/** A role of the space of the test. */
export interface StoredRole {
  id: number;
  name: string;
  systemKey: SystemRole | null;
  permissions: Permission[];
}

/** A role the team made, the id 7 of the space of the test. */
export const CUSTOM_ROLE: StoredRole = { id: 7, name: 'Consulta', systemKey: null, permissions: ['CASOS_VER'] };

/** Another one, the id 8, who manages the users without being an administrator. */
export const MANAGER_ROLE: StoredRole = { id: 8, name: 'Coordinación', systemKey: null, permissions: ['CASOS_VER', 'USUARIOS_GESTIONAR'] };

/** A user as a test gives it. What it leaves out: active, without a password nor one to change, an agent of the space of the test and of no other. */
export interface AccountRow {
  id?: number;
  username: string;
  name?: string;
  active?: boolean;
  passwordHash?: string | null;
  isSuperadmin?: boolean;
  isAssistant?: boolean;
  mustChangePassword?: boolean;
  tokenVersion?: number;
  /** Their system role in the space of the test, 'CUSTOM' for `CUSTOM_ROLE`, the id of any other, null for who has no membership of it. */
  role?: SystemRole | 'CUSTOM' | number | null;
  /** The state of that membership. */
  member?: { active?: boolean; removedAt?: Date | null };
  /** How many other spaces they have a membership in. */
  otherSpaces?: number;
}

/** A user as the fake holds it. */
export interface StoredAccount {
  id: number;
  username: string;
  name: string;
  active: boolean;
  passwordHash: string | null;
  isSuperadmin: boolean;
  isAssistant: boolean;
  mustChangePassword: boolean;
  tokenVersion: number;
}

interface StoredMember {
  userId: number;
  spaceId: number;
  roleId: number;
  active: boolean;
  removedAt: Date | null;
}

/** What a new user has when nothing else is said, as the database gives it. */
const NEW_USER = { active: true, passwordHash: null, isSuperadmin: false, isAssistant: false, mustChangePassword: false, tokenVersion: 0 };

type Data = Record<string, unknown>;

/** `row` with what an update writes on it: undefined is not sent, and the `{ increment }` of a number is done as the database does it. */
function written<Row extends object>(row: Row, data: Data): Row {
  const next = { ...row } as Data;
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const increment = value && typeof value === 'object' && 'increment' in value ? (value as { increment: number }).increment : null;
    next[key] = increment === null ? value : Number(next[key]) + increment;
  }
  return next as Row;
}

/**
 * The users of an installation in memory, with their memberships of the space `spaceId`, as a fake
 * TenantPrisma: the calls `UsersService` and `SeedService` make, and no other. As in the database, a
 * username is taken once (P2002), a row that is not there is a P2025, the memberships of other spaces
 * are only seen by the function that counts them, who is a superadmin or the assistant changes only with
 * `{ console: true }`, and a `tenantTransaction` that throws undoes what it wrote. `calls` says what was asked, in order: the lock, each write with its user and whether it ran
 * in a transaction, the counts of administrators.
 *
 * The roles of the space are the two system ones, `CUSTOM_ROLE`, `MANAGER_ROLE` and `moreRoles`, with the calls
 * `RolesService` makes on them: a name is taken once, as in the database.
 */
export function fakeAccounts(rows: AccountRow[], spaceId = TEST_SPACE, moreRoles: StoredRole[] = []) {
  let roles: StoredRole[] = [systemRole('ADMIN'), systemRole('AGENT'), CUSTOM_ROLE, MANAGER_ROLE, ...moreRoles];
  let lastId = 0;
  let users: StoredAccount[] = [];
  let members: StoredMember[] = [];
  const others = new Map<number, number>();
  for (const { role = 'AGENT', member, otherSpaces = 0, ...user } of rows) {
    const id = user.id ?? lastId + 1;
    lastId = Math.max(lastId, id);
    users.push({ name: user.username, ...NEW_USER, ...user, id });
    others.set(id, otherSpaces);
    const roleId = role === 'CUSTOM' ? CUSTOM_ROLE.id : typeof role === 'number' ? role : role && systemRole(role).id;
    if (roleId) members.push({ userId: id, spaceId, roleId, active: true, removedAt: null, ...member });
  }

  const calls: string[] = [];
  const say = (call: string): void => {
    calls.push(spaceContext.getStore()?.tx ? call : `${call} (outside a transaction)`);
  };
  const userOf = (id: number): StoredAccount => users.find((user) => user.id === id)!;
  const full = (member: StoredMember) => ({ ...member, role: roles.find((role) => role.id === member.roleId)!, user: { ...userOf(member.userId) } });
  const memberAt = (key: { userId: number; spaceId: number }): StoredMember | undefined =>
    members.find((member) => member.userId === key.userId && member.spaceId === key.spaceId);
  const administrators = (): StoredMember[] =>
    members.filter((member) => {
      const { role, user } = full(member);
      return role.systemKey === 'ADMIN' && member.active && !member.removedAt && user.active && !!user.passwordHash;
    });
  const refuseRoleName = (data: Data, id?: number): void => {
    if (data.nameKey !== undefined && roles.some((role) => role.id !== id && searchKey(role.name) === data.nameKey)) throw uniqueViolation('SpaceRole');
  };
  type MemberKey = { userId_spaceId: { userId: number; spaceId: number }; removedAt?: null; active?: true };
  const addMember = (data: Data): void => {
    const row = { active: true, removedAt: null, ...data } as StoredMember;
    if (memberAt(row)) throw uniqueViolation('Membership');
    members.push(row);
  };
  /** The refusal of the trigger of the flags, for a write that takes `before` to `after`. */
  const checkFlags = (before: Pick<StoredAccount, 'isSuperadmin' | 'isAssistant'>, after: StoredAccount): void => {
    if (before.isSuperadmin === after.isSuperadmin && before.isAssistant === after.isAssistant) return;
    if (!spaceContext.getStore()?.console) throw new Error(`The flags of ${after.username} change only from the console`);
  };
  /** Runs `work` a moment later, as a query does. */
  const query = <T>(work: () => T): Promise<T> => Promise.resolve().then(work);

  const db = fakeTenantPrisma({
    // Only how many there are, for the text of a 403 (`noPermission`).
    space: { count: jest.fn().mockResolvedValue(1) },
    user: {
      count: jest.fn((args?: { where: unknown }) =>
        query(() => {
          if (args === undefined) return users.length;
          expect(args.where).toEqual(WORKING_SUPERADMIN);
          return users.filter((user) => user.isSuperadmin && user.active && user.passwordHash).length;
        }),
      ),
      findUnique: jest.fn(({ where }: { where: { username: string } | { id: number } }) =>
        query(() => {
          const user = users.find((candidate) => ('id' in where ? candidate.id === where.id : candidate.username === where.username));
          return user ? { ...user } : null;
        }),
      ),
      createMany: jest.fn(({ data }: { data: (Data & { id: number; username: string })[] }) =>
        query(() => {
          for (const row of data) {
            say(`create user ${row.username}`);
            if (users.some((user) => user.username === row.username)) throw uniqueViolation('User');
            const added = { ...NEW_USER, ...row } as unknown as StoredAccount;
            checkFlags({ isSuperadmin: false, isAssistant: false }, added);
            users.push(added);
          }
          return { count: data.length };
        }),
      ),
      update: jest.fn(({ where, data }: { where: { id: number }; data: Data }) =>
        query(() => {
          const user = users.find((candidate) => candidate.id === where.id);
          if (!user) throw missingRow('User');
          say(`update user ${user.username}`);
          const next = written(user, data);
          checkFlags(user, next);
          users = users.map((candidate) => (candidate.id === where.id ? next : candidate));
          return { ...next };
        }),
      ),
    },
    membership: {
      findMany: jest.fn(({ where, orderBy }: { where: Data; orderBy?: unknown }) =>
        query(() => {
          if ('user' in where && !('role' in where)) {
            // The other assistants of the space: all the seed asks of the users by itself.
            const { not } = (where.user as { username: { not: string } }).username;
            expect(where).toEqual({ user: { isAssistant: true, username: { not } } });
            return members.map(full).filter(({ user }) => user.isAssistant && user.username !== not);
          }
          if (orderBy === undefined) {
            expect(where).toEqual(workingSpaceAdmin(spaceId));
            return administrators().map(full);
          }
          expect({ where, orderBy }).toEqual({ where: { removedAt: null }, orderBy: { user: { name: 'asc' } } });
          const listed = members.filter((member) => !member.removedAt).map(full);
          return listed.sort((a, b) => a.user.name.localeCompare(b.user.name, 'es'));
        }),
      ),
      // An assistant of the space who may log in, unless it is `not`: the one made in the console, for the seed.
      findFirst: jest.fn(({ where }: { where: { user: { id?: { not: number } } } }) =>
        query(() => {
          const not = where.user.id?.not;
          expect(where).toEqual({ spaceId, active: true, removedAt: null, user: { isAssistant: true, active: true, ...(not !== undefined && { id: { not } }) } });
          const found = members.filter(({ active, removedAt, userId }) => active && !removedAt && userOf(userId).isAssistant && userOf(userId).active && userId !== not);
          return found.length > 0 ? { ...full(found[0]), space: { name: `Espacio ${spaceId}` } } : null;
        }),
      ),
      findUnique: jest.fn(({ where }: { where: MemberKey }) =>
        query(() => {
          const member = memberAt(where.userId_spaceId);
          if (!member || (where.removedAt === null && member.removedAt)) return null;
          return where.active && !member.active ? null : full(member);
        }),
      ),
      findUniqueOrThrow: jest.fn(({ where }: { where: MemberKey }) =>
        query(() => {
          const member = memberAt(where.userId_spaceId);
          expect(where.removedAt).toBeNull();
          if (!member || member.removedAt) throw missingRow('Membership');
          return full(member);
        }),
      ),
      // Who has a role, for the deletion of it, or the administrators.
      count: jest.fn(({ where }: { where: { roleId?: number } }) =>
        query(() => {
          if (where.roleId !== undefined) {
            expect(where).toEqual({ spaceId, roleId: where.roleId, removedAt: null });
            return members.filter(({ roleId, removedAt }) => roleId === where.roleId && !removedAt).length;
          }
          expect(where).toEqual(workingSpaceAdmin(spaceId));
          say('count administrators');
          return administrators().length;
        }),
      ),
      create: jest.fn(({ data }: { data: Data & { userId: number } }) =>
        query(() => {
          say(`create membership of ${userOf(data.userId).username}`);
          addMember(data);
        }),
      ),
      update: jest.fn(({ where, data }: { where: MemberKey; data: Data }) =>
        query(() => {
          const member = memberAt(where.userId_spaceId);
          if (!member) throw missingRow('Membership');
          say(`update membership of ${userOf(member.userId).username}`);
          members = members.map((candidate) => (candidate === member ? written(candidate, data) : candidate));
        }),
      ),
      updateMany: jest.fn(({ where, data }: { where: { spaceId: number; roleId: number }; data: Data }) =>
        query(() => {
          members = members.map((member) => (member.spaceId === where.spaceId && member.roleId === where.roleId ? written(member, data) : member));
        }),
      ),
      upsert: jest.fn(({ where, create, update }: { where: MemberKey; create: Data; update: Data }) =>
        query(() => {
          const member = memberAt(where.userId_spaceId);
          say(`${member ? 'update' : 'create'} membership of ${userOf(where.userId_spaceId.userId).username}`);
          if (member) members = members.map((candidate) => (candidate === member ? written(candidate, update) : candidate));
          else addMember(create);
        }),
      ),
    },
    spaceRole: {
      // The order is the one of the database: here, the one they were made in.
      findMany: jest.fn<Promise<StoredRole[]>, [unknown]>(() => query(() => [...roles])),
      count: jest.fn(({ where }: { where: { spaceId: number } }) => query(() => (where.spaceId === spaceId ? roles.length : 0))),
      create: jest.fn(({ data }: { data: Data & { name: string } }) =>
        query(() => {
          say(`create role ${data.name}`);
          refuseRoleName(data);
          const role = { id: 1 + Math.max(...roles.map(({ id }) => id)), name: data.name, systemKey: null, permissions: data.permissions as Permission[] };
          roles.push(role);
          return role;
        }),
      ),
      update: jest.fn(({ where, data }: { where: { id: number }; data: Data }) =>
        query(() => {
          const role = roles.find(({ id }) => id === where.id);
          if (!role) throw missingRow('SpaceRole');
          say(`update role ${role.name}`);
          refuseRoleName(data, role.id);
          const next = written(role, data);
          roles = roles.map((candidate) => (candidate === role ? next : candidate));
          return next;
        }),
      ),
      delete: jest.fn(({ where }: { where: { id: number } }) =>
        query(() => {
          // The foreign key: a membership points at its role, also the one of who was taken out.
          if (members.some(({ roleId }) => roleId === where.id)) throw new Error(`Somebody still has the role ${where.id}`);
          say(`delete role ${roles.find(({ id }) => id === where.id)?.name}`);
          roles = roles.filter(({ id }) => id !== where.id);
        }),
      ),
      findUnique: jest.fn(({ where }: { where: { id: number } }) => query(() => roles.find((role) => role.id === where.id) ?? null)),
      findUniqueOrThrow: jest.fn(({ where }: { where: { spaceId_systemKey: { spaceId: number; systemKey: SystemRole } } }) =>
        query(() => {
          if (where.spaceId_systemKey.spaceId !== spaceId) throw missingRow('SpaceRole');
          return systemRole(where.spaceId_systemKey.systemKey);
        }),
      ),
    },
    $executeRaw: jest.fn((sql: TemplateStringsArray, ...values: unknown[]) =>
      query(() => {
        const text = sqlText(sql);
        if (text !== EDIT_LOCK && text !== HOLD_EDITS) expect(text).toBe('SELECT pg_advisory_xact_lock(?::int, ?::int)');
        say(`${text === HOLD_EDITS ? 'hold' : 'lock'} ${values.join(' ')}`);
        return 1;
      }),
    ),
    $queryRaw: jest.fn((sql: TemplateStringsArray, ...values: unknown[]) =>
      query(() => {
        const text = sqlText(sql);
        if (text.startsWith('SELECT nextval(')) return [{ id: ++lastId }];
        expect(values[1]).toBe(spaceId);
        if (text === 'SELECT u.id FROM unnest(?::int[]) AS u(id) WHERE app_user_other_spaces(u.id, ?::int) = 0') {
          return (values[0] as number[]).filter((id) => !others.get(id)).map((id) => ({ id }));
        }
        expect(text).toBe('SELECT app_user_other_spaces(?::int, ?::int) AS count');
        return [{ count: others.get(values[0] as number) ?? 0 }];
      }),
    ),
  });
  const transaction = db.tenantTransaction.getMockImplementation()!;
  db.tenantTransaction.mockImplementation(async (work, options) => {
    const before = { users: [...users], members: [...members], roles: [...roles] };
    try {
      return await transaction(work, options);
    } catch (error) {
      ({ users, members, roles } = before);
      throw error;
    }
  });

  const events = new EventsService();
  /** Each user whose open streams of events were told to end, with the version of the sessions stored at that moment. */
  const ended: string[] = [];
  events.sessionsEnded$.subscribe((id) => ended.push(`${userOf(id).username} ${userOf(id).tokenVersion}`));

  return {
    db,
    events,
    ended,
    calls,
    /** The user `username` as stored now, undefined for one who is not there. */
    user: (username: string): StoredAccount | undefined => users.find((user) => user.username === username),
    /** Their membership of the space: the name of the role and its state, undefined for who has none. */
    member: (username: string): { role: string; active: boolean; removedAt: Date | null } | undefined => {
      const member = members.find(({ userId }) => userOf(userId).username === username);
      return member && { role: full(member).role.name, active: member.active, removedAt: member.removedAt };
    },
    /** The role `name` as stored now, undefined for one that is not there. */
    role: (name: string): StoredRole | undefined => roles.find((role) => role.name === name),
    /** Every user, membership and role, to check that nothing changed. */
    stored: () => ({ users: users.map((user) => ({ ...user })), members: members.map((member) => ({ ...member })), roles: roles.map((role) => ({ ...role })) }),
  };
}
