import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { currentSpaceId } from '../spaces/current-space';
import { detached, requireStore } from '../spaces/space-context';
import { TenantPrisma, inOtherSpace } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { AUDIT_SCOPES } from './actions';
import type { AuditActor, AuditEvent } from './actions';
import { MAX_ORIGIN, cleanText, sanitizeDetails } from './sanitize';

/** A row of AuditLog before it is written: an event with who, where and when from. */
export interface AuditRow {
  /** Null for a row of the whole installation. */
  spaceId: number | null;
  actorUserId: number | null;
  actorUsername: string;
  asSuperadmin: boolean;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Prisma.InputJsonObject | null;
  ip: string | null;
  userAgent: string | null;
  dedupeKey: string | null;
}

/** What goes with a row and with each of its copies. */
export interface WithTheRow {
  /** Writes it in the transaction of the row, once the row is there: in the space of the row, or in none. */
  write(tx: ScopedTx, spaceId: number | null): Promise<void>;
  /**
   * Whether all of it is in the database, the copies too: once what is written after the answer is over, however
   * it ends. Not for `record`, whose transaction is of whoever opened it.
   */
  ended(stored: boolean): void;
}

/** Who looks at every event on its way to the audit: the alerts (`AlertService`). */
export interface AuditWatcher {
  /** What to write with `row` and with each of its copies, null for nothing. It never throws. */
  seen(row: AuditRow): WithTheRow | null;
}

/** An event to write after the answer. `recorded`: with its row, and not only what goes with it. */
interface Detached {
  row: AuditRow;
  recorded: boolean;
  along: WithTheRow | null;
}

/** Events waiting to be written by `recordDetached` at most: with the database down, the rest are counted and lost. */
export const MAX_WAITING = 1000;

/** How long the API waits, as it stops, for the events not written yet. */
export const DRAIN_MS = 3000;

/** How often the log may say that events could not be written, at most. */
export const REPORT_EVERY_MS = 60_000;

const textOrNull = (text: string | null | undefined, max?: number): string | null => (text ? cleanText(text, max) : null);

/** The end of the message of an error, where Prisma says what failed, on one line. */
const reason = (error: unknown): string => cleanText((error instanceof Error ? error.message : String(error)).trim().split('\n').at(-1) ?? '');

/**
 * The audit (docs/multi-tenant.md 5): who did what, when and from where. Two ways in:
 *  - `record(tx, event)`, for a change: its row is written by the transaction of the change, so both
 *    are there or neither is. A row that cannot be written undoes the change.
 *  - `recordDetached(event)`, for what is not a change (a login, an export): written after, apart from
 *    the request, which never waits for it nor fails with it.
 *
 * The space, who does it, the address and the User-Agent come from the context (`SpaceStore`). An event
 * the context cannot say who did (a login, the start-up) gives its `actor`. The details are cleaned
 * here, in one place (`sanitizeDetails`).
 */
@Injectable()
export class AuditService implements OnApplicationShutdown {
  private readonly logger = new Logger(AuditService.name);

  /** The last of the detached writes, each after the one before: in their order, and with one connection for them all. */
  private last: Promise<void> = Promise.resolve();
  private waiting = 0;

  /** The failures the log has not said yet, and when it last said one. */
  private unreported = 0;
  private reportedAt = -Infinity;

  private watcher: AuditWatcher | null = null;

  constructor(private readonly prisma: TenantPrisma) {}

  /** From now on, `watcher` sees every event. It asks for it, and not the other way round: the audit needs nobody. */
  watchWith(watcher: AuditWatcher): void {
    this.watcher = watcher;
  }

  /**
   * Writes the row of a change in its transaction: `tx` is the one `tenantTransaction` gave. Call it
   * after the writes of the change, which may still fail. An event of a space goes to the space of the
   * context; one of the whole installation (`AUDIT_SCOPES`) to none, and one of both to each.
   *
   * `copies`, the spaces that get a copy of the row, for an event of the whole installation that the
   * administrators of a space should see too: a superadmin who gives a user another password. In the same
   * transaction, whatever space it is of, or none.
   */
  async record(tx: ScopedTx, event: AuditEvent, copies: readonly number[] = []): Promise<void> {
    const row = this.rowOf(event);
    const along = this.watcher?.seen(row) ?? null;
    await this.write(tx, row, along);
    if (AUDIT_SCOPES[event.action] === 'both') await this.write(tx, { ...row, spaceId: currentSpaceId() }, along);
    for (const spaceId of copies) await inOtherSpace(tx, spaceId, () => this.write(tx, { ...row, spaceId }, along));
  }

  /**
   * Writes the row of something that is not a change, after the caller goes on: it never throws, and
   * there is nothing to wait for. What does not get written is said in the log, and is lost. Not for a
   * change, which could stay without its row: that is `record`.
   *
   * `copies` answers the spaces that get a copy of the row, for an event of the whole installation that
   * the administrators of a space should see too. It runs after the answer as well, in a context of its
   * own, so it takes none of the time of the request. `lost` is called if the row itself does not get
   * written, for who can record it again later.
   */
  recordDetached(event: AuditEvent, copies?: () => Promise<readonly number[]>, lost?: () => void): void {
    this.detach(event, true, copies, lost);
  }

  /**
   * An event that gets no row: one over the rows of a minute (`LoginAudit`), or one that has another. Who looks
   * at every event sees it as any other, and what they write of it goes to the same places, `copies` too.
   */
  withoutRow(event: AuditEvent, copies?: () => Promise<readonly number[]>): void {
    this.detach(event, false, copies);
  }

  private detach(event: AuditEvent, recorded: boolean, copies?: () => Promise<readonly number[]>, lost?: () => void): void {
    let row: AuditRow;
    try {
      // Now, with the context of the request: by the time it is written, there is none.
      row = this.rowOf(event);
    } catch (error) {
      this.failed(event.action, error);
      lost?.();
      return;
    }
    // Also one there is no room for: who counts them counts this one.
    const along = this.watcher?.seen(row) ?? null;
    if (!recorded && !along) return;
    if (this.waiting >= MAX_WAITING) {
      this.failed(event.action, new Error(`ya hay ${MAX_WAITING} eventos esperando`));
      lost?.();
      along?.ended(false);
      return;
    }
    this.waiting++;
    this.last = this.last.then(() => this.writeDetached({ row, recorded, along }, copies, lost)).finally(() => this.waiting--);
  }

  /**
   * Waits a moment for the events not written yet, once the server has closed. The connections to the
   * database close after this: PrismaModule is imported before AuditModule (AppModule), and Nest stops
   * the global modules in the opposite order.
   */
  async onApplicationShutdown(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, DRAIN_MS)));
    await Promise.race([this.last, late]);
    clearTimeout(timer);
    if (this.waiting > 0) this.logger.error(`El API se detiene sin escribir ${this.waiting} eventos de auditoría: la base de datos no respondió a tiempo.`);
    else if (this.unreported > 0) this.logger.error(`${this.unreported} eventos de auditoría no se pudieron escribir desde el último aviso.`);
  }

  /** One row and its copies, each in a short transaction of its own. Never fails. */
  private async writeDetached(written: Detached, copies?: () => Promise<readonly number[]>, lost?: () => void): Promise<void> {
    // The request goes on first: its answer does not wait for what comes next.
    await new Promise((resolve) => setImmediate(resolve));
    let stored = await this.writeAlone(written);
    if (!stored) lost?.();
    try {
      const spaces = copies ? await detached(null, copies) : [];
      for (const spaceId of spaces) stored = (await this.writeAlone({ ...written, row: { ...written.row, spaceId } })) && stored;
    } catch (error) {
      this.failed(written.row.action, error);
      stored = false;
    }
    written.along?.ended(stored);
  }

  /** Whether it was written: the row with what goes with it, or only the second when it gets none (`withoutRow`). */
  private async writeAlone({ row, recorded, along }: Detached): Promise<boolean> {
    try {
      await detached(row.spaceId, () =>
        this.prisma.tenantTransaction(async (tx) => (recorded ? this.write(tx, row, along) : along?.write(tx, row.spaceId))),
      );
      return true;
    } catch (error) {
      this.failed(row.action, error);
      return false;
    }
  }

  /** The row of `event`, from the context of the work in progress. */
  private rowOf(event: AuditEvent): AuditRow {
    const store = requireStore('AuditService');
    // From the console of the superadmin (phase 3), whatever space it works in.
    const actor: AuditActor | null = event.actor ?? (store.actor && { ...store.actor, asSuperadmin: store.actor.asSuperadmin || store.console });
    if (!actor)
      throw new Error(
        `El evento de auditoría ${event.action} no dice quién lo hizo, y el contexto no tiene un usuario: dale su actor (SYSTEM_ACTOR, el usuario que ingresa…).`,
      );
    return {
      spaceId: AUDIT_SCOPES[event.action] === 'space' ? currentSpaceId() : null,
      actorUserId: actor.id,
      actorUsername: cleanText(actor.username),
      asSuperadmin: actor.asSuperadmin ?? false,
      action: event.action,
      targetType: event.target?.type ?? null,
      targetId: event.target ? cleanText(String(event.target.id)) : null,
      details: sanitizeDetails(event.details),
      ip: textOrNull(store.ip, MAX_ORIGIN),
      userAgent: textOrNull(store.userAgent, MAX_ORIGIN),
      dedupeKey: textOrNull(event.dedupeKey),
    };
  }

  /** Writes the row with `tx`, whose context is the space of the row, and what goes with it. */
  private async write(tx: ScopedTx, row: AuditRow, along: WithTheRow | null): Promise<void> {
    if (row.spaceId === null) {
      // The only way in of a row without a space (migration 20261215140000_audit_log). `$executeRaw`:
      // Prisma cannot read the void it answers.
      const details = row.details && JSON.stringify(row.details);
      await tx.$executeRaw`SELECT audit_insert_global(
        NULL::text, ${row.actorUserId}::integer, ${row.actorUsername}::text, ${row.asSuperadmin}::boolean, ${row.action}::text,
        ${row.targetType}::text, ${row.targetId}::text, ${details}::text::jsonb, ${row.ip}::text, ${row.userAgent}::text, ${row.dedupeKey}::text)`;
      await along?.write(tx, null);
      return;
    }
    const space = await tx.space.findUnique({ where: { id: row.spaceId }, select: { slug: true } });
    // createMany answers no row (the role of the API may not see it), and skips one whose dedupeKey is there.
    const { count } = await tx.auditLog.createMany({
      data: [{ ...row, details: row.details ?? undefined, spaceSlug: space?.slug }],
      skipDuplicates: row.dedupeKey !== null,
    });
    if (count > 0) await along?.write(tx, row.spaceId);
  }

  /** Says in the log that an event was not written: the first time at once, then once a minute at most, with how many. */
  private failed(action: string, error: unknown): void {
    this.unreported++;
    const now = Date.now();
    if (now - this.reportedAt < REPORT_EVERY_MS) return;
    const others = this.unreported - 1;
    this.logger.error(
      `No se pudo escribir en la auditoría el evento ${action}: ${reason(error)}${others > 0 ? ` (y otros ${others} desde el último aviso)` : ''}. Lo que registra sí ocurrió.`,
    );
    this.reportedAt = now;
    this.unreported = 0;
  }
}
