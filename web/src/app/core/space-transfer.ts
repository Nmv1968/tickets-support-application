import type { Permission } from './api';

// Taking a whole space out in a file, and making one from a file (docs/multi-tenant.md 6.2). The shapes of
// api/src/spaces/export/space-exports.ts and of api/src/spaces/import, where each one is explained: what
// changes there changes here.

/** How far something that goes on in the server got. `total` is null when nobody knows it yet. */
export interface Progress<Step extends string> {
  step: Step;
  done: number;
  total: number | null;
}

/** A package of a space, which the server prepares by itself. */
export interface ExportJob {
  id: string;
  state: 'preparing' | 'ready' | 'failed';
  space: { id: number; slug: string; name: string };
  encrypted: boolean;
  /** With the passwords of its users. */
  passwords: boolean;
  startedAt: string;
  endedAt: string | null;
  /** When the server deletes the package, once it is ready. */
  expiresAt: string | null;
  progress: Progress<'rows' | 'files'> | null;
  file: { name: string; bytes: number; cases: number; attachments: number; missingFiles: number } | null;
  error: string | null;
}

export interface NewExport {
  spaceId: number;
  /** Encrypts the package. */
  passphrase?: string;
  /** Only for an encrypted one. */
  passwords?: boolean;
}

/** Something in the import folder of the server. */
export interface ServerFile {
  name: string;
  /** `folder`: the one where an installation of the v1 keeps its backups. */
  kind: 'file' | 'folder';
  bytes: number | null;
  modifiedAt: string;
}

/** A file that is uploaded in parts, as far as the server has it. */
export interface ImportUpload {
  id: string;
  name: string;
  size: number;
  /** The bytes of every part but the last one. */
  partSize: number;
  /** The numbers of the parts it has, from 1. */
  received: number[];
  /** When it goes if no other part arrives. */
  expiresAt: string;
}

/** What is done with a user of the file: an account to use, one of this installation, or one that only gives its name to what they wrote. */
export type UserAction = 'create' | 'link' | 'createInactive';

/** A user of the file. */
export interface PreviewUser {
  sourceId: number;
  username: string;
  name: string;
  /** Whether they could use the space or not; `removed` from it; or only the `author` of something in it. */
  state: 'active' | 'inactive' | 'removed' | 'author';
  role: string | null;
  /** The user of the MCP server of the space. */
  assistant: boolean;
  /** The account of this installation with the same username, the same person or not. */
  taken: { id: number; username: string; name: string; active: boolean; superadmin: boolean; assistant: boolean } | null;
  /** `action` is null when somebody has to choose it. `username` is one that is free. */
  suggestion: { action: 'create' | 'createInactive' | null; username: string };
}

/** What a file has, before anything of it is written. */
export interface ImportPreview {
  /** A package of a space, or the backup of an installation of the v1. */
  kind: 'package' | 'v1';
  app: string;
  madeAt: string | null;
  space: { slug: string; name: string } | null;
  /** Free here. Empty for a backup of the v1, which says neither. */
  suggestedSlug: string;
  suggestedName: string;
  counts: Record<'cases' | 'notes' | 'history' | 'companies' | 'assignees' | 'supportTypes' | 'modules' | 'users' | 'preferences', number>;
  /** `missing`: the ones whose file did not come. `damaged`: the ones that came with another size than they were uploaded with. */
  attachments: { found: number; bytes: number; missing: number; damaged: number };
  /** The code of the first case registered after the import. */
  nextCode: string;
  users: PreviewUser[];
  /** The ones the team made. */
  roles: { name: string; permissions: Permission[] }[];
  /** The providers of AI that were set up. Their keys never come. */
  aiProviders: string[];
  passwords: boolean;
}

/** What is done with one user of the file: `username` for an account that is made, `userId` for one there is. */
export interface UserAnswer {
  sourceId: number;
  action: UserAction;
  username?: string;
  userId?: number;
}

export interface ImportAnswers {
  slug: string;
  name: string;
  /** One for each user of the preview. */
  users: UserAnswer[];
  /** Who is the assistant of the new space, of the ones that are made; null for nobody. */
  assistantSourceId: number | null;
}

/** What an import made. */
export interface ImportResult {
  space: { id: number; slug: string; name: string };
  cases: number;
  attachments: number;
  missingFiles: number;
  damagedFiles: number;
  /** `withoutPassword`: the usernames of who cannot log in until somebody gives them one. */
  users: { created: number; createdInactive: number; linked: number; withoutPassword: string[] };
  assistant: { id: number; username: string } | null;
  nextCode: string;
}

export type ImportStep = 'rows' | 'files' | 'space' | 'cases' | 'notes' | 'history' | 'finishing';

/**
 * The import of the installation: there is one at a time. The whole file is read first (`checking`), and
 * then it waits: for its passphrase (`locked`), or for the answers to its preview (`ready`).
 */
export interface ImportJob {
  id: string;
  state: 'checking' | 'locked' | 'ready' | 'importing' | 'done' | 'failed';
  source: { kind: 'upload' | 'folder'; name: string };
  startedAt: string;
  endedAt: string | null;
  progress: Progress<ImportStep> | null;
  preview: ImportPreview | null;
  result: ImportResult | null;
  error: { message: string; code: 'PASSPHRASE_REQUIRED' | 'PASSPHRASE_WRONG' | null } | null;
}

/** Whether the server is at it, and says nothing by itself when it is done. */
export const isWorking = (job: ImportJob | null | undefined): boolean => job?.state === 'checking' || job?.state === 'importing';

/** Whether there is nothing left to do but to read how it went. */
export const isOver = (job: ImportJob): boolean => job.state === 'done' || job.state === 'failed';
