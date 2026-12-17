import { mkdir, statfs } from 'node:fs/promises';
import { ConflictException } from '@nestjs/common';

/** What is left free at least, for the database and for the attachments that go on arriving. */
const LEFT_FREE = 200 * 1024 * 1024;

/** 409 when `bytes` do not fit in the disk of `folder`, which is made when it is not there. `what` says what does not fit. */
export async function refuseFullDisk(folder: string, bytes: number, what: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  const { bavail, bsize } = await statfs(folder);
  if (bytes + LEFT_FREE > bavail * bsize) throw new ConflictException(`No hay sitio en el disco del servidor para ${what}. Libera espacio e inténtalo de nuevo.`);
}
