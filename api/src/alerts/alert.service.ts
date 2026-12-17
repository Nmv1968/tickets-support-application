import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import type { AuditRow, AuditWatcher, WithTheRow } from '../audit/audit.service';
import { clientAddress } from '../common/throttle';
import { EventsService } from '../events/events.service';
import { allSpaces, detached } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';
import { alertSettings } from './alert-settings';
import type { AlertSettings } from './alert-settings';
import { AlertWebhook } from './alert-webhook';
import { ALERT_SCOPES, SPACE_KINDS } from './alerts';
import type { AlertDraft, AlertKind, FailureSubject, StoredAlert } from './alerts';
import { FailureWindow, FirstSubjects } from './failure-window';

/** When the API looks whether an alert is in the database, in ms after the look before: a transaction has 5 s unless it asks for more. */
export const LOOKS_MS: readonly number[] = [20, 80, 400, 1500, 5000];

/**
 * The users, the names nobody has and the addresses that get an alert of their own in a window of time, of each:
 * one more for all the others says how many there are. Anybody can fail a login, with any name.
 */
export const OWN_ALERTS = 5;

/** The columns that tell an alert. */
export const ALERT = {
  id: true,
  createdAt: true,
  kind: true,
  actorUserId: true,
  actorUsername: true,
  details: true,
  space: { select: { id: true, slug: true, name: true } },
} satisfies Prisma.AlertSelect;

/** An alert to write. */
interface Pending {
  draft: AlertDraft;
  /** Only its copies in the spaces: the superadmins have another that counts it. */
  copiesOnly?: boolean;
  /** It was not written after all. */
  lost?: () => void;
}

/** The details of an alert of failed logins that say whose they are. */
type Whose = { username: string } | { usernameLength: number } | { address: string };

/** A detail of a row of the audit, when it is of that type. */
const textOf = (row: AuditRow, key: string): string | null => {
  const value = row.details?.[key];
  return typeof value === 'string' ? value : null;
};
const numberOf = (row: AuditRow, key: string): number => {
  const value = row.details?.[key];
  return typeof value === 'number' ? value : 0;
};

/**
 * The alerts (docs/multi-tenant.md 10.9): looks at each event on its way to the audit (`AuditWatcher`), and
 * writes an alert in the transaction of its row when somebody should know of it. So an alert is there if
 * what it tells of is, and nowhere else does anybody have to think of them: whoever adds an action that
 * deserves one adds it in `alertsOf`.
 *
 * Once the alert is stored, and not before, the open browsers of who may see it are told
 * (`EventsService.alertAdded`) and the webhook gets it (`AlertWebhook`): neither the request nor the audit
 * wait for either.
 */
@Injectable()
export class AlertService implements AuditWatcher, OnModuleInit {
  private readonly logger = new Logger(AlertService.name);
  private readonly settings: AlertSettings;
  /** Each kind apart: made-up names, as many as somebody wants, push out no user who exists. */
  private readonly failures: Record<FailureSubject, { limit: number; window: FailureWindow; own: FirstSubjects }>;
  /** The alerts that count the subjects without one of their own. */
  private readonly many: FailureWindow;
  /** The entries of each superadmin to each space: the first one, and no other for a while. */
  private readonly entries: FailureWindow;

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
    private readonly events: EventsService,
    private readonly webhook: AlertWebhook,
  ) {
    // Read once ConfigModule has loaded the .env files, which it does before any provider is created.
    this.settings = alertSettings(process.env);
    const { userFailures, addressFailures } = this.settings;
    const failuresOf = (limit: number) => ({ limit, window: new FailureWindow(limit, this.windowMs), own: new FirstSubjects(OWN_ALERTS, this.windowMs) });
    this.failures = { users: failuresOf(userFailures), unknownUsers: failuresOf(userFailures), addresses: failuresOf(addressFailures) };
    this.many = new FailureWindow(1, this.windowMs);
    this.entries = new FailureWindow(1, this.windowMs);
  }

  private get windowMs(): number {
    return this.settings.minutes * 60_000;
  }

  /** Before the API takes a request, and before the start-up writes its own rows. */
  onModuleInit(): void {
    this.audit.watchWith(this);
  }

  seen(row: AuditRow): WithTheRow | null {
    let alerts: Pending[];
    try {
      alerts = this.alertsOf(row);
    } catch (error) {
      this.logger.error(`No se pudo revisar el evento ${row.action} para las alertas.`, error instanceof Error ? error.stack : String(error));
      return null;
    }
    if (alerts.length === 0) return null;
    // A row that was there already, by its `dedupeKey`, is written with nothing.
    let written = false;
    return {
      write: async (tx, spaceId) => {
        for (const alert of alerts) await this.write(tx, alert, spaceId);
        written = true;
      },
      ended: (stored) => {
        if (!stored || !written) alerts.forEach(({ lost }) => lost?.());
      },
    };
  }

  /** What `row` is an alert of. Most rows are of none. */
  private alertsOf(row: AuditRow): Pending[] {
    const actor = { id: row.actorUserId, username: row.actorUsername };
    const username = textOf(row, 'username') ?? '…';
    const name = { slug: textOf(row, 'slug') ?? '…', name: textOf(row, 'name') ?? '…' };
    switch (row.action) {
      // Each one, also past the rows a minute has in the audit (`LoginAudit`).
      case 'auth.login_failed':
        // They know the password: nobody is guessing.
        return row.details?.reason === 'no_space' ? [] : [...this.ofUser(row), ...this.ofAddress(row)];
      case 'auth.space_entered': {
        if (row.details?.viaSuperadmin !== true) return [];
        const subject = `${row.actorUserId}:${row.spaceId}`;
        const due = this.entries.add(subject);
        if (!due) return [];
        return [{ draft: { kind: 'space.entered', details: {}, actor, dedupeKey: this.keyOf('space.entered', subject, due.since) }, lost: due.lost }];
      }
      case 'superadmin.granted':
      case 'superadmin.revoked':
        return [{ draft: { kind: row.action, details: { username }, actor, dedupeKey: null } }];
      case 'seed.superadmin_restored':
        // Not of the first start, nor of the one that updates from the v1: they make or mark the one there has to be. But of
        // a closed account that one of them opens again, and of any later start: an administrator may have taken the account
        // of ADMIN_USERNAME to get this.
        return row.details?.inUse === true || row.details?.how === 'restored' ? [{ draft: { kind: 'superadmin.granted', details: { username }, actor, dedupeKey: null } }] : [];
      case 'space.suspended':
        return [{ draft: { kind: 'space.suspended', details: name, actor, dedupeKey: null } }];
      case 'space.deleted':
        return [
          { draft: { kind: 'space.deleted', details: { ...name, members: numberOf(row, 'members'), cases: numberOf(row, 'cases') }, actor, dedupeKey: null } },
        ];
      case 'space.exported':
        return [{ draft: { kind: 'space.exported', details: { ...name, cases: numberOf(row, 'cases'), passwords: row.details?.passwords === true }, actor, dedupeKey: null } }];
      default:
        return [];
    }
  }

  /** One more failed login of the user `row` names, or of the name nobody has that it tells from the others by its hash. */
  private ofUser(row: AuditRow): Pending[] {
    const username = textOf(row, 'username');
    if (username !== null) return this.ofFailures('users', username, 'login.user_failures', { username });
    return this.ofFailures('unknownUsers', `?${textOf(row, 'usernameHash') ?? ''}`, 'login.user_failures', { usernameLength: numberOf(row, 'usernameLength') });
  }

  private ofAddress(row: AuditRow): Pending[] {
    if (!row.ip) return [];
    // As the limit of the logins groups them: over IPv6, a whole network is one client.
    const address = clientAddress(row.ip);
    return this.ofFailures('addresses', address, 'login.address_failures', { address });
  }

  /** Counts one more of `subject`. Its alert when it is time, or past `OWN_ALERTS` of them, the one that counts them all. */
  private ofFailures(of: FailureSubject, subject: string, kind: 'login.user_failures' | 'login.address_failures', whose: Whose): Pending[] {
    const { limit, window, own } = this.failures[of];
    const due = window.add(subject);
    if (!due) return [];
    const { minutes } = this.settings;
    const details = { failures: due.count, minutes, ...whose };
    const alert = { draft: { kind, details, actor: null, dedupeKey: this.keyOf(kind, subject, due.since) } as AlertDraft, lost: due.lost };
    if (own.has(subject)) return [alert];

    // The administrators of their spaces have nobody else to tell them which user it is.
    const alerts: Pending[] = of === 'users' ? [{ ...alert, copiesOnly: true }] : [];
    const many = this.many.add(of);
    if (many) {
      const dedupeKey = this.keyOf('login.many_failures', of, many.since);
      const lost = () => [many, due].forEach((each) => each.lost());
      alerts.push({ draft: { kind: 'login.many_failures', details: { failures: limit, minutes, of, count: own.size }, actor: null, dedupeKey }, lost });
    }
    return alerts;
  }

  /** One alert for each subject in each stretch of time of the clock: what is left of `FailureWindow` after a restart. */
  private keyOf(kind: AlertKind, subject: string, at: number): string {
    return `${kind}:${subject}:${Math.floor(at / this.windowMs)}`;
  }

  /** Writes an alert next to the row it comes from, if one of its kind goes there. */
  private async write(tx: ScopedTx, { draft, copiesOnly }: Pending, spaceId: number | null): Promise<void> {
    const { kind, details, actor, dedupeKey } = draft;
    if ((copiesOnly ? 'space' : ALERT_SCOPES[kind]) === (spaceId === null ? 'space' : 'global')) return;
    const row = { kind, actorUserId: actor?.id ?? null, actorUsername: actor?.username ?? null };
    let id: number | null;
    if (spaceId === null) {
      // The only way in of an alert without a space (migration 20261216150000_alerts). Null: it was there already.
      const [answer] = await tx.$queryRaw<{ id: number | null }[]>`SELECT app_alert_insert(
        ${row.kind}::text, ${row.actorUserId}::integer, ${row.actorUsername}::text, ${JSON.stringify(details)}::text::jsonb, ${dedupeKey}::text) AS id`;
      id = answer.id;
    } else {
      const data = { ...row, spaceId, details, dedupeKey: dedupeKey && `${dedupeKey}:${spaceId}` };
      const [added] = await tx.alert.createManyAndReturn({ data: [data], skipDuplicates: true, select: { id: true } });
      id = added?.id ?? null;
    }
    if (id !== null) this.announce(id);
  }

  /** Tells of the alert `id` once it is stored, apart from the transaction that is writing it: if that is undone, there is nothing to tell. */
  private announce(id: number): void {
    void detached(null, async () => {
      try {
        const alert = await this.stored(id);
        if (!alert) return;
        this.events.alertAdded(alert.space?.id ?? null);
        // The superadmins' one, and not its copies.
        if (alert.space === null || SPACE_KINDS.some((kind) => kind === alert.kind)) this.webhook.send(alert);
      } catch (error) {
        this.logger.error(`No se pudo avisar de la alerta ${id}, que sí quedó guardada.`, error instanceof Error ? error.stack : String(error));
      }
    });
  }

  private async stored(id: number): Promise<StoredAlert | null> {
    for (const wait of LOOKS_MS) {
      // It does not keep the API running.
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
      const alert = await allSpaces(() => this.prisma.alert.findUnique({ where: { id }, select: ALERT }));
      if (alert) return alert;
    }
    return null;
  }
}
