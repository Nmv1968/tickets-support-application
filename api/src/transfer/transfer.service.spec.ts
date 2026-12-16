import ExcelJS from 'exceljs';
import { ADMIN_USER, TEST_SPACE, fakeAudit, fakeTenantPrisma } from '../common/testing';
import { XLSX_EXPORT_LIMIT } from '../common/xlsx';
import type { SettingsService } from '../settings/settings.service';
import { CASE_PAGE } from '../tickets/every-case';
import { parseTicketFilters } from '../tickets/ticket-filters';
import { PDF_EXPORT_LIMIT } from './pdf-export';
import { exportRow, serviceOn } from './testing';
import { TransferService } from './transfer.service';

describe('export', () => {
  afterEach(() => jest.restoreAllMocks());
  // The exports ask for the cases of the space of the request: serviceOn calls them in TEST_SPACE.

  // Outside a request, or in one without a space, there are no cases to choose from: nothing is read.
  it.each(['xlsx', 'pdf'] as const)('%s: reads nothing without the context of a space', async (format) => {
    const db = fakeTenantPrisma({ ticket: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([exportRow()]) } });
    const settings = { reminderRules: () => Promise.resolve({ staleBefore: null, promiseSoonDays: 0 }) };
    const service = new TransferService(db.client, settings as unknown as SettingsService, fakeAudit().service);

    await expect(service[format]({})).rejects.toThrow('currentSpaceId() necesita el contexto de un espacio');

    expect(db.ticket.count).not.toHaveBeenCalled();
    expect(db.ticket.findMany).not.toHaveBeenCalled();
  });

  // The count has just checked the selection against the limit. A limit on the read too would cut
  // the file, without notice, when a case is registered between the count and the read.
  it.each(['xlsx', 'pdf'] as const)('%s: loads the whole selection when it is at the limit, page after page, without a cut', async (format) => {
    const limit = { xlsx: XLSX_EXPORT_LIMIT, pdf: PDF_EXPORT_LIMIT }[format];
    const audit = fakeAudit();
    const findMany = jest.fn().mockResolvedValueOnce(Array.from({ length: CASE_PAGE }, () => exportRow())).mockResolvedValueOnce([exportRow()]);
    const db = { ticket: { count: jest.fn().mockResolvedValue(limit), findMany } };

    await expect(serviceOn(db, TEST_SPACE, audit)[format]({})).resolves.toBeInstanceOf(Buffer);

    expect(findMany.mock.calls.map(([query]: [{ skip: number; take: number }]) => [query.skip, query.take])).toEqual([
      [0, CASE_PAGE],
      [CASE_PAGE, CASE_PAGE],
    ]);
    expect(audit.events).toMatchObject([{ action: 'export.cases', details: { format, count: CASE_PAGE + 1 } }]);
  });

  describe('in the audit', () => {
    it.each(['xlsx', 'pdf'] as const)('%s: leaves one row with the filters and how many cases the file has', async (format) => {
      const audit = fakeAudit();
      const db = { ticket: { count: jest.fn().mockResolvedValue(2), findMany: jest.fn().mockResolvedValue([exportRow(), exportRow({ id: 8 })]) } };
      // The page of the list is no part of the file, which has every page.
      const filters = parseTicketFilters({ status: ['PENDING'], from: '2026-11-01', archived: 'all', page: '3', pageSize: '50' });

      await serviceOn(db, TEST_SPACE, audit)[format](filters);

      expect(audit.events).toEqual([
        {
          action: 'export.cases',
          details: { format, filters: { status: ['PENDING'], from: '2026-11-01', archived: 'all' }, count: 2 },
          spaceId: TEST_SPACE,
          detached: true,
        },
      ]);
    });

    it.each(['xlsx', 'pdf'] as const)('%s: leaves none for a file that was refused or could not be made', async (format) => {
      const audit = fakeAudit();
      const limit = { xlsx: XLSX_EXPORT_LIMIT, pdf: PDF_EXPORT_LIMIT }[format];
      const refused = { ticket: { count: jest.fn().mockResolvedValue(limit + 1), findMany: jest.fn() } };
      const failing = { ticket: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockRejectedValue(new Error('sin conexión')) } };

      await expect(serviceOn(refused, TEST_SPACE, audit)[format]({})).rejects.toThrow('admite hasta');
      await expect(serviceOn(failing, TEST_SPACE, audit)[format]({})).rejects.toThrow('sin conexión');

      expect(audit.events).toEqual([]);
    });
  });

  // People export, look at the file, and import it again, there or in another installation.
  describe('an exported spreadsheet, imported back', () => {
    const user = ADMIN_USER;
    const cases = [
      exportRow({
        id: 1,
        time: '14:35',
        assignees: [{ assignee: { name: 'Luis' } }, { assignee: { name: 'Ana' } }],
        priority: 'CRITICAL',
        module: { name: 'Facturas', parent: { name: 'Ventas' } },
        supportTypes: [{ supportType: { name: 'Falla del sistema' } }, { supportType: { name: 'Capacitación' } }],
        notes: [{ text: 'Se llamó al cliente', createdAt: new Date(2026, 10, 2, 10, 0) }],
      }),
      // Archived: its row says so in a column the import does not read.
      exportRow({ id: 2, description: 'Pide un reporte', status: 'RESOLVED', assignees: [], priority: null, module: null, archivedAt: new Date(2026, 10, 5, 9, 0) }),
    ];
    /** A system with the catalogs the cases above use, and the cases given: the export reads the name of their company, the import its id. */
    const database = (storedCases: Record<string, unknown>[]) => ({
      ticket: {
        count: jest.fn().mockResolvedValue(storedCases.length),
        findMany: jest.fn().mockResolvedValue(storedCases.map((row) => ({ ...row, companyId: 2 }))),
        createMany: jest.fn(),
      },
      company: { findMany: jest.fn().mockResolvedValue([{ id: 2, name: 'ACME' }]), createManyAndReturn: jest.fn() },
      assignee: {
        findMany: jest.fn().mockResolvedValue([
          { id: 3, name: 'Ana' },
          { id: 4, name: 'Luis' },
        ]),
        createManyAndReturn: jest.fn(),
      },
      supportType: {
        findMany: jest.fn().mockResolvedValue([
          { id: 11, name: 'Capacitación' },
          { id: 12, name: 'Falla del sistema' },
        ]),
        createManyAndReturn: jest.fn(),
      },
      systemModule: { findMany: jest.fn().mockResolvedValue([{ id: 22, name: 'Facturas', parent: { name: 'Ventas' } }]) },
      slaPolicy: { findMany: jest.fn().mockResolvedValue([]) },
    });
    const exported = async (): Promise<{ buffer: Buffer; originalname: string }> => ({
      buffer: await serviceOn(database(cases)).xlsx({ archived: 'all' }),
      originalname: 'casos-soporte-2026-11-12.xlsx',
    });

    it('creates nothing where those cases already are: no case, and nothing in the catalogs', async () => {
      const db = database(cases);

      const result = await serviceOn(db).import(await exported(), { dryRun: false, dateOrder: 'dmy', createMissing: true }, user);

      expect(result).toMatchObject({ totalRows: 2, duplicates: 2, toCreate: 0, rejected: 0 });
      expect(result.created).toEqual({ companies: [], assignees: [], supportTypes: [] });
      expect(db.ticket.createMany).not.toHaveBeenCalled();
      for (const catalog of [db.company, db.assignee, db.supportType]) expect(catalog.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('is read whole where they are not: every column the import knows, and every value found in the catalogs', async () => {
      const file = await exported();
      const result = await serviceOn(database([])).import(file, { dryRun: true, dateOrder: 'dmy', createMissing: false }, user);

      // The file has the column that says which cases are archived, and the import takes it for none of its own.
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
      expect(workbook.worksheets[0].getRow(1).values).toContain('Archivado');
      expect(Object.values(result.columns).join(', ')).not.toContain('Archivado');
      expect(result.columns).toEqual({
        date: 'Fecha del caso',
        time: 'Hora del caso',
        company: 'Empresa',
        description: 'Descripción',
        status: 'Estado',
        priority: 'Prioridad',
        module: 'Módulo',
        assignees: 'Responsables',
        supportTypes: 'Tipos de soporte',
        note: 'Observación',
      });
      expect(result).toMatchObject({ toCreate: 2, rejected: 0, rejectedSample: [] });
      expect(result.unknown).toEqual({ companies: [], assignees: [], supportTypes: [], modules: [], priorities: [], statuses: [] });
      expect(result.sample).toEqual([
        {
          date: '2026-11-02',
          time: '14:35',
          company: 'ACME',
          description: 'No abre la factura',
          status: 'PENDING',
          priority: 'CRITICAL',
          module: 'Ventas > Facturas',
          assignees: ['Ana', 'Luis'],
          supportTypes: ['Capacitación', 'Falla del sistema'],
          note: 'Se llamó al cliente',
        },
        {
          date: '2026-11-02',
          time: null,
          company: 'ACME',
          description: 'Pide un reporte',
          status: 'RESOLVED',
          priority: null,
          module: null,
          assignees: [],
          supportTypes: [],
          note: null,
        },
      ]);
    });
  });
});
