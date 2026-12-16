import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../common/auth';
import { MAX_ID } from '../common/id.pipe';
import { PreferencesService } from '../preferences/preferences.service';
import { currentSpaceId } from '../spaces/current-space';
import { allSpaces } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import { ALERT } from './alert.service';
import { LOGIN_KINDS, SPACE_KINDS, alertText } from './alerts';
import type { AlertSpace } from './alerts';

/** The alerts of the last days, and the newest of them: what is older is in the audit. */
export const SHOWN_DAYS = 30;
export const MAX_SHOWN = 20;
/** The ones of failed logins, apart from those: somebody without an account can cause as many as they want, and pushes out none of the others. */
export const MAX_LOGINS_SHOWN = 10;

/** The preference of each user, in each space, with the id of the last alert of it they have read. */
export const READ_KEY = 'alerts.read';

/** An alert, for who may read it. */
export interface AlertDto {
  id: number;
  createdAt: Date;
  kind: string;
  /** What it says, in Spanish. */
  text: string;
  /** Null for one of the whole installation. */
  space: AlertSpace | null;
  unread: boolean;
}

export interface AlertsAnswer {
  /** The newest first. */
  items: AlertDto[];
  /** How many are unread, also of the ones that are not in `items`. */
  unread: number;
}

/** Whose alerts: which ones they are, and the last one they have read. */
interface Reading {
  where: Prisma.AlertWhereInput;
  readId: number;
}

/**
 * The alerts as the web shows them, each user with their own mark of what they have read: in a space, a
 * preference of theirs; in the console, `User.alertsReadId`. What somebody did themselves is there, and
 * is no news to them.
 */
@Injectable()
export class AlertReader {
  constructor(
    private readonly prisma: TenantPrisma,
    private readonly preferences: PreferencesService,
  ) {}

  /** The ones of the space. */
  async ofSpace(user: AuthUser): Promise<AlertsAnswer> {
    return this.read(user, { where: { spaceId: currentSpaceId() }, readId: await this.readInSpace(user) });
  }

  /** `user` has read the ones of the space up to `id`. */
  async markInSpace(user: AuthUser, id: number): Promise<AlertsAnswer> {
    const where = { spaceId: currentSpaceId() };
    const last = await this.lastUpTo(where, id);
    if (last > (await this.readInSpace(user))) await this.preferences.save(user.id, READ_KEY, last);
    return this.ofSpace(user);
  }

  /** The ones of the installation, and the ones of each space that have no other for the superadmins. */
  async ofConsole(user: AuthUser): Promise<AlertsAnswer> {
    return allSpaces(async () => this.read(user, { where: CONSOLE, readId: await this.readInConsole(user) }));
  }

  async markInConsole(user: AuthUser, id: number): Promise<AlertsAnswer> {
    const [last, read] = await allSpaces(async () => [await this.lastUpTo(CONSOLE, id), await this.readInConsole(user)]);
    if (last > read) await this.prisma.user.update({ where: { id: user.id }, data: { alertsReadId: last }, select: { id: true } });
    return this.ofConsole(user);
  }

  private async read(user: AuthUser, { where, readId }: Reading): Promise<AlertsAnswer> {
    const recent = { AND: [where, { createdAt: { gte: new Date(Date.now() - SHOWN_DAYS * 24 * 3600_000) } }] };
    // Written out: in SQL, a null is not «different from» the id of the user.
    const unread = { AND: [recent, { id: { gt: readId } }, { OR: [{ actorUserId: null }, { actorUserId: { not: user.id } }] }] };
    const ofLogins: Prisma.AlertWhereInput = { kind: { startsWith: LOGIN_KINDS } };
    const newest = (which: Prisma.AlertWhereInput, take: number) =>
      this.prisma.alert.findMany({ where: { AND: [recent, which] }, select: ALERT, orderBy: { id: 'desc' }, take });
    const [others, logins, count] = await Promise.all([
      newest({ NOT: ofLogins }, MAX_SHOWN),
      newest(ofLogins, MAX_LOGINS_SHOWN),
      this.prisma.alert.count({ where: unread }),
    ]);
    const rows = [...others, ...logins].sort((a, b) => b.id - a.id);
    const items = rows.map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      kind: row.kind,
      text: alertText(row),
      space: row.space,
      unread: row.id > readId && row.actorUserId !== user.id,
    }));
    return { items, unread: count };
  }

  /** The id of the last alert there is up to `id`, 0 for none: nobody marks as read one that is still to come. */
  private async lastUpTo(where: Prisma.AlertWhereInput, id: number): Promise<number> {
    const last = await this.prisma.alert.findFirst({ where: { AND: [where, { id: { lte: id } }] }, select: { id: true }, orderBy: { id: 'desc' } });
    return last?.id ?? 0;
  }

  private async readInSpace(user: AuthUser): Promise<number> {
    const saved = await this.preferences.get(user.id, READ_KEY);
    return typeof saved === 'number' && Number.isSafeInteger(saved) && saved <= MAX_ID ? saved : 0;
  }

  private async readInConsole(user: AuthUser): Promise<number> {
    const mark = await this.prisma.user.findUnique({ where: { id: user.id }, select: { alertsReadId: true } });
    return mark?.alertsReadId ?? 0;
  }
}

const CONSOLE: Prisma.AlertWhereInput = { OR: [{ spaceId: null }, { kind: { in: SPACE_KINDS } }] };
