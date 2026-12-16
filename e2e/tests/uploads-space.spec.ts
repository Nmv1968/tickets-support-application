import { randomBytes } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { APIRequestContext } from '@playwright/test';
import { FIRST_SPACE } from '../support/accounts';
import type { FileUpload } from '../support/api';
import { expect, test } from '../support/fixtures';
import { multipart } from '../support/multipart';
import type { Part } from '../support/multipart';
import { adminHeaders, adminToken } from '../support/session';
import { queryJson, slowRequest, spaceFiles, sqlInt, sqlText } from '../support/stack';
import type { Answer, Pace } from '../support/stack';

// The four routes that take files (@Uploads, docs/multi-tenant.md 3.1) write in the space of the
// request, although multer runs between the guard that fills the context of the request and the
// handler (spike S5). There is more than one space here, and the admin names the first one: a write
// that kept the context has its spaceId; one that lost it fails closed with a 500: TenantPrisma and
// currentSpaceId() refuse to run without a context, and the default of spaceId leaves a NULL that NOT
// NULL refuses (P2011). What each team sees of the others' files is in spaces-isolation.spec.ts.
// Each route is sent twice: at once through nginx, as the web sends it, and in pieces straight to the
// API from inside its container, the timing in which S5 saw the callbacks of multer lose the context.

/** The space of the session of the admin (adminHeaders). */
const SPACE = FIRST_SPACE.id;

const PACES: { name: string; pace: Pace | null }[] = [
  { name: 'de una vez, por nginx', pace: null },
  { name: 'en trozos de hasta 16 KB, uno cada 5 ms, directo al API', pace: { bytes: 16 * 1024, everyMs: 5 } },
];

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** A picture of 1 x 1 pixel. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** The picture with `extra` bytes after its end, which readers of images skip: a file that goes in several pieces. */
const pngWith = (extra: Buffer): Buffer => Buffer.concat([PNG, extra]);

/** What POST /ai/analyze answers without a provider of AI (api/src/ai/ai.service.ts, activeProvider). */
const NO_AI = 'La IA no está configurada. Un administrador debe guardar una API key y activar un proveedor en Configuración > IA.';

/** A form to the API as the admin: at once through nginx, or in pieces from inside the api container. */
async function send(request: APIRequestContext, pace: Pace | null, method: 'POST' | 'PUT', path: string, parts: Part[]): Promise<Answer> {
  const { contentType, body } = multipart(parts);
  if (pace) return slowRequest({ method, path: `/api${path}`, token: adminToken(), space: FIRST_SPACE.slug, contentType, body }, pace);
  const answer = await request.fetch(`/api${path}`, { method, headers: { ...adminHeaders(), 'Content-Type': contentType }, data: body });
  return { status: answer.status(), text: await answer.text() };
}

/** `spaceId` of the rows of `table` whose `column` contains `text`. */
const spacesWhere = (table: string, column: string, text: string): string =>
  `(SELECT coalesce(json_agg("spaceId" ORDER BY "spaceId"), '[]') FROM "${table}" WHERE position(${sqlText(text)} in ${column}) > 0)`;

/** `spaceId` of the rows of `table` that hang from the cases whose description contains `text`. */
const spacesOfCases = (table: string, text: string): string =>
  `(SELECT coalesce(json_agg(l."spaceId" ORDER BY l."spaceId"), '[]') FROM "${table}" l JOIN "Ticket" t ON t.id = l."ticketId" WHERE position(${sqlText(text)} in t.description) > 0)`;

test('la instalación tiene más de un espacio, y todo lo que sube el admin cae en el primero', async () => {
  const spaces = await queryJson<number[]>('SELECT json_agg(id ORDER BY id) FROM "Space"');
  expect(spaces.length).toBeGreaterThan(1);
  expect(spaces[0]).toBe(SPACE);
});

test('los adjuntos de un caso quedan en su espacio: sus filas y sus archivos', async ({ request, api, uid }) => {
  const company = await api.createCompany(`Carpintería Demo ${uid}`);
  const ticket = await api.createTicket({ companyId: company.id, description: `Adjuntos por espacio ${uid}` });

  for (const [index, { name, pace }] of PACES.entries()) {
    await test.step(name, async () => {
      // Two files of 128 KB: in pieces, the second one starts several pieces after the first.
      const files: FileUpload[] = [1, 2].map((n) => ({ name: `registro-${index}-${n}.bin`, mimeType: 'application/octet-stream', buffer: randomBytes(128 * 1024) }));
      const answer = await send(
        request,
        pace,
        'POST',
        `/tickets/${ticket.id}/attachments`,
        files.map((file) => ({ name: 'files', file })),
      );
      expect(answer.status, answer.text).toBe(201);
      // One createMany writes both rows, with the same createdAt: the case lists them in either order.
      const listed = (JSON.parse(answer.text) as { attachments: { id: number; filename: string; size: number }[] }).attachments;
      const sent = files.map((file) => listed.find((attachment) => attachment.filename === file.name));
      expect(sent.map((attachment) => attachment?.size)).toEqual(files.map((file) => file.buffer.length));

      const rows = await queryJson<{ filename: string; spaceId: number; storedName: string; size: number }[]>(
        `SELECT coalesce(json_agg(json_build_object('filename', filename, 'spaceId', "spaceId", 'storedName', "storedName", 'size', size) ORDER BY filename), '[]') ` +
          `FROM "Attachment" WHERE "ticketId" = ${sqlInt(ticket.id)} AND filename IN (${files.map((file) => sqlText(file.name)).join(', ')})`,
      );
      expect(rows.map(({ filename, spaceId, size }) => ({ filename, spaceId, size }))).toEqual(
        files.map((file) => ({ filename: file.name, spaceId: SPACE, size: file.buffer.length })),
      );
      // From the folder of the uploads in progress (.incoming) to the folder of the space, whole.
      expect(await spaceFiles(SPACE, rows.map((row) => row.storedName))).toEqual(Object.fromEntries(rows.map((row) => [row.storedName, row.size])));
      const download = await request.get(`/api/attachments/${sent[1]?.id}`, { headers: adminHeaders() });
      expect((await download.body()).equals(files[1].buffer)).toBe(true);
    });
  }
});

test('una hoja importada deja sus casos, y lo que agrega a los catálogos, en el espacio de quien la importa', async ({ request, uid }) => {
  for (const [index, { name, pace }] of PACES.entries()) {
    await test.step(name, async () => {
      const tag = `${uid}-${index}`;
      const company = `Ferretería Demo ${tag}`;
      const assignee = `Técnico Demo ${tag}`;
      const supportType = `Revisión Demo ${tag}`;
      const book = new ExcelJS.Workbook();
      const sheet = book.addWorksheet('Casos');
      sheet.addRow(['Fecha', 'Empresa', 'Descripción', 'Estado', 'Responsable', 'Tipo de soporte', 'Observación']);
      sheet.addRow([new Date(Date.UTC(2026, 9, 5)), company, `Importado uno ${tag}`, 'Pendiente', assignee, supportType, `Nota del uno ${tag}`]);
      sheet.addRow([new Date(Date.UTC(2026, 9, 6)), company, `Importado dos ${tag}`, 'Resuelto', assignee, supportType, `Nota del dos ${tag}`]);
      const file: FileUpload = { name: 'casos.xlsx', mimeType: XLSX, buffer: Buffer.from(await book.xlsx.writeBuffer()) };

      // createMissing: the company, the responsible and the type of the sheet are new, and the import adds them.
      const answer = await send(request, pace, 'POST', '/import?createMissing=1', [{ name: 'file', file }]);
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toMatchObject({
        dryRun: false,
        toCreate: 2,
        rejected: 0,
        created: { companies: [company], assignees: [assignee], supportTypes: [supportType] },
      });

      const stored = await queryJson<Record<string, number[]>>(
        'SELECT json_build_object(' +
          [
            `'Ticket', ${spacesWhere('Ticket', 'description', tag)}`,
            `'TicketAssignee', ${spacesOfCases('TicketAssignee', tag)}`,
            `'TicketSupportType', ${spacesOfCases('TicketSupportType', tag)}`,
            `'TicketNote', ${spacesWhere('TicketNote', 'text', tag)}`,
            `'Company', ${spacesWhere('Company', 'name', tag)}`,
            `'Assignee', ${spacesWhere('Assignee', 'name', tag)}`,
            `'SupportType', ${spacesWhere('SupportType', 'name', tag)}`,
          ].join(', ') +
          ')',
      );
      expect(stored).toEqual({
        Ticket: [SPACE, SPACE],
        TicketAssignee: [SPACE, SPACE],
        TicketSupportType: [SPACE, SPACE],
        TicketNote: [SPACE, SPACE],
        Company: [SPACE],
        Assignee: [SPACE],
        SupportType: [SPACE],
      });
    });
  }
});

test('el logo queda en el espacio de quien lo sube, y sin sesión solo se sirve por su versión', async ({ request, api, uid }) => {
  try {
    for (const [index, { name, pace }] of PACES.entries()) {
      await test.step(name, async () => {
        // 64 KB, and of this test alone: its version (the start of its sha256) is no other logo's.
        const image = pngWith(Buffer.concat([Buffer.alloc(64 * 1024, index), Buffer.from(uid)]));
        // The logo is one for the whole space, and security-headers.spec.ts puts one there and removes it,
        // maybe at the same time: after a change of another test in between, this one sends it again.
        await expect(async () => {
          const answer = await send(request, pace, 'PUT', '/branding/logo', [{ name: 'file', file: { name: 'logo.png', mimeType: 'image/png', buffer: image } }]);
          expect(answer.status, answer.text).toBe(200);
          const { logoVersion } = JSON.parse(answer.text) as { logoVersion: string };
          expect(
            await queryJson(
              'SELECT json_build_object(' +
                `'settings', (SELECT coalesce(json_agg("spaceId"), '[]') FROM "Setting" WHERE key = 'logo' AND value::json->>'version' = ${sqlText(logoVersion)}), ` +
                `'spaces', (SELECT coalesce(json_agg(id), '[]') FROM "Space" WHERE "logoHash" = ${sqlText(logoVersion)}))`,
            ),
          ).toEqual({ settings: [SPACE], spaces: [SPACE] });

          // In the space, its logo. Without a session (this request of Playwright carries none), none:
          // the login screen is of every team (the one of a single team is in the suite "upgrade").
          expect(await (await request.get('/api/branding/space', { headers: adminHeaders() })).json()).toEqual({ logoVersion });
          const branding = await request.get('/api/branding');
          expect(branding.status()).toBe(200);
          expect(await branding.json()).toEqual({ logoVersion: null });
          // The picture itself goes by its version, which says of which space it is.
          const served = await request.get(`/api/branding/logo?v=${logoVersion}`);
          expect(served.status()).toBe(200);
          expect((await served.body()).equals(image)).toBe(true);
        }).toPass({ timeout: 45_000 });
      });
    }
  } finally {
    // As security-headers.spec.ts: no logo stays behind for the other tests.
    await api.attempt('DELETE', '/api/branding/logo');
  }
});

test('el análisis con IA de unas imágenes lee la configuración del espacio de quien las envía', async ({ request }) => {
  // The stacks of scripts/stack.mjs have no provider of AI, and no test saves one in the first space
  // (spaces-isolation.spec.ts does, in one of its own). The answer that says so comes after reading the
  // configuration of the space, which needs the context.
  expect(await queryJson<number>(`SELECT count(*) FROM "AiProviderConfig" WHERE active AND "spaceId" = ${sqlInt(SPACE)}`)).toBe(0);

  for (const [index, { name, pace }] of PACES.entries()) {
    await test.step(name, async () => {
      // The text first: in pieces, the images arrive after it.
      const images: FileUpload[] = [1, 2].map((n) => ({ name: `captura-${n}.png`, mimeType: 'image/png', buffer: pngWith(Buffer.alloc(64 * 1024, index * 2 + n)) }));
      const answer = await send(request, pace, 'POST', '/ai/analyze', [
        { name: 'text', value: 'El cliente dice que no imprime la factura desde ayer.' },
        ...images.map((file) => ({ name: 'images', file })),
      ]);
      expect(answer.status, answer.text).toBe(422);
      expect(JSON.parse(answer.text)).toMatchObject({ message: NO_AI });
    });
  }
});
