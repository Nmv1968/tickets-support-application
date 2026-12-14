import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ASSIGNEES } from '../assignees/assignees.service';
import { spaceContext } from '../spaces/space-context';
import { NamedCatalogService, RENAME_TRANSACTION_TIMEOUT, entryDto, labelOfNone, requiredName, tidyName, usableName } from './named-catalog';
import { TEST_SPACE, fakeTenantPrisma, inSpace, uniqueViolation } from './testing';

// What the catalogs share. The routes of `NamedCatalogService` are gone through by the specs of
// the companies, the responsibles and the support types, each with its own rules; here is what
// does not depend on them.

describe('a name of a catalog', () => {
  const NONE = labelOfNone('Sin tipo', 'un tipo de soporte');

  it('is stored without spaces around it, and with single spaces inside', () => {
    expect(tidyName('  Beta \t  Sur\n')).toBe('Beta Sur');
    expect(usableName('  Beta   Sur ')).toBe('Beta Sur');
  });

  // `@IsOptional()` lets a null through, and a name cannot be empty.
  it.each([undefined, null, '', '   '])('reads %p as not sent', (sent) => {
    expect(usableName(sent)).toBeNull();
  });

  it('is required for a new entry, in Spanish', () => {
    expect(() => requiredName('   ')).toThrow(BadRequestException);
    expect(() => requiredName(null)).toThrow('El nombre es obligatorio');
  });

  // The label the reports give the cases without an entry, however it is written: the refusal quotes the name as it would be stored.
  it.each(['Sin tipo', 'SIN  TIPO', ' sin tipo '])('cannot be the label of the cases without one ("%s")', (sent) => {
    expect(() => usableName(sent, NONE)).toThrow(new BadRequestException(`"${tidyName(sent)}" no puede ser el nombre de un tipo de soporte: en los reportes ya significa que el caso no tiene ninguno`));
    expect(() => requiredName(sent, NONE)).toThrow(BadRequestException);
  });

  it('can start or end like that label', () => {
    expect(usableName('Sin tipo definido', NONE)).toBe('Sin tipo definido');
    expect(NONE.means('Sin tipos')).toBe(false);
  });

  // The modules keep the spaces inside their names as they were sent.
  it('is tidied the way the catalog says', () => {
    const trimmed = (text: string): string => text.trim();

    expect(usableName('  Notas  de crédito ', NONE, trimmed)).toBe('Notas  de crédito');
    expect(requiredName(' Ventas ', undefined, trimmed)).toBe('Ventas');
  });
});

describe('an entry as the API answers it', () => {
  const row = { id: 3, name: 'Acme', active: false, _count: { tickets: 2 } };

  // The answers of the catalogs keep the order of their fields of before: the clients see the same text.
  it('has its fields in the order the API has always given them', () => {
    expect(JSON.stringify(entryDto(row))).toBe('{"id":3,"name":"Acme","active":false,"tickets":2}');
  });

  it('puts the fields of its own of a catalog after the name', () => {
    expect(JSON.stringify(entryDto(row, { color: '#1a2b3c' }))).toBe('{"id":3,"name":"Acme","color":"#1a2b3c","active":false,"tickets":2}');
  });
});

// The specs of each catalog go through a fake table with the unique index of its key. These are
// the refusals of the database that are not the one of the name. A real database, with the index
// per space, is in src/database/named-catalog.db-spec.ts.
describe('a write the database refuses', () => {
  const failing = (error: unknown) => {
    const assignee = {
      create: jest.fn().mockRejectedValue(error),
      update: jest.fn().mockRejectedValue(error),
      findFirst: jest.fn().mockResolvedValue({ active: false }),
    };
    return { assignee, catalog: new NamedCatalogService(fakeTenantPrisma({ assignee }).client, ASSIGNEES) };
  };
  const known = (code: string, target: string[]): Prisma.PrismaClientKnownRequestError =>
    new Prisma.PrismaClientKnownRequestError('refused', { code, clientVersion: Prisma.prismaVersion.client, meta: { target } });

  // The index is per space: the key of the name alone is no unique key of the table, so the other
  // entry is looked for in the space of the request, by the key (a findUnique by the key alone
  // compiles, and Prisma refuses it as the API runs: a 500 in place of the 409).
  it('is told apart by the index of the key of the name, which it reads the other entry of the space by', () => inSpace(TEST_SPACE, async () => {
    const { assignee, catalog } = failing(uniqueViolation('Assignee', 'spaceId', 'nameKey'));

    await expect(catalog.create({ name: ' Ana  Pérez ' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.takenInactive));
    expect(assignee.findFirst).toHaveBeenCalledWith({ where: { spaceId: TEST_SPACE, nameKey: 'ana perez' }, select: { active: true } });
  }));

  // Gone between the refusal and the reading (deleted meanwhile): it was there, and it was taken.
  it('says the name is taken when the other entry cannot be read any more', () => inSpace(TEST_SPACE, async () => {
    const { assignee, catalog } = failing(uniqueViolation('Assignee', 'spaceId', 'nameKey'));
    assignee.findFirst.mockResolvedValue(null);

    await expect(catalog.update(4, { name: 'Ana' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.taken));
  }));

  it.each([
    ['another unique index', known('P2002', ['email'])],
    ['a missing row', known('P2025', [])],
    ['an error that is not of Prisma', new Error('connection lost')],
  ])('passes %s on as it is, for the filter of Prisma errors or as a 500', (_what, error) => inSpace(TEST_SPACE, async () => {
    const { assignee, catalog } = failing(error);

    await expect(catalog.create({ name: 'Ana' })).rejects.toBe(error);
    await expect(catalog.update(4, { name: 'Ana' })).rejects.toBe(error);
    expect(assignee.findFirst).not.toHaveBeenCalled();
  }));

  // A write that changes no name cannot repeat one.
  it('is not taken for a repeated name when the edit sends no name', () => inSpace(TEST_SPACE, async () => {
    const refusal = uniqueViolation('Assignee', 'spaceId', 'nameKey');
    const { catalog } = failing(refusal);

    await expect(catalog.update(4, { active: false })).rejects.toBe(refusal);
  }));
});

// A catalog whose renames owe writes to the cases of the entry, as the companies do (their search
// keys): the entry and its cases change in one transaction, and a name the index refuses is worked
// out after it.
describe('a rename that owes writes to the cases', () => {
  /** Where a call runs: in the transaction of the rename (the store has its tx), or alone. */
  const place = (): string => (spaceContext.getStore()?.tx ? 'in the transaction' : 'alone');
  const setup = (refusal?: Error) => {
    const calls: string[] = [];
    const assignee = {
      update: jest.fn(() => {
        calls.push(`update ${place()}`);
        return refusal ? Promise.reject(refusal) : Promise.resolve({ id: 4, name: 'Ana', active: true, _count: { tickets: 2 } });
      }),
      findFirst: jest.fn(() => {
        calls.push(`findFirst ${place()}`);
        return Promise.resolve({ active: true });
      }),
    };
    const renameWrites = jest.fn(() => {
      calls.push(`renameWrites ${place()}`);
      return Promise.resolve();
    });
    const db = fakeTenantPrisma({ assignee });
    return { db, calls, renameWrites, catalog: new NamedCatalogService(db.client, { ...ASSIGNEES, renameWrites }) };
  };

  it('renames the entry and writes to its cases in one transaction, which may last as long as a statement', () => inSpace(TEST_SPACE, async () => {
    const { db, calls, renameWrites, catalog } = setup();

    expect(await catalog.update(4, { name: ' Ana ' })).toEqual({ id: 4, name: 'Ana', active: true, tickets: 2 });

    expect(calls).toEqual(['update in the transaction', 'renameWrites in the transaction']);
    expect(renameWrites).toHaveBeenCalledWith(db.tx, { id: 4, spaceId: TEST_SPACE }, 'Ana');
    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(db.tenantTransaction.mock.calls[0][1]).toEqual({ timeout: RENAME_TRANSACTION_TIMEOUT });
  }));

  // The refusal ends the transaction: PostgreSQL runs nothing more in it, and the cases keep their keys.
  it('touches no case when the index refuses the name, and reads the other entry after the transaction', () => inSpace(TEST_SPACE, async () => {
    const { calls, renameWrites, catalog } = setup(uniqueViolation('Assignee', 'spaceId', 'nameKey'));

    await expect(catalog.update(4, { name: 'Ana' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.taken));

    expect(renameWrites).not.toHaveBeenCalled();
    expect(calls).toEqual(['update in the transaction', 'findFirst alone']);
  }));

  // One write needs no transaction of its own (spike S4).
  it('opens no transaction for an edit that keeps the name', () => inSpace(TEST_SPACE, async () => {
    const { db, calls, renameWrites, catalog } = setup();

    await catalog.update(4, { active: false });

    expect(calls).toEqual(['update alone']);
    expect(renameWrites).not.toHaveBeenCalled();
    expect(db.tenantTransaction).not.toHaveBeenCalled();
  }));
});
