import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { Api, Space } from './api';
import { E2E_DIR } from './env';
import type { Fixture } from './upgrade';
import type { ZipEntry } from './zip';

/**
 * The import that makes a space from a file, and the export that takes one out (docs/multi-tenant.md, phase 6).
 * There is one of each at a time in the installation: only tests/space-import.spec.ts begins any. What the
 * guards of accessibility and layout look at (`walkTransfers`) is answered here, and not by the API.
 */

/** The backup of an installation of the v1 (scripts/fixture-v1.mjs): what a test imports, and what has to come of it. */
export const V1_DIR = join(E2E_DIR, 'fixtures', 'v1');
export const V1_FIXTURE = JSON.parse(readFileSync(join(V1_DIR, 'fixture.json'), 'utf8')) as Fixture;
/** The package of the space of that same installation, once updated (scripts/fixture-package.mjs). */
export const PACKAGE_FILE = join(E2E_DIR, 'fixtures', 'v2', 'espacio-1.zip');

/** That backup as the entries of a .zip, with the dump named after its day as backup.sh does. */
export function v1Entries(): ZipEntry[] {
  return [
    { name: 'soporte-2026-12-08.dump', content: readFileSync(join(V1_DIR, V1_FIXTURE.dump.file)) },
    ...readdirSync(join(V1_DIR, 'adjuntos')).map((name) => ({ name: `adjuntos/${name}`, content: readFileSync(join(V1_DIR, 'adjuntos', name)) })),
  ];
}

interface PreviewUser {
  sourceId: number;
  username: string;
  name: string;
  state: 'active' | 'inactive' | 'removed' | 'author';
  role: string | null;
  assistant: boolean;
  taken: { id: number; username: string; name: string; active: boolean; superadmin: boolean; assistant: boolean } | null;
  suggestion: { action: 'create' | 'createInactive' | null; username: string };
}

/** The import of the installation, as the console reads it (web/src/app/core/space-transfer.ts says what each part is). */
export interface ImportJob {
  id: string;
  state: 'checking' | 'locked' | 'ready' | 'importing' | 'done' | 'failed';
  source: { kind: 'upload' | 'folder'; name: string };
  startedAt: string;
  endedAt: string | null;
  progress: { step: string; done: number; total: number | null } | null;
  preview: {
    kind: 'package' | 'v1';
    app: string;
    madeAt: string | null;
    space: { slug: string; name: string } | null;
    suggestedSlug: string;
    suggestedName: string;
    counts: Record<'cases' | 'notes' | 'history' | 'companies' | 'assignees' | 'supportTypes' | 'modules' | 'users' | 'preferences', number>;
    attachments: { found: number; bytes: number; missing: number; damaged: number };
    nextCode: string;
    users: PreviewUser[];
    roles: { name: string; permissions: string[] }[];
    aiProviders: string[];
    passwords: boolean;
  } | null;
  result: {
    space: Space;
    cases: number;
    attachments: number;
    missingFiles: number;
    damagedFiles: number;
    users: { created: number; createdInactive: number; linked: number; withoutPassword: string[] };
    assistant: { id: number; username: string } | null;
    nextCode: string;
  } | null;
  error: { message: string; code: string | null } | null;
}

/** The import there is, or null. `api`, as a superadmin. */
export async function currentImport(api: Api): Promise<ImportJob | null> {
  // With none, the answer has no body.
  const text = (await api.download('/api/admin/imports')).toString('utf8');
  return text ? (JSON.parse(text) as ImportJob) : null;
}

/** Waits until the server has nothing to do with the import, and answers it as it was left. */
export async function settledImport(api: Api): Promise<ImportJob> {
  const working = ['checking', 'importing'];
  await expect.poll(async () => (await currentImport(api))?.state ?? 'ninguna', { timeout: 60_000 }).not.toMatch(new RegExp(working.join('|')));
  return (await currentImport(api))!;
}

/** Leaves the installation without an import and without exports, whatever a test that failed left there. */
export async function clearTransfers(api: Api): Promise<void> {
  const job = await currentImport(api);
  if (job) await api.send('DELETE', `/api/admin/imports/${job.id}`);
  for (const { id } of await api.get<{ id: string }[]>('/api/admin/exports')) await api.send('DELETE', `/api/admin/exports/${id}`);
}

/** The screen to make a space from a file, which the form of Espacios leads to. */
export async function openImportPage(page: Page): Promise<void> {
  await page.goto('/consola/espacios/importar');
  await expect(page.getByRole('heading', { level: 1, name: 'Importar instalación' })).toBeVisible();
}

/** The title of what there is now in that screen. */
export const stage = (page: Page, title: string): Locator => page.locator('[data-stage]').getByText(title);

/** The row of a user of the file, by their username in it. */
export const importedUser = (page: Page, username: string): Locator => page.locator(`li[data-source="${username}"]`);

// ---------------------------------------------------------------------------------------------
// What the guards look at.
// ---------------------------------------------------------------------------------------------

const AT = '2026-12-16T15:00:00.000Z';
const MB = 1024 * 1024;
/** A name with no space to wrap at, as long as files have them. */
const LONG_FILE = 'respaldo-de-la-instalacion-del-equipo-de-soporte-de-la-region-norte-y-la-costa-2026-12-16.zip.cifrado';

const user = (sourceId: number, username: string, name: string, more: Partial<PreviewUser> = {}): PreviewUser => ({
  sourceId,
  username,
  name,
  state: 'active',
  role: 'Agente',
  assistant: false,
  taken: null,
  suggestion: { action: 'create', username },
  ...more,
});

/** Whose username somebody has here: nothing is proposed for them. */
const taken = (sourceId: number, username: string, name: string, who: Partial<NonNullable<PreviewUser['taken']>> = {}): PreviewUser =>
  user(sourceId, username, name, {
    role: 'Administrador',
    taken: { id: sourceId, username, name, active: true, superadmin: false, assistant: false, ...who },
    suggestion: { action: null, username: `${username}-2` },
  });

const LONG_NAME = 'María de los Ángeles Villavicencio-Quiñónez de la Torre'.padEnd(80, 'm');

/** A file with all there can be to say of one. */
const PREVIEW: NonNullable<ImportJob['preview']> = {
  kind: 'package',
  app: '2.0.0',
  madeAt: AT,
  space: { slug: 'soporte-norte', name: 'Soporte de la región norte y la costa' },
  suggestedSlug: 'soporte-norte-de-prueba',
  suggestedName: 'Soporte de la región norte y la costa de prueba',
  counts: { cases: 1280, notes: 3040, history: 9120, companies: 48, assignees: 6, supportTypes: 5, modules: 23, users: 6, preferences: 4 },
  attachments: { found: 310, bytes: 420 * MB, missing: 2, damaged: 3 },
  nextCode: 'SOP-01301',
  users: [
    taken(1, 'administradora.general.del.equipo', LONG_NAME, { superadmin: true }),
    taken(2, 'asistente', 'Asistente de otro equipo', { assistant: true }),
    user(3, 'tomas.ejemplo', 'Tomás Ejemplo'),
    user(4, 'claude', 'Claude', { assistant: true }),
    user(5, 'bruno.demo', 'Bruno Demo', { state: 'inactive', suggestion: { action: 'createInactive', username: 'bruno.demo' } }),
    user(6, 'olga.antigua', 'Olga Antigua', { state: 'author', role: null, suggestion: { action: 'createInactive', username: 'olga.antigua' } }),
  ],
  roles: [{ name: 'Solo lectura de casos y dashboard', permissions: ['casos.ver', 'dashboard.ver'] }],
  aiProviders: ['anthropic', 'compatible'],
  passwords: false,
};

const RESULT: NonNullable<ImportJob['result']> = {
  space: { id: 0, slug: 'soporte-norte', name: 'Soporte de la región norte y la costa'.padEnd(80, 'm') },
  cases: 1280,
  attachments: 310,
  missingFiles: 2,
  damagedFiles: 3,
  users: { created: 3, createdInactive: 2, linked: 1, withoutPassword: ['tomas.ejemplo', 'ines.muestra', 'claude'] },
  assistant: { id: 0, username: 'claude' },
  nextCode: 'SOP-01301',
};

const jobIn = (state: ImportJob['state'], more: Partial<ImportJob> = {}): ImportJob => ({
  id: `recorrido-${state}`,
  state,
  source: { kind: 'upload', name: LONG_FILE },
  startedAt: AT,
  endedAt: null,
  progress: null,
  preview: null,
  result: null,
  error: null,
  ...more,
});

/**
 * Goes through the dialog that exports a space, from Espacios, and the screen that imports one, with everything
 * there is to say in each of their moments. `space`, the one whose dialog is opened; `look`, as `walkConsole`
 * has it. The server is asked for nothing of this, which the tests of the import do meanwhile.
 */
export async function walkTransfers(page: Page, space: Space, look: (screen: string, dialog?: '[role=dialog]') => Promise<void>): Promise<void> {
  let job: ImportJob | null = null;
  let exports: object[] = [];
  await page.route('**/api/admin/exports', (route) => route.fulfill({ json: exports }));
  await page.route('**/api/admin/imports', (route) => route.fulfill(job ? { json: job } : { body: '' }));
  await page.route('**/api/admin/imports/files', (route) =>
    route.fulfill({
      json: [
        { name: 'respaldos', kind: 'folder', bytes: null, modifiedAt: AT },
        { name: LONG_FILE, kind: 'file', bytes: 420 * MB, modifiedAt: AT },
      ],
    }),
  );
  await page.route('**/api/admin/imports/uploads/*', (route) =>
    route.fulfill({ json: { id: 'recorrido', name: LONG_FILE, size: 420 * MB, partSize: 8 * MB, received: [1, 2, 3], expiresAt: AT } }),
  );

  const dialog = page.getByRole('dialog', { name: `Exportar «${space.name}»` });
  const openExport = async (): Promise<void> => {
    await page.locator(`li[data-space="${space.slug}"]`).getByRole('button', { name: /^Exportar / }).click();
    await expect(dialog).toBeVisible();
  };
  const close = async (): Promise<void> => {
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  };
  await openExport();
  await dialog.getByLabel('Repite la frase de paso').fill('otra cosa');
  await dialog.getByRole('button', { name: 'Preparar el archivo' }).click();
  await expect(page.locator('#export-passphrase-error')).toBeVisible();
  await expect(page.locator('#export-repeat-error')).toBeVisible();
  await look('la exportación de un espacio con una frase de paso que no vale', '[role=dialog]');
  await close();
  const exported = { id: 'recorrido', space, encrypted: true, passwords: true, startedAt: AT, endedAt: null, expiresAt: null, progress: null, file: null, error: null };
  exports = [{ ...exported, state: 'preparing', progress: { step: 'files', done: 120, total: 312 } }];
  await openExport();
  await expect(dialog.getByRole('progressbar')).toBeVisible();
  await look('un espacio que se está exportando', '[role=dialog]');
  await close();
  exports = [{ ...exported, state: 'ready', endedAt: AT, expiresAt: AT, file: { name: LONG_FILE, bytes: 420 * MB, cases: 1280, attachments: 310, missingFiles: 2 } }];
  await openExport();
  await expect(dialog.getByRole('link', { name: 'Descargar' })).toBeVisible();
  await look('un espacio exportado', '[role=dialog]');
  await close();

  await page.getByRole('link', { name: 'Importar instalación' }).click();
  await expect(page.getByRole('list', { name: 'Archivos del servidor' })).toContainText(LONG_FILE);
  await look('la importación, antes de elegir un archivo');

  const show = async (next: ImportJob, title: string): Promise<void> => {
    job = next;
    await openImportPage(page);
    await expect(stage(page, title)).toBeVisible();
  };
  await page.evaluate((file) => {
    const { id } = JSON.parse(localStorage.getItem('st.user')!) as { id: number };
    localStorage.setItem(`st.import-upload.${id}`, JSON.stringify({ id: 'recorrido', name: file, size: 420 * 1024 * 1024, lastModified: 0 }));
  }, LONG_FILE);
  await openImportPage(page);
  await expect(stage(page, 'Quedó una subida a medias')).toBeVisible();
  await look('una subida que quedó a medias');
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage).filter((name) => name.startsWith('st.import-upload.'))) localStorage.removeItem(key);
  });

  await show(jobIn('locked', { error: { message: 'La frase de paso no es la de este paquete, o el paquete está dañado.', code: 'PASSPHRASE_WRONG' } }), 'El paquete está cifrado');
  await expect(page.locator('#import-passphrase-error')).toBeVisible();
  await look('un paquete cifrado con otra frase de paso');

  await show(jobIn('ready', { preview: PREVIEW }), 'Lo que trae el archivo');
  await page.locator('#space-name').fill('');
  await page.getByRole('button', { name: 'Importar espacio' }).click();
  await expect(page.locator('#space-name-error')).toBeVisible();
  await expect(page.locator('#user-1-error')).toBeVisible();
  await look('lo que trae un archivo, con campos que faltan');

  await show(jobIn('importing', { preview: PREVIEW, progress: { step: 'notes', done: 1200, total: 3040 } }), 'Importando…');
  await expect(page.getByRole('progressbar', { name: 'Observaciones' })).toBeVisible();
  await look('una importación en marcha');

  await show(jobIn('done', { preview: PREVIEW, result: RESULT, endedAt: AT }), 'ya está aquí');
  await expect(page.getByRole('heading', { name: 'Lo que falta' })).toBeVisible();
  await look('una importación terminada');

  await show(jobIn('failed', { endedAt: AT, error: { message: 'El archivo .zip tiene un enlace u otra cosa que no es un archivo. No se importa.', code: null } }), 'No se importó');
  await look('una importación que no se hizo');

  for (const path of ['exports', 'imports', 'imports/files', 'imports/uploads/*']) await page.unroute(`**/api/admin/${path}`);
}
