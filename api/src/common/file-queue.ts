import { Injectable, Module } from '@nestjs/common';
import { currentSpaceId } from '../spaces/current-space';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { stillAllowed } from './auth';
import type { Asker, AuthUser } from './auth';
import { Turns } from './turns';

/** Files a space may have in the queue at once, the one under way included. */
export const MAX_FILES = 5;

/**
 * How long a file waits for its turn, in milliseconds. nginx waits 180 s for an answer, the turn included, and
 * the file needs its part of them: the heaviest ones take some 15 s, and what goes in a process of its own is
 * stopped at 30 s.
 */
export const FILE_WAIT_MS = 120_000;

/**
 * The files that are whole in memory, one at a time: the exports of the list, the two reports and the
 * import of a sheet. Each may take most of the memory of the API (`XLSX_EXPORT_LIMIT`,
 * `MAX_XLSX_UNCOMPRESSED_BYTES`, `drawPdf`), which is the one of every space: three exports of 19,000 cases at
 * the same time ended it. The others wait for theirs (`Turns`): a space has `MAX_FILES` places, and the spaces
 * take turns, so that one that asks without end makes another wait for one file of it and not for all. With many
 * spaces at it, a file that waited `FILE_WAIT_MS` is refused, with a message that says it: nginx would answer
 * in its place, and the API would make it for nobody. One whose browser has left is not made.
 *
 * The wait may be of minutes, and so may the upload of a sheet before it. Whoever asked is looked at again
 * when their turn comes (`stillAllowed`): a file with every case is not for who was taken out of the space
 * meanwhile, nor is a sheet imported in a space that was suspended.
 */
@Injectable()
export class FileQueue {
  private readonly turns = new Turns({
    total: 1,
    places: MAX_FILES,
    wait: FILE_WAIT_MS,
    full: `El equipo ya tiene ${MAX_FILES} archivos en proceso. Espera a que termine alguno e intenta de nuevo.`,
    late: 'El servidor tiene muchos archivos en proceso y no le llegó el turno al tuyo. Intenta de nuevo en unos minutos.',
    // About what one takes.
    retry: 10_000,
  });

  constructor(private readonly prisma: TenantPrisma) {}

  /**
   * Does `work` when its turn comes, in the context it was asked in, with who `asker` is by then. A 429 when
   * the space has no place left or the turn does not come in time, and the errors of `stillAllowed`.
   */
  async run<T>(asker: Asker, work: (user: AuthUser) => Promise<T>): Promise<T> {
    return this.turns.run(currentSpaceId(), async () => work(await stillAllowed(this.prisma, asker)), asker.left);
  }
}

/** The one queue of the API: every module that makes or reads such a file imports this one. */
@Module({ providers: [FileQueue], exports: [FileQueue] })
export class FileQueueModule {}
