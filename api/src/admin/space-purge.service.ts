import { Injectable, Logger } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SYSTEM_ACTOR } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { undoneByDeadlock } from '../common/prisma-exception.filter';
import { EventsService } from '../events/events.service';
import { purgedFolderKey, purgedFolders } from '../spaces/purged-folders';
import { detached, withSpace } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { flatStoredNames, removeSpaceFolder, removeStoredFiles } from '../tickets/upload-dir';

/** How many cases go in each transaction, with everything of them: short enough for the other spaces not to notice. */
export const CASES_PER_BATCH = 200;

/** How long each transaction may take. They take far less: this is for a slow disk, or a lock to wait for. */
const BATCH_TIMEOUT_MS = 30_000;

/** When what failed is tried again, once: after the longest import, which may still be storing cases in the space (120 s). */
export const RETRY_MS = 3 * 60_000;

/** How many times the tables of a space are emptied, when a request that was already in stores something meanwhile. */
const MAX_PASSES = 5;

/** How long the API waits, as it stops, for the transaction in progress. */
const STOP_MS = 3_000;

/** A space being purged. */
interface Purged {
  spaceId: number;
  /** The files of attachments that v1 left at the root of their folder and no start could move (`relocateFlatFiles`): almost always none. */
  flatFiles: ReadonlySet<string>;
}

/** Deletes some rows of one kind, and answers how many: none when there are no more. */
type Step = (tx: ScopedTx, space: Purged) => Promise<number>;

/** A batch of cases, and before them all that hangs from each. */
const someCases: Step = async (tx, { spaceId, flatFiles }) => {
  // By number, which the index of the cases of a space goes by.
  const cases = await tx.ticket.findMany({ where: { spaceId }, select: { id: true }, orderBy: { number: 'asc' }, take: CASES_PER_BATCH });
  if (cases.length === 0) return 0;
  const ids = cases.map(({ id }) => id);
  const where = { spaceId, ticketId: { in: ids } };
  if (flatFiles.size > 0) {
    // Before their rows: a file at the root that no attachment names goes to the default space on the next start.
    const attachments = await tx.attachment.findMany({ where, select: { spaceId: true, storedName: true } });
    await removeStoredFiles(attachments.filter(({ storedName }) => flatFiles.has(storedName)));
  }
  await tx.ticketHistory.deleteMany({ where });
  await tx.ticketNote.deleteMany({ where });
  await tx.attachment.deleteMany({ where });
  await tx.ticketAssignee.deleteMany({ where });
  await tx.ticketSupportType.deleteMany({ where });
  await tx.notice.deleteMany({ where });
  await tx.ticket.deleteMany({ where: { spaceId, id: { in: ids } } });
  return cases.length;
};

/**
 * Every table of a space, in the order its foreign keys allow (all of them RESTRICT, so that a mistake
 * fails instead of taking something along): what hangs from a case, the cases, the catalogs they name, who
 * was in the space, its roles (the trigger that keeps the system roles lets them go with a deleted space)
 * and its settings. A table that is missing here keeps the space from being deleted, and
 * database/space-purge.db-spec.ts finds it.
 */
const STEPS: readonly Step[] = [
  someCases,
  async (tx, { spaceId }) => (await tx.company.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.assignee.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.supportType.deleteMany({ where: { spaceId } })).count,
  // The ones with nothing inside of them, and then the ones they were in.
  async (tx, { spaceId }) => (await tx.systemModule.deleteMany({ where: { spaceId, children: { none: {} } } })).count,
  async (tx, { spaceId }) => (await tx.membership.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.spaceRole.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.setting.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.slaPolicy.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.aiProviderConfig.deleteMany({ where: { spaceId } })).count,
  async (tx, { spaceId }) => (await tx.userPreference.deleteMany({ where: { spaceId } })).count,
  // The role of the API does not delete an alert: the function of the database does, of the space of this transaction.
  async (tx) => (await tx.$queryRaw<{ purged: number }[]>`SELECT app_alert_purge() AS purged`)[0].purged,
];

/**
 * Whether a request that was already in got in the way of a step: it stored a row that points at one of
 * the step (P2003), or each of the two waited for what the other one had, and the database stopped this one.
 */
const somethingCameIn = (error: unknown): boolean => (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003') || undoneByDeadlock(error);

/** What stops a purge between two transactions as the API stops. */
class Stopped extends Error {}

/**
 * Takes out everything a deleted space had (docs/multi-tenant.md, phase 3), in the background: the
 * request that deletes it only marks it (`AdminSpacesService.remove`), and from then on nobody is in it.
 * In batches, each a short transaction of its own in that space (`withSpace`), so the filter of
 * TenantPrisma and the policies of the database keep every one of them from the rows of any other. Then
 * the row of Space, and last its folder of attachments. What it did in the audit stays.
 *
 * It may be cut anywhere, and goes on where it was: each step looks for what is left, and the API asks for
 * every unfinished one as it starts. It never stops that start. A purge that fails is said in the log and
 * tried again once, a little later, and then on the next start. One space at a time.
 */
@Injectable()
export class SpacePurge implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(SpacePurge.name);

  /** The last of the purges asked for, each after the one before. It never fails. */
  private last: Promise<void> = Promise.resolve();
  private readonly retries = new Set<NodeJS.Timeout>();
  private stopping = false;

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly events: EventsService,
    private readonly audit: AuditService,
  ) {}

  /** Goes on with the purges a stop or a failure left halfway. Not awaited: the API takes requests meanwhile. */
  onApplicationBootstrap(): void {
    this.run('retomar la eliminación de los espacios pendientes', () => this.resume());
  }

  /** Purges the space `spaceId`, which is marked as deleted, after the caller goes on. It never throws. */
  start(spaceId: number): void {
    this.run(`terminar de eliminar el espacio ${spaceId}`, () => this.purge(spaceId));
  }

  /** Once every purge asked for so far is over, done or failed. */
  async settled(): Promise<void> {
    let seen: Promise<void> | undefined;
    // One may have asked for others.
    while (seen !== this.last) await (seen = this.last);
  }

  /** The API stops: no other transaction begins, and the one in progress gets a moment. The connections close after this. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    for (const retry of this.retries) clearTimeout(retry);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_MS)));
    await Promise.race([this.settled(), late]);
    clearTimeout(timer);
  }

  /** Runs `work` after the ones before it, out of the request it was asked in. `what` says in the log what could not be done. */
  private run(what: string, work: () => Promise<void>, again = true): void {
    this.last = this.last.then(async () => {
      if (this.stopping) return;
      try {
        await detached(null, work);
      } catch (error) {
        if (error instanceof Stopped || this.stopping) return;
        this.logger.error(
          `No se pudo ${what}. ${again ? 'Se intenta otra vez en unos minutos y, si tampoco se puede, en' : 'Se intenta otra vez en'} el próximo arranque.`,
          error instanceof Error ? error.stack : String(error),
        );
        if (again) this.later(() => this.run(what, work, false));
      }
    });
  }

  private later(work: () => void): void {
    const retry = setTimeout(() => {
      this.retries.delete(retry);
      work();
    }, RETRY_MS);
    // It does not keep the process from ending.
    retry.unref();
    this.retries.add(retry);
  }

  private async resume(): Promise<void> {
    const deleted = await this.prisma.space.findMany({ where: { deletedAt: { not: null } }, select: { id: true }, orderBy: { id: 'asc' } });
    for (const id of await purgedFolders(this.prisma)) this.run(`eliminar la carpeta de adjuntos del espacio ${id}, que ya no existe`, () => this.endFolder(id));
    for (const { id } of deleted) this.start(id);
  }

  private async purge(spaceId: number): Promise<void> {
    const space = await this.prisma.space.findUnique({ where: { id: spaceId }, select: { slug: true, name: true, deletedAt: true } });
    if (space) {
      // Only a hand edit of the database takes the mark away: it is in use again.
      if (!space.deletedAt) return;
      await this.deleteAll(spaceId, space);
      // What a request that was already in may have kept in memory since it was deleted (`BrandingService`, `SettingsService`).
      this.events.spaceClosed(spaceId);
    }
    // Gone already when this is the second try of a purge whose folder failed.
    await removeSpaceFolder(spaceId);
    if (space) this.logger.log(`Se eliminó por completo el espacio «${space.name}» (${space.slug}).`);
  }

  /** The rows of the space, and then the space itself: again from the first step if something came in meanwhile, whichever step finds it. */
  private async deleteAll(spaceId: number, space: { slug: string; name: string }): Promise<void> {
    const purged: Purged = { spaceId, flatFiles: new Set(await flatStoredNames()) };
    for (let pass = 1; ; pass++) {
      try {
        for (const step of STEPS) while ((await this.inSpace(spaceId, (tx) => step(tx, purged))) > 0);
        return await this.inSpace(spaceId, (tx) => this.deleteSpace(tx, spaceId, space));
      } catch (error) {
        if (pass === MAX_PASSES || !somethingCameIn(error)) throw error;
      }
    }
  }

  /** The row of Space, with the note of the folder that is left and the row of the audit: the three or none. */
  private async deleteSpace(tx: ScopedTx, spaceId: number, { slug, name }: { slug: string; name: string }): Promise<void> {
    const { count } = await tx.space.deleteMany({ where: { id: spaceId, deletedAt: { not: null } } });
    if (count === 0) return;
    const key = purgedFolderKey(spaceId);
    await tx.instanceSetting.upsert({ where: { key }, create: { key, value: slug }, update: { value: slug } });
    await this.audit.record(tx, { action: 'space.purged', actor: SYSTEM_ACTOR, target: { type: 'space', id: spaceId }, details: { slug, name } });
  }

  /**
   * The note of a folder (`purgedFolderKey`), from a space deleted before this start: the folder goes, if a
   * stop left it, and the note with it. Not right after the purge: an upload that was already in could still
   * put a file there and the API stop before taking it out, and the next start would refuse that folder.
   */
  private async endFolder(spaceId: number): Promise<void> {
    // Never the files of a space that is there: one put back by hand, or by a backup.
    if (!(await this.prisma.space.findUnique({ where: { id: spaceId }, select: { id: true } }))) await removeSpaceFolder(spaceId);
    await this.prisma.instanceSetting.deleteMany({ where: { key: purgedFolderKey(spaceId) } });
  }

  /** One transaction in the space, as the console. None begins once the API is stopping. */
  private inSpace<T>(spaceId: number, work: (tx: ScopedTx) => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new Stopped());
    return withSpace(spaceId, () => this.prisma.tenantTransaction(work, { timeout: BATCH_TIMEOUT_MS }), { console: true });
  }
}
