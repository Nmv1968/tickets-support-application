import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { changedFields } from '../common/changed-fields';
import { EventsService } from '../events/events.service';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedClient } from '../spaces/tenant-prisma';

const STALE_HOURS_KEY = 'reminders.staleHours';
const PROMISE_SOON_DAYS_KEY = 'reminders.promiseSoonDays';

const DEFAULTS: Record<string, number> = {
  [STALE_HOURS_KEY]: 48,
  // Off until the team turns it on: the day-of and overdue promise reminders always apply.
  [PROMISE_SOON_DAYS_KEY]: 0,
};

/** The reminders of a space, as the settings screen reads and saves them. */
export interface Reminders {
  /** Hours an open case can go without any activity before it counts as forgotten. 0 turns it off. */
  staleHours: number;
  /** Days of advance notice before a promised delivery date. 0 = no advance notice. */
  promiseSoonDays: number;
}

/** The setting each reminder is stored in. */
const REMINDER_KEYS: readonly (readonly [keyof Reminders, string])[] = [
  ['staleHours', STALE_HOURS_KEY],
  ['promiseSoonDays', PROMISE_SOON_DAYS_KEY],
];

/** The most each reminder may be: a year, and 60 days. */
export const REMINDER_MAX: Readonly<Reminders> = { staleHours: 24 * 365, promiseSoonDays: 60 };

/**
 * Whether `value`, the text of a setting called `key` that another installation wrote, is one that this one could
 * have saved: the queries of the cases count time with the reminders, and no date is as far as a wild number. The
 * settings that are no reminder are not looked at.
 */
export function canBeSetting(key: string, value: string): boolean {
  const [name] = REMINDER_KEYS.find(([, stored]) => stored === key) ?? [];
  return !name || (/^\d{1,9}$/.test(value) && Number(value) <= REMINDER_MAX[name]);
}

/** What the ticket queries need to know about reminders. Read once per request. */
export interface ReminderRules {
  /** Open cases whose last activity is before this moment are forgotten. Null when that reminder is off. */
  staleBefore: Date | null;
  /** Days before the promised delivery date at which a case counts as "promise due soon". 0 = off. */
  promiseSoonDays: number;
}

/** Settings of a space, stored in the database and edited from Configuración. Each space has its own. */
@Injectable()
export class SettingsService {
  /**
   * Read on almost every ticket request, so values are kept in memory after the first read: by
   * space, then by key. A space never reads what another one saved.
   */
  private readonly cache = new Map<number, Map<string, number>>();

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
    events: EventsService,
  ) {
    // Of a deleted space nothing stays.
    events.spaceClosed$.subscribe((spaceId) => this.cache.delete(spaceId));
  }

  /** See `Reminders.staleHours`. */
  staleHours(): Promise<number> {
    return this.read(STALE_HOURS_KEY);
  }

  /** See `Reminders.promiseSoonDays`. */
  promiseSoonDays(): Promise<number> {
    return this.read(PROMISE_SOON_DAYS_KEY);
  }

  /**
   * Saves the reminders that are sent, and leaves the others as they are (a null counts as not sent).
   * One transaction for both and for the row of the audit: all of it, or none if a write fails.
   */
  async saveReminders(sent: { [Name in keyof Reminders]?: Reminders[Name] | null }): Promise<void> {
    const spaceId = currentSpaceId();
    const values = REMINDER_KEYS.flatMap(([name, key]) => {
      const value = sent[name];
      return value == null ? [] : [{ name, key, value }];
    });
    if (!values.length) return;
    await this.prisma.tenantTransaction(async (tx) => {
      await lockEdit(tx, 'reminders', spaceId);
      const before: Partial<Reminders> = {};
      const after: Partial<Reminders> = {};
      for (const { name, key, value } of values) {
        before[name] = await this.stored(tx, spaceId, key);
        after[name] = value;
        await tx.setting.upsert({
          where: { spaceId_key: { spaceId, key } },
          create: { spaceId, key, value: String(value) },
          update: { value: String(value) },
        });
      }
      const changed = changedFields(before, after);
      if (changed) await this.audit.record(tx, { action: 'config.reminders.updated', details: changed });
    });
    // Only once they are stored: a save that fails leaves in memory what the database still has.
    const cached = this.cached(spaceId);
    for (const { key, value } of values) cached.set(key, value);
  }

  async reminderRules(): Promise<ReminderRules> {
    const [hours, promiseSoonDays] = await Promise.all([this.staleHours(), this.promiseSoonDays()]);
    return { staleBefore: hours > 0 ? new Date(Date.now() - hours * 3_600_000) : null, promiseSoonDays };
  }

  private async read(key: string): Promise<number> {
    const spaceId = currentSpaceId();
    const values = this.cached(spaceId);
    const cached = values.get(key);
    if (cached !== undefined) return cached;
    const value = await this.stored(this.prisma, spaceId, key);
    values.set(key, value);
    return value;
  }

  /** The value of the database, read with `db`: the default for one that was never saved, or that is no number. */
  private async stored(db: ScopedClient, spaceId: number, key: string): Promise<number> {
    const row = await db.setting.findUnique({ where: { spaceId_key: { spaceId, key } } });
    const value = Number(row?.value);
    return row && Number.isFinite(value) && value >= 0 ? value : DEFAULTS[key];
  }

  /** The values of `spaceId` kept in memory. */
  private cached(spaceId: number): Map<string, number> {
    let values = this.cache.get(spaceId);
    if (!values) this.cache.set(spaceId, (values = new Map<string, number>()));
    return values;
  }
}
