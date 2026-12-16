import type { Dirent, Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { allSpaces } from '../spaces/space-context';
import type { ScopedClient } from '../spaces/tenant-prisma';
import { removeFiles, uploadDir } from './attachment-files';

// Where the file of each attachment lives (docs/multi-tenant.md 3.8): UPLOAD_DIR/<spaceId>/<storedName>,
// one folder per space. The uploads in progress stay at the root (.incoming, attachment-files.ts):
// multer writes them before anyone knows their space. v1 kept every file at the root; the mover
// (`storedNameSpaces` and `relocateFlatFiles`) brings them into the folder of their space as the API
// starts, and until then the reads look for them there too (`locateStoredFile`).

/**
 * A name `storedName()` gives (attachment-files.ts): a UUID, and the extension of the original if it
 * is plain, any length of lowercase letters and digits, possibly a lone dot. Also `dup-<id>-<name>`,
 * the name the migration 20261114130000 gave a row that shared its file with an older one (the README
 * tells to copy the file under it). Nothing else: no folder, no `..`, no absolute path.
 */
const STORED_NAME = /^(?:dup-\d+-)?[0-9a-f-]{36}(?:\.[a-z0-9]*)?$/;

/** Whether `name` is the name of a stored file, one this module reads, moves or removes. */
export function isStoredName(name: string): boolean {
  return STORED_NAME.test(name);
}

/**
 * A stored name that is not one (`isStoredName`) or that would lead outside its folder. Only a hand
 * edit of the database can make one: nothing is read, moved or removed with it.
 */
export class StoredNameError extends Error {
  constructor(name: string) {
    super(`${JSON.stringify(name)} no es el nombre de un archivo de adjunto: no se lee ni se borra nada con él.`);
    this.name = 'StoredNameError';
  }
}

/** Whether `spaceId` can be the id of a space, and so the name of its folder. */
function isSpaceId(spaceId: number): boolean {
  return Number.isSafeInteger(spaceId) && spaceId >= 1;
}

/** The folder of the attachments of the space `spaceId`: `UPLOAD_DIR/<spaceId>`. */
export function spaceUploadDir(spaceId: number): string {
  if (!isSpaceId(spaceId)) throw new Error(`${JSON.stringify(spaceId)} no es el id de un espacio.`);
  return join(uploadDir(), String(spaceId));
}

/** The ids of the spaces that have files: the names of the folders of `UPLOAD_DIR` with something inside, in order. */
export async function spaceFolders(): Promise<number[]> {
  const ids = (await entriesOf(uploadDir())).filter((entry) => entry.isDirectory() && /^[1-9]\d*$/.test(entry.name)).map((entry) => Number(entry.name));
  const used = await Promise.all(ids.map(async (id) => (await readdir(spaceUploadDir(id))).length > 0));
  return ids.filter((_, index) => used[index]).sort((a, b) => a - b);
}

/** What is right inside `folder`, nothing when it does not exist yet. */
async function entriesOf(folder: string): Promise<Dirent[]> {
  try {
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The file `name` right inside `folder`, never anywhere else. */
function inside(folder: string, name: string): string {
  if (!isStoredName(name)) throw new StoredNameError(name);
  const path = resolve(folder, name);
  // The pattern already keeps the name to one plain file name. Checked on the path too, as the plan
  // asks: whatever the pattern becomes, a name never reaches beyond its folder.
  if (dirname(path) !== resolve(folder)) throw new StoredNameError(name);
  return path;
}

/** Where the file of the attachment `name` of the space `spaceId` goes. Throws `StoredNameError` for a name that is not one. */
export function storedFilePath(spaceId: number, name: string): string {
  return inside(spaceUploadDir(spaceId), name);
}

/** Where v1 kept the file `name`: at the root of the folder of the attachments. Throws `StoredNameError` as `storedFilePath`. */
export function flatFilePath(name: string): string {
  return inside(uploadDir(), name);
}

/** The file at `path`, or null when there is none. */
async function fileAt(path: string): Promise<Stats | null> {
  try {
    const found = await stat(path);
    return found.isFile() ? found : null;
  } catch {
    return null;
  }
}

/**
 * Where the file of an attachment is: in the folder of its space or, if it is not there, at the root,
 * where v1 left it and the mover has not taken it from (it found no default space, or a different
 * file under the same name in the folder of the space). The folder of its space when it is in neither.
 */
export async function locateStoredFile(spaceId: number, name: string): Promise<string> {
  const own = storedFilePath(spaceId, name);
  if (await fileAt(own)) return own;
  const flat = flatFilePath(name);
  return (await fileAt(flat)) ? flat : own;
}

/**
 * Removes the files of the attachments `files`, wherever they are: in the folder of their space and at
 * the root. One that is not there is no failure. A name that is not a stored name is skipped: nothing
 * outside the folders of the attachments is ever removed. Never throws for a name: it runs once the
 * rows are gone, and their removal stands.
 */
export async function removeStoredFiles(files: { spaceId: number; storedName: string }[]): Promise<void> {
  const paths = files
    .filter((file) => isStoredName(file.storedName))
    .flatMap((file) => [flatFilePath(file.storedName), ...(isSpaceId(file.spaceId) ? [storedFilePath(file.spaceId, file.storedName)] : [])]);
  await removeFiles(paths);
}

/** Removes the folder of the attachments of the space `spaceId` with everything in it. One that is not there is no failure. For a space that is gone. */
export async function removeSpaceFolder(spaceId: number): Promise<void> {
  // Again a few times for a file somebody has open, which Windows does not let go.
  await rm(spaceUploadDir(spaceId), { recursive: true, force: true, maxRetries: 3 });
}

// ---------------------------------------------------------------------------------------------
// The mover: the files of v1, at the root, into the folder of their space.
// ---------------------------------------------------------------------------------------------

/** The files of attachments at the root of the folder of the attachments, as v1 kept them, by name. None when the folder does not exist yet. */
export async function flatStoredNames(): Promise<string[]> {
  return (await entriesOf(uploadDir()))
    .filter((entry) => entry.isFile() && isStoredName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/** How many stored names one read of `storedNameSpaces` asks for: a statement of a reasonable size, whatever v1 left. */
const NAMES_PER_READ = 1_000;

/**
 * The space of the attachment of each of the stored names `names`, by name; a name no attachment has
 * is left out. Read as the API starts, outside any request, in every space at once (`allSpaces`): the
 * mover reads, it writes no row (docs/multi-tenant.md 3.5). A stored name is unique in the whole
 * installation, so each one has one space at most.
 */
export async function storedNameSpaces(db: Pick<ScopedClient, 'attachment'>, names: string[]): Promise<Map<string, number>> {
  const spaces = new Map<string, number>();
  await allSpaces(async () => {
    for (let start = 0; start < names.length; start += NAMES_PER_READ) {
      const rows = await db.attachment.findMany({
        where: { storedName: { in: names.slice(start, start + NAMES_PER_READ) } },
        select: { storedName: true, spaceId: true },
      });
      for (const row of rows) spaces.set(row.storedName, row.spaceId);
    }
  });
  return spaces;
}

/** What `relocateFlatFiles` did with each file it was given. */
export interface Relocation {
  /** Moved into the folder of the space. */
  moved: string[];
  /** Already in the folder of the space, the same file: the copy at the root was removed. */
  duplicates: string[];
  /** Left at the root: the folder of the space has something else under the same name, a different file or a folder. */
  conflicts: string[];
  /** Left at the root: moving it failed, with why. */
  failed: { name: string; error: string }[];
}

/**
 * What is at `path`, without following a link: null only when there is nothing. Any other failure to
 * look is thrown, so that a file is never taken for absent and written over.
 */
async function entryAt(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Bytes compared at a time by `sameBytes`. */
const CHUNK_BYTES = 64 * 1024;

/** Whether the files at `a` and `b`, of the same size, hold the same bytes. */
async function sameBytes(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([open(a, 'r'), open(b, 'r')]);
  try {
    const left = Buffer.alloc(CHUNK_BYTES);
    const right = Buffer.alloc(CHUNK_BYTES);
    for (;;) {
      const [{ bytesRead }, other] = await Promise.all([first.read(left, 0, CHUNK_BYTES, null), second.read(right, 0, CHUNK_BYTES, null)]);
      if (bytesRead !== other.bytesRead || !left.subarray(0, bytesRead).equals(right.subarray(0, bytesRead))) return false;
      if (bytesRead === 0) return true;
    }
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}

/** Whether the files at `a` and `b` are the same file (two links of it) or two files with the same bytes. */
async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })]);
  if (left.dev === right.dev && left.ino === right.ino) return true;
  return left.size === right.size && (await sameBytes(a, b));
}

/**
 * Moves the files `names` (`flatStoredNames`) from the root of the folder of the attachments into the
 * folder of the space `spaceId`, as the API starts (docs/multi-tenant.md 3.8 and 6.1). Safe to run on
 * every start, and to cut at any point (a crash, a restart): it never loses a file.
 *   - A file not yet in the folder of the space is renamed into it: on one disk, all at once, so it is
 *     at one place or the other, never at none.
 *   - A file already there, the same (a run cut between the two steps of an older version, a
 *     restore of a backup with both copies), is removed from the root.
 *   - A different file (or a folder) already there under the same name: the file is left where it is,
 *     and reported. Someone has to see which of the two is the attachment; the reads take the one of
 *     the folder of the space.
 *   - A file that cannot be moved is left and reported: the reads find it at the root.
 * Runs before the API takes requests, so no upload or removal of an attachment crosses it.
 */
export async function relocateFlatFiles(spaceId: number, names: string[]): Promise<Relocation> {
  const done: Relocation = { moved: [], duplicates: [], conflicts: [], failed: [] };
  if (!names.length) return done;
  try {
    await mkdir(spaceUploadDir(spaceId), { recursive: true });
  } catch (error) {
    // No folder for the space (a file in its place, no permission): every file stays at the root.
    const why = error instanceof Error ? error.message : String(error);
    done.failed.push(...names.map((name) => ({ name, error: why })));
    return done;
  }
  for (const name of names) {
    try {
      const flat = flatFilePath(name);
      const target = storedFilePath(spaceId, name);
      const there = await entryAt(target);
      if (!there) {
        await rename(flat, target);
        done.moved.push(name);
      } else if (there.isFile() && (await sameFile(flat, target))) {
        await unlink(flat);
        done.duplicates.push(name);
      } else {
        done.conflicts.push(name);
      }
    } catch (error) {
      done.failed.push({ name, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return done;
}
