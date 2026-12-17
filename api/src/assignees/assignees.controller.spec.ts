import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ADMIN_USER, EDIT_LOCK, TEST_SPACE, catalogTable, fakeAudit, fakeTenantPrisma, inSpace, sqlText } from '../common/testing';
import { EventsService } from '../events/events.service';
import type { NoticeEvent } from '../events/events.service';
import { spaceContext } from '../spaces/space-context';
import { AssigneesController } from './assignees.controller';
import { ASSISTANT_REFUSED, AssigneeInput, AssigneesService, NOT_A_MEMBER, meansNobody } from './assignees.service';

interface Row {
  id: number;
  name: string;
  /** The user the responsible is linked to. */
  userId: number | null;
  active: boolean;
  _count: { tickets: number };
}

/** A membership of the space, with its user, as the check of a link reads it. */
interface Member {
  userId: number;
  active: boolean;
  removedAt: Date | null;
  user: { name: string; active: boolean; isAssistant: boolean };
}

const member = (userId: number, name: string, more: Partial<Omit<Member, 'user'>> & { user?: Partial<Member['user']> } = {}): Member => ({
  userId,
  active: more.active ?? true,
  removedAt: more.removedAt ?? null,
  user: { name, active: true, isAssistant: false, ...more.user },
});

/** The memberships of the space. User 11 is in none: of another space. */
const MEMBERS: Member[] = [
  member(5, 'Ana Ruiz'),
  member(6, 'Luis Mora'),
  member(7, 'Carla Díaz', { removedAt: new Date('2026-11-02T10:00:00Z') }),
  member(8, 'Pedro Gil', { active: false }),
  member(9, 'Sofía León', { user: { active: false } }),
  member(10, 'Asistente', { user: { isAssistant: true } }),
];

/** A notice of a bell: for whom, of which case, and whether they read it. */
interface Notice {
  id: number;
  userId: number;
  ticketId: number;
  readAt: Date | null;
}

/** The responsibles of each case, by id: José Pérez and Zoe have case 100, Ana has case 101. */
const CASES: Record<number, number[]> = { 100: [2, 3], 101: [1] };

/** What the delete of the notices of the user a responsible stops being picks. */
interface UnlinkedNotices {
  userId: number;
  readAt: null;
  ticket: { assignees: { some: { assigneeId: number } } };
}

describe('responsibles catalog', () => {
  const ana: Row = { id: 1, name: 'Ana', userId: null, active: true, _count: { tickets: 3 } };
  // Linked to a member of the space.
  const jose: Row = { id: 2, name: 'José Pérez', userId: 6, active: true, _count: { tickets: 0 } };
  // Linked to a member taken out of the space since: the link stays.
  const zoe: Row = { id: 3, name: 'Zoe', userId: 7, active: false, _count: { tickets: 1 } };

  /**
   * The controller and its service over a fake database that holds `rows` and records what is
   * written to it. Its table refuses a second responsible with the key of a name, as the unique
   * index of `nameKey` does, and reads each responsible with the name of the user it is linked to,
   * from the memberships of the space (`MEMBERS`). It holds the notices of the bells `notices` too, of
   * the cases of `CASES`, and `told` has what the streams heard of them, and whether it was inside the
   * transaction of the write.
   */
  const setup = (rows: Row[] = [zoe, jose, ana], notices: Notice[] = []) => {
    const table = catalogTable('Assignee', 'nameKey', rows);
    const linked = <T extends { userId?: number | null }>(row: T) => {
      const userId = row.userId ?? null;
      const user = MEMBERS.find((one) => one.userId === userId)?.user;
      return { ...row, userId, membership: user ? { user: { name: user.name } } : null };
    };
    const assignee = {
      ...table,
      findMany: jest.fn(async (args: Parameters<typeof table.findMany>[0]) => (await table.findMany(args)).map(linked)),
      findUnique: jest.fn(async (args: Parameters<typeof table.findUnique>[0]) => {
        const row = await table.findUnique(args);
        return row && linked(row);
      }),
      create: jest.fn(async (args: Parameters<typeof table.create>[0]) => linked(await table.create(args))),
      update: jest.fn(async (args: Parameters<typeof table.update>[0]) => linked(await table.update(args))),
      // By the key of a name, as the catalog looks for one, or by the user, as the check of a link does.
      findFirst: jest.fn((args: { where: { spaceId?: unknown; userId?: number; nameKey?: string } }) => {
        if (args.where.userId === undefined) return table.findFirst(args);
        const found = args.where.spaceId === TEST_SPACE ? table.rows.find((row) => row.userId === args.where.userId) : undefined;
        return Promise.resolve(found ? { name: found.name } : null);
      }),
    };
    const membership = {
      findUnique: jest.fn(({ where }: { where: { userId_spaceId: { userId: number; spaceId: number } } }) => {
        const { userId, spaceId } = where.userId_spaceId;
        const found = spaceId === TEST_SPACE ? MEMBERS.find((one) => one.userId === userId) : undefined;
        return Promise.resolve(found ? { active: found.active, removedAt: found.removedAt, user: { ...found.user } } : null);
      }),
    };
    const locks: string[] = [];
    const $executeRaw = jest.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
      if (sqlText(sql) !== EDIT_LOCK) return Promise.reject(new Error(`Unexpected statement: ${sqlText(sql)}`));
      locks.push(String(values[1]));
      return Promise.resolve(1);
    });
    const notice = {
      deleteMany: jest.fn(({ where }: { where: UnlinkedNotices }) => {
        const { userId, readAt, ticket } = where;
        const gone = notices.filter((one) => one.userId === userId && one.readAt === readAt && CASES[one.ticketId]?.includes(ticket.assignees.some.assigneeId));
        for (const one of gone) notices.splice(notices.indexOf(one), 1);
        return Promise.resolve({ count: gone.length });
      }),
    };
    const db = fakeTenantPrisma({ assignee, membership, notice, $executeRaw });
    const audit = fakeAudit();
    const events = new EventsService();
    const told: (NoticeEvent & { inTransaction: boolean })[] = [];
    events.notices$.subscribe((heard) => told.push({ ...heard, inTransaction: spaceContext.getStore()?.tx !== undefined }));
    const controller = new AssigneesController(new AssigneesService(db.client, audit.service, events));
    return { db, audit, locks, rows: table.rows, notices, told, controller };
  };

  it('lists everyone with the cases they have and the user each one is: the active first, then by name', () => inSpace(TEST_SPACE, async () => {
    expect(await setup().controller.list(ADMIN_USER)).toEqual([
      { id: 1, name: 'Ana', userId: null, userName: null, active: true, tickets: 3 },
      { id: 2, name: 'José Pérez', userId: 6, userName: 'Luis Mora', active: true, tickets: 0 },
      // Still named after leaving the space: who reads the link decides whether it counts.
      { id: 3, name: 'Zoe', userId: 7, userName: 'Carla Díaz', active: false, tickets: 1 },
    ]);
  }));

  // The import asks this of the cells of its sheet, so that it never looks for a person called so, or adds one.
  it('tells the words that on a case mean nobody, however they are written, from a name', () => {
    expect(['ninguno', 'NINGUNO', ' Sin  asignar ', 'sin asignar'].map(meansNobody)).toEqual([true, true, true, true]);
    expect(['Cliente', 'Ana', 'Ninguna', ''].map(meansNobody)).toEqual([false, false, false, false]);
  });

  describe('a new responsible', () => {
    const INCLUDE = { _count: { select: { tickets: true } }, membership: { select: { user: { select: { name: true } } } } };

    it('is a name, stored without the spaces around it or repeated inside', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.create({ name: '  Luis   Ñáñez ' })).toEqual({ id: 9, name: 'Luis Ñáñez', userId: null, userName: null, active: true, tickets: 0 });
      // With the key of the name, which no other responsible can have.
      expect(db.assignee.create).toHaveBeenCalledWith({ data: { name: 'Luis Ñáñez', nameKey: 'luis nanez', userId: undefined, spaceId: 1 }, include: INCLUDE });
    }));

    it.each([undefined, null, '', '   '])('needs a name: %p is refused', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.create({ name } as unknown as AssigneeInput)).rejects.toThrow('El nombre es obligatorio');
      expect(db.assignee.create).not.toHaveBeenCalled();
    }));

    // The import and the assistants find a responsible by name, whatever its case or accents.
    it.each(['Ana', 'ANA', ' ana ', 'jose perez', 'JOSÉ  PÉREZ'])('cannot repeat a name: "%s" is already there', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const failure = await controller.create({ name }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ConflictException);
      expect(failure).toHaveProperty('message', 'Ya existe un responsable con ese nombre');
      // The database refused it: nothing was added.
      expect(db.assignee.rows).toHaveLength(3);
    }));

    // A deactivated responsible is in none of the lists that offer one. "Ya existe" alone would send the person looking for them in vain.
    it.each(['Zoe', ' ZOE '])('cannot repeat the name of a deactivated responsible, and says where to activate them ("%s")', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const failure = await controller.create({ name }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ConflictException);
      expect(failure).toHaveProperty('message', 'Ya existe un responsable con ese nombre, pero está inactivo. Actívalo en Configuración > Responsables.');
      expect(db.assignee.rows).toHaveLength(3);
    }));

    // The unique index lets the first one in; the second is told the name is taken.
    it('is added once when two requests bring the same new name at the same moment', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const answers = await Promise.allSettled([controller.create({ name: 'Luis Ñáñez' }), controller.create({ name: 'LUIS  NANEZ' })]);

      expect(db.assignee.rows.map((row) => row.name)).toEqual(['Zoe', 'José Pérez', 'Ana', 'Luis Ñáñez']);
      expect(answers[0]).toEqual({ status: 'fulfilled', value: { id: 9, name: 'Luis Ñáñez', userId: null, userName: null, active: true, tickets: 0 } });
      expect(answers[1]).toMatchObject({ status: 'rejected', reason: { message: 'Ya existe un responsable con ese nombre' } });
      expect((answers[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    }));

    // Both are how an assistant says that nobody is responsible for a case.
    it.each(['ninguno', 'NINGUNO', 'Sin  asignar'])('cannot be called "%s"', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.create({ name })).rejects.toThrow('no puede ser el nombre de un responsable');
      expect(db.assignee.create).not.toHaveBeenCalled();
    }));

    // "Cliente" used to be an option built into every case. Now a team that wants it adds it here.
    it('can be called "Cliente", a name like any other', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.create({ name: 'Cliente' })).toEqual({ id: 9, name: 'Cliente', userId: null, userName: null, active: true, tickets: 0 });
      expect(db.assignee.create).toHaveBeenCalledTimes(1);
    }));

    it('may come linked to a member of the space', () => inSpace(TEST_SPACE, async () => {
      const { db, locks, controller } = setup();

      expect(await controller.create({ name: 'Ana R.', userId: 5 })).toEqual({ id: 9, name: 'Ana R.', userId: 5, userName: 'Ana Ruiz', active: true, tickets: 0 });
      expect(db.assignee.create).toHaveBeenCalledWith({ data: { name: 'Ana R.', nameKey: 'ana r.', userId: 5, spaceId: 1 }, include: INCLUDE });
      expect(locks).toEqual(['user:5']);
    }));
  });

  describe('an edit', () => {
    it('renames, also to its own name written another way', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.update(2, { name: 'Jose Perez' })).toMatchObject({ id: 2, name: 'Jose Perez', tickets: 0 });
      expect(db.assignee.update.mock.calls[0][0]).toMatchObject({ where: { id: 2, spaceId: 1 }, data: { name: 'Jose Perez', nameKey: 'jose perez' } });
    }));

    // Left as it was, the key would keep the old name from being given to anyone else.
    it('gives a renamed responsible the key of the new name', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.update(1, { name: ' Ana  Ñáñez ' });

      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: 'Ana Ñáñez', nameKey: 'ana nanez', userId: undefined, active: undefined });
      expect(await controller.create({ name: 'Ana' })).toMatchObject({ name: 'Ana' });
    }));

    it('cannot take the name of another responsible', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.update(2, { name: 'ana' })).rejects.toThrow(new ConflictException('Ya existe un responsable con ese nombre'));
      expect(db.assignee.rows.find((row) => row.id === 2)).toMatchObject({ name: 'José Pérez', nameKey: 'jose perez' });
    }));

    it('cannot take the name of a deactivated responsible either, and says where that one is', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.update(2, { name: 'zoe' })).rejects.toThrow(
        'Ya existe un responsable con ese nombre, pero está inactivo. Actívalo en Configuración > Responsables.',
      );
      expect(db.assignee.rows.find((row) => row.id === 2)).toMatchObject({ name: 'José Pérez' });
    }));

    // A rename used to be checked outside of any lock: two renames to the same new name at once
    // both found it free. The unique index lets only one of them in.
    it('gives a new name to one responsible only when two renames to it arrive together', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const answers = await Promise.allSettled([controller.update(2, { name: 'Luis Ñáñez' }), controller.update(3, { name: 'luis nanez' })]);

      expect(answers[0]).toMatchObject({ status: 'fulfilled', value: { id: 2, name: 'Luis Ñáñez' } });
      expect(answers[1]).toMatchObject({ status: 'rejected', reason: new ConflictException('Ya existe un responsable con ese nombre') });
      expect(db.assignee.rows.map((row) => row.name)).toEqual(['Zoe', 'Luis Ñáñez', 'Ana']);
    }));

    it('deactivates and reactivates without touching the name', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.update(1, { active: false })).toMatchObject({ id: 1, name: 'Ana', active: false, tickets: 3 });
      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, userId: undefined, active: false });
      // Nothing to compare the name with: the other rows are not read, only their own, for the audit.
      expect(db.assignee.findMany).not.toHaveBeenCalled();
      expect(db.assignee.findUnique.mock.calls.map(([{ where }]) => where)).toEqual([{ id: 1, spaceId: 1 }]);
    }));

    // The checks of the request body let a null through, and the database takes it in neither column.
    it('reads a null as "not sent"', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.update(1, { name: null, active: null } as unknown as AssigneeInput);

      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, userId: undefined, active: undefined });
    }));
  });

  describe('the user of a responsible', () => {
    it('is linked to an active member of the space, after the lock of the responsible and under the one of the user', () => inSpace(TEST_SPACE, async () => {
      const { db, locks, controller } = setup();

      expect(await controller.update(1, { userId: 5 })).toEqual({ id: 1, name: 'Ana', userId: 5, userName: 'Ana Ruiz', active: true, tickets: 3 });
      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, userId: 5, active: undefined });
      expect(locks).toEqual(['assignee:1:1', 'user:5']);
      expect(db.membership.findUnique).toHaveBeenCalledWith({
        where: { userId_spaceId: { userId: 5, spaceId: TEST_SPACE } },
        select: { active: true, removedAt: true, user: { select: { name: true, active: true, isAssistant: true } } },
      });
      // Before the write: under row-level security, a refusal of the unique index would not say whose it was.
      expect(db.assignee.findFirst).toHaveBeenCalledWith({ where: { spaceId: TEST_SPACE, userId: 5 }, select: { name: true } });
      expect(db.assignee.findFirst.mock.invocationCallOrder[0]).toBeLessThan(db.assignee.update.mock.invocationCallOrder[0]);
    }));

    it('changes to another member', () => inSpace(TEST_SPACE, async () => {
      const { controller } = setup();

      expect(await controller.update(2, { userId: 5 })).toMatchObject({ id: 2, userId: 5, userName: 'Ana Ruiz' });
    }));

    // Taking it away needs nothing of the user: they may have left the space long ago.
    it('is taken away with a null, without looking at the user', () => inSpace(TEST_SPACE, async () => {
      const { db, locks, controller } = setup();

      expect(await controller.update(3, { userId: null })).toMatchObject({ id: 3, userId: null, userName: null });
      expect(db.assignee.update.mock.calls[0][0].data).toMatchObject({ userId: null });
      expect(db.membership.findUnique).not.toHaveBeenCalled();
      expect(locks).toEqual(['assignee:1:3']);
    }));

    it('stays as it is when the request does not say', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.update(2, { name: 'José P.' })).toMatchObject({ id: 2, name: 'José P.', userId: 6, userName: 'Luis Mora' });
      expect(db.membership.findUnique).not.toHaveBeenCalled();
    }));

    // Sent again with the rest of a row: nothing changes, even if that user has left the space since.
    it('is no change when it is the same user again, and is not checked again', () => inSpace(TEST_SPACE, async () => {
      const { db, audit, controller } = setup();

      expect(await controller.update(3, { userId: 7 })).toMatchObject({ id: 3, userId: 7, userName: 'Carla Díaz' });
      expect(db.membership.findUnique).not.toHaveBeenCalled();
      expect(audit.events).toEqual([]);
    }));

    it.each([
      [11, 'who is not in the space'],
      [7, 'who was taken out of it'],
      [8, 'who is deactivated in it'],
      [9, 'whose account is deactivated'],
    ])('cannot be user %d, %s', (userId) => inSpace(TEST_SPACE, async () => {
      const { db, audit, rows, controller } = setup();

      const writes = [controller.update(1, { userId }), controller.create({ name: 'Nuevo', userId })];
      const refusals = await Promise.all(writes.map((write) => write.catch((error: unknown) => error)));

      expect(refusals).toEqual([new BadRequestException(NOT_A_MEMBER), new BadRequestException(NOT_A_MEMBER)]);
      expect(NOT_A_MEMBER).toBe('Ese usuario no puede ser responsable: no es un miembro activo de este espacio.');
      expect(db.assignee.update).not.toHaveBeenCalled();
      expect(db.assignee.create).not.toHaveBeenCalled();
      expect(rows.find((row) => row.id === 1)).toMatchObject({ userId: null });
      expect(audit.events).toEqual([]);
    }));

    // The user of the MCP server works for whoever asks it: "Mis casos" would be nobody's.
    it('cannot be the assistant', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.update(1, { userId: 10 })).rejects.toThrow(new BadRequestException(ASSISTANT_REFUSED));
      expect(ASSISTANT_REFUSED).toBe('El usuario asistente no puede ser responsable.');
      expect(db.assignee.update).not.toHaveBeenCalled();
    }));

    it('cannot be a user who is another responsible already, and says which one', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const writes = [controller.update(1, { userId: 6 }), controller.create({ name: 'Nuevo', userId: 6 })];
      const refusals = await Promise.all(writes.map((write) => write.catch((error: unknown) => error)));

      const taken = new ConflictException('Ese usuario ya es el responsable «José Pérez».');
      expect(refusals).toEqual([taken, taken]);
      expect(db.assignee.update).not.toHaveBeenCalled();
      expect(db.assignee.create).not.toHaveBeenCalled();
    }));
  });

  // An unread notice goes when its person is taken off the case, and a responsible that stops being them takes them off
  // every case it has at once.
  describe('the bell of the user a responsible stops being', () => {
    /**
     * Luis Mora (6), the user of José Pérez: a notice of case 100, of José, unread and another read, and one of case
     * 101, which is not of José. And Carla Díaz (7), of Zoe, with one of case 100 too.
     */
    const bells = (): Notice[] => [
      { id: 1, userId: 6, ticketId: 100, readAt: null },
      { id: 2, userId: 6, ticketId: 100, readAt: new Date('2026-12-16T10:00:00Z') },
      { id: 3, userId: 6, ticketId: 101, readAt: null },
      { id: 4, userId: 7, ticketId: 100, readAt: null },
    ];

    it.each([
      ['to another member', 5],
      ['away', null],
    ])('loses the unread notices of its cases when the link goes %s, and hears of it once the edit is committed', (_how, userId) => inSpace(TEST_SPACE, async () => {
      const { db, notices, told, controller } = setup(undefined, bells());

      expect(await controller.update(2, { userId })).toMatchObject({ id: 2, userId });

      expect(db.notice.deleteMany).toHaveBeenCalledWith({ where: { userId: 6, readAt: null, ticket: { assignees: { some: { assigneeId: 2 } } } } });
      expect(db.notice.deleteMany.mock.invocationCallOrder[0]).toBeGreaterThan(db.assignee.update.mock.invocationCallOrder[0]);
      // The read one, the one of a case of another responsible, and the one of somebody else stay.
      expect(notices.map(({ id }) => id)).toEqual([2, 3, 4]);
      expect(told).toEqual([{ spaceId: TEST_SPACE, userId: 6, inTransaction: false }]);
    }));

    it('loses nothing, and nobody is told, when the user stays: a rename, a change of state, the same user again or a first link', () => inSpace(TEST_SPACE, async () => {
      const { db, notices, told, controller } = setup(undefined, bells());

      await controller.update(2, { name: 'José P.', active: false });
      await controller.update(2, { userId: 6 });
      await controller.update(1, { userId: 5 });

      expect(db.notice.deleteMany).not.toHaveBeenCalled();
      expect(notices).toEqual(bells());
      expect(told).toEqual([]);
    }));

    // Their bell shows the same as before.
    it('is not told when they had no unread notice of its cases', () => inSpace(TEST_SPACE, async () => {
      const { db, told, controller } = setup(undefined, bells().filter(({ id }) => id !== 1));

      await controller.update(2, { userId: null });

      expect(db.notice.deleteMany).toHaveBeenCalledTimes(1);
      expect(told).toEqual([]);
    }));

    // The database puts back what the transaction deleted: the bell shows what it did.
    it('is not told when the edit fails, after the delete or before it', () => inSpace(TEST_SPACE, async () => {
      const { db, audit, told, controller } = setup(undefined, bells());

      await expect(controller.update(2, { name: 'ana', userId: null })).rejects.toThrow(new ConflictException('Ya existe un responsable con ese nombre'));
      await expect(controller.update(99, { userId: null })).rejects.toMatchObject({ code: 'P2025' });
      expect(db.notice.deleteMany).not.toHaveBeenCalled();
      audit.record.mockRejectedValueOnce(new Error('sin auditoría'));
      await expect(controller.update(2, { userId: null })).rejects.toThrow('sin auditoría');

      expect(db.notice.deleteMany).toHaveBeenCalledTimes(1);
      expect(told).toEqual([]);
    }));

    // Only a responsible without cases can be deleted: there is no notice of one of them to take.
    it('loses nothing with a delete', () => inSpace(TEST_SPACE, async () => {
      const { db, notices, told, controller } = setup(undefined, bells());

      await controller.remove(2);
      await expect(controller.remove(3)).rejects.toBeInstanceOf(ConflictException);

      expect(db.notice.deleteMany).not.toHaveBeenCalled();
      expect(notices).toEqual(bells());
      expect(told).toEqual([]);
    }));
  });

  describe('a delete', () => {
    it('removes a responsible without cases', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.remove(2);

      expect(db.assignee.delete).toHaveBeenCalledWith({ where: { id: 2, spaceId: 1 } });
    }));

    // Deleting them would leave their cases without a responsible, and the history without the name.
    it.each([
      [1, 'Ana tiene 3 casos asignados.'],
      [3, 'Zoe tiene 1 caso asignado.'],
    ])('refuses one with cases, and says what to do instead (%d)', (id, start) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const failure = await controller.remove(id).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ConflictException);
      expect(failure).toHaveProperty('message', `${start} Desactívalo para que no aparezca en los casos nuevos, o reasigna sus casos antes de eliminarlo.`);
      expect(db.assignee.delete).not.toHaveBeenCalled();
    }));

    it('answers 404 for a responsible that is not there', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.remove(99)).rejects.toBeInstanceOf(NotFoundException);
      expect(db.assignee.delete).not.toHaveBeenCalled();
    }));
  });

  describe('the audit', () => {
    const of = (id: number) => ({ target: { type: 'assignee', id }, spaceId: TEST_SPACE });

    it('has a row for each responsible added, edited and deleted', () => inSpace(TEST_SPACE, async () => {
      const { audit, controller } = setup();

      await controller.create({ name: 'Luis Ñáñez' });
      await controller.update(1, { name: 'Ana Ñáñez' });
      await controller.update(3, { active: true });
      await controller.remove(2);

      expect(audit.events).toEqual([
        { action: 'catalog.assignee.created', ...of(9), details: { name: 'Luis Ñáñez', active: true, userId: null, userName: null } },
        { action: 'catalog.assignee.updated', ...of(1), details: { before: { name: 'Ana' }, after: { name: 'Ana Ñáñez' } } },
        { action: 'catalog.assignee.updated', ...of(3), details: { before: { active: false }, after: { active: true } } },
        { action: 'catalog.assignee.deleted', ...of(2), details: { name: 'José Pérez', active: true, userId: 6, userName: 'Luis Mora' } },
      ]);
    }));

    // The id and the name as they were then, plain values: an edit compares them one by one.
    it('says who the user of a responsible was and is, by id and by name', () => inSpace(TEST_SPACE, async () => {
      const { audit, controller } = setup();

      await controller.create({ name: 'Luis Ñáñez', userId: 5 });
      await controller.update(1, { userId: 8 }).catch(() => undefined);
      await controller.update(2, { userId: null });
      await controller.update(1, { userId: 6 });
      await controller.update(1, { userId: 6, name: 'Ana', active: true });

      expect(audit.events).toEqual([
        { action: 'catalog.assignee.created', ...of(9), details: { name: 'Luis Ñáñez', active: true, userId: 5, userName: 'Ana Ruiz' } },
        { action: 'catalog.assignee.updated', ...of(2), details: { before: { userId: 6, userName: 'Luis Mora' }, after: { userId: null, userName: null } } },
        { action: 'catalog.assignee.updated', ...of(1), details: { before: { userId: null, userName: null }, after: { userId: 6, userName: 'Luis Mora' } } },
      ]);
    }));

    it('has none for what is refused, nor for an edit that leaves the responsible as they were', () => inSpace(TEST_SPACE, async () => {
      const { audit, controller } = setup();

      const refused = await Promise.allSettled([
        controller.create({ name: 'ana' }),
        controller.create({ name: 'ninguno' }),
        controller.update(2, { name: 'Zoe' }),
        controller.update(99, { active: false }),
        controller.remove(1),
        controller.remove(99),
      ]);
      expect(refused.map(({ status }) => status)).toEqual(Array.from({ length: 6 }, () => 'rejected'));
      await controller.update(1, { name: 'Ana', active: true });

      expect(audit.events).toEqual([]);
    }));
  });

  describe('the request body', () => {
    const errors = async (input: Record<string, unknown>): Promise<string[]> =>
      (await validate(plainToInstance(AssigneeInput, input))).flatMap((error) => Object.values(error.constraints ?? {}));

    it('accepts a name of up to 80 characters and says in Spanish when it is longer', async () => {
      expect(await errors({ name: 'a'.repeat(80) })).toEqual([]);
      expect(await errors({ name: 'a'.repeat(81) })).toEqual(['El nombre no puede tener más de 80 caracteres']);
    });

    it('refuses a name or a state of the wrong kind', async () => {
      expect(await errors({ name: 7 })).not.toEqual([]);
      expect(await errors({ active: 'no' })).not.toEqual([]);
    });

    // Null takes the link away. An id that cannot be one is a user that does not exist, and not a 500.
    it('takes the id of a user, or null, and says in Spanish when it cannot be one', async () => {
      expect(await errors({ userId: 5 })).toEqual([]);
      expect(await errors({ userId: null })).toEqual([]);
      expect(await errors({ userId: 0 })).toEqual(['El usuario no existe']);
      expect(await errors({ userId: 2 ** 31 })).toEqual(['El usuario no existe']);
      expect(await errors({ userId: 1.5 })).not.toEqual([]);
      expect(await errors({ userId: '5' })).not.toEqual([]);
    });
  });
});
