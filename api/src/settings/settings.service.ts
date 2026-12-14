import { Injectable } from '@nestjs/common';
import { currentSpaceId } from '../spaces/current-space';
import { TenantPrisma } from '../spaces/tenant-prisma';

const STALE_HOURS_KEY = 'reminders.staleHours';
const PROMISE_SOON_DAYS_KEY = 'reminders.promiseSoonDays';

const DEFAULTS: Record<string, number> = {
  [STALE_HOURS_KEY]: 48,
  // Off until the team turns it on: the day-of and overdue promise reminders always apply.
  [PROMISE_SOON_DAYS_KEY]: 0,
};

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

  constructor(private readonly prisma: TenantPrisma) {}

  /** Hours an open case can go without any activity before it counts as forgotten. 0 turns it off. */
  staleHours(): Promise<number> {
    return this.read(STALE_HOURS_KEY);
  }

  setStaleHours(hours: number): Promise<void> {
    return this.write(STALE_HOURS_KEY, hours);
  }

  /** Days of advance notice before a promised delivery date. 0 = no advance notice. */
  promiseSoonDays(): Promise<number> {
    return this.read(PROMISE_SOON_DAYS_KEY);
  }

  setPromiseSoonDays(days: number): Promise<void> {
    return this.write(PROMISE_SOON_DAYS_KEY, days);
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
    const row = await this.prisma.setting.findUnique({ where: { spaceId_key: { spaceId, key } } });
    const stored = Number(row?.value);
    const value = row && Number.isFinite(stored) && stored >= 0 ? stored : DEFAULTS[key];
    values.set(key, value);
    return value;
  }

  private async write(key: string, value: number): Promise<void> {
    const spaceId = currentSpaceId();
    await this.prisma.setting.upsert({
      where: { spaceId_key: { spaceId, key } },
      create: { spaceId, key, value: String(value) },
      update: { value: String(value) },
    });
    this.cached(spaceId).set(key, value);
  }

  /** The values of `spaceId` kept in memory. */
  private cached(spaceId: number): Map<string, number> {
    let values = this.cache.get(spaceId);
    if (!values) this.cache.set(spaceId, (values = new Map<string, number>()));
    return values;
  }
}
