import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ASSIGNEES } from '../assignees/assignees.service';
import type { AssigneeDto, AssigneeInput, AssigneeRow } from '../assignees/assignees.service';
import { spaceContext } from '../spaces/space-context';
import { NamedCatalogService, RENAME_TRANSACTION_TIMEOUT, entryDto, labelOfNone, requiredName, tidyName, usableName } from './named-catalog';
import type { NamedCatalogRules } from './named-catalog';
import { PERMISSION_KEYS } from './permissions';
import type { PermissionKey } from './permissions';
import { EDIT_LOCK, TEST_SPACE, catalogTable, fakeAudit, fakeTenantPrisma, inSpace, sqlText, testUser, uniqueViolation } from './testing';
import type { FakeTenantPrisma } from './testing';

/** The catalog of the responsibles over the fake database `db` of a test, with `rules` in place of its own. */
const assigneeCatalog = (db: FakeTenantPrisma, audit = fakeAudit(), rules: NamedCatalogRules<AssigneeRow, AssigneeDto, AssigneeInput> = ASSIGNEES) =>
  new NamedCatalogService(db.client, audit.service, rules);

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

// Every member gets the list, whatever their role: the screens need the names. How many cases a company reports
// is for who sees the cases or their figures, and for who edits the catalogs (docs/multi-tenant.md 4).
describe('the number of cases of each entry', () => {
  const ana = { id: 1, name: 'Ana', userId: null, membership: null, active: true, _count: { tickets: 3 } };
  const listFor = (permissions: PermissionKey[]): Promise<object[]> =>
    inSpace(TEST_SPACE, () => assigneeCatalog(fakeTenantPrisma({ assignee: catalogTable('Assignee', 'nameKey', [ana]) })).list(testUser({ role: null, permissions })));

  it.each(PERMISSION_KEYS.map((key) => [key, ['casos.ver', 'dashboard.ver', 'catalogos.editar'].includes(key)] as const))('with only %s: %p', async (key, counted) => {
    const entry = { id: 1, name: 'Ana', userId: null, userName: null, active: true };
    // As it is sent: without the field, and not with an empty one.
    expect(JSON.stringify(await listFor([key]))).toBe(JSON.stringify([counted ? { ...entry, tickets: 3 } : entry]));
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
      findUnique: jest.fn().mockResolvedValue({ id: 4, name: 'Beto', userId: null, membership: null, active: true, _count: { tickets: 0 } }),
      findFirst: jest.fn().mockResolvedValue({ active: false }),
    };
    const audit = fakeAudit();
    return { assignee, audit, catalog: assigneeCatalog(fakeTenantPrisma({ assignee }), audit) };
  };
  const known = (code: string, target: string[]): Prisma.PrismaClientKnownRequestError =>
    new Prisma.PrismaClientKnownRequestError('refused', { code, clientVersion: Prisma.prismaVersion.client, meta: { target } });

  // The index is per space: the key of the name alone is no unique key of the table, so the other
  // entry is looked for in the space of the request, by the key (a findUnique by the key alone
  // compiles, and Prisma refuses it as the API runs: a 500 in place of the 409).
  it('is told apart by the index of the key of the name, which it reads the other entry of the space by', () => inSpace(TEST_SPACE, async () => {
    const { assignee, catalog } = failing(uniqueViolation('Assignee'));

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
    const { assignee, audit, catalog } = failing(error);

    await expect(catalog.create({ name: 'Ana' })).rejects.toBe(error);
    await expect(catalog.update(4, { name: 'Ana' })).rejects.toBe(error);
    expect(assignee.findFirst).not.toHaveBeenCalled();
    // Nothing changed: nothing to tell.
    expect(audit.record).not.toHaveBeenCalled();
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
      findUnique: jest.fn().mockResolvedValue({ id: 4, name: 'Beto', userId: null, membership: null, active: true, _count: { tickets: 2 } }),
      update: jest.fn(() => {
        calls.push(`update ${place()}`);
        return refusal ? Promise.reject(refusal) : Promise.resolve({ id: 4, name: 'Ana', userId: null, membership: null, active: true, _count: { tickets: 2 } });
      }),
      findFirst: jest.fn(() => {
        calls.push(`findFirst ${place()}`);
        return Promise.resolve({ active: true });
      }),
    };
    const renameWrites = jest.fn(() => {
      calls.push(`renameWrites ${place()}`);
      return Promise.resolve(2);
    });
    const db = fakeTenantPrisma({ assignee });
    const audit = fakeAudit();
    return { db, audit, calls, renameWrites, catalog: assigneeCatalog(db, audit, { ...ASSIGNEES, renameWrites }) };
  };

  it('renames the entry and writes to its cases in one transaction, which may last as long as a statement', () => inSpace(TEST_SPACE, async () => {
    const { db, audit, calls, renameWrites, catalog } = setup();

    expect(await catalog.update(4, { name: ' Ana ' })).toEqual({ id: 4, name: 'Ana', userId: null, userName: null, active: true, tickets: 2 });

    expect(calls).toEqual(['update in the transaction', 'renameWrites in the transaction']);
    expect(renameWrites).toHaveBeenCalledWith(db.tx, { id: 4, spaceId: TEST_SPACE }, 'Ana');
    expect(db.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(db.tenantTransaction.mock.calls[0][1]).toEqual({ timeout: RENAME_TRANSACTION_TIMEOUT });
    // Its row of the audit goes with them, and says how many cases it wrote.
    expect(audit.events).toEqual([
      {
        action: 'catalog.assignee.updated',
        target: { type: 'assignee', id: 4 },
        details: { before: { name: 'Beto' }, after: { name: 'Ana' }, reindexedCases: 2 },
        spaceId: TEST_SPACE,
      },
    ]);
  }));

  // The refusal ends the transaction: PostgreSQL runs nothing more in it, and the cases keep their keys.
  it('touches no case when the index refuses the name, and reads the other entry after the transaction', () => inSpace(TEST_SPACE, async () => {
    const { audit, calls, renameWrites, catalog } = setup(uniqueViolation('Assignee', 'spaceId', 'nameKey'));

    await expect(catalog.update(4, { name: 'Ana' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.taken));

    expect(renameWrites).not.toHaveBeenCalled();
    expect(calls).toEqual(['update in the transaction', 'findFirst alone']);
    expect(audit.events).toEqual([]);
  }));

  it('writes nothing to them in an edit that sends no name, whose transaction has the time of any other', () => inSpace(TEST_SPACE, async () => {
    const { db, audit, calls, renameWrites, catalog } = setup();

    await catalog.update(4, { active: false });

    expect(calls).toEqual(['update in the transaction']);
    expect(renameWrites).not.toHaveBeenCalled();
    expect(db.tenantTransaction.mock.calls.map(([, options]) => options)).toEqual([undefined]);
    expect(audit.events).toMatchObject([{ details: { before: { active: true }, after: { active: false } } }]);
  }));

  // The same name, sent with something else: no case was found by another one before.
  it('counts no case for the audit when the name sent is the one it had', () => inSpace(TEST_SPACE, async () => {
    const { audit, catalog } = setup();

    await catalog.update(4, { name: 'Beto', active: false });
    await catalog.update(4, { name: 'Beto' });

    expect(audit.events.map(({ details }) => details)).toEqual([{ before: { active: true }, after: { active: false } }]);
  }));
});

// A catalog whose entries link to what only the database can judge, as a responsible to a user: the check
// runs in the transaction of the write, before it, and what it answers is what the audit says the entry holds.
describe('a write that a catalog checks first', () => {
  const beto = { id: 4, name: 'Beto', userId: null, membership: null, active: true, _count: { tickets: 0 } };
  const setup = (check: NamedCatalogRules<AssigneeRow, AssigneeDto, AssigneeInput>['checkWrite']) => {
    const calls: string[] = [];
    const db = fakeTenantPrisma({
      assignee: catalogTable('Assignee', 'nameKey', [beto]),
      $executeRaw: jest.fn((sql: TemplateStringsArray) => {
        calls.push(sqlText(sql) === EDIT_LOCK ? 'lock' : sqlText(sql));
        return Promise.resolve(1);
      }),
    });
    db.assignee.findUnique.mockImplementation(async (...args) => {
      calls.push('read');
      return catalogTable('Assignee', 'nameKey', db.assignee.rows).findUnique(...args);
    });
    const checkWrite = jest.fn(async (...args: Parameters<NonNullable<typeof check>>) => {
      calls.push(`check ${spaceContext.getStore()?.tx ? 'in the transaction' : 'alone'}`);
      return check?.(...args);
    });
    const audit = fakeAudit();
    return { db, audit, calls, checkWrite, catalog: assigneeCatalog(db, audit, { ...ASSIGNEES, checkWrite }) };
  };
  const linkedTo = (name: string) => () => Promise.resolve({ membership: { user: { name } } });

  it('checks an edit after the lock of the entry and the reading of what it is, before the write', () => inSpace(TEST_SPACE, async () => {
    const { db, calls, checkWrite, catalog } = setup(linkedTo('Ana Ruiz'));

    await catalog.update(4, { userId: 7 });

    expect(calls).toEqual(['lock', 'read', 'check in the transaction']);
    expect(checkWrite).toHaveBeenCalledWith(db.tx, { userId: 7 }, { ...beto, nameKey: 'beto' });
    expect(db.assignee.update.mock.calls[0][0].data).toEqual({ name: undefined, nameKey: undefined, userId: 7, active: undefined });
  }));

  it('checks a new entry with nothing before it', () => inSpace(TEST_SPACE, async () => {
    const { db, checkWrite, catalog } = setup(linkedTo('Ana Ruiz'));

    await catalog.create({ name: 'Luis', userId: 7 });

    expect(checkWrite).toHaveBeenCalledWith(db.tx, { name: 'Luis', userId: 7 }, null);
    expect(db.assignee.create.mock.invocationCallOrder[0]).toBeGreaterThan(checkWrite.mock.invocationCallOrder[0]);
  }));

  // The 404 of the update says it better than any refusal of the link.
  it('does not check an edit of an entry that is not there', () => inSpace(TEST_SPACE, async () => {
    const { checkWrite, catalog } = setup(linkedTo('Ana Ruiz'));

    await expect(catalog.update(99, { userId: 7 })).rejects.toMatchObject({ code: 'P2025' });
    expect(checkWrite).not.toHaveBeenCalled();
  }));

  it('writes nothing, and records nothing, when the check refuses', () => inSpace(TEST_SPACE, async () => {
    const refusal = new BadRequestException('No');
    const { db, audit, catalog } = setup(() => Promise.reject(refusal));

    await expect(catalog.update(4, { userId: 7 })).rejects.toBe(refusal);
    await expect(catalog.create({ name: 'Luis', userId: 7 })).rejects.toBe(refusal);
    expect(db.assignee.update).not.toHaveBeenCalled();
    expect(db.assignee.create).not.toHaveBeenCalled();
    expect(audit.events).toEqual([]);
  }));

  // The row read before the write still has the user it had: the audit says the one the check found.
  it('gives the audit of an edit what the check says the entry now holds', () => inSpace(TEST_SPACE, async () => {
    const { audit, catalog } = setup(linkedTo('Ana Ruiz'));

    await catalog.update(4, { userId: 7 });

    expect(audit.events.map(({ details }) => details)).toEqual([{ before: { userId: null, userName: null }, after: { userId: 7, userName: 'Ana Ruiz' } }]);
  }));
});

// A catalog whose edits owe writes to what hangs on what they changed, as a responsible to the bell of the user it
// stops being: they go in the transaction of the edit, after its write, and what they leave for later runs once that
// transaction is committed, and not at all when it fails.
describe('an edit that owes writes to what hangs on the entry', () => {
  type AfterEdit = NonNullable<NamedCatalogRules<AssigneeRow, AssigneeDto, AssigneeInput>['afterEdit']>;
  const beto = { id: 4, name: 'Beto', userId: null, membership: null, active: true, _count: { tickets: 0 } };
  const ana = { id: 5, name: 'Ana', userId: null, membership: null, active: true, _count: { tickets: 0 } };
  /** Where a call runs: in the transaction of the edit (the store has its tx), or alone. */
  const place = (): string => (spaceContext.getStore()?.tx ? 'in the transaction' : 'alone');
  /** A catalog whose edits owe `afterEdit`, which leaves `committed` for after the transaction. */
  const setup = () => {
    const calls: string[] = [];
    const table = catalogTable('Assignee', 'nameKey', [beto, ana]);
    const assignee = {
      ...table,
      update: jest.fn((args: Parameters<typeof table.update>[0]) => {
        calls.push(`update ${place()}`);
        return table.update(args);
      }),
    };
    const db = fakeTenantPrisma({ assignee });
    const audit = fakeAudit();
    const committed = jest.fn(() => void calls.push(`committed ${place()}`));
    const afterEdit = jest.fn<ReturnType<AfterEdit>, Parameters<AfterEdit>>(() => {
      calls.push(`afterEdit ${place()}`);
      return Promise.resolve(committed);
    });
    return { db, audit, calls, afterEdit, committed, catalog: assigneeCatalog(db, audit, { ...ASSIGNEES, afterEdit }) };
  };

  it('does them in the transaction, after the write, with the entry as it was and as it is left, and the rest once it is committed', () => inSpace(TEST_SPACE, async () => {
    const { db, audit, calls, afterEdit, committed, catalog } = setup();

    expect(await catalog.update(4, { name: 'Beto Gil', active: false })).toMatchObject({ id: 4, name: 'Beto Gil', active: false });

    expect(calls).toEqual(['update in the transaction', 'afterEdit in the transaction', 'committed alone']);
    expect(afterEdit).toHaveBeenCalledWith(db.tx, { ...beto, nameKey: 'beto' }, { ...beto, name: 'Beto Gil', nameKey: 'beto gil', active: false });
    // Its row of the audit goes in the transaction too, before what is left for after it.
    expect(audit.events).toMatchObject([{ action: 'catalog.assignee.updated' }]);
    expect(audit.record.mock.invocationCallOrder[0]).toBeLessThan(committed.mock.invocationCallOrder[0]);
  }));

  it('leaves nothing for later when they say so', () => inSpace(TEST_SPACE, async () => {
    const { calls, afterEdit, catalog } = setup();
    afterEdit.mockResolvedValueOnce(undefined);

    await catalog.update(4, { active: false });

    expect(calls).toEqual(['update in the transaction']);
  }));

  // The database puts back what they wrote: nobody is to hear of it.
  it('runs nothing of what is left for later when the edit fails after them', () => inSpace(TEST_SPACE, async () => {
    const { audit, calls, committed, catalog } = setup();
    audit.record.mockRejectedValueOnce(new Error('sin auditoría'));

    await expect(catalog.update(4, { active: false })).rejects.toThrow('sin auditoría');

    expect(calls).toEqual(['update in the transaction', 'afterEdit in the transaction']);
    expect(committed).not.toHaveBeenCalled();
  }));

  it('does none of them when the write is refused, nor for an entry that is not there', () => inSpace(TEST_SPACE, async () => {
    const { afterEdit, catalog } = setup();

    await expect(catalog.update(4, { name: 'ana' })).rejects.toThrow(new ConflictException(ASSIGNEES.messages.taken));
    await expect(catalog.update(99, { active: false })).rejects.toMatchObject({ code: 'P2025' });

    expect(afterEdit).not.toHaveBeenCalled();
  }));

  // A new entry has nothing hanging on it yet, and only one without cases is deleted.
  it('are not owed by a new entry nor by a delete', () => inSpace(TEST_SPACE, async () => {
    const { db, afterEdit, catalog } = setup();

    await catalog.create({ name: 'Luis' });
    await catalog.remove(4);

    expect(db.assignee.delete).toHaveBeenCalledWith({ where: { id: 4, spaceId: TEST_SPACE } });
    expect(afterEdit).not.toHaveBeenCalled();
  }));
});
