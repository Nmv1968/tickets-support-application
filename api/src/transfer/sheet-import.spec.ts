import { BadRequestException, ForbiddenException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { searchKey } from '../common/labels';
import type { PermissionKey } from '../common/permissions';
import { ADMIN_USER, TEST_SPACE, day, fakeAudit, fakeTenantPrisma, testUser } from '../common/testing';
import { CASE_PAGE } from '../tickets/every-case';
import { TEXT_MAX } from '../tickets/ticket-input';
import { readTransaction, runTenantTransaction } from '../spaces/tenant-prisma';
import type { ScopedTx, TenantTransactionOptions, TransactionOpener } from '../spaces/tenant-prisma';
import { IMPORT_READS, IMPORT_STATEMENT_TIMEOUT, IMPORT_TRANSACTION } from './sheet-import';
import { MAX_IMPORT_ROWS, MAX_SHEET_ROWS } from './sheet-cells';
import { moduleKey } from './name-catalogs';
import { inTransactionCalls, serviceOn } from './testing';

describe('spreadsheet import', () => {
  const user = ADMIN_USER;
  /** The space of the requests of these tests (serviceOn calls the import in it): everything the import writes goes in it. */
  const SPACE = TEST_SPACE;
  const people = [{ id: 3, name: 'Ana' }];
  const companies = [
    { id: 2, name: 'ACME' },
    { id: 5, name: 'Corporación Ñandú' },
  ];
  const types = [
    { id: 11, name: 'Capacitación' },
    { id: 12, name: 'Falla del sistema' },
  ];
  const modules = [
    { id: 21, name: 'Ventas', parent: null },
    { id: 22, name: 'Facturas', parent: { name: 'Ventas' } },
    { id: 23, name: 'Reportes', parent: { name: 'Ventas' } },
    { id: 24, name: 'Reportes', parent: { name: 'Compras' } },
  ];
  const csv = (...lines: string[]): { buffer: Buffer; originalname: string } => ({
    buffer: Buffer.from(lines.join('\n'), 'utf8'),
    originalname: 'casos.csv',
  });
  const HEADERS = 'Fecha,Empresa,Descripción,Estado,Responsable,Observación';
  /** The import as a person runs it without ticking anything: a real one, with dates as the team sheet writes them. */
  const plain = { dryRun: false, dateOrder: 'mdy', createMissing: false } as const;
  const adding = { ...plain, createMissing: true };

  /**
   * What a catalog answers when the import adds entries to it: each name with an id, in a row from
   * the one given. As the unique index of the catalog with `skipDuplicates`, it skips a name with
   * the key of one in `registered`: an entry someone else added after the import read the catalog.
   */
  const creating = (firstId: number, registered: string[] = []): jest.Mock => {
    let id = firstId;
    const taken = new Set(registered.map(searchKey));
    return jest
      .fn()
      .mockImplementation(({ data }: { data: { name: string }[] }) =>
        Promise.resolve(data.filter((entry) => !taken.has(searchKey(entry.name))).map((entry) => ({ id: id++, name: entry.name }))),
      );
  };
  /**
   * What the raw SQL of the numbering of the cases (src/spaces/ticket-numbers.ts) and of the ids of an
   * import answers: `next.id` is the next id of the sequence of the cases, and `next.counter` the
   * counter of a space that has one; without it, the space numbers by id. Each reservation moves them on.
   */
  const numberingSql = (next: { id: number; counter: number | null }) => (sql: TemplateStringsArray, count: number) => {
    if (sql.join('').includes('nextval')) return Promise.resolve(Array.from({ length: count }, () => ({ id: next.id++ })));
    if (next.counter === null) return Promise.resolve([{ last: null, exists: true }]);
    next.counter += count;
    return Promise.resolve([{ last: next.counter, exists: true }]);
  };
  /**
   * A fake database with the catalogs above and the cases given, which records what the import writes.
   * Its space numbers by id, unless `counter` gives the counter it numbers by. The work of a
   * transaction is done at once, with the database itself as its client (`fakeTenantPrisma`).
   */
  const database = (cases: Record<string, unknown>[] = [], sla: Record<string, unknown>[] = [], counter: number | null = null) =>
    fakeTenantPrisma({
      /** The numbers and the ids of the cases: the ids from 100 on here. */
      $queryRaw: jest.fn(numberingSql({ id: 100, counter })),
      /** The statement_timeout of the transaction of the import, and the lock of the numbering. */
      $executeRaw: jest.fn().mockResolvedValue(1),
      space: { findUnique: jest.fn().mockResolvedValue({ lastTicketNumber: counter }), count: jest.fn().mockResolvedValue(1) },
      ticket: { findMany: jest.fn().mockResolvedValue(cases), createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      ticketAssignee: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      ticketSupportType: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      ticketNote: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
      assignee: { findMany: jest.fn().mockResolvedValue(people), createManyAndReturn: creating(90) },
      company: { findMany: jest.fn().mockResolvedValue(companies), createManyAndReturn: creating(80) },
      supportType: { findMany: jest.fn().mockResolvedValue(types), createManyAndReturn: creating(70) },
      systemModule: { findMany: jest.fn().mockResolvedValue(modules) },
      slaPolicy: { findMany: jest.fn().mockResolvedValue(sla) },
    });
  /**
   * What the import stored of each case, in order: the fields named. `assignees` and `supportTypes`
   * are the ids of the responsibles and of the types the case got, in their order, and `note` the
   * text of its observation.
   */
  const stored = (db: ReturnType<typeof database>, ...fields: string[]): unknown[][] => {
    type Rows = [{ data: Record<string, unknown>[] }][];
    const rows = (mock: jest.Mock): Record<string, unknown>[] => (mock.mock.calls as Rows).flatMap(([call]) => call.data);
    const [assignees, types, notes] = [rows(db.ticketAssignee.createMany), rows(db.ticketSupportType.createMany), rows(db.ticketNote.createMany)];
    return rows(db.ticket.createMany).map((data) =>
      fields.map((field) => {
        if (field === 'assignees') return assignees.filter((person) => person.ticketId === data.id).map((person) => person.assigneeId);
        if (field === 'supportTypes') return types.filter((type) => type.ticketId === data.id).map((type) => type.supportTypeId);
        if (field === 'note') return notes.find((note) => note.ticketId === data.id)?.text ?? null;
        return data[field];
      }),
    );
  };
  const nothingAdded = (db: ReturnType<typeof database>): void => {
    expect(db.company.createManyAndReturn).not.toHaveBeenCalled();
    expect(db.assignee.createManyAndReturn).not.toHaveBeenCalled();
    expect(db.supportType.createManyAndReturn).not.toHaveBeenCalled();
  };
  /** How the import reads a catalog of names, and how it gets back the entries it adds. */
  const named = { select: { id: true, name: true } };
  /** How it adds them: a name whose key another entry has is skipped, and that entry taken. */
  const adds = { skipDuplicates: true, ...named };

  it('stores each row with the day of the case as its last activity and with its search keys', async () => {
    const db = database();
    const sheet = csv(HEADERS, '7/27/2023,CORPORACIÓN Ñandú,No abre la Facturación,Pendiente,Ana,Se REINICIÓ el servicio');

    await serviceOn(db).import(sheet, plain, user);

    const midday = new Date('2023-07-27T12:00:00.000Z');
    expect(db.ticket.createMany).toHaveBeenCalledTimes(1);
    // Neither `createdAt` nor `updatedAt`: the registration moment is the time of the import.
    expect(db.ticket.createMany).toHaveBeenCalledWith({
      data: [
        {
          // In a space that numbers by id, the number of the case is the id it got from the sequence.
          id: 100,
          spaceId: SPACE,
          number: 100,
          date: day('2023-07-27'),
          time: null,
          companyId: 5,
          description: 'No abre la Facturación',
          searchText: 'corporacion nandu no abre la facturacion',
          status: 'PENDING',
          priority: null,
          dueAt: null,
          moduleId: null,
          createdById: 1,
          lastActivityAt: midday,
        },
      ],
    });
    // The responsible and the observation point at the case by the id the case got from the sequence, in its space.
    expect(db.ticketAssignee.createMany).toHaveBeenCalledWith({ data: [{ spaceId: SPACE, ticketId: 100, assigneeId: 3 }] });
    expect(db.ticketNote.createMany).toHaveBeenCalledWith({
      data: [{ spaceId: SPACE, ticketId: 100, text: 'Se REINICIÓ el servicio', searchText: 'se reinicio el servicio', createdAt: midday }],
    });
    expect(db.ticketSupportType.createMany).not.toHaveBeenCalled();
    nothingAdded(db);
  });

  // docs/multi-tenant.md 3.9.
  describe('the numbers of the cases', () => {
    const sheet = csv(HEADERS, '7/27/2023,ACME,Uno,,Ana,', '7/27/2023,ACME,Dos,,,Una nota', '7/27/2023,ACME,Tres,,Ana,');

    it('by id: gives each case, in the order of the sheet, the id it is created with as its number, in the transaction that stores them', async () => {
      const db = database();

      await serviceOn(db).import(sheet, plain, user);

      expect(stored(db, 'id', 'number', 'description', 'assignees', 'note')).toEqual([
        [100, 100, 'Uno', [3], null],
        [101, 101, 'Dos', [], 'Una nota'],
        [102, 102, 'Tres', [3], null],
      ]);
      // After the reads, one transaction, the one of the import: the lock of the numbering lasts until the cases are in.
      const transactions = db.tenantTransaction.mock.calls;
      expect(transactions).toEqual([
        [expect.any(Function), IMPORT_READS],
        [expect.any(Function), IMPORT_TRANSACTION],
      ]);
      expect(db.space.findUnique).toHaveBeenCalledWith({ where: { id: SPACE }, select: { lastTicketNumber: true } });
      const moment = (mock: jest.Mock, call = 0): number => mock.mock.invocationCallOrder[call];
      expect(moment(db.tenantTransaction, 1)).toBeLessThan(moment(db.$queryRaw));
      expect(moment(db.$queryRaw, 1)).toBeLessThan(moment(db.ticket.createMany));
    });

    it('with a counter: reserves the block in a short transaction of its own before the one that stores the cases, whose ids come from the sequence', async () => {
      const db = database([], [], 41);

      await serviceOn(db).import(sheet, plain, user);

      expect(stored(db, 'id', 'number', 'description', 'assignees', 'note')).toEqual([
        [100, 42, 'Uno', [3], null],
        [101, 43, 'Dos', [], 'Una nota'],
        [102, 44, 'Tres', [3], null],
      ]);
      // After the reads, the block first, alone and with the limits of any transaction (a short one):
      // the row of the space is not held while the import stores its cases.
      const transactions = db.tenantTransaction.mock.calls;
      expect(transactions).toEqual([[expect.any(Function), IMPORT_READS], [expect.any(Function)], [expect.any(Function), IMPORT_TRANSACTION]]);
      const sql = db.$queryRaw.mock.calls.map(([text]) => (text.join('').includes('nextval') ? 'ids' : 'numbers'));
      expect(sql).toEqual(['numbers', 'ids']);
      const moment = (mock: jest.Mock, call = 0): number => mock.mock.invocationCallOrder[call];
      expect(moment(db.tenantTransaction, 1)).toBeLessThan(moment(db.$queryRaw, 0));
      expect(moment(db.$queryRaw, 0)).toBeLessThan(moment(db.tenantTransaction, 2));
      expect(moment(db.tenantTransaction, 2)).toBeLessThan(moment(db.$queryRaw, 1));
    });

    it('reserves no number for a dry run, nor for a sheet without a case to store', async () => {
      for (const [file, options] of [
        [sheet, { ...plain, dryRun: true }],
        [csv(HEADERS, '7/27/2023,Nadie,Uno,,,'), plain],
      ] as const) {
        const db = database([], [], 41);
        await serviceOn(db).import(file, options, user);
        expect(db.$queryRaw).not.toHaveBeenCalled();
        // The one of the reads, no other.
        expect(db.tenantTransaction.mock.calls).toEqual([[expect.any(Function), IMPORT_READS]]);
        expect(db.space.findUnique).not.toHaveBeenCalled();
      }
    });
  });

  // What the sheet is compared with, read in the preview too. As queries of their own, these reads
  // had the 30 s of the role each; together they keep 30 s for each, not the 5 s of a transaction.
  it('reads the cases stored and the catalogs in one transaction, with the time each read had on its own', async () => {
    const db = database();
    const reads = [db.ticket.findMany, db.company.findMany, db.assignee.findMany, db.supportType.findMany, db.systemModule.findMany].map(inTransactionCalls);

    await serviceOn(db).import(csv(HEADERS, '7/27/2023,ACME,Uno,,,'), { ...plain, dryRun: true }, user);

    expect(reads).toEqual([[true], [true], [true], [true], [true]]);
    expect(db.tenantTransaction.mock.calls).toEqual([[expect.any(Function), IMPORT_READS]]);
    expect(IMPORT_READS).toEqual(readTransaction(5));
  });

  // A case points at entries of the catalogs. The sheet only has names, typed as each person types them.
  it('finds what a row names in the catalogs however the sheet spells it, among everything they hold', async () => {
    const db = database();
    const sheet = csv(HEADERS, '7/27/2023,acme,Uno,,ANA,', '7/27/2023,  corporacion   nandu ,Dos,,ana,');

    const result = await serviceOn(db).import(sheet, plain, user);

    expect(result).toMatchObject({ toCreate: 2, rejected: 0 });
    expect(stored(db, 'companyId', 'assignees', 'searchText')).toEqual([
      [2, [3], 'acme uno'],
      [5, [3], 'corporacion nandu dos'],
    ]);
    // The preview shows each case with the names it will have, which are the ones of the catalogs.
    expect(result.sample.map((row) => [row.company, row.assignees])).toEqual([
      ['ACME', ['Ana']],
      ['Corporación Ñandú', ['Ana']],
    ]);
    // Deactivated entries included: a sheet that names one of them means that one.
    for (const catalog of [db.company, db.assignee, db.supportType]) {
      expect(catalog.findMany).toHaveBeenCalledWith({ select: { id: true, name: true } });
    }
    const [modulesQuery] = db.systemModule.findMany.mock.calls[0] as [object];
    expect(modulesQuery).not.toHaveProperty('where');
  });

  describe('a row with a value that does not exist', () => {
    const sheet = csv(
      'Fecha,Empresa,Descripción,Responsable,Tipo de soporte',
      '7/27/2023,ACME,Uno,Ana,Capacitación',
      '7/27/2023,Beta  Sur,Dos,Ana,',
      '7/27/2023,ACME,Tres,José Pérez,',
      '7/27/2023,BETA SUR,Cuatro,jose perez,Consulta',
      '7/27/2023,ACME,Cinco,,consulta',
    );

    it('is rejected: it is not imported, and the answer says which row it is and why', async () => {
      const db = database();

      const result = await serviceOn(db).import(sheet, plain, user);

      expect(result).toMatchObject({ createMissing: false, totalRows: 5, toCreate: 1, rejected: 4 });
      // The header is row 1 of the sheet.
      expect(result.rejectedSample).toEqual([
        { row: 3, reasons: ['La empresa «Beta Sur» no existe'] },
        { row: 4, reasons: ['El responsable «José Pérez» no existe'] },
        { row: 5, reasons: ['La empresa «BETA SUR» no existe', 'El responsable «jose perez» no existe', 'El tipo de soporte «Consulta» no existe'] },
        { row: 6, reasons: ['El tipo de soporte «consulta» no existe'] },
      ]);
      // One entry per value however it is spelled from row to row, as it is first written.
      expect(result.unknown).toEqual({ companies: ['Beta Sur'], assignees: ['José Pérez'], supportTypes: ['Consulta'], modules: [], priorities: [], statuses: [] });
      expect(result.created).toEqual({ companies: [], assignees: [], supportTypes: [] });
      expect(stored(db, 'description')).toEqual([['Uno']]);
      nothingAdded(db);
    });

    it('is imported when the import is asked to add what is missing: companies, responsibles and support types', async () => {
      const db = database();

      const result = await serviceOn(db).import(sheet, adding, user);

      expect(result).toMatchObject({ createMissing: true, toCreate: 5, rejected: 0, rejectedSample: [] });
      expect(result.unknown).toMatchObject({ companies: ['Beta Sur'], assignees: ['José Pérez'], supportTypes: ['Consulta'] });
      expect(result.created).toEqual({ companies: ['Beta Sur'], assignees: ['José Pérez'], supportTypes: ['Consulta'] });
      // Each one once, under its first spelling, tidied as the catalogs tidy a name.
      // With the key the list of cases orders the companies by.
      expect(db.company.createManyAndReturn.mock.calls).toEqual([[{ data: [{ name: 'Beta Sur', sortKey: 'beta sur', spaceId: SPACE }], ...adds }]]);
      // A name is all a responsible has, with its key: nobody becomes a user of the app by being named in a sheet.
      expect(db.assignee.createManyAndReturn.mock.calls).toEqual([[{ data: [{ name: 'José Pérez', nameKey: 'jose perez', spaceId: SPACE }], ...adds }]]);
      expect(db.supportType.createManyAndReturn.mock.calls).toEqual([[{ data: [{ name: 'Consulta', nameKey: 'consulta', color: '#64748b', spaceId: SPACE }], ...adds }]]);
      expect(stored(db, 'description', 'companyId', 'assignees', 'supportTypes')).toEqual([
        ['Uno', 2, [3], [11]],
        ['Dos', 80, [3], []],
        ['Tres', 2, [90], []],
        ['Cuatro', 80, [90], [70]],
        ['Cinco', 2, [], [70]],
      ]);
      expect(result.sample.map((row) => [row.company, row.assignees, row.supportTypes])).toEqual([
        ['ACME', ['Ana'], ['Capacitación']],
        ['Beta Sur', ['Ana'], []],
        ['ACME', ['José Pérez'], []],
        ['Beta Sur', ['José Pérez'], ['Consulta']],
        ['ACME', [], ['Consulta']],
      ]);
    });

    it('is told apart in a preview, which says what the import would add and writes nothing', async () => {
      const db = database();
      const service = serviceOn(db);

      const without = await service.import(sheet, { ...plain, dryRun: true }, user);
      const withIt = await service.import(sheet, { ...adding, dryRun: true }, user);

      expect(without).toMatchObject({ dryRun: true, toCreate: 1, rejected: 4, created: { companies: [], assignees: [], supportTypes: [] } });
      expect(withIt).toMatchObject({ dryRun: true, toCreate: 5, rejected: 0, created: { companies: ['Beta Sur'], assignees: ['José Pérez'], supportTypes: ['Consulta'] } });
      expect(db.ticket.createMany).not.toHaveBeenCalled();
      nothingAdded(db);
    });

    // A module is a piece of the software and a priority is one of four: neither comes from a sheet.
    it('stays rejected for a module or a priority, whatever the import is asked to add', async () => {
      const db = database();
      const withBoth = csv(
        'Fecha,Empresa,Descripción,Prioridad,Módulo',
        '7/27/2023,ACME,Uno,Alta,Ventas',
        '7/27/2023,Gamma,Dos,Urgente,Ventas',
        '7/27/2023,ACME,Tres,,Bodega',
        '7/27/2023,ACME,Cuatro,URGENTE,bodega',
      );

      const result = await serviceOn(db).import(withBoth, adding, user);

      expect(result).toMatchObject({ toCreate: 1, rejected: 3 });
      expect(result.rejectedSample).toEqual([
        { row: 3, reasons: ['La prioridad «Urgente» no existe'] },
        { row: 4, reasons: ['El módulo «Bodega» no existe'] },
        { row: 5, reasons: ['El módulo «bodega» no existe', 'La prioridad «URGENTE» no existe'] },
      ]);
      expect(result.unknown).toEqual({ companies: ['Gamma'], assignees: [], supportTypes: [], modules: ['Bodega'], priorities: ['Urgente'], statuses: [] });
      // "Gamma" does not exist either, but the only row that names it is not imported: adding it would leave a company with no case.
      expect(result.created).toEqual({ companies: [], assignees: [], supportTypes: [] });
      nothingAdded(db);
      expect(stored(db, 'description')).toEqual([['Uno']]);
    });

    // The three statuses are all there are. Taken for pending, the "Cerrado" of an old sheet would
    // bring its closed cases in as open ones: on the board, and in the bell as forgotten.
    it('is rejected for a status that is none of the three, whatever the import is asked to add: it is not taken for a pending case', async () => {
      const db = database();
      const withStatuses = csv(
        HEADERS,
        '7/27/2023,ACME,Uno,Cerrado,,',
        '7/27/2023,ACME,Dos,RESUELTA,,',
        '7/27/2023,ACME,Tres,cerrado,,',
        '7/27/2023,ACME,Cuatro,,,',
        '7/27/2023,ACME,Cinco,Solucionado,,',
        '7/27/2023,ACME,Seis,sin resover,,',
        '7/27/2023,ACME,Siete,pendiente,,',
      );

      const result = await serviceOn(db).import(withStatuses, adding, user);

      expect(result).toMatchObject({ toCreate: 4, rejected: 3 });
      expect(result.rejectedSample).toEqual([
        { row: 2, reasons: ['El estado «Cerrado» no existe'] },
        { row: 4, reasons: ['El estado «cerrado» no existe'] },
        { row: 6, reasons: ['El estado «Solucionado» no existe'] },
      ]);
      expect(result.unknown).toEqual({ companies: [], assignees: [], supportTypes: [], modules: [], priorities: [], statuses: ['Cerrado', 'Solucionado'] });
      expect(result.created).toEqual({ companies: [], assignees: [], supportTypes: [] });
      // An empty cell is still a pending case, and the three statuses are read as they always were.
      expect(stored(db, 'description', 'status')).toEqual([
        ['Dos', 'RESOLVED'],
        ['Cuatro', 'PENDING'],
        ['Seis', 'UNRESOLVED'],
        ['Siete', 'PENDING'],
      ]);
      nothingAdded(db);
    });

    // "Sin tipo" is the row the reports give the cases without a type. The catalog refuses that
    // name, and so does the import: as a type of its own it would be a second row with that label.
    it('is rejected for "Sin tipo" as a support type, which the import is never to add', async () => {
      const db = database();
      const withNoType = csv('Fecha,Empresa,Descripción,Tipo de soporte', '7/27/2023,ACME,Uno,Sin tipo', '7/27/2023,ACME,Dos,"Capacitación, SIN  TIPO"', '7/27/2023,ACME,Tres,Consulta');
      const refused = (written: string): string => `«${written}» no es un tipo de soporte: deja la celda vacía si el caso no tiene ninguno`;

      const result = await serviceOn(db).import(withNoType, adding, user);
      const withoutAdding = await serviceOn(database()).import(withNoType, { ...plain, dryRun: true }, user);

      expect(result).toMatchObject({ toCreate: 1, rejected: 2 });
      expect(result.rejectedSample).toEqual([
        { row: 2, reasons: [refused('Sin tipo')] },
        { row: 3, reasons: [refused('SIN TIPO')] },
      ]);
      // It is not a value the system lacks: it is one it cannot have.
      expect(result.unknown.supportTypes).toEqual(['Consulta']);
      expect(result.created.supportTypes).toEqual(['Consulta']);
      expect(db.supportType.createManyAndReturn.mock.calls).toEqual([[{ data: [{ name: 'Consulta', nameKey: 'consulta', color: '#64748b', spaceId: SPACE }], ...adds }]]);
      expect(stored(db, 'description')).toEqual([['Tres']]);
      // Asked to add nothing, the import gives the same reason: the name is not missing, it cannot be.
      expect(withoutAdding.rejectedSample.map((row) => row.reasons)).toEqual([[refused('Sin tipo')], [refused('SIN TIPO')], ['El tipo de soporte «Consulta» no existe']]);
      expect(withoutAdding.unknown.supportTypes).toEqual(['Consulta']);
    });

    // As a person who goes to add a company by hand and finds it there. The catalogs were read
    // before the sheet was, and someone may have registered "Beta Sur" in the meantime: the unique
    // index of the companies makes the import skip it, and the import reads it then.
    it('takes what someone registered meanwhile instead of adding it again', async () => {
      const db = database();
      db.company.createManyAndReturn = creating(80, ['BETA SUR']);
      // Read again, the companies are one more: the one the sheet was going to add, written another way.
      db.company.findMany.mockResolvedValueOnce(companies).mockResolvedValue([...companies, { id: 44, name: 'BETA SUR' }]);

      const result = await serviceOn(db).import(sheet, adding, user);

      expect(db.company.createManyAndReturn.mock.calls).toEqual([[{ data: [{ name: 'Beta Sur', sortKey: 'beta sur', spaceId: SPACE }], ...adds }]]);
      // The answer says what this import added.
      expect(result.created).toEqual({ companies: [], assignees: ['José Pérez'], supportTypes: ['Consulta'] });
      expect(stored(db, 'description', 'companyId')).toEqual([
        ['Uno', 2],
        ['Dos', 44],
        ['Tres', 2],
        ['Cuatro', 44],
        ['Cinco', 2],
      ]);
      // One transaction for everything, after the one of the reads. The catalog is read again only
      // after the name was skipped, and the cases come last.
      expect(db.tenantTransaction).toHaveBeenCalledTimes(2);
      const moment = (mock: jest.Mock, call: number): number => mock.mock.invocationCallOrder[call];
      expect(moment(db.company.createManyAndReturn, 0)).toBeLessThan(moment(db.company.findMany, 1));
      expect(moment(db.supportType.createManyAndReturn, 0)).toBeLessThan(moment(db.ticket.createMany, 0));
    });

    it('reads a catalog only once when every name it lacked went in', async () => {
      const db = database();

      await serviceOn(db).import(sheet, adding, user);

      expect([db.company.findMany, db.assignee.findMany, db.supportType.findMany].map((mock) => mock.mock.calls.length)).toEqual([1, 1, 1]);
    });

    // Two imports that add two of the same names, each in the other order, would wait for each
    // other: each one for the name the other has just written. In one order they cannot.
    it('adds the names of a catalog in the order of their keys, and answers them in the order of the sheet', async () => {
      const db = database();
      const names = csv(HEADERS, '7/27/2023,Zeta Nueva,Uno,,,', '7/27/2023,alfa nueva,Dos,,,', '7/27/2023,Óptica Sur,Tres,,,', '7/27/2023,Beta Sur,Cuatro,,,');

      const result = await serviceOn(db).import(names, adding, user);

      type Call = [{ data: { name: string }[] }];
      expect((db.company.createManyAndReturn.mock.calls as Call[]).map(([call]) => call.data.map((entry) => entry.name))).toEqual([
        ['alfa nueva', 'Beta Sur', 'Óptica Sur', 'Zeta Nueva'],
      ]);
      expect(result.created.companies).toEqual(['Zeta Nueva', 'alfa nueva', 'Óptica Sur', 'Beta Sur']);
      expect(stored(db, 'description', 'companyId')).toEqual([
        ['Uno', 83],
        ['Dos', 80],
        ['Tres', 82],
        ['Cuatro', 81],
      ]);
    });

    it('is listed among the first twenty, and counted with all the others', async () => {
      const lines = Array.from({ length: 25 }, (_, index) => `7/27/2023,No existe ${index},Caso ${index},,,`);

      const result = await serviceOn(database()).import(csv(HEADERS, ...lines), { ...plain, dryRun: true }, user);

      expect(result.rejected).toBe(25);
      expect(result.rejectedSample).toHaveLength(20);
      expect(result.rejectedSample.at(-1)).toEqual({ row: 21, reasons: ['La empresa «No existe 19» no existe'] });
      expect(result.unknown.companies).toHaveLength(25);
    });

    // A person looks for the row in the spreadsheet: its number there is the one that helps.
    it('carries the number the row has in a spreadsheet, blank rows and a title above the headers included', async () => {
      const workbook = new ExcelJS.Workbook();
      const page = workbook.addWorksheet('Casos');
      page.getRow(1).values = ['Casos de marzo'];
      page.getRow(3).values = ['Fecha', 'Empresa', 'Descripción'];
      page.getRow(4).values = [day('2026-03-02'), 'ACME', 'Uno'];
      page.getRow(7).values = [day('2026-03-03'), 'Delta', 'Dos'];
      const file = { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), originalname: 'marzo.xlsx' };

      const result = await serviceOn(database()).import(file, { ...plain, dryRun: true }, user);

      expect(result).toMatchObject({ totalRows: 2, toCreate: 1, rejected: 1 });
      expect(result.rejectedSample).toEqual([{ row: 7, reasons: ['La empresa «Delta» no existe'] }]);
    });
  });

  // Those words cannot be the name of a responsible: on a case they already mean that it has none.
  // docs/multi-tenant.md 4: a sheet writes nothing that whoever sends it could not write by hand.
  describe('by somebody with a role of the team', () => {
    /** Who may import and register cases, and `more`. */
    const importer = (...more: PermissionKey[]) => testUser({ role: null, spaceRole: { id: 7, name: 'Mesa', systemKey: null }, permissions: ['casos.ver', 'casos.editar', 'importar', ...more] });
    const sheet = csv(
      HEADERS,
      '7/27/2023,ACME,Uno,Pendiente,Ana,',
      '7/27/2023,ACME,Dos,Resuelto,Ana,',
      '7/27/2023,ACME,Tres,Sin resolver,José Pérez,',
      '7/27/2023,ACME,Cuatro,Resuelto,José Pérez,',
    );
    const CLOSED = 'El caso viene Resuelto y no tienes permiso para cerrar casos';

    it('rejects the cases that come closed without the permission to close them, in the preview too', async () => {
      for (const dryRun of [true, false]) {
        const db = database();

        const result = await serviceOn(db).import(sheet, { ...plain, dryRun }, importer());

        expect(result).toMatchObject({ totalRows: 4, toCreate: 1, rejected: 3 });
        expect(result.rejectedSample).toEqual([
          { row: 3, reasons: [CLOSED] },
          { row: 4, reasons: ['El responsable «José Pérez» no existe'] },
          { row: 5, reasons: ['El responsable «José Pérez» no existe', CLOSED] },
        ]);
        expect(stored(db, 'description')).toEqual(dryRun ? [] : [['Uno']]);
      }
    });

    it('takes them with that permission, and does not look at one that is already stored', async () => {
      const db = database();
      await serviceOn(db).import(sheet, plain, importer('casos.cerrar'));
      expect(stored(db, 'description')).toEqual([['Uno'], ['Dos']]);

      const again = database([{ date: day('2023-07-27'), companyId: 2, description: 'Dos' }]);
      expect(await serviceOn(again).import(csv(HEADERS, '7/27/2023,ACME,Dos,Resuelto,Ana,'), plain, importer())).toMatchObject({ duplicates: 1, rejected: 0 });
    });

    it('adds to the catalogs only with the permission to edit them: 403 before anything is read, and a preview that says what it would add', async () => {
      const db = database();
      await expect(serviceOn(db).import(sheet, adding, importer('casos.cerrar'))).rejects.toEqual(new ForbiddenException('No tienes permiso para hacer esto.'));
      expect(db.company.findMany).not.toHaveBeenCalled();
      expect(db.ticket.createMany).not.toHaveBeenCalled();

      const preview = await serviceOn(db).import(sheet, { ...adding, dryRun: true }, importer('casos.cerrar'));
      expect(preview).toMatchObject({ toCreate: 4, unknown: { assignees: ['José Pérez'] } });
      nothingAdded(db);

      await serviceOn(db).import(sheet, adding, importer('casos.cerrar', 'catalogos.editar'));
      expect(db.assignee.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(stored(db, 'description')).toHaveLength(4);
    });
  });

  it('reads "Sin asignar" and "Ninguno" as a case nobody is responsible for, not as a person to look for or to add', async () => {
    const db = database();
    const sheet = csv(HEADERS, '7/27/2023,ACME,Uno,,Sin asignar,', '7/27/2023,ACME,Dos,,NINGUNO,', '7/27/2023,ACME,Tres,,,');

    const result = await serviceOn(db).import(sheet, adding, user);

    expect(result).toMatchObject({ toCreate: 3, rejected: 0, created: { assignees: [] } });
    expect(result.unknown.assignees).toEqual([]);
    expect(stored(db, 'assignees')).toEqual([[[]], [[]], [[]]]);
    expect(db.ticketAssignee.createMany).not.toHaveBeenCalled();
    nothingAdded(db);
  });

  // Importing the same file again must stay harmless, and so must importing an exported one.
  it('leaves a case that is already stored alone, whatever else its row says', async () => {
    const db = database([{ date: day('2023-07-27'), companyId: 2, description: 'no ABRE la facturación' }]);
    const sheet = csv(HEADERS, '7/27/2023,ACME,No abre la facturación,Pendiente,Alguien que no existe,');

    const result = await serviceOn(db).import(sheet, adding, user);

    expect(result).toMatchObject({ duplicates: 1, toCreate: 0, rejected: 0 });
    expect(result.unknown.assignees).toEqual([]);
    expect(db.ticket.createMany).not.toHaveBeenCalled();
    nothingAdded(db);
  });

  // "CSV (delimitado por comas)" of Excel on Windows is not UTF-8: each accented letter is one byte
  // of the Windows code page. Read as UTF-8, "Módulo" was not the title of a column, and neither
  // "Corporación Ñandú" nor "Crítica" was found.
  it('reads a CSV that Excel saved in the Windows code page, with the accents of its titles and of its names', async () => {
    const db = database();
    const lines = [
      'Fecha;Empresa;Descripción;Prioridad;Módulo;Responsable;Tipo de soporte;Observación',
      '27/07/2023;Corporación Ñandú;No abre la facturación;Crítica;Ventas > Facturas;Ana;Capacitación;Se reinició',
    ];
    const sheet = { buffer: Buffer.from(lines.join('\r\n'), 'latin1'), originalname: 'casos.csv' };

    const result = await serviceOn(db).import(sheet, { ...plain, dateOrder: 'dmy' }, user);

    expect(result.columns).toMatchObject({ description: 'Descripción', module: 'Módulo', note: 'Observación' });
    expect(result).toMatchObject({ toCreate: 1, rejected: 0 });
    expect(result.unknown).toEqual({ companies: [], assignees: [], supportTypes: [], modules: [], priorities: [], statuses: [] });
    expect(stored(db, 'companyId', 'description', 'priority', 'moduleId', 'assignees', 'supportTypes')).toEqual([
      [5, 'No abre la facturación', 'CRITICAL', 22, [3], [11]],
    ]);
    nothingAdded(db);
  });

  it('imports a case that a rejected row above also described', async () => {
    const db = database();
    const sheet = csv(HEADERS, '7/27/2023,ACME,No imprime,,Nadie,', '7/27/2023,ACME,No imprime,,Ana,', '7/27/2023,ACME,No imprime,,Ana,');

    const result = await serviceOn(db).import(sheet, plain, user);

    // The second row is the case; the third repeats it.
    expect(result).toMatchObject({ rejected: 1, toCreate: 1, duplicates: 1 });
    expect(stored(db, 'description', 'assignees')).toEqual([['No imprime', [3]]]);
  });

  // As the support types.
  describe('responsibles', () => {
    const team = [...people, { id: 4, name: 'Luis Ñáñez' }];

    it('reads them from every column whose title starts with "responsable", several to a cell, each once', async () => {
      const db = database();
      db.assignee.findMany.mockResolvedValue(team);
      const sheet = csv(
        'Fecha;Empresa;Descripción;Responsable;Otro responsable;Responsables',
        '27/7/2023;ACME;Uno;Ana;luis nañez;',
        '27/7/2023;ACME;Dos;ana, Luis Ñáñez;ANA;Ana',
        '27/7/2023;ACME;Tres;;;"Luis Ñáñez ; Ana"',
        '27/7/2023;ACME;Cuatro;;;',
      );

      const result = await serviceOn(db).import(sheet, { ...plain, dateOrder: 'dmy' }, user);

      expect(result.columns.assignees).toBe('Responsable, Otro responsable, Responsables');
      expect(result).toMatchObject({ toCreate: 4, rejected: 0 });
      expect(stored(db, 'assignees')).toEqual([[[3, 4]], [[3, 4]], [[4, 3]], [[]]]);
      expect(result.sample[1].assignees).toEqual(['Ana', 'Luis Ñáñez']);
    });

    it('takes a cell that is the name of a responsible as that one, even with a comma in the name', async () => {
      const db = database();
      db.assignee.findMany.mockResolvedValue([...people, { id: 6, name: 'Soporte, turno noche' }]);
      const sheet = csv('Fecha,Empresa,Descripción,Responsable', '7/27/2023,ACME,Uno,"soporte, turno noche"', '7/27/2023,ACME,Dos,"Soporte, Ana"');

      const result = await serviceOn(db).import(sheet, plain, user);

      expect(stored(db, 'description', 'assignees')).toEqual([['Uno', [6]]]);
      expect(result.rejectedSample).toEqual([{ row: 3, reasons: ['El responsable «Soporte» no existe'] }]);
    });

    it('adds each one that is missing when asked to, and leaves out "Sin asignar" beside a person', async () => {
      const db = database();
      const sheet = csv('Fecha,Empresa,Descripción,Responsable,Otro responsable', '7/27/2023,ACME,Uno,"Ana, Marta Ríos",Pedro Sol', '7/27/2023,ACME,Dos,Sin asignar,marta rios');

      const result = await serviceOn(db).import(sheet, adding, user);

      expect(result).toMatchObject({ toCreate: 2, rejected: 0, created: { assignees: ['Marta Ríos', 'Pedro Sol'] } });
      expect(db.assignee.createManyAndReturn.mock.calls).toEqual([
        [{ data: [{ name: 'Marta Ríos', nameKey: 'marta rios', spaceId: SPACE }, { name: 'Pedro Sol', nameKey: 'pedro sol', spaceId: SPACE }], ...adds }],
      ]);
      expect(stored(db, 'description', 'assignees')).toEqual([
        ['Uno', [3, 90, 91]],
        ['Dos', [90]],
      ]);
    });

    it('rejects a row with more responsibles than a case can have', async () => {
      const many = Array.from({ length: 21 }, (_, index) => `Persona ${index + 1}`);
      const sheet = csv('Fecha,Empresa,Descripción,Responsable', `7/27/2023,ACME,Uno,"${many.join(', ')}"`);

      const result = await serviceOn(database()).import(sheet, { ...adding, dryRun: true }, user);

      expect(result).toMatchObject({ toCreate: 0, rejected: 1, created: { assignees: [] } });
      expect(result.rejectedSample).toEqual([{ row: 2, reasons: ['Un caso no puede tener más de 20 responsables'] }]);
    });
  });

  describe('support types', () => {
    it('reads them from every column whose title starts with "tipo", several to a cell, each once', async () => {
      const db = database();
      const sheet = csv(
        'Fecha;Empresa;Descripción;Tipo de soporte;Otro tipo de soporte;Tipos',
        '27/7/2023;ACME;Uno;Capacitación;falla del sistema;',
        '27/7/2023;ACME;Dos;capacitacion, Falla del Sistema;CAPACITACIÓN;Capacitación',
        '27/7/2023;ACME;Tres;;;"Falla del sistema ; Capacitación"',
        '27/7/2023;ACME;Cuatro;;;',
      );

      const result = await serviceOn(db).import(sheet, { ...plain, dateOrder: 'dmy' }, user);

      expect(result.columns.supportTypes).toBe('Tipo de soporte, Otro tipo de soporte, Tipos');
      expect(result).toMatchObject({ toCreate: 4, rejected: 0 });
      expect(stored(db, 'supportTypes')).toEqual([
        [[11, 12]],
        [[11, 12]],
        [[12, 11]],
        [[]],
      ]);
      expect(result.sample[1].supportTypes).toEqual(['Capacitación', 'Falla del sistema']);
    });

    it('takes a cell that is the name of a type as that type, even with a comma in the name', async () => {
      const db = database();
      db.supportType.findMany.mockResolvedValue([...types, { id: 13, name: 'Consulta, no falla' }]);
      const sheet = csv('Fecha,Empresa,Descripción,Tipo de soporte', '7/27/2023,ACME,Uno,"consulta, no falla"', '7/27/2023,ACME,Dos,"Consulta, Capacitación"');

      const result = await serviceOn(db).import(sheet, plain, user);

      expect(stored(db, 'description', 'supportTypes')).toEqual([['Uno', [13]]]);
      expect(result.rejectedSample).toEqual([{ row: 3, reasons: ['El tipo de soporte «Consulta» no existe'] }]);
    });

    it('rejects a row with more types than a case can carry', async () => {
      const many = Array.from({ length: 21 }, (_, index) => `Tipo ${index + 1}`);
      const sheet = csv('Fecha,Empresa,Descripción,Tipo de soporte', `7/27/2023,ACME,Uno,"${many.join(', ')}"`);

      const result = await serviceOn(database()).import(sheet, { ...adding, dryRun: true }, user);

      expect(result).toMatchObject({ toCreate: 0, rejected: 1, created: { supportTypes: [] } });
      expect(result.rejectedSample).toEqual([{ row: 2, reasons: ['Un caso no puede tener más de 20 tipos de soporte'] }]);
    });
  });

  describe('modules', () => {
    const sheet = (...names: string[]): { buffer: Buffer; originalname: string } =>
      csv('Fecha,Empresa,Descripción,Módulo', ...names.map((name, index) => `7/27/2023,ACME,Caso ${index + 1},${name}`));

    it('finds a module by its full name, and by its own name while only one module has it', async () => {
      const db = database();

      const result = await serviceOn(db).import(sheet('Ventas > Facturas', 'facturas', 'VENTAS>reportes', 'compras  >  Reportes', 'ventas', ''), plain, user);

      expect(result.columns.module).toBe('Módulo');
      expect(result).toMatchObject({ toCreate: 6, rejected: 0 });
      expect(stored(db, 'moduleId')).toEqual([[22], [22], [23], [24], [21], [null]]);
      // The preview names each module in full, as the case will show it.
      expect(result.sample.map((row) => row.module)).toEqual(['Ventas > Facturas', 'Ventas > Facturas', 'Ventas > Reportes', 'Compras > Reportes', 'Ventas']);
    });

    // Assigned to either "Reportes", the case would land in the wrong module half of the time.
    it('rejects an own name that several modules share, and says how to write it', async () => {
      const result = await serviceOn(database()).import(sheet('Reportes'), { ...plain, dryRun: true }, user);

      expect(result).toMatchObject({ toCreate: 0, rejected: 1 });
      expect(result.rejectedSample).toEqual([
        { row: 2, reasons: ['Hay más de un módulo llamado «Reportes»: escribe su nombre completo, por ejemplo «Ventas > Reportes»'] },
      ]);
      // It exists, more than once: it is not one of the values the system lacks.
      expect(result.unknown.modules).toEqual([]);
    });

    it('means the top module when its name is also the own name of a submodule', async () => {
      const db = database();
      db.systemModule.findMany.mockResolvedValue([...modules, { id: 25, name: 'Ventas', parent: { name: 'Compras' } }]);

      await serviceOn(db).import(sheet('Ventas', 'Compras > Ventas'), plain, user);

      expect(stored(db, 'moduleId')).toEqual([[21], [25]]);
    });
  });

  describe('priorities', () => {
    it('reads a priority by its name, and gives the case the deadline its SLA sets from the registration', async () => {
      const db = database([], [{ priority: 'CRITICAL', hours: 4 }]);
      const sheet = csv('Fecha,Empresa,Descripción,Prioridad', '7/27/2023,ACME,Uno,Crítica', '7/27/2023,ACME,Dos,critica', '7/27/2023,ACME,Tres,ALTA', '7/27/2023,ACME,Cuatro,');
      const before = Date.now();

      const result = await serviceOn(db).import(sheet, plain, user);

      expect(result.columns.priority).toBe('Prioridad');
      expect(result.sample.map((row) => row.priority)).toEqual(['CRITICAL', 'CRITICAL', 'HIGH', null]);
      expect(stored(db, 'priority')).toEqual([['CRITICAL'], ['CRITICAL'], ['HIGH'], [null]]);
      // The registration is the moment of the import, not the day of the case: four hours from now.
      const [[critical], , [high], [none]] = stored(db, 'dueAt') as [Date | null][];
      expect(critical?.getTime()).toBeGreaterThanOrEqual(before + 4 * 3_600_000);
      expect(critical?.getTime()).toBeLessThanOrEqual(Date.now() + 4 * 3_600_000);
      // No hours set for "Alta": no deadline, as in a case registered by hand.
      expect(high).toBeNull();
      expect(none).toBeNull();
      // The hours of the space of the import: each space has its own for each priority.
      expect(db.slaPolicy.findMany).toHaveBeenCalledWith({ where: { spaceId: SPACE } });
    });

    it('does not read the SLA for a sheet without priorities', async () => {
      const db = database();

      await serviceOn(db).import(csv(HEADERS, '7/27/2023,ACME,Uno,,,'), plain, user);

      expect(db.slaPolicy.findMany).not.toHaveBeenCalled();
    });
  });

  it('takes the time of a case from its own column or from the date cell, and from nowhere else', async () => {
    const db = database();
    const sheet = csv(
      'Fecha,Hora,Empresa,Descripción',
      '27/07/2023,2:35 pm,ACME,Con hora en su columna',
      // The date is repeated from the row above; the time is not.
      ',,ACME,Sin hora',
      '28/07/2023,no sé,ACME,Con algo que no es una hora',
    );

    const result = await serviceOn(db).import(sheet, { ...plain, dateOrder: 'dmy' }, user);

    expect(result.columns.time).toBe('Hora');
    expect(result.sample.map((row) => [row.date, row.time])).toEqual([
      ['2023-07-27', '14:35'],
      ['2023-07-27', null],
      ['2023-07-28', null],
    ]);
    expect(stored(db, 'time')).toEqual([['14:35'], [null], [null]]);
  });

  it('previews without writing: repeats the date above, skips rows already stored and incomplete rows', async () => {
    const db = database([{ date: day('2023-07-27'), companyId: 2, description: 'no ABRE la facturación' }]);
    const sheet = csv(
      HEADERS,
      '7/27/2023,ACME,No abre la facturación,Pendiente,Ana,',
      ',ACME,No imprime,Resuelto,Ana,Se cambió el cable',
      ',,Sin empresa,Pendiente,,',
      ',ACME,No imprime,Resuelto,Ana,',
    );

    const result = await serviceOn(db).import(sheet, { ...plain, dryRun: true }, user);

    expect(result).toMatchObject({ dryRun: true, totalRows: 4, skippedEmpty: 1, duplicates: 2, toCreate: 1, rejected: 0 });
    expect(result.sample).toEqual([
      {
        date: '2023-07-27',
        time: null,
        company: 'ACME',
        description: 'No imprime',
        status: 'RESOLVED',
        priority: null,
        module: null,
        assignees: ['Ana'],
        supportTypes: [],
        note: 'Se cambió el cable',
      },
    ]);
    expect(db.ticket.createMany).not.toHaveBeenCalled();
    nothingAdded(db);
  });

  it('refuses a sheet with more rows than one import stores, before reading any of them, in the preview too', async () => {
    const rows = (count: number): string[] => Array.from({ length: count }, (_, index) => `7/27/2023,ACME,Caso ${index + 1},,,`);

    await expect(serviceOn(database()).import(csv(HEADERS, ...rows(MAX_IMPORT_ROWS + 1)), { ...plain, dryRun: true }, user)).rejects.toThrow(
      new BadRequestException(
        `El archivo tiene ${MAX_IMPORT_ROWS + 1} filas debajo de los encabezados y se pueden importar hasta ${MAX_IMPORT_ROWS} a la vez. Divídelo en varios archivos.`,
      ),
    );
    const db = database();
    await expect(serviceOn(db).import(csv(HEADERS, ...rows(MAX_IMPORT_ROWS + 1)), plain, user)).rejects.toThrow(BadRequestException);
    expect(db.ticket.createMany).not.toHaveBeenCalled();
    // As many as it stores are read.
    await expect(serviceOn(database()).import(csv(HEADERS, ...rows(MAX_IMPORT_ROWS)), { ...plain, dryRun: true }, user)).resolves.toMatchObject({
      toCreate: MAX_IMPORT_ROWS,
    });
  });

  // Every record of a CSV is an array in memory, and 20 MB of empty lines are twenty million of them.
  it('stops reading a CSV once it has more rows than any sheet it imports could have, and says so', async () => {
    const tooMany = new BadRequestException(
      `El archivo tiene más de ${MAX_IMPORT_ROWS} filas debajo de los encabezados y se pueden importar hasta ${MAX_IMPORT_ROWS} a la vez. Divídelo en varios archivos.`,
    );
    const emptyLines = { buffer: Buffer.alloc(20 * 1024 * 1024, '\n'), originalname: 'vacio.csv' };

    await expect(serviceOn(database()).import(emptyLines, { ...plain, dryRun: true }, user)).rejects.toThrow(tooMany);
    // The headers as far down as they may be, then the most rows an import takes: read, and counted.
    const title = Array.from({ length: MAX_SHEET_ROWS - MAX_IMPORT_ROWS - 2 }, () => 'Casos del año');
    const rows = Array.from({ length: MAX_IMPORT_ROWS }, (_, index) => `7/27/2023,ACME,Caso ${index + 1},,,`);
    await expect(serviceOn(database()).import(csv(...title, HEADERS, ...rows), { ...plain, dryRun: true }, user)).resolves.toMatchObject({
      toCreate: MAX_IMPORT_ROWS,
    });
    await expect(serviceOn(database()).import(csv(...title, HEADERS, ...rows, 'una más'), { ...plain, dryRun: true }, user)).rejects.toThrow(tooMany);
  });

  // ExcelJS inflates the whole file into memory before a row can be counted: see xlsx-size.ts.
  it('refuses an .xlsx too large once uncompressed before ExcelJS opens it', async () => {
    const workbook = new ExcelJS.Workbook();
    const page = workbook.addWorksheet('Casos');
    page.addRow(['Fecha', 'Empresa', 'Descripción']);
    // Each description its own, so that the sheet keeps them all: over 50 MB together, in a file of a few.
    for (let index = 0; index < 11_000; index++) page.addRow([day('2026-03-02'), 'ACME', `${index} ${'No imprime. '.repeat(400)}`]);
    const file = { buffer: Buffer.from(await workbook.xlsx.writeBuffer()), originalname: 'marzo.xlsx' };

    await expect(serviceOn(database()).import(file, { ...plain, dryRun: true }, user)).rejects.toThrow(
      /^El archivo Excel ocupa 5\d MB sin comprimir y se pueden importar hasta 50 MB a la vez\. Divídelo en varios archivos\.$/,
    );
  });

  // The API has one thread for every space: what a cell says, or how much, can never hold it for long.
  describe('a sheet made to take long', () => {
    it('finds the key of a module in a time that does not grow with the square of its spaces', () => {
      const startedAt = Date.now();

      expect(moduleKey(`Ventas${' '.repeat(200_000)}>${' '.repeat(200_000)}Facturas`)).toBe('ventas > facturas');
      expect(moduleKey(`a${' '.repeat(200_000)}b`)).toBe('a b');

      expect(Date.now() - startedAt).toBeLessThan(500);
    });

    it('reads no more of a name than a name can have', async () => {
      const spaces = ' '.repeat(20_000);
      const sheet = csv('Empresa,Descripción,Módulo,Prioridad,Estado', ...Array.from({ length: 200 }, (_, i) => `ACME,Caso ${i},a${spaces}b,c${spaces}d,e${spaces}f`));

      const result = await serviceOn(database()).import(sheet, { ...plain, dryRun: true }, user);

      expect(result).toMatchObject({ rejected: 200, unknown: { modules: ['a'], priorities: ['c'], statuses: ['e'] } });
    });

    it('says once that a row has too many responsibles or types, and looks for none of them', async () => {
      const names = (what: string) => Array.from({ length: 50_000 }, (_, i) => `${what}${i}`).join(';').slice(0, 30_000);
      const sheet = csv('Empresa,Descripción,Responsable,Tipo', `ACME,Uno,${names('p')},${names('t')}`);

      const result = await serviceOn(database()).import(sheet, { ...adding, dryRun: true }, user);

      expect(result.rejectedSample).toEqual([
        { row: 2, reasons: ['Un caso no puede tener más de 20 responsables', 'Un caso no puede tener más de 20 tipos de soporte'] },
      ]);
      expect(result.unknown).toMatchObject({ assignees: [], supportTypes: [] });
    });

    it('refuses to add more names to a catalog than rows an import takes, in the preview too', async () => {
      const people = (row: number) => Array.from({ length: 20 }, (_, i) => `Persona ${row * 20 + i}`).join(';');
      const sheet = (count: number) => csv('Empresa,Descripción,Responsable', ...Array.from({ length: count }, (_, i) => `ACME,Caso ${i},${people(i)}`));

      const tooMany = 'El archivo nombra 20020 responsables que no existen y se pueden agregar hasta 20000 a la vez. Revisa que esa columna tenga solo nombres.';
      await expect(serviceOn(database()).import(sheet(1_001), { ...adding, dryRun: true }, user)).rejects.toThrow(new BadRequestException(tooMany));
      // Nothing is added for a preview that adds nothing, nor to the catalog of who did not ask for it.
      await expect(serviceOn(database()).import(sheet(1_001), { ...plain, dryRun: true }, user)).resolves.toMatchObject({ rejected: 1_001 });

      const db = database();
      await serviceOn(db).import(sheet(1_000), adding, user);
      expect(db.assignee.createManyAndReturn.mock.calls.map(([{ data }]: [{ data: unknown[] }]) => data.length)).toEqual(Array(20).fill(1_000));
      expect(stored(db, 'id')).toHaveLength(1_000);
    });

    it('lets the API answer others while it compares and stores a large one', async () => {
      const db = database();
      const sheet = csv('Empresa,Descripción', ...Array.from({ length: 5_000 }, (_, i) => `ACME,Caso ${i}`));
      let beats = 0;
      const heart = setInterval(() => beats++, 0);

      await serviceOn(db).import(sheet, plain, user);

      clearInterval(heart);
      // A thousand rows at a time.
      expect(beats).toBeGreaterThanOrEqual(5);
      expect(db.ticket.createMany.mock.calls.map(([{ data }]: [{ data: unknown[] }]) => data.length)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
      expect(stored(db, 'id', 'number', 'description')[4_999]).toEqual([5_099, 5_099, 'Caso 4999']);
    });
  });

  it('compares the sheet with every case of the space, a page after another', async () => {
    const cases = Array.from({ length: CASE_PAGE + 1 }, (_, i) => ({ number: i + 1, date: day('2023-07-27'), companyId: 2, description: `Caso ${i + 1}` }));
    const db = database();
    db.ticket.findMany.mockImplementation(({ where, take }: { where: { number: { gt: number } }; take: number }) =>
      Promise.resolve(cases.filter(({ number }) => number > where.number.gt).slice(0, take)),
    );

    const result = await serviceOn(db).import(csv(HEADERS, '7/27/2023,acme,CASO 1,,,', `7/27/2023,ACME,Caso ${CASE_PAGE + 1},,,`, '7/27/2023,ACME,Otro,,,'), plain, user);

    expect(result).toMatchObject({ duplicates: 2, toCreate: 1 });
    expect(db.ticket.findMany).toHaveBeenCalledTimes(2);
  });

  // The case keeps the first TEXT_MAX characters of its description: imported again, the sheet still has them all.
  it('knows again a case whose description did not fit whole', async () => {
    const long = 'x'.repeat(TEXT_MAX + 100);
    const db = database([{ number: 1, date: day('2023-07-27'), companyId: 2, description: long.slice(0, TEXT_MAX) }]);

    await expect(serviceOn(db).import(csv(HEADERS, `7/27/2023,ACME,${long},,,`), plain, user)).resolves.toMatchObject({ duplicates: 1, toCreate: 0 });
  });

  describe('in the audit', () => {
    const sheet = {
      ...csv(
        'Fecha,Empresa,Descripción,Responsable,Módulo',
        '7/27/2023,ACME,Uno,Ana,Ventas',
        '7/27/2023,Beta Sur,Dos,José Pérez,',
        '7/27/2023,Beta Sur,Dos,José Pérez,',
        // A module is never created from a sheet.
        '7/27/2023,ACME,Tres,,Nómina',
      ),
      // As multer gives the name of a file with an accent: its bytes read as latin1.
      originalname: Buffer.from('casos año.csv').toString('latin1'),
    };

    it('leaves one row for an import, with its numbers and the names it added to the catalogs', async () => {
      const audit = fakeAudit();
      const db = database();
      // Someone else added "Beta Sur" after the import read the catalog: it is not one of its names.
      db.company.createManyAndReturn = creating(80, ['Beta Sur']);
      db.company.findMany.mockResolvedValueOnce(companies).mockResolvedValue([...companies, { id: 6, name: 'Beta Sur' }]);

      await serviceOn(db, SPACE, audit).import(sheet, adding, user);

      expect(audit.events).toEqual([
        {
          action: 'import.completed',
          details: { file: 'casos año.csv', rows: 4, created: 2, rejected: 1, duplicates: 1, newNames: { companies: [], assignees: ['José Pérez'], supportTypes: [] } },
          spaceId: SPACE,
        },
      ]);
    });

    it('leaves none for a preview', async () => {
      const audit = fakeAudit();

      await serviceOn(database(), SPACE, audit).import(sheet, { ...adding, dryRun: true }, user);

      expect(audit.events).toEqual([]);
    });

    // Someone did import it, and nothing went in: its numbers say why.
    it('leaves one, with no case created, for a sheet without anything new', async () => {
      const audit = fakeAudit();
      const db = database();

      await serviceOn(db, SPACE, audit).import(csv(HEADERS, '7/27/2023,Beta Sur,Uno,,,'), plain, user);

      expect(audit.events).toMatchObject([
        { action: 'import.completed', details: { file: 'casos.csv', rows: 1, created: 0, rejected: 1, duplicates: 0, newNames: { companies: [], assignees: [], supportTypes: [] } } },
      ]);
      expect(db.ticket.createMany).not.toHaveBeenCalled();
    });

    it('leaves none when the import fails, and the import fails when its row cannot be written', async () => {
      const audit = fakeAudit();
      const db = database();
      db.ticketAssignee.createMany.mockRejectedValueOnce(new Error('sin conexión'));
      await expect(serviceOn(db, SPACE, audit).import(sheet, adding, user)).rejects.toThrow('sin conexión');

      audit.record.mockRejectedValueOnce(new Error('sin auditoría'));
      await expect(serviceOn(database(), SPACE, audit).import(sheet, adding, user)).rejects.toThrow('sin auditoría');

      expect(audit.events).toEqual([]);
    });
  });

  // A failure halfway used to leave part of the sheet in, with the companies it had added; importing
  // the file again skipped that part as duplicates, and nobody could tell which rows had gone in.
  describe('all or nothing', () => {
    type Row = Record<string, unknown>;
    type Table = 'company' | 'assignee' | 'supportType' | 'ticket' | 'ticketAssignee' | 'ticketSupportType' | 'ticketNote';
    type Tables = Record<Table, Row[]>;
    const sheet = csv(
      'Fecha,Empresa,Descripción,Responsable,Tipo de soporte,Observación',
      '7/27/2023,ACME,Uno,Ana,Capacitación,Se llamó al cliente',
      '7/27/2023,Beta Sur,Dos,José Pérez,Consulta,',
      '7/27/2023,ACME,Tres,,,Espera respuesta',
      '7/27/2023,Beta Sur,Cuatro,Ana,,',
      '7/27/2023,ACME,Cinco,José Pérez,Consulta,',
    );

    /**
     * A database that keeps what is written, as PostgreSQL does: a write outside a transaction is in
     * at once, and the writes of a transaction are in when its work ends well, none of them when it
     * fails. `failing` makes the write of that row of that table fail, counted from 1 across the
     * import: the fourth case of the sheet, say. `events` says where each write was, and where the
     * numbers and the ids of the cases were reserved. The space numbers by id, unless `counter` gives
     * the counter it numbers by. Neither the sequence nor the counter goes back when a transaction
     * fails: a block of a counter is reserved in a transaction of its own, which has ended by then.
     * Its `tenantTransaction` checks what the real one does (a context, no nesting).
     */
    const keeping = (failing?: { table: Table; row: number }, counter: number | null = null) => {
      const kept: Tables = { company: [...companies], assignee: [...people], supportType: [...types], ticket: [], ticketAssignee: [], ticketSupportType: [], ticketNote: [] };
      const events: string[] = [];
      const written: Partial<Record<Table, number>> = {};
      let nextEntry = 80;
      const numbering = numberingSql({ id: 100, counter });
      const insert = (tables: Tables, table: Table, rows: Row[], where: string): void => {
        events.push(`${where}: ${table}`);
        for (const row of rows) {
          written[table] = (written[table] ?? 0) + 1;
          if (failing?.table === table && failing.row === written[table]) throw new Error(`The database refused row ${failing.row} of ${table}`);
          tables[table].push(row);
        }
      };
      const clientOf = (tables: Tables, where: string) => {
        const catalog = (table: 'company' | 'assignee' | 'supportType') => ({
          findMany: () => Promise.resolve(tables[table].map(({ id, name }) => ({ id, name }))),
          createManyAndReturn: ({ data }: { data: Row[] }) => {
            const added: Row[] = data.map((row) => ({ ...row, id: nextEntry++ }));
            insert(tables, table, added, where);
            return Promise.resolve(added.map(({ id, name }) => ({ id, name })));
          },
        });
        const many = (table: Table) => ({
          createMany: ({ data }: { data: Row[] }) => {
            insert(tables, table, data, where);
            return Promise.resolve({ count: data.length });
          },
        });
        return {
          $queryRaw: (sql: TemplateStringsArray, count: number) => {
            events.push(`${where}: ${sql.join('').includes('nextval') ? 'ids' : 'numbers'}`);
            return numbering(sql, count);
          },
          // The statement_timeout of the transaction of the import, and the lock of the numbering.
          $executeRaw: (sql: TemplateStringsArray, timeout: string) => {
            events.push(sql.join('').includes('statement_timeout') ? `${where}: statement_timeout ${timeout}` : `${where}: lock of the numbering`);
            return Promise.resolve(1);
          },
          space: { findUnique: () => Promise.resolve({ lastTicketNumber: counter }) },
          company: catalog('company'),
          assignee: catalog('assignee'),
          supportType: catalog('supportType'),
          ticket: {
            findMany: () => Promise.resolve([]),
            ...many('ticket'),
            // One case at a time, as the import stored them before.
            create: ({ data }: { data: Row }) => {
              insert(tables, 'ticket', [data], where);
              return Promise.resolve({});
            },
          },
          ticketAssignee: many('ticketAssignee'),
          ticketSupportType: many('ticketSupportType'),
          ticketNote: many('ticketNote'),
          systemModule: { findMany: () => Promise.resolve(modules) },
          slaPolicy: { findMany: () => Promise.resolve([]) },
        };
      };
      const open: TransactionOpener = async (_store, work) => {
        const pending = structuredClone(kept);
        events.push('begin');
        try {
          const answer = await work(clientOf(pending, 'in') as unknown as ScopedTx);
          Object.assign(kept, pending);
          events.push('commit');
          return answer;
        } catch (error) {
          events.push('rollback');
          throw error;
        }
      };
      /** The transactions of this database, as `db.tenantTransaction` runs them unless a test says otherwise. */
      const transaction = (work: (tx: ScopedTx) => Promise<unknown>, options?: TenantTransactionOptions): Promise<unknown> =>
        runTenantTransaction(open, work, options);
      const db = { ...clientOf(kept, 'outside'), tenantTransaction: jest.fn(transaction) };
      return { db, kept, events, transaction };
    };
    const untouched = (kept: Tables): void => {
      expect(kept).toEqual({ company: companies, assignee: people, supportType: types, ticket: [], ticketAssignee: [], ticketSupportType: [], ticketNote: [] });
    };

    it('stores nothing when a case fails: neither the cases before it nor what it added to the catalogs', async () => {
      const { db, kept } = keeping({ table: 'ticket', row: 4 });

      await expect(serviceOn(db).import(sheet, adding, user)).rejects.toThrow('The database refused row 4 of ticket');

      untouched(kept);
    });

    it('stores nothing when the last write fails: the observations, after every case and its types', async () => {
      const { db, kept, events } = keeping({ table: 'ticketNote', row: 2 });

      await expect(serviceOn(db).import(sheet, adding, user)).rejects.toThrow('The database refused row 2 of ticketNote');

      untouched(kept);
      expect(events.at(-1)).toBe('rollback');
    });

    it('stores everything in one transaction: what the catalogs lacked, one catalog after the other, then the cases', async () => {
      const { db, kept, events } = keeping();

      const result = await serviceOn(db).import(sheet, adding, user);

      expect(result).toMatchObject({ toCreate: 5, rejected: 0, created: { companies: ['Beta Sur'], assignees: ['José Pérez'], supportTypes: ['Consulta'] } });
      expect(events).toEqual([
        // The reads of what the sheet is compared with, which write nothing.
        'begin',
        'commit',
        'begin',
        // Before any write: the 30 s of the role would cut a long statement of a large sheet.
        `in: statement_timeout ${IMPORT_STATEMENT_TIMEOUT}`,
        'in: company',
        'in: assignee',
        'in: supportType',
        // By id, the numbers are the ids, reserved right before the cases and in their transaction:
        // the lock of the numbering lasts until they are in (docs/multi-tenant.md 3.9).
        'in: lock of the numbering',
        'in: numbers',
        'in: ids',
        'in: ticket',
        'in: ticketAssignee',
        'in: ticketSupportType',
        'in: ticketNote',
        'commit',
      ]);
      expect(db.tenantTransaction).toHaveBeenCalledTimes(2);
      expect(db.tenantTransaction).toHaveBeenLastCalledWith(expect.any(Function), IMPORT_TRANSACTION);
      // In the order of the sheet, each with the ids of what it names and its rows in the other tables.
      expect(kept.ticket.map((row) => [row.id, row.number, row.spaceId, row.description, row.companyId])).toEqual([
        [100, 100, SPACE, 'Uno', 2],
        [101, 101, SPACE, 'Dos', 80],
        [102, 102, SPACE, 'Tres', 2],
        [103, 103, SPACE, 'Cuatro', 80],
        [104, 104, SPACE, 'Cinco', 2],
      ]);
      expect(kept.ticketAssignee).toEqual([
        { spaceId: SPACE, ticketId: 100, assigneeId: 3 },
        { spaceId: SPACE, ticketId: 101, assigneeId: 81 },
        { spaceId: SPACE, ticketId: 103, assigneeId: 3 },
        { spaceId: SPACE, ticketId: 104, assigneeId: 81 },
      ]);
      expect(kept.ticketSupportType).toEqual([
        { spaceId: SPACE, ticketId: 100, supportTypeId: 11 },
        { spaceId: SPACE, ticketId: 101, supportTypeId: 82 },
        { spaceId: SPACE, ticketId: 104, supportTypeId: 82 },
      ]);
      expect(kept.ticketNote.map((note) => [note.ticketId, note.text])).toEqual([
        [100, 'Se llamó al cliente'],
        [102, 'Espera respuesta'],
      ]);
      expect(kept.company.at(-1)).toEqual({ id: 80, name: 'Beta Sur', sortKey: 'beta sur', spaceId: SPACE });
    });

    // The transaction of the import may last minutes, and a block reserved in it would hold the row
    // of the space all that time: every case registered meanwhile would wait (docs/multi-tenant.md 3.9).
    it('with a counter, reserves the block of numbers in a transaction of its own, ended before the one of the import begins', async () => {
      const { db, kept, events } = keeping(undefined, 41);

      await serviceOn(db).import(sheet, adding, user);

      expect(events).toEqual([
        // The reads.
        'begin',
        'commit',
        'begin',
        'in: lock of the numbering',
        'in: numbers',
        'commit',
        'begin',
        `in: statement_timeout ${IMPORT_STATEMENT_TIMEOUT}`,
        'in: company',
        'in: assignee',
        'in: supportType',
        // The ids the rows of the other tables point at, from the sequence.
        'in: ids',
        'in: ticket',
        'in: ticketAssignee',
        'in: ticketSupportType',
        'in: ticketNote',
        'commit',
      ]);
      expect(kept.ticket.map((row) => [row.id, row.number, row.description])).toEqual([
        [100, 42, 'Uno'],
        [101, 43, 'Dos'],
        [102, 44, 'Tres'],
        [103, 45, 'Cuatro'],
        [104, 46, 'Cinco'],
      ]);
    });

    it('with a counter, stores nothing when a case fails, and leaves the numbers of its block unused', async () => {
      const { db, kept, events } = keeping({ table: 'ticket', row: 4 }, 41);

      await expect(serviceOn(db).import(sheet, adding, user)).rejects.toThrow('The database refused row 4 of ticket');

      untouched(kept);
      // After the reads.
      expect(events.slice(2, 6)).toEqual(['begin', 'in: lock of the numbering', 'in: numbers', 'commit']);
      expect(events.at(-1)).toBe('rollback');
    });

    // Prisma gives an interactive transaction 5 s unless told otherwise: a sheet of thousands of rows
    // can take longer on a slow server.
    it('gives its transaction a time limit for a large sheet', () => {
      expect(IMPORT_TRANSACTION.timeout).toBeGreaterThanOrEqual(60_000);
      expect(IMPORT_TRANSACTION.maxWait).toBeGreaterThan(2_000);
    });

    /** The import of `sheet` with its transaction, the one that writes, failing with `error`: the reads before it go well. Logs kept, not printed. */
    const failingWith = async (error: Error) => {
      const { db, kept, transaction } = keeping();
      db.tenantTransaction.mockImplementation((work, options) => (options === IMPORT_TRANSACTION ? Promise.reject(error) : transaction(work, options)));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const failure: unknown = await serviceOn(db).import(sheet, adding, user).catch((thrown: unknown) => thrown);
        return { failure, kept, warnings: warn.mock.calls.map((call) => call[0] as unknown) };
      } finally {
        warn.mockRestore();
      }
    };

    /** A P2028 as Prisma 6.19 words it, with what the engine said. */
    const p2028 = (said: string) =>
      new Prisma.PrismaClientKnownRequestError(`\nInvalid \`prisma.ticket.createMany()\` invocation:\n\n\nTransaction API error: ${said}`, {
        code: 'P2028',
        clientVersion: Prisma.prismaVersion.client,
        meta: { error: said },
      });

    it.each([
      [
        'expired',
        p2028(
          'Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 120000 ms, however 120013 ms passed since the start of the transaction. Consider increasing the interactive transaction timeout or doing less work in the transaction.',
        ),
      ],
      // PostgreSQL cut its statement at the same 120 s (IMPORT_STATEMENT_TIMEOUT).
      [
        'its statement cut',
        new Prisma.PrismaClientKnownRequestError('Raw query failed. Code: `57014`. Message: `ERROR: canceling statement due to statement timeout`', {
          code: 'P2010',
          clientVersion: Prisma.prismaVersion.client,
          meta: { code: '57014', message: 'ERROR: canceling statement due to statement timeout' },
        }),
      ],
    ])('says in Spanish that nothing was stored when its transaction runs out of time (%s), and logs it', async (_case, error) => {
      const { failure, kept, warnings } = await failingWith(error);

      expect(failure).toBeInstanceOf(ServiceUnavailableException);
      expect((failure as Error).message).toMatch(/^La importación tardó más de lo permitido y no se guardó nada/);
      expect(warnings).toEqual([`Una importación de 5 casos se pasó de su tiempo (${IMPORT_TRANSACTION.timeout} ms) y se deshizo; se respondió 503.`]);
      untouched(kept);
    });

    // The pool ran out: PrismaExceptionFilter answers it and logs it, as any request without a
    // connection in time. Not the fault of the file.
    it('leaves a transaction that got no connection in time to PrismaExceptionFilter', async () => {
      const noConnection = p2028('Unable to start a transaction in the given time.');
      const { failure, kept, warnings } = await failingWith(noConnection);

      expect(failure).toBe(noConnection);
      expect(warnings).toEqual([]);
      untouched(kept);
    });
  });
});
