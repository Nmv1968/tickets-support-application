import { randomUUID } from 'node:crypto';
import { mkdir, rm, unlink } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { diskStorage } from 'multer';

/** Folder of the attachments: `UPLOAD_DIR`, or `uploads` in the folder the API runs from. */
export function uploadDir(): string {
  return resolve(process.env.UPLOAD_DIR ?? './uploads');
}

/**
 * Folder where the files of an upload are written while they arrive, inside the folder of the
 * attachments: on the same disk, so that moving one into place is a rename and not a copy. Nothing
 * in it is an attachment yet. The backups leave it out (backup/backup.sh).
 */
export function incomingDir(): string {
  return join(uploadDir(), '.incoming');
}

/**
 * Folder of the packages that the console exports (`SpaceExports`), each in a folder of its own until somebody
 * downloads it. Next to the attachments for the same reasons as `incomingDir()`: that disk is the one with room
 * for a copy of them, and the API may write there. Like any folder of it whose name is not a number, it is of no
 * space (`spaceFolders`), and the backups leave it out.
 */
export function exportsDir(): string {
  return join(uploadDir(), '.exports');
}

/**
 * Folder of the imports of the console (docs/multi-tenant.md 6.2), as `exportsDir()`: in `work`, what each one
 * writes while it reads its source (`SpaceImports`), and in `uploads` the files that arrive by parts.
 */
export function importsDir(): string {
  return join(uploadDir(), '.imports');
}

/** The name of the file as the computer that sent it had it. Multer decodes multipart file names as latin1; browsers send UTF-8. */
export function originalName(file: Pick<Express.Multer.File, 'originalname'>): string {
  return Buffer.from(file.originalname, 'latin1').toString('utf8').slice(0, 200);
}

/** The longest extension a stored file keeps, its dot included. With one longer, the name would not fit in a folder: they take 255 bytes. */
const EXTENSION_MAX = 50;

/** A name of its own for the stored file, with the extension of the original only if it is plain, and short enough to be one. */
export function storedName(filename: string): string {
  const extension = extname(filename).toLowerCase().replace(/[^.a-z0-9]/g, '');
  return `${randomUUID()}${extension.length > EXTENSION_MAX ? '' : extension}`;
}

/**
 * Multer writes each file of an upload, the attachments of a case or the sheet of an import, to disk as it
 * arrives, under its stored name in `incomingDir()`, instead of holding the whole request in memory (up to
 * 10 files of 15 MB, or a sheet of 20 MB for each person who sends one). If the upload fails on the way (a
 * file over the limit, a request cut short), multer removes what it wrote.
 */
export const incomingStorage = diskStorage({
  destination: (_req, _file, done) => {
    const dir = incomingDir();
    mkdir(dir, { recursive: true }).then(
      () => done(null, dir),
      (error: Error) => done(error, dir),
    );
  },
  filename: (_req, file, done) => done(null, storedName(originalName(file))),
});

/** Removes files that may or may not exist: a file already moved, or never written, is no failure. */
export async function removeFiles(paths: string[]): Promise<void> {
  await Promise.all(paths.map((path) => unlink(path).catch(() => undefined)));
}

/**
 * Empties `incomingDir()` when the API starts: whatever is there was left by an upload that the API
 * stopped in the middle of (a restart, a crash), and no upload of this process has begun yet. One
 * API per attachments folder, as everywhere else.
 */
export async function clearIncoming(): Promise<void> {
  await rm(incomingDir(), { recursive: true, force: true });
}
