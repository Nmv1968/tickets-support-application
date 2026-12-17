import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipFile } from 'yazl';
import { FILE_LIST, MANIFEST, PACKAGE_FORMAT, PACKAGE_MIGRATION, PACKAGE_VERSION, TABLE_NAMES, attachmentEntry, dataEntry } from './package-format';
import type { FileFacts, Manifest, RowOf, TableFacts, TableName } from './package-format';

// What the specs of the packages share: ZIPs and packages made by hand, the bad ones too. Only tests load this
// file: the build leaves it out (tsconfig.build.json).

export interface TestEntry {
  name: string;
  content: string | Buffer;
  /** Of Unix, with the type of the file. */
  mode?: number;
  zip64?: boolean;
}

/** A ZIP with `entries`, in their order. */
export async function zipOf(entries: readonly TestEntry[]): Promise<Buffer> {
  const zip = new ZipFile();
  for (const { name, content, mode, zip64 } of entries) zip.addBuffer(Buffer.from(content as string), name, { ...(mode && { mode }), forceZip64Format: zip64 });
  zip.end({ comment: '', forceZip64Format: entries.some(({ zip64 }) => zip64) });
  const parts: Buffer[] = [];
  for await (const part of zip.outputStream as AsyncIterable<Buffer>) parts.push(part);
  return Buffer.concat(parts);
}

/** `file` with every `from` changed for `to`, as long as it: a ZIP with a name that no program would write. */
export function changed(file: Buffer, from: string, to: string): Buffer {
  if (Buffer.byteLength(from) !== Buffer.byteLength(to)) throw new Error('The two have to be as long as each other.');
  const copy = Buffer.from(file);
  let count = 0;
  for (let at = copy.indexOf(from); at !== -1; at = copy.indexOf(from, at + 1)) {
    copy.write(to, at);
    count += 1;
  }
  if (!count) throw new Error(`There is no ${from}.`);
  return copy;
}

export const sha256 = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');

const AT = '2026-03-01T10:00:00.000Z';

/** The rows of a small space: an administrator, an agent who is the assistant, a company and a case with a note, an attachment and a change. */
export const TEST_ROWS = {
  User: [
    { id: 10, username: 'ana', name: 'Ana Prueba', passwordHash: null, active: true, isAssistant: false, mustChangePassword: false, createdAt: AT },
    { id: 20, username: 'asistente', name: 'Asistente', passwordHash: null, active: true, isAssistant: true, mustChangePassword: false, createdAt: AT },
  ],
  SpaceRole: [
    { id: 4, name: 'Administrador', nameKey: 'administrador', systemKey: 'ADMIN', permissions: [] },
    { id: 5, name: 'Agente', nameKey: 'agente', systemKey: 'AGENT', permissions: [] },
  ],
  Membership: [
    { userId: 10, roleId: 4, active: true, removedAt: null, createdAt: AT },
    { userId: 20, roleId: 5, active: true, removedAt: null, createdAt: AT },
  ],
  Company: [{ id: 7, name: 'Empresa Ficticia', sortKey: 'empresa ficticia', active: true, createdAt: AT }],
  SystemModule: [
    { id: 31, name: 'Ventas', nameKey: 'ventas', parentId: null, active: true },
    { id: 30, name: 'Facturas', nameKey: 'facturas', parentId: 31, active: true },
  ],
  Ticket: [
    {
      id: 100,
      number: 12,
      date: '2026-03-01',
      time: null,
      companyId: 7,
      description: 'No imprime',
      searchText: 'empresa ficticia no imprime',
      status: 'PENDING',
      priority: 'HIGH',
      estimatedMinutes: null,
      spentMinutes: 0,
      timerStartedAt: null,
      moduleId: 30,
      dueAt: null,
      promisedDate: null,
      resolvedAt: null,
      aiGenerated: false,
      customerReply: null,
      createdById: 10,
      createdAt: AT,
      lastActivityAt: AT,
      updatedAt: AT,
      archivedAt: null,
    },
  ],
  TicketNote: [{ id: 1, ticketId: 100, text: 'Se revisó', searchText: 'se reviso', authorId: 20, createdAt: AT }],
  Attachment: [{ id: 3, ticketId: 100, filename: 'nota.txt', storedName: '11111111-2222-3333-4444-555555555555.txt', mime: 'text/plain', size: 8, createdAt: AT }],
  TicketHistory: [{ id: 2, ticketId: 100, userId: 10, field: 'Creado', oldValue: null, newValue: null, createdAt: AT }],
} satisfies { [T in TableName]?: RowOf<T>[] };

export const TEST_FILES: Readonly<Record<string, string>> = { '11111111-2222-3333-4444-555555555555.txt': 'el texto' };

export interface TestPackage {
  rows?: Partial<Record<TableName, readonly object[]>>;
  files?: Readonly<Record<string, string | Buffer>>;
  /** Changes the lines of the list of files, which the manifest then says as they are. */
  list?: (files: FileFacts[]) => readonly unknown[];
  /** Changes the manifest, which says what is right until then. */
  manifest?: (manifest: Manifest) => object;
  /** What else goes in the ZIP. */
  more?: readonly TestEntry[];
  /** Entries that are left out. */
  without?: readonly string[];
}

/** The entries of a package of the space of `TEST_ROWS`, with what is given instead. */
export function packageEntries({ rows = {}, files = TEST_FILES, list = (same) => same, manifest = (same) => same, more = [], without = [] }: TestPackage = {}): TestEntry[] {
  const all: Partial<Record<TableName, readonly object[]>> = { ...TEST_ROWS, ...rows };
  const tables = {} as Record<TableName, TableFacts>;
  const jsonLines = (values: readonly unknown[]) => values.map((value) => `${JSON.stringify(value)}\n`).join('');
  const factsOf = (values: readonly unknown[], content: string): TableFacts => ({ rows: values.length, bytes: Buffer.byteLength(content), sha256: sha256(content) });
  const data = TABLE_NAMES.map((table): TestEntry => {
    const content = jsonLines(all[table] ?? []);
    tables[table] = factsOf(all[table] ?? [], content);
    return { name: dataEntry(table), content };
  });
  const listed = list(Object.entries(files).map(([name, content]) => ({ name, bytes: Buffer.byteLength(content), sha256: sha256(content) })));
  const said: Manifest = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    app: '2.0.0',
    migration: PACKAGE_MIGRATION,
    createdAt: AT,
    space: { slug: 'soporte', name: 'Soporte Ficticio', lastTicketNumber: 15 },
    includes: { passwords: false },
    tables,
    attachments: factsOf(listed, jsonLines(listed)),
  };
  const entries = [
    ...data,
    ...Object.entries(files).map(([name, content]) => ({ name: attachmentEntry(name), content })),
    ...more,
    { name: FILE_LIST, content: jsonLines(listed) },
    { name: MANIFEST, content: JSON.stringify(manifest(said)) },
  ];
  return entries.filter(({ name }) => !without.includes(name));
}

/** A folder of the test, and what takes it away. */
export async function testFolder(): Promise<{ path: string; file: (content: string | Buffer, name?: string) => Promise<string>; remove: () => Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), 'soporte-paquete-'));
  return {
    path,
    file: async (content, name = randomUUID()) => {
      await writeFile(join(path, name), content);
      return join(path, name);
    },
    remove: () => rm(path, { recursive: true, force: true }),
  };
}
