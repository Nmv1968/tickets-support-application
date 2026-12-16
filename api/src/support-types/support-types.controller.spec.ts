import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ADMIN_USER, TEST_SPACE, catalogTable, fakeAudit, fakeTenantPrisma, inSpace } from '../common/testing';
import { SupportTypesController } from './support-types.controller';
import { SupportTypeInput, SupportTypesService } from './support-types.service';

interface Row {
  id: number;
  name: string;
  color: string;
  active: boolean;
  _count: { tickets: number };
}

describe('support types catalog', () => {
  const training: Row = { id: 1, name: 'Capacitación', color: '#0c7beb', active: true, _count: { tickets: 3 } };
  const failure: Row = { id: 2, name: 'Falla del sistema', color: '#e5484d', active: true, _count: { tickets: 0 } };
  const other: Row = { id: 3, name: 'Otro', color: '#64748b', active: false, _count: { tickets: 1 } };
  const COLOR_REFUSED = 'El color debe ser un código hexadecimal como #1a2b3c';

  /**
   * The controller and its service over a fake database that holds `rows` and records what is
   * written to it. Its table refuses a second type with the key of a name, as the unique index of
   * `nameKey` does.
   */
  const setup = (rows: Row[] = [other, failure, training]) => {
    const db = fakeTenantPrisma({ supportType: catalogTable('SupportType', 'nameKey', rows) });
    const audit = fakeAudit();
    return { db, audit, controller: new SupportTypesController(new SupportTypesService(db.client, audit.service)) };
  };

  it('lists every type with its colour and the cases that carry it: the active first, then by name', () => inSpace(TEST_SPACE, async () => {
    expect(await setup().controller.list(ADMIN_USER)).toEqual([
      { id: 1, name: 'Capacitación', color: '#0c7beb', active: true, tickets: 3 },
      { id: 2, name: 'Falla del sistema', color: '#e5484d', active: true, tickets: 0 },
      { id: 3, name: 'Otro', color: '#64748b', active: false, tickets: 1 },
    ]);
  }));

  describe('a new type', () => {
    it('is a name and a colour: the name without spare spaces, the colour in lowercase', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.create({ name: '  Error  de usuario ', color: '#1A2B3C' })).toEqual({
        id: 9,
        name: 'Error de usuario',
        color: '#1a2b3c',
        active: true,
        tickets: 0,
      });
      expect(db.supportType.create).toHaveBeenCalledWith({
        data: { name: 'Error de usuario', nameKey: 'error de usuario', color: '#1a2b3c', spaceId: 1 },
        include: { _count: { select: { tickets: true } } },
      });
    }));

    it.each([undefined, null, '', '   '])('needs a name: %p is refused', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.create({ name, color: '#1a2b3c' } as unknown as SupportTypeInput)).rejects.toThrow('El nombre es obligatorio');
      expect(db.supportType.create).not.toHaveBeenCalled();
    }));

    // The label of a type is drawn in its colour, and there is no default one to fall back on.
    it.each([undefined, null, ''])('needs a colour: %p is refused', (color) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.create({ name: 'Error de usuario', color } as unknown as SupportTypeInput).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', COLOR_REFUSED);
      expect(db.supportType.create).not.toHaveBeenCalled();
    }));

    // The import and the assistants find a type by name, whatever its case or accents.
    it.each(['Capacitación', 'CAPACITACION', ' capacitación ', 'falla  del sistema'])('cannot repeat a name: "%s" is already there', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.create({ name, color: '#1a2b3c' }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ConflictException);
      expect(refused).toHaveProperty('message', 'Ya existe un tipo de soporte con ese nombre');
      // The database refused it: nothing was added.
      expect(db.supportType.rows).toHaveLength(3);
    }));

    // A deactivated type is in none of the lists that offer one. "Ya existe" alone would send the person looking for it in vain.
    it.each(['Otro', ' OTRO '])('cannot repeat the name of a deactivated type, and says where to activate it ("%s")', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.create({ name, color: '#1a2b3c' }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ConflictException);
      expect(refused).toHaveProperty('message', 'Ya existe un tipo de soporte con ese nombre, pero está inactivo. Actívalo en Configuración > Tipos de soporte.');
      expect(db.supportType.rows).toHaveLength(3);
    }));

    // The unique index lets the first one in; the second is told the name is taken.
    it('is added once when two requests bring the same new name at the same moment', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const answers = await Promise.allSettled([controller.create({ name: 'Consulta', color: '#1a2b3c' }), controller.create({ name: 'CONSULTA', color: '#445566' })]);

      expect(db.supportType.rows.map((row) => [row.name, row.color])).toEqual([
        ['Otro', '#64748b'],
        ['Falla del sistema', '#e5484d'],
        ['Capacitación', '#0c7beb'],
        ['Consulta', '#1a2b3c'],
      ]);
      expect(answers[0]).toEqual({ status: 'fulfilled', value: { id: 9, name: 'Consulta', color: '#1a2b3c', active: true, tickets: 0 } });
      expect(answers[1]).toMatchObject({ status: 'rejected', reason: { message: 'Ya existe un tipo de soporte con ese nombre' } });
      expect((answers[1] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictException);
    }));

    // The dashboard and its reports put the cases without a type in a row called "Sin tipo". A type
    // with that name would give them two rows with the same label and different counts.
    it.each(['Sin tipo', 'SIN TIPO', ' sin   tipo '])('cannot be called "%s": that is how the reports name the cases without a type', (name) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.create({ name, color: '#1a2b3c' }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', `"${name.replace(/\s+/g, ' ').trim()}" no puede ser el nombre de un tipo de soporte: en los reportes ya significa que el caso no tiene ninguno`);
      expect(db.supportType.create).not.toHaveBeenCalled();
    }));

    it('can have a name that only starts or ends like it', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.create({ name: 'Sin tipo definido', color: '#1a2b3c' });

      expect(db.supportType.create).toHaveBeenCalledTimes(1);
    }));

    // Only the name tells two types apart: the colour is not checked against the others.
    it('can repeat the colour of another type', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.create({ name: 'Error de usuario', color: '#0c7beb' });

      expect(db.supportType.create).toHaveBeenCalledTimes(1);
    }));
  });

  describe('an edit', () => {
    it('renames, also to its own name written another way', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.update(1, { name: 'Capacitacion' })).toMatchObject({ id: 1, name: 'Capacitacion', color: '#0c7beb', tickets: 3 });
      expect(db.supportType.update.mock.calls[0][0]).toMatchObject({ where: { id: 1, spaceId: 1 }, data: { name: 'Capacitacion', nameKey: 'capacitacion' } });
    }));

    it('cannot take the name of another type', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.update(2, { name: 'capacitacion', color: '#000000' })).rejects.toThrow(new ConflictException('Ya existe un tipo de soporte con ese nombre'));
      // Nor the colour sent with the name: the database refused the whole write.
      expect(db.supportType.rows.find((row) => row.id === 2)).toMatchObject({ name: 'Falla del sistema', color: '#e5484d' });
    }));

    it('cannot take the name of a deactivated type either, and says where that one is', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await expect(controller.update(2, { name: 'otro' })).rejects.toThrow(
        'Ya existe un tipo de soporte con ese nombre, pero está inactivo. Actívalo en Configuración > Tipos de soporte.',
      );
      expect(db.supportType.rows.find((row) => row.id === 2)).toMatchObject({ name: 'Falla del sistema' });
    }));

    // A rename used to be checked outside of any lock: two renames to the same new name at once
    // both found it free. The unique index lets only one of them in.
    it('gives a new name to one type only when two renames to it arrive together', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const answers = await Promise.allSettled([controller.update(2, { name: 'Consulta' }), controller.update(3, { name: 'CONSULTA' })]);

      expect(answers[0]).toMatchObject({ status: 'fulfilled', value: { id: 2, name: 'Consulta' } });
      expect(answers[1]).toMatchObject({ status: 'rejected', reason: new ConflictException('Ya existe un tipo de soporte con ese nombre') });
      expect(db.supportType.rows.map((row) => row.name)).toEqual(['Otro', 'Consulta', 'Capacitación']);
    }));

    it('cannot be renamed "Sin tipo"', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.update(2, { name: 'sin tipo' }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(BadRequestException);
      expect(refused).toHaveProperty('message', '"sin tipo" no puede ser el nombre de un tipo de soporte: en los reportes ya significa que el caso no tiene ninguno');
      expect(db.supportType.update).not.toHaveBeenCalled();
    }));

    it('changes the colour, stored in lowercase, without touching the name', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.update(1, { color: '#AABBCC' })).toMatchObject({ id: 1, name: 'Capacitación', color: '#aabbcc' });
      expect(db.supportType.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, color: '#aabbcc', active: undefined });
      // Nothing to compare the name with: the other rows are not read, only its own, for the audit.
      expect(db.supportType.findMany).not.toHaveBeenCalled();
      expect(db.supportType.findUnique.mock.calls.map(([{ where }]) => where)).toEqual([{ id: 1, spaceId: 1 }]);
    }));

    it('deactivates and reactivates without touching the name or the colour', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      expect(await controller.update(1, { active: false })).toMatchObject({ id: 1, name: 'Capacitación', color: '#0c7beb', active: false, tickets: 3 });
      expect(db.supportType.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, color: undefined, active: false });
    }));

    // The checks of the request body let a null through, and the database takes it in none of the columns.
    it('reads a null as "not sent"', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.update(1, { name: null, color: null, active: null } as unknown as SupportTypeInput);

      expect(db.supportType.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, color: undefined, active: undefined });
    }));
  });

  describe('a delete', () => {
    it('removes a type no case carries', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      await controller.remove(2);

      expect(db.supportType.delete).toHaveBeenCalledWith({ where: { id: 2, spaceId: 1 } });
    }));

    // Deleting it would take the label off those cases without anyone deciding so.
    it.each([
      [1, 'Capacitación está en 3 casos.'],
      [3, 'Otro está en 1 caso.'],
    ])('refuses one that cases carry, and says what to do instead (%d)', (id, start) => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.remove(id).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(ConflictException);
      expect(refused).toHaveProperty(
        'message',
        `${start} Desactívalo para que no se ofrezca en los casos nuevos, o quítalo de esos casos antes de eliminarlo.`,
      );
      expect(db.supportType.delete).not.toHaveBeenCalled();
    }));

    it('answers 404 for a type that is not there', () => inSpace(TEST_SPACE, async () => {
      const { db, controller } = setup();

      const refused = await controller.remove(99).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(NotFoundException);
      expect(refused).toHaveProperty('message', 'El tipo de soporte no existe');
      expect(db.supportType.delete).not.toHaveBeenCalled();
    }));
  });

  describe('the audit', () => {
    const of = (id: number) => ({ target: { type: 'supportType', id }, spaceId: TEST_SPACE });

    it('has a row for each type added, edited and deleted, with its colour', () => inSpace(TEST_SPACE, async () => {
      const { audit, controller } = setup();

      await controller.create({ name: 'Error de usuario', color: '#1A2B3C' });
      await controller.update(1, { color: '#AABBCC' });
      await controller.update(3, { name: 'Otros', color: '#64748B', active: true });
      await controller.remove(2);

      expect(audit.events).toEqual([
        { action: 'catalog.supportType.created', ...of(9), details: { name: 'Error de usuario', color: '#1a2b3c', active: true } },
        { action: 'catalog.supportType.updated', ...of(1), details: { before: { color: '#0c7beb' }, after: { color: '#aabbcc' } } },
        // Only what changed: the colour sent is the one it had, written in capitals.
        { action: 'catalog.supportType.updated', ...of(3), details: { before: { name: 'Otro', active: false }, after: { name: 'Otros', active: true } } },
        { action: 'catalog.supportType.deleted', ...of(2), details: { name: 'Falla del sistema', color: '#e5484d', active: true } },
      ]);
    }));

    it('has none for what is refused, nor for an edit that leaves the type as it was', () => inSpace(TEST_SPACE, async () => {
      const { audit, controller } = setup();

      const refused = await Promise.allSettled([
        controller.create({ name: 'Otro', color: '#1a2b3c' }),
        controller.create({ name: 'Error de usuario' }),
        controller.update(2, { name: 'Capacitación' }),
        controller.update(99, { color: '#1a2b3c' }),
        controller.remove(1),
        controller.remove(99),
      ]);
      expect(refused.map(({ status }) => status)).toEqual(Array.from({ length: 6 }, () => 'rejected'));
      await controller.update(1, { name: 'Capacitación', color: '#0C7BEB', active: true });

      expect(audit.events).toEqual([]);
    }));
  });

  describe('the request body', () => {
    const errors = async (input: Record<string, unknown>): Promise<string[]> =>
      (await validate(plainToInstance(SupportTypeInput, input))).flatMap((error) => Object.values(error.constraints ?? {}));

    it('accepts a name of up to 60 characters and says in Spanish when it is longer', async () => {
      expect(await errors({ name: 'a'.repeat(60) })).toEqual([]);
      expect(await errors({ name: 'a'.repeat(61) })).toEqual(['El nombre no puede tener más de 60 caracteres']);
    });

    it('accepts a colour written #rrggbb, in either case', async () => {
      for (const color of ['#1a2b3c', '#1A2B3C', '#000000', '#ffffff']) expect(await errors({ color })).toEqual([]);
    });

    it.each(['1a2b3c', '#1a2b3', '#1a2b3cd', '#1a2b3g', '#fff', 'rojo', 'rgb(1, 2, 3)', '', ' #1a2b3c', 0x1a2b3c])(
      'refuses %p as a colour, and says in Spanish how to write one',
      async (color) => {
        expect(await errors({ color })).toEqual([COLOR_REFUSED]);
      },
    );

    it('refuses a name or a state of the wrong kind', async () => {
      expect(await errors({ name: 7 })).not.toEqual([]);
      expect(await errors({ active: 'no' })).not.toEqual([]);
    });
  });
});
