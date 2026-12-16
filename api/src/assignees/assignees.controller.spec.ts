import { ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ADMIN_USER, TEST_SPACE, catalogTable, fakeAudit, fakeTenantPrisma, inSpace } from '../common/testing';
import { AssigneesController } from './assignees.controller';
import { AssigneeInput, AssigneesService, meansNobody } from './assignees.service';

interface Row {
  id: number;
  name: string;
  active: boolean;
  _count: { tickets: number };
}

describe('responsibles catalog', () => {
  const ana: Row = { id: 1, name: 'Ana', active: true, _count: { tickets: 3 } };
  const jose: Row = { id: 2, name: 'José Pérez', active: true, _count: { tickets: 0 } };
  const zoe: Row = { id: 3, name: 'Zoe', active: false, _count: { tickets: 1 } };

  /**
   * The controller and its service over a fake database that holds `rows` and records what is
   * written to it. Its table refuses a second responsible with the key of a name, as the unique
   * index of `nameKey` does.
   */
  const setup = (rows: Row[] = [zoe, jose, ana]) => {
    const db = fakeTenantPrisma({ assignee: catalogTable('Assignee', 'nameKey', rows) });
    const audit = fakeAudit();
    return { db, audit, controller: new AssigneesController(new AssigneesService(db.client, audit.service)) };
  };

  it('lists everyone with the cases they have: the active first, then by name', () => inSpace(TEST_SPACE, async () => {
    expect(await setup().controller.list(ADMIN_USER)).toEqual([
      { id: 1, name: 'Ana', active: true, tickets: 3 },
      { id: 2, name: 'José Pérez', active: true, tickets: 0 },
      { id: 3, name: 'Zoe', active: false, tickets: 1 },
    ]);
  }));

  // The import asks this of the cells of its sheet, so that it never looks for a person called so, or adds one.
  it('tells the words that on a case mean nobody, however they are written, from a name', () => {
    expect(['ninguno', 'NINGUNO', ' Sin  asignar ', 'sin asignar'].map(meansNobody)).toEqual([true, true, true, true]);
    expect(['Cliente', 'Ana', 'Ninguna', ''].map(meansNobody)).toEqual([false, false, false, false]);
  });

  describe('a new responsible', () => {
    it('is a name, stored without the spaces around it or repeated inside', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.create({ name: '  Luis   Ñáñez ' })).toEqual({ id: 9, name: 'Luis Ñáñez', active: true, tickets: 0 });
      // With the key of the name, which no other responsible can have.
      expect(db.assignee.create).toHaveBeenCalledWith({ data: { name: 'Luis Ñáñez', nameKey: 'luis nanez', spaceId: 1 }, include: { _count: { select: { tickets: true } } } });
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
      expect(answers[0]).toEqual({ status: 'fulfilled', value: { id: 9, name: 'Luis Ñáñez', active: true, tickets: 0 } });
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

      expect(await controller.create({ name: 'Cliente' })).toEqual({ id: 9, name: 'Cliente', active: true, tickets: 0 });
      expect(db.assignee.create).toHaveBeenCalledTimes(1);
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

      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: 'Ana Ñáñez', nameKey: 'ana nanez', active: undefined });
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
      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, active: false });
      // Nothing to compare the name with: the other rows are not read, only their own, for the audit.
      expect(db.assignee.findMany).not.toHaveBeenCalled();
      expect(db.assignee.findUnique.mock.calls.map(([{ where }]) => where)).toEqual([{ id: 1, spaceId: 1 }]);
    }));

    // The checks of the request body let a null through, and the database takes it in neither column.
    it('reads a null as "not sent"', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.update(1, { name: null, active: null } as unknown as AssigneeInput);

      expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, active: undefined });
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
        { action: 'catalog.assignee.created', ...of(9), details: { name: 'Luis Ñáñez', active: true } },
        { action: 'catalog.assignee.updated', ...of(1), details: { before: { name: 'Ana' }, after: { name: 'Ana Ñáñez' } } },
        { action: 'catalog.assignee.updated', ...of(3), details: { before: { active: false }, after: { active: true } } },
        { action: 'catalog.assignee.deleted', ...of(2), details: { name: 'José Pérez', active: true } },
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
  });
});
