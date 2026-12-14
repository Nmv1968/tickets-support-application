import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import type { Attachment } from '@prisma/client';
import { mkdir, rename } from 'node:fs/promises';
import { NO_FILE_MESSAGE } from '../common/uploads';
import { currentSpaceId } from '../spaces/current-space';
import { readDefaultSpaceId } from '../spaces/default-space';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { clearIncoming, originalName, removeFiles, uploadDir } from './attachment-files';
import type { TicketDetailDto } from './ticket-mappers';
import { activityStamp } from './ticket-update';
import { TicketsService } from './tickets.service';
import {
  StoredNameError,
  flatStoredNames,
  locateStoredFile,
  relocateFlatFiles,
  removeStoredFiles,
  spaceUploadDir,
  storedFilePath,
  storedNameSpaces,
} from './upload-dir';

/** The 404 of an attachment someone else removed meanwhile: the web shows it, and Nest's own text is English. */
export const ATTACHMENT_NOT_FOUND = 'El adjunto no existe';

/** How many names a line of the log lists before it only counts the rest. */
const LOGGED_NAMES = 10;

/** `names`, the first few of them, for a line of the log. */
function listed(names: string[]): string {
  const shown = names.slice(0, LOGGED_NAMES).join(', ');
  return names.length > LOGGED_NAMES ? `${shown} y ${names.length - LOGGED_NAMES} más` : shown;
}

/**
 * The files attached to the cases: their rows, and the files themselves in the folder of the
 * attachments of their space (`spaceUploadDir`, upload-dir.ts).
 */
@Injectable()
export class AttachmentsService implements OnModuleInit {
  private readonly logger = new Logger(AttachmentsService.name);

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly tickets: TicketsService,
  ) {}

  /** Before the API takes requests: no upload has begun, and no file is read or removed while the mover works. */
  async onModuleInit(): Promise<void> {
    await clearIncoming();
    await this.relocateFlatFiles();
  }

  /**
   * The files v1 left at the root of the folder of the attachments go into the folder of the space
   * of their attachment (docs/multi-tenant.md 3.8 and 6.1): the default space since the migration
   * 20261209120000_spaces put every case of v1 in it. A file no attachment names goes there too.
   * Nothing is read when there is nothing to move: on every start after the first, nothing. Outside
   * any request: the rows are read in every space (`storedNameSpaces`), and the default space only
   * when a file has no row.
   */
  private async relocateFlatFiles(): Promise<void> {
    const names = await flatStoredNames();
    if (!names.length) return;
    const spaces = await storedNameSpaces(this.prisma, names);
    const orphans = names.filter((name) => !spaces.has(name));
    const defaultSpace = orphans.length ? await readDefaultSpaceId(this.prisma) : null;
    if (orphans.length && defaultSpace === null) {
      this.logger.warn(
        `Hay ${orphans.length} archivo(s) de la versión anterior en la raíz de la carpeta de adjuntos (${uploadDir()}) que ningún adjunto nombra, y la ` +
          'instalación no tiene espacio por defecto: se quedan ahí. Pasan a la carpeta de ese espacio en el primer arranque que tenga uno.',
      );
    }
    const bySpace = new Map<number, string[]>();
    for (const name of names) {
      const spaceId = spaces.get(name) ?? defaultSpace;
      if (spaceId !== null) bySpace.set(spaceId, [...(bySpace.get(spaceId) ?? []), name]);
    }
    for (const [spaceId, group] of [...bySpace].sort(([a], [b]) => a - b)) await this.relocateInto(spaceId, group);
  }

  /** Moves the files `names` of v1 into the folder of the space `spaceId`, and tells the log what it did. */
  private async relocateInto(spaceId: number, names: string[]): Promise<void> {
    const folder = spaceUploadDir(spaceId);
    const { moved, duplicates, conflicts, failed } = await relocateFlatFiles(spaceId, names);
    if (moved.length || duplicates.length) {
      const repeated = duplicates.length ? `, y se borraron de la raíz ${duplicates.length} copia(s) que ya estaban en esa carpeta` : '';
      this.logger.log(`Adjuntos de la versión anterior: ${moved.length} pasaron de la raíz de la carpeta de adjuntos a ${folder}${repeated}.`);
    }
    if (conflicts.length) {
      this.logger.warn(
        `${conflicts.length} archivo(s) se quedaron en la raíz de la carpeta de adjuntos porque ${folder} ya tiene otro distinto con el mismo nombre: ` +
          `${listed(conflicts)}. La aplicación usa el de ${folder}: compara los dos y deja ahí el correcto.`,
      );
    }
    if (failed.length) {
      this.logger.error(
        `No se pudieron pasar ${failed.length} archivo(s) de la raíz de la carpeta de adjuntos a ${folder}: ` +
          `${listed(failed.map(({ name, error }) => `${name} (${error})`))}. Se quedan donde están, la aplicación los sigue encontrando y el próximo arranque lo intenta de nuevo.`,
      );
    }
  }

  /**
   * The files arrive on disk, in the folder of uploads in progress (`attachmentStorage`). Only once
   * the case is known to exist are they moved into the folder of the attachments of its space, and
   * their rows are written in one transaction with the activity of the case: all of them or none. If
   * anything fails on the way, the files of this request are removed, wherever they are by then; Nest
   * removes them too when a pipe refuses the request before it gets here (an id that is no number).
   * The space is the one of the request, read here, after multer: its callbacks run outside the
   * context of the request (docs/multi-tenant.md 3.1), so the storage knows no space.
   */
  async upload(id: number, files: Express.Multer.File[] | undefined): Promise<TicketDetailDto> {
    if (!files?.length) throw new BadRequestException(NO_FILE_MESSAGE);
    const placed: string[] = [];
    try {
      const spaceId = currentSpaceId();
      await this.tickets.get(id);
      await mkdir(spaceUploadDir(spaceId), { recursive: true });
      for (const file of files) {
        const target = storedFilePath(spaceId, file.filename);
        await rename(file.path, target);
        placed.push(target);
      }
      await this.prisma.tenantTransaction(async (tx) => {
        await tx.attachment.createMany({
          data: files.map((file) => ({
            ticketId: id,
            spaceId,
            filename: originalName(file),
            storedName: file.filename,
            mime: file.mimetype || 'application/octet-stream',
            size: file.size,
          })),
        });
        // New attachments are activity on the case: it stops being forgotten.
        await tx.ticket.update({ where: { id }, data: activityStamp() });
      });
    } catch (error) {
      await removeFiles([...files.map((file) => file.path), ...placed]);
      throw error;
    }
    return this.tickets.get(id);
  }

  /**
   * The attachment, and where its file is: in the folder of its space, or at the root if the mover
   * left it there. A row whose stored name is not one (only a hand edit of the database makes one)
   * answers as an attachment that does not exist, and nothing is read with it.
   */
  async find(id: number): Promise<{ attachment: Attachment; path: string }> {
    const attachment = await this.row(id);
    try {
      return { attachment, path: await locateStoredFile(attachment.spaceId, attachment.storedName) };
    } catch (error) {
      if (!(error instanceof StoredNameError)) throw error;
      this.logger.error(`El adjunto ${id} no se puede descargar: ${error.message}`);
      throw new NotFoundException(ATTACHMENT_NOT_FOUND);
    }
  }

  /** Removes the row, then its file, wherever it is. A row whose stored name is not one is removed, and no file with it. */
  async remove(id: number): Promise<void> {
    const attachment = await this.row(id);
    await this.prisma.attachment.delete({ where: { id } });
    await removeStoredFiles([attachment]);
  }

  private async row(id: number): Promise<Attachment> {
    const attachment = await this.prisma.attachment.findUnique({ where: { id } });
    if (!attachment) throw new NotFoundException(ATTACHMENT_NOT_FOUND);
    return attachment;
  }
}
