import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Injectable, NotFoundException } from '@nestjs/common';

/** Something of the folder of the server that may be imported. */
export interface ServerFile {
  name: string;
  /** `folder`: the one of the backups of v1, with its dumps and its `adjuntos/`. */
  kind: 'file' | 'folder';
  /** Null for a folder. */
  bytes: number | null;
  modifiedAt: string;
}

/** What an import may be made from, by the end of its name. What it is says its content (`SourceOpener`). */
const FILES = /\.(?:zip|zip\.cifrado|dump)$/i;

/**
 * The folder of the server whose files the console offers to import (docs/multi-tenant.md 6.2): IMPORT_DIR,
 * which docker-compose.yml mounts read only. Only what is right inside of it: a name with a folder in it, or
 * that is a link, is as if it was not there.
 */
@Injectable()
export class ImportFolder {
  /** What there is to choose from, in order. Nothing when the folder is not there, or nobody said which it is. */
  async list(): Promise<ServerFile[]> {
    const folder = importDir();
    if (!folder) return [];
    const names = await readdir(folder).catch(() => []);
    const found = await Promise.all(names.map((name) => this.find(folder, name)));
    return found.filter((file) => file !== null).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  /** The path of `name`, one of `list`. 404 for any other. */
  async resolve(name: string): Promise<string> {
    const folder = importDir();
    if (!folder || !(await this.find(folder, name))) throw new NotFoundException('Ese archivo no está en la carpeta de importación del servidor.');
    return join(folder, name);
  }

  private async find(folder: string, name: string): Promise<ServerFile | null> {
    if (!isPlain(name)) return null;
    const found = await lstat(join(folder, name)).catch(() => null);
    const kind = found?.isDirectory() ? 'folder' : found?.isFile() && FILES.test(name) ? 'file' : null;
    return found && kind ? { name, kind, bytes: kind === 'file' ? found.size : null, modifiedAt: found.mtime.toISOString() } : null;
  }
}

/** Null when IMPORT_DIR is not set: then there is no such folder. */
const importDir = (): string | null => process.env.IMPORT_DIR?.trim() || null;

/** A name right inside a folder: no separator of any system, no control character, and nothing hidden, `.` and `..` included. */
function isPlain(name: string): boolean {
  // eslint-disable-next-line no-control-regex -- that is what it looks for
  return name.length > 0 && !name.startsWith('.') && !/[/\\:\u0000-\u001f]/.test(name);
}
