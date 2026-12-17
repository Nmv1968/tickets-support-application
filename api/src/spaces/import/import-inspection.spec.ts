import type { TableName } from '../package/package-format';
import { FileSource } from '../package/byte-source';
import { CheckedZip } from '../package/zip-file';
import { PACKAGE_LIMITS } from '../package/package-format';
import { TEST_FILES, TEST_ROWS, packageEntries, testFolder, zipOf } from '../package/testing';
import type { TestPackage } from '../package/testing';
import { inspect, modulesByLevel } from './import-inspection';
import { PackageSource } from './package-source';

const [STORED] = Object.keys(TEST_FILES);

describe('the inspection of a package', () => {
  let folder: Awaited<ReturnType<typeof testFolder>>;
  beforeAll(async () => (folder = await testFolder()));
  afterAll(() => folder.remove());

  const inspected = async (what?: TestPackage, options?: Parameters<typeof inspect>[1]) => {
    const file = await FileSource.open(await folder.file(await zipOf(packageEntries(what))));
    try {
      return await inspect(await PackageSource.open(await CheckedZip.open(file, PACKAGE_LIMITS), false), options);
    } finally {
      await file.close();
    }
  };

  it('counts the rows, gives their ids in order, and weighs the files', async () => {
    const steps: string[] = [];
    const found = await inspected(undefined, { onProgress: ({ step, done, total }) => steps.push(`${step} ${done} ${total}`) });
    expect(found.counts).toMatchObject({ User: 2, Ticket: 1, TicketNote: 1, Attachment: 1, SupportType: 0, SystemModule: 2 });
    expect([...found.ids.SystemModule!]).toEqual([30, 31]);
    expect(found.ids.Membership).toBeUndefined();
    expect(found.files).toEqual({ found: 1, bytes: 8, missing: 0, damaged: 0 });
    expect(found.lastNumber).toBe(12);
    expect(found.memberships.get(10)?.roleId).toBe(4);
    expect(steps).toEqual(['rows 13 null', 'files 1 1']);
  });

  it('tells the attachments whose file is not there', async () => {
    const without = { files: {} };
    expect((await inspected(without)).files).toEqual({ found: 0, bytes: 0, missing: 1, damaged: 0 });
  });

  it('tells the ones whose file does not weigh what it did when it was stored', async () => {
    expect((await inspected({ files: { [STORED]: 'el te' } })).files).toEqual({ found: 1, bytes: 5, missing: 0, damaged: 1 });
  });

  const [ticket] = TEST_ROWS.Ticket;
  const second = { ...ticket, id: 101, number: 13 };
  const [company] = TEST_ROWS.Company;
  const [module] = TEST_ROWS.SystemModule;
  const type = { id: 1, name: 'Falla', nameKey: 'falla', color: '#e5484d', active: true, createdAt: ticket.createdAt };
  const setting = { key: 'reminders', value: '{}', updatedAt: ticket.createdAt };
  const assignee = { id: 3, name: 'Ana', nameKey: 'ana', userId: null, active: true, createdAt: ticket.createdAt };
  it.each<[string, TestPackage, string]>([
    ['a row that names one that is not there', { rows: { TicketNote: [{ ...TEST_ROWS.TicketNote[0], ticketId: 999 }] } }, 'TicketNote nombra una de Ticket'],
    ['a case of a company that is not there', { rows: { Ticket: [{ ...ticket, companyId: 8 }] } }, 'Ticket nombra una de Company'],
    ['two rows with the same id', { rows: { Company: [company, { ...company, name: 'Otra', sortKey: 'otra' }] } }, 'dos filas de Company con el mismo id'],
    ['two cases with the same number', { rows: { Ticket: [ticket, { ...second, number: 12 }] } }, 'dos filas de Ticket con lo mismo en number «12»'],
    ['a case without a number', { rows: { Ticket: [{ ...ticket, number: 0 }] } }, 'un caso sin número'],
    ['somebody in the space twice', { rows: { Membership: [TEST_ROWS.Membership[0], TEST_ROWS.Membership[0]] } }, 'dos filas de Membership con lo mismo en userId «10»'],
    // What the unique keys of the database refuse.
    ['two companies with the same name', { rows: { Company: [company, { ...company, id: 8, name: 'EMPRESA FICTICIA' }] } }, 'dos filas de Company con lo mismo en sortKey «empresa ficticia»'],
    ['two users with the same username', { rows: { User: [...TEST_ROWS.User, { ...TEST_ROWS.User[0], id: 30 }] } }, 'dos filas de User con lo mismo en username «ana»'],
    ['two main modules with the same name', { rows: { SystemModule: [module, { ...module, id: 40 }] } }, 'dos filas de SystemModule con lo mismo en parentId «null» y nameKey «ventas»'],
    ['two settings with the same key', { rows: { Setting: [setting, setting] } }, 'dos filas de Setting con lo mismo en key «reminders»'],
    ['the same type twice in a case', { rows: { SupportType: [type], TicketSupportType: [{ ticketId: 100, supportTypeId: 1 }, { ticketId: 100, supportTypeId: 1 }] } }, 'TicketSupportType con lo mismo en ticketId «100» y supportTypeId «1»'],
    // Each one parsed took some forty times what it weighs, and two of 16 MB ended the API.
    ['a row with more values than a row has', { rows: { Company: [{ ...company, x: Array.from({ length: 300 }, () => ({ 34: 0 })) }] } }, 'la fila 1 de data/Company.jsonl tiene más valores de los que puede tener'],
    ['a row of more bytes than one of its table', { rows: { Company: [{ ...company, x: 'x'.repeat(100_000) }] } }, 'tiene una fila de más de 70 KB'],
    ['a color that does not fit', { rows: { SupportType: [{ ...type, color: 'rojo oscuro' }] } }, 'data/SupportType.jsonl tiene un texto demasiado largo («rojo oscuro») en «color»'],
    ['a module inside of one that is not there', { rows: { SystemModule: [TEST_ROWS.SystemModule[0], { ...TEST_ROWS.SystemModule[1], parentId: 99 }] } }, 'módulos'],
    ['two modules one inside of the other', { rows: { SystemModule: [{ ...TEST_ROWS.SystemModule[0], parentId: 30 }, TEST_ROWS.SystemModule[1]] } }, 'módulos'],
    ['an attachment with a path for a name', { rows: { Attachment: [{ ...TEST_ROWS.Attachment[0], storedName: `../2/${STORED}` }] } }, 'adjunto que no puede ser'],
    ['an attachment that is the environment of the process', { rows: { Attachment: [{ ...TEST_ROWS.Attachment[0], storedName: '../../../proc/self/environ' }] } }, 'adjunto que no puede ser'],
    ['two attachments with the same file', { rows: { Attachment: [TEST_ROWS.Attachment[0], { ...TEST_ROWS.Attachment[0], id: 4 }] } }, 'dos filas de Attachment con lo mismo en storedName'],
    ['a responsible linked to a user that is not there', { rows: { Assignee: [{ ...assignee, userId: 99 }] } }, 'una fila de Assignee nombra una de User que no está'],
    ['two responsibles linked to the same user', { rows: { Assignee: [{ ...assignee, userId: 10 }, { ...assignee, id: 4, name: 'Beto', nameKey: 'beto', userId: 10 }] } }, 'dos filas de Assignee con lo mismo en userId «10»'],
  ])('refuses %s', async (_, what, text) => {
    await expect(inspected(what)).rejects.toMatchObject({ name: 'PackageError', message: expect.stringContaining(text) as string });
  });

  // Without a user, as every one of a package made before the link: no two of them are alike.
  it('takes any number of responsibles linked to nobody, and each user linked to one', async () => {
    const assignees = [assignee, { ...assignee, id: 4, name: 'Beto', nameKey: 'beto' }, { ...assignee, id: 5, name: 'Carla', nameKey: 'carla', userId: 10 }];
    expect((await inspected({ rows: { Assignee: assignees } })).counts.Assignee).toBe(3);
  });

  it('takes the same name where the database does: in two modules of different ones, and in two spaces', async () => {
    const modules = [module, { ...module, id: 40, name: 'Compras', nameKey: 'compras' }, { ...module, id: 41, parentId: 31 }, { ...module, id: 42, parentId: 40 }];
    expect((await inspected({ rows: { SystemModule: modules, Ticket: [], TicketNote: [], Attachment: [], TicketHistory: [] } })).counts.SystemModule).toBe(4);
  });

  // Each user is a row of the preview, and each level of modules a transaction: the limit of any table would be too many.
  it('refuses more users, or more entries of a catalog, than it can show', async () => {
    const users = Array.from({ length: 5001 }, (_, index) => ({ ...TEST_ROWS.User[0], id: index + 10, username: `persona${index}` }));
    await expect(inspected({ rows: { User: users } })).rejects.toThrow('El archivo tiene más de 5000 usuarios, los que se pueden importar.');
    const modules = Array.from({ length: 5001 }, (_, index) => ({ ...module, id: index + 1, nameKey: `m${index}` }));
    await expect(inspected({ rows: { SystemModule: modules } })).rejects.toThrow('más de 5000 módulos');
    // The key of each one is kept until the last one was read.
    const preferences = Array.from({ length: 100_001 }, (_, index) => ({ userId: 10, key: `p${index}`, value: '1', updatedAt: ticket.createdAt }));
    await expect(inspected({ rows: { UserPreference: preferences } })).rejects.toThrow('más de 100000 preferencias');
  });

  it('refuses rows and files that are not the ones the manifest says', async () => {
    const other = (table: TableName, change: object): TestPackage => ({ manifest: (manifest) => ({ ...manifest, tables: { ...manifest.tables, [table]: { ...manifest.tables[table], ...change } } }) });
    await expect(inspected(other('Ticket', { sha256: 'a'.repeat(64) }))).rejects.toThrow('el contenido de data/Ticket.jsonl no es el que dice');
    await expect(inspected(other('Ticket', { rows: 2 }))).rejects.toThrow('no tiene las 2 filas');
    await expect(inspected(other('Ticket', { rows: 0 }))).rejects.toThrow('no tiene las 0 filas');
    await expect(inspected(other('Ticket', { bytes: 5 }))).rejects.toThrow('data/Ticket.jsonl falta o no pesa lo que dice');
    const changedFile: TestPackage = { list: ([file]) => [{ ...file, sha256: 'b'.repeat(64) }] };
    await expect(inspected(changedFile)).rejects.toThrow(`el contenido de attachments/${STORED} no es el que dice`);
    const changedList: TestPackage = { manifest: (manifest) => ({ ...manifest, attachments: { ...manifest.attachments, sha256: 'b'.repeat(64) } }) };
    await expect(inspected(changedList)).rejects.toThrow('el contenido de attachments.jsonl no es el que dice');
  });

  // Anybody can write a package in the clear: with its hash, whoever made it would enter with a password only they know.
  it('refuses the password of a user when the package says it has none', async () => {
    const [ana, assistant] = TEST_ROWS.User;
    const hash = `$2b$12$${'a'.repeat(53)}`;
    await expect(inspected({ rows: { User: [{ ...ana, passwordHash: hash }, assistant] } })).rejects.toThrow('tiene contraseñas, y su manifiesto dice que no');
  });

  it('stops when it is cancelled', async () => {
    const stop = new AbortController();
    stop.abort(new Error('se canceló'));
    await expect(inspected(undefined, { signal: stop.signal })).rejects.toThrow('se canceló');
  });

  it('gives the modules from the outside in', () => {
    const modules = [1, 2, 3, 4].map((id) => ({ id, name: `${id}`, nameKey: `${id}`, parentId: ({ 1: 3, 2: null, 3: 2, 4: 2 } as Record<number, number | null>)[id], active: true }));
    expect(modulesByLevel(modules).map((level) => level.map(({ id }) => id))).toEqual([[2], [3, 4], [1]]);
  });

  it('orders as many modules as there may be in no time', () => {
    const modules = Array.from({ length: 200_000 }, (_, index) => ({ id: index + 1, name: 'm', nameKey: `m${index}`, parentId: null, active: true }));
    const start = Date.now();
    expect(modulesByLevel(modules)[0]).toHaveLength(200_000);
    // Copying the list for each one took minutes.
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});
