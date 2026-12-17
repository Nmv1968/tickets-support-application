import type { ExportJob, ImportJob, ImportPreview, ImportUpload, PreviewUser } from '../core/space-transfer';
import { SPACES } from './users';

/*
 * For specs of the console: the exports and the import of the installation, as the API answers them
 * (see core/space-transfer.ts).
 */

const AT = '2026-12-16T15:00:00.000Z';

/** The export of a space, being prepared. */
export function exportJob(slug: string, overrides: Partial<ExportJob> = {}): ExportJob {
  const { id, name } = SPACES[slug];
  return { id: `export-${slug}`, state: 'preparing', space: { id, slug, name }, encrypted: true, passwords: false, startedAt: AT, endedAt: null, expiresAt: null, progress: null, file: null, error: null, ...overrides };
}

/** The same, ready to be downloaded. */
export function readyExport(slug: string, overrides: Partial<ExportJob> = {}): ExportJob {
  return exportJob(slug, {
    state: 'ready',
    endedAt: AT,
    expiresAt: '2026-12-16T16:00:00.000Z',
    file: { name: `soporte-${slug}-2026-12-16.zip.cifrado`, bytes: 3 * 1024 * 1024, cases: 42, attachments: 7, missingFiles: 0 },
    ...overrides,
  });
}

/** The upload of a file of 25 bytes, in parts of 10. */
export function importUpload(overrides: Partial<ImportUpload> = {}): ImportUpload {
  return { id: 'upload-1', name: 'paquete.zip', size: 25, partSize: 10, received: [], expiresAt: '2026-12-17T15:00:00.000Z', ...overrides };
}

/** A user of a file, whose username nobody has here: Marta, an agent. */
export function previewUser(sourceId: number, overrides: Partial<PreviewUser> = {}): PreviewUser {
  const username = overrides.username ?? 'marta';
  return { sourceId, username, name: 'Marta Quiroga', state: 'active', role: 'Agente', assistant: false, taken: null, suggestion: { action: 'create', username }, ...overrides };
}

/** One whose username somebody has here. */
export function takenUser(sourceId: number, taken: Partial<NonNullable<PreviewUser['taken']>> = {}, overrides: Partial<PreviewUser> = {}): PreviewUser {
  return previewUser(sourceId, {
    username: 'luis',
    name: 'Luis Mora',
    taken: { id: 7, username: 'luis', name: 'Luis Mora', active: true, superadmin: false, assistant: false, ...taken },
    suggestion: { action: null, username: 'luis-2' },
    ...overrides,
  });
}

/** The package of "Equipo Centro", with one user. */
export function importPreview(overrides: Partial<ImportPreview> = {}): ImportPreview {
  return {
    kind: 'package',
    app: '2.0.0',
    madeAt: AT,
    space: { slug: 'centro', name: 'Equipo Centro' },
    suggestedSlug: 'centro',
    suggestedName: 'Equipo Centro',
    counts: { cases: 120, notes: 300, history: 900, companies: 1, assignees: 4, supportTypes: 3, modules: 5, users: 1, preferences: 0 },
    attachments: { found: 8, bytes: 5 * 1024 * 1024, missing: 0, damaged: 0 },
    nextCode: 'SOP-00121',
    users: [previewUser(1)],
    roles: [],
    aiProviders: [],
    passwords: false,
    ...overrides,
  };
}

/** An import of the file centro.zip, being read. */
export function importJob(overrides: Partial<ImportJob> = {}): ImportJob {
  return { id: 'import-1', state: 'checking', source: { kind: 'upload', name: 'centro.zip' }, startedAt: AT, endedAt: null, progress: null, preview: null, result: null, error: null, ...overrides };
}
