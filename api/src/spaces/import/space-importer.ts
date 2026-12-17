import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { SpaceStatus, SystemRole } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { NO_ROW_SECURITY_MESSAGE, refuseTakenName } from '../../admin/admin-spaces.service';
import { USERNAME_TAKEN_MESSAGE } from '../../admin/admin-users.service';
import { SpacePurge } from '../../admin/space-purge.service';
import { cleanBaseUrl, isProviderId } from '../../ai/types';
import { READ_KEY } from '../../alerts/alert-reader';
import { SYSTEM_ACTOR } from '../../audit/actions';
import type { AuditActor, ImportFailureReason } from '../../audit/actions';
import { AuditService } from '../../audit/audit.service';
import { LOGO_SETTING, usableLogo } from '../../branding/branding.service';
import { SLA_HOURS_MAX } from '../../catalog/sla.service';
import { ticketCode } from '../../common/labels';
import { permissionValue } from '../../common/permissions';
import { violatesUnique } from '../../common/prisma-exception.filter';
import { EventsService } from '../../events/events.service';
import { canBeSetting } from '../../settings/settings.service';
import { storedName, uploadDir } from '../../tickets/attachment-files';
import { spaceUploadDir, storedFilePath } from '../../tickets/upload-dir';
import { holdConsole } from '../../users/admins';
import { readDatabaseRole, skipsRowSecurity } from '../database-role';
import { refuseFullDisk } from '../package/free-disk';
import { PackageError } from '../package/package-format';
import type { TableName } from '../package/package-format';
import { asConsole, withSpace } from '../space-context';
import { SpaceProvisioner } from '../space-provisioner';
import { TenantPrisma } from '../tenant-prisma';
import type { ScopedTx } from '../tenant-prisma';
import { switchToCounters } from '../ticket-numbers';
import { batches } from './batches';
import { modulesByLevel } from './import-inspection';
import type { Inspection } from './import-inspection';
import { ImportPlanner } from './import-plan';
import type { ImportAnswers, ImportPlan, PlannedUser } from './import-plan';
import type { ImportSource, SourceFacts } from './import-source';
import { RowMapper } from './row-mapper';
import { BEAT_MS, SILENCE_MS } from './work-folder';

/** How many rows go in each transaction, or fewer when their texts are long (`batches`). A case has some 25 columns, and its text. */
const CASES_PER_BATCH = 500;
const ROWS_PER_BATCH = 2000;
/** The files of as many attachments are copied before their rows go in, or of fewer once they weigh this. */
const FILES_PER_BATCH = 100;
const FILE_BYTES_PER_BATCH = 200 * 1024 * 1024;
const IDS_PER_BATCH = 10_000;

/** How long each transaction may take: far more than it takes, for a slow disk. */
const BATCH_TIMEOUT_MS = 60_000;


/** Aborts an import because the process ends: it is left as it is, for the next start to undo. */
export class ImportStopped extends Error {}

export const ONE_AT_A_TIME_MESSAGE = 'Ya hay una importación en curso. Espera a que termine, o cancélala, para empezar otra.';

/** What an import is doing. `total` is how many of them there are: cases, notes, files or rows of the history. */
export interface ImportProgress {
  step: 'space' | 'cases' | 'notes' | 'files' | 'history' | 'finishing';
  done: number;
  total: number;
}

export interface ImportOptions {
  source: ImportSource;
  /** Of that same source (`inspect`). */
  inspection: Inspection;
  answers: ImportAnswers;
  /** Who runs it: when the API starts, an import of the console that did not end is dead, and one of the command line may not be. */
  origin: 'console' | 'cli';
  /** Runs first in the transaction that makes the space, and takes the lock of the superadmins: `lockSuperadmins`. The lock alone without it. */
  authorize?: (tx: ScopedTx) => Promise<void>;
  /** Who imports, when it is not who makes the request. */
  actor?: AuditActor;
  signal?: AbortSignal;
  onProgress?: (progress: ImportProgress) => void;
}

export interface ImportResult {
  space: { id: number; slug: string; name: string };
  cases: number;
  /** The files that were copied, the attachments without one, and how many of the copied ones do not weigh what they should (`Inspection.files`). */
  attachments: number;
  missingFiles: number;
  damagedFiles: number;
  /** `withoutPassword`: the usernames of the ones made to be used, who cannot log in until a superadmin gives them a password in the console. */
  users: { created: number; createdInactive: number; linked: number; withoutPassword: string[] };
  /** The assistant of the space, whose password is made in Asistentes. */
  assistant: { id: number; username: string } | null;
  /** The code of the next case. */
  nextCode: string;
}

/** What InstanceSetting keeps of an import that is not over: what there is to undo if it never is. */
interface ImportNote {
  origin: 'console' | 'cli';
  slug: string;
  name: string;
  /** The accounts it made. */
  users: number[];
  /** The last sign of it, in ms. */
  beat: number;
}

const NOTE_PREFIX = 'spaceImport:';
const noteKey = (spaceId: number): string => `${NOTE_PREFIX}${spaceId}`;
const noteValue = (note: ImportNote) => note as unknown as Prisma.InputJsonObject;
const noteOf = (value: Prisma.JsonValue) => value as unknown as ImportNote;

/** An import that has its space, and has to be filled (`SpaceImporter.fill`). */
export interface ImportWork {
  spaceId: number;
  plan: ImportPlan;
  mapper: RowMapper;
  note: ImportNote;
  options: ImportOptions;
  files: number;
  missingFiles: number;
  damagedFiles: number;
  logoHash: string | null;
}

/** A MIME type as a browser declares one: anything else would not go in the header of a download. */
const MIME = /^[\w!#$&^.+-]{1,100}\/[\w!#$&^.+-]{1,100}(?:; ?[\w-]{1,40}=[\w.-]{1,40})?$/;

/**
 * Makes a space from a source, a package or a backup of v1 alike (docs/multi-tenant.md 6.2). The space is
 * `IMPORTING` from its first moment to its last: nobody is in it, and its slug and its name are taken. The
 * rows go in by batches, each a transaction of that space alone, so neither a mistake here nor anything in the
 * source reaches another one. Every id is a new one (`RowMapper`) and so is the name of every file; the
 * numbers of the cases, the dates and the authors are the ones they had.
 *
 * What fails halfway, or is cancelled, leaves nothing: the space is marked as deleted and purged
 * (`SpacePurge`), and the accounts the import made go after it. A note in InstanceSetting says what there is
 * to undo, for another process if this one ends first (`recover`): the next start of the API, or, when it was of
 * the command line, whoever looks once it has been silent for `SILENCE_MS`. The one thing that stays is that the
 * spaces that numbered their cases by id do it by their counter from then on, as with any second space.
 */
@Injectable()
export class SpaceImporter {
  private readonly logger = new Logger(SpaceImporter.name);

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly provisioner: SpaceProvisioner,
    private readonly planner: ImportPlanner,
    private readonly audit: AuditService,
    private readonly events: EventsService,
    private readonly purge: SpacePurge,
  ) {}

  /** Imports the source into a new space: `begin`, and then `fill`. */
  async import(options: ImportOptions): Promise<ImportResult> {
    return this.fill(await this.begin(options));
  }

  /**
   * Fills the space of `work` and opens it. Throws the failure of anything once everything is undone, or at once
   * when the signal says that the process ends (`ImportStopped`): the next start undoes it.
   */
  async fill(work: ImportWork): Promise<ImportResult> {
    const { options } = work;
    try {
      await this.catalogs(work);
      await this.cases(work);
      return await this.finish(work);
    } catch (error) {
      if (options.signal?.reason instanceof ImportStopped) throw error;
      const reason = options.signal?.aborted ? 'cancelled' : error instanceof PackageError ? 'invalid' : 'error';
      await this.undo(work.spaceId, reason, options.actor).catch((failure: unknown) => {
        this.logger.error(
          `No se pudo deshacer la importación del espacio ${work.spaceId}. Se intenta otra vez en el próximo arranque.`,
          failure instanceof Error ? failure.stack : String(failure),
        );
      });
      throw error;
    }
  }

  /**
   * Undoes the imports that some process left halfway: the ones of the console when `console` says that it is the
   * API that starts, and the ones of the command line that have given no sign for a while. Answers how many.
   */
  async recover({ console }: { console: boolean }): Promise<number> {
    const notes = await this.prisma.instanceSetting.findMany({ where: { key: { startsWith: NOTE_PREFIX } }, orderBy: { key: 'asc' } });
    let undone = 0;
    for (const { key, value } of notes) {
      const { origin, beat, slug } = noteOf(value);
      if (origin === 'console' ? !console : Date.now() - beat < SILENCE_MS) continue;
      this.logger.warn(`La importación del espacio «${slug}» no terminó. Se deshace lo que dejó.`);
      await this.undo(Number(key.slice(NOTE_PREFIX.length)), 'restart', SYSTEM_ACTOR);
      undone += 1;
    }
    return undone;
  }

  /** 409 while a space is being imported, for who can say so before asking anything. `begin` looks again. */
  refuseAnother(): Promise<void> {
    return this.refuseWhileImporting(this.prisma);
  }

  /**
   * The one in progress may be of a command line that was killed, and nobody can tell until it has been silent
   * for `SILENCE_MS`: the text says when that is.
   */
  private async refuseWhileImporting(db: Pick<ScopedTx | TenantPrisma, 'space' | 'instanceSetting'>): Promise<void> {
    if ((await db.space.count({ where: { status: SpaceStatus.IMPORTING, deletedAt: null } })) === 0) return;
    const notes = await db.instanceSetting.findMany({ where: { key: { startsWith: NOTE_PREFIX } } });
    const note = notes.map(({ value }) => noteOf(value)).find(({ origin }) => origin === 'cli');
    if (!note) throw new ConflictException(ONE_AT_A_TIME_MESSAGE);
    const minutes = Math.max(1, Math.ceil((note.beat + SILENCE_MS - Date.now()) / 60_000));
    throw new ConflictException(
      `La línea de comandos está importando el espacio «${note.name}». Espera a que termine. Si se interrumpió, lo que dejó se borra solo: inténtalo otra vez en ${minutes === 1 ? '1 minuto' : `${minutes} minutos`}.`,
    );
  }

  /**
   * Makes the space, its roles and who is in it, with the note that lets all of it be undone: the whole of it or
   * nothing. What cannot be done is said here, a 400 or a 409 of the answers: they can be given again.
   */
  async begin(options: ImportOptions): Promise<ImportWork> {
    const { source, inspection, answers, origin, actor, signal } = options;
    signal?.throwIfAborted();
    await refuseFullDisk(uploadDir(), inspection.files.bytes, 'los adjuntos del archivo');
    // The id first: the transaction runs in the space it makes. As the console, for the command line has no request.
    const [{ id: spaceId }] = await asConsole(() => this.prisma.$queryRaw<{ id: number }[]>`SELECT nextval(pg_get_serial_sequence('"Space"', 'id'))::int AS id`);
    const create = async (tx: ScopedTx): Promise<ImportWork> => {
      await (options.authorize ?? holdConsole)(tx);
      if (skipsRowSecurity(await readDatabaseRole(tx))) throw new ConflictException(NO_ROW_SECURITY_MESSAGE);
      await this.refuseWhileImporting(tx);
      const plan = await this.planner.plan(tx, inspection, answers);
      const { slug, name } = plan;
      await refuseTakenName(tx, spaceId, name);
      await tx.space.create({ data: { id: spaceId, slug, name, status: SpaceStatus.IMPORTING, lastTicketNumber: 0 } });
      await this.provisioner.fill(spaceId);

      const mapper = new RowMapper(spaceId);
      await roles(tx, spaceId, mapper, plan, inspection);
      const created = await accounts(tx, mapper, plan.users, source.facts);
      await memberships(tx, spaceId, mapper, plan.users, inspection);
      const note: ImportNote = { origin, slug, name, users: created, beat: Date.now() };
      await tx.instanceSetting.create({ data: { key: noteKey(spaceId), value: noteValue(note) } });
      const counts = { cases: inspection.counts.Ticket, users: inspection.counts.User };
      const details = { slug, name, source: source.facts.kind, from: source.facts.space?.name ?? null, ...counts };
      await this.audit.record(tx, { action: 'space.import_started', actor, target: { type: 'space', id: spaceId }, details });
      // Last, as in `AdminSpacesService.create`. And now, not at the end: the cases of the import take ids of the
      // sequence that a space that numbers by id takes its numbers from.
      await switchToCounters(tx);
      return { spaceId, plan, mapper, note, options, files: 0, missingFiles: 0, damagedFiles: 0, logoHash: null };
    };
    try {
      return await this.inSpace(spaceId, create);
    } catch (error) {
      if (violatesUnique(error, 'Space', 'slug')) throw new ConflictException('Ya existe un espacio con ese identificador.');
      throw violatesUnique(error, 'User', 'username') ? new ConflictException(USERNAME_TAKEN_MESSAGE) : error;
    }
  }

  private async catalogs(work: ImportWork): Promise<void> {
    const { spaceId, mapper, options } = work;
    const { source, inspection } = options;
    options.onProgress?.({ step: 'space', done: 0, total: 1 });
    await this.copy(work, 'Company', ROWS_PER_BATCH);
    await this.copy(work, 'Assignee', ROWS_PER_BATCH, undefined, await this.memberLinks(work));
    await this.copy(work, 'SupportType', ROWS_PER_BATCH);
    await this.newIds(work, 'SystemModule');
    for (const level of modulesByLevel(inspection.modules)) await this.batch(work, (tx) => insert(tx, 'SystemModule', level.map((row) => mapper.row('SystemModule', row))));

    await this.batch(work, async (tx) => {
      for await (const { priority, hours } of source.rows('SlaPolicy')) {
        // The space starts with the hours every one starts with, and keeps them where these are none that it could save.
        if (hours < 1 || hours > SLA_HOURS_MAX) continue;
        await tx.slaPolicy.update({ where: { spaceId_priority: { spaceId, priority } }, data: { hours } });
      }
      for await (const { key, value, updatedAt } of source.rows('Setting')) {
        if (key === LOGO_SETTING) {
          work.logoHash = usableLogo(value);
          // Everyone gets to see the logo, also who has not logged in: one that is no image stays out.
          if (!work.logoHash) continue;
        }
        if (!canBeSetting(key, value)) continue;
        await tx.setting.create({ data: { spaceId, key, value, updatedAt: new Date(updatedAt) } });
      }
      for await (const { provider, baseUrl, model, updatedAt } of source.rows('AiProviderConfig')) {
        if (!isProviderId(provider)) continue;
        // Inactive and without a key: whoever administers the new space gives it one, or not.
        await tx.aiProviderConfig.create({ data: { spaceId, provider, baseUrl: cleanBaseUrl(baseUrl), model, active: false, updatedAt: new Date(updatedAt) } });
      }
    });
    options.onProgress?.({ step: 'space', done: 1, total: 1 });
  }

  /** The cases, and then what hangs from them. */
  private async cases(work: ImportWork): Promise<void> {
    await this.copy(work, 'Ticket', CASES_PER_BATCH, 'cases');
    await this.copy(work, 'TicketAssignee', ROWS_PER_BATCH);
    await this.copy(work, 'TicketSupportType', ROWS_PER_BATCH);
    await this.copy(work, 'TicketNote', CASES_PER_BATCH, 'notes');
    await this.attachments(work);
    await this.copy(work, 'TicketHistory', ROWS_PER_BATCH, 'history');
    await this.preferences(work);
  }

  /**
   * The rows of `table` as they are, with their new ids, and as `adjust` leaves them. `step` says how far it
   * got.
   */
  private async copy(work: ImportWork, table: TableName, size: number, step?: ImportProgress['step'], adjust: (row: Row) => Row = (row) => row): Promise<void> {
    const { mapper, options } = work;
    const total = options.inspection.counts[table];
    await this.newIds(work, table);
    let done = 0;
    if (step) options.onProgress?.({ step, done, total });
    for await (const rows of batches(options.source.rows(table), size)) {
      const data = rows.map((row) => adjust(mapper.row(table, row)));
      await this.batch(work, (tx) => insert(tx, table, data));
      done += rows.length;
      if (step) options.onProgress?.({ step, done, total });
    }
    if (!NAMED.has(table)) mapper.forget(table);
  }

  /**
   * A responsible as the new space can hold it: linked to an account with a membership of it, or to nobody
   * (`Assignee.userId`, whose key the database checks). A user linked in the source was a member there, and
   * `memberships` gives them one here; the one that has none, which only a package made by hand can bring, loses
   * the link and not the space. So does the one linked to the user who is the assistant of the new space, which
   * has a membership too: it attends no case, and the API refuses that link (`ASSISTANT_REFUSED`). The answers
   * may make the assistant of an ordinary member of the source, and a package made by hand may link the one it had.
   */
  private async memberLinks(work: ImportWork): Promise<(row: Row) => Row> {
    const { spaceId, plan, mapper } = work;
    const members = await this.batch(work, (tx) => tx.membership.findMany({ where: { spaceId }, select: { userId: true } }));
    const linkable = new Set(members.map(({ userId }) => userId));
    const assistant = plan.users.find((user) => user.assistant);
    if (assistant) linkable.delete(mapper.id('User', assistant.source.id));
    return (row) => (row.userId === null || linkable.has(row.userId as number) ? row : { ...row, userId: null });
  }

  /**
   * The attachments: each file first, under a name of its own in the folder of the new space (the one it had never
   * makes a path), and then the rows of those files, with what each one weighs. One without a file keeps its row, as
   * it was in the source.
   */
  private async attachments(work: ImportWork): Promise<void> {
    const { spaceId, mapper, options } = work;
    const { source, signal } = options;
    const total = options.inspection.counts.Attachment;
    await this.newIds(work, 'Attachment');
    await mkdir(spaceUploadDir(spaceId), { recursive: true });
    let done = 0;
    let data: Record<string, unknown>[] = [];
    let bytes = 0;
    const store = async (): Promise<void> => {
      const rows = data;
      if (rows.length) await this.batch(work, (tx) => insert(tx, 'Attachment', rows));
      data = [];
      bytes = 0;
    };
    options.onProgress?.({ step: 'files', done, total });
    for await (const row of source.rows('Attachment')) {
      signal?.throwIfAborted();
      const name = storedName(row.filename);
      const file = await source.file(row.storedName);
      if (file) {
        await pipeline(file.read(), createWriteStream(storedFilePath(spaceId, name), { flags: 'wx' }), { signal });
        bytes += file.bytes;
        work.files += 1;
        if (file.bytes !== row.size) work.damagedFiles += 1;
      } else work.missingFiles += 1;
      data.push({ ...mapper.row('Attachment', row), storedName: name, size: file?.bytes ?? row.size, mime: MIME.test(row.mime) ? row.mime : 'application/octet-stream' });
      if (data.length >= FILES_PER_BATCH || bytes >= FILE_BYTES_PER_BATCH) await store();
      options.onProgress?.({ step: 'files', done: ++done, total });
    }
    await store();
    mapper.forget('Attachment');
  }

  /**
   * What each user chose for their screens, with the text of its JSON as it was: Prisma would write its numbers
   * another way (`PreferencesService`). Not the last alert they read, which a package may have (`NOT_IN_PACKAGE`).
   */
  private async preferences(work: ImportWork): Promise<void> {
    const { spaceId, mapper, options } = work;
    for await (const all of batches(options.source.rows('UserPreference'), ROWS_PER_BATCH)) {
      const rows = all.filter(({ key }) => key !== READ_KEY);
      const users = rows.map(({ userId }) => mapper.id('User', userId));
      const [keys, values, times] = [rows.map(({ key }) => key), rows.map(({ value }) => value), rows.map(({ updatedAt }) => updatedAt)];
      await this.batch(
        work,
        (tx) => tx.$executeRaw`
          INSERT INTO "UserPreference" ("userId", "spaceId", "key", "value", "updatedAt")
          SELECT p."userId", ${spaceId}::int, p."key", p."value"::json, p."updatedAt"::timestamptz AT TIME ZONE 'UTC'
          FROM unnest(${users}::int[], ${keys}::text[], ${values}::text[], ${times}::text[]) AS p("userId", "key", "value", "updatedAt")`,
      );
    }
  }

  /** Opens the space to who is in it, and says it is done. */
  private async finish(work: ImportWork): Promise<ImportResult> {
    const { spaceId, plan, mapper, options, files, missingFiles, damagedFiles, logoHash } = work;
    const { source, inspection, actor } = options;
    const { slug, name } = plan;
    const cases = inspection.counts.Ticket;
    options.onProgress?.({ step: 'finishing', done: 0, total: 1 });
    const lastTicketNumber = Math.max(source.facts.lastTicketNumber, inspection.lastNumber);
    const created = plan.users.filter(({ linked }) => !linked);
    const linked = new Map(plan.users.flatMap((user) => (user.linked ? [[user.linked.id, user.linked.username]] : [])));
    await this.batch(work, async (tx) => {
      await tx.space.update({ where: { id: spaceId }, data: { status: SpaceStatus.ACTIVE, lastTicketNumber, logoHash } });
      await tx.instanceSetting.deleteMany({ where: { key: noteKey(spaceId) } });
      for (const { source: user, username, assistant } of created) {
        const target = { type: 'user', id: mapper.id('User', user.id) } as const;
        await this.audit.record(tx, { action: 'user.created', actor, target, details: { username: username!, name: user.name, ...(assistant && { assistant: true as const }) } });
      }
      const members = await tx.membership.findMany({
        where: { spaceId, userId: { in: [...linked.keys()] }, removedAt: null },
        select: { userId: true, role: { select: { id: true, name: true } } },
        orderBy: { userId: 'asc' },
      });
      for (const { userId, role } of members) {
        const details = { username: linked.get(userId)!, role: { id: role.id, name: role.name } };
        await this.audit.record(tx, { action: 'memberships.added', actor, target: { type: 'user', id: userId }, details });
      }
      const counts = { cases, attachments: files, missingFiles, damagedFiles, usersCreated: created.length, usersLinked: linked.size };
      const details = { slug, name, source: source.facts.kind, from: source.facts.space?.name ?? null, ...counts };
      await this.audit.record(tx, { action: 'space.import_completed', actor, target: { type: 'space', id: spaceId }, details });
    });
    // Whoever has the web open sees the new space in their list.
    for (const userId of linked.keys()) this.events.membershipChanged({ userId, spaceId });
    this.logger.log(`Se importó el espacio «${name}» (${slug}): casos ${cases}, adjuntos ${files}.`);
    options.onProgress?.({ step: 'finishing', done: 1, total: 1 });

    const assistant = created.find((user) => user.assistant);
    const toUse = created.filter(({ action }) => action === 'create');
    return {
      space: { id: spaceId, slug, name },
      cases,
      attachments: files,
      missingFiles,
      damagedFiles,
      users: {
        created: toUse.length,
        createdInactive: created.length - toUse.length,
        linked: linked.size,
        withoutPassword: toUse.flatMap((user) => (user.assistant || passwordOf(user, source.facts) ? [] : [user.username!])),
      },
      assistant: assistant ? { id: mapper.id('User', assistant.source.id), username: assistant.username! } : null,
      nextCode: ticketCode(lastTicketNumber + 1),
    };
  }

  /**
   * Takes out everything an import left, whatever it got to do: marks the space as deleted, so that its purge
   * takes its rows and its files, and then deletes the accounts it made, unless somebody put them in another
   * space or made them superadmins meanwhile. What it does not get to do, the next start does.
   */
  private async undo(spaceId: number, reason: ImportFailureReason, actor?: AuditActor): Promise<void> {
    const row = await this.prisma.instanceSetting.findUnique({ where: { key: noteKey(spaceId) } });
    if (!row) return;
    const { slug, name, users } = noteOf(row.value);
    await this.inSpace(spaceId, async (tx) => {
      const { count } = await tx.space.updateMany({ where: { id: spaceId, status: SpaceStatus.IMPORTING, deletedAt: null }, data: { deletedAt: new Date() } });
      if (count === 0) return;
      await this.audit.record(tx, { action: 'space.import_failed', actor, target: { type: 'space', id: spaceId }, details: { slug, name, reason } });
    });
    this.purge.start(spaceId);
    await this.purge.settled();
    await this.inSpace(spaceId, async (tx) => {
      // The purge says in the log why it could not, and tries again later: the note stays, for the accounts.
      if ((await tx.space.count({ where: { id: spaceId } })) > 0) return;
      await tx.$executeRaw`
        DELETE FROM "User" u WHERE u."id" = ANY(${users}::int[]) AND NOT u."isSuperadmin" AND app_user_other_spaces(u."id", ${spaceId}::int) = 0`;
      await tx.instanceSetting.deleteMany({ where: { key: noteKey(spaceId) } });
    });
  }

  /** New ids for the rows of `table`, in the order of the ones they had: what is read by id comes in the same order. */
  private async newIds(work: ImportWork, table: TableName): Promise<void> {
    const ids = work.options.inspection.ids[table];
    if (!ids) return;
    for (let from = 0; from < ids.length; from += IDS_PER_BATCH) {
      const some = ids.subarray(from, from + IDS_PER_BATCH);
      const fresh = await this.batch(work, (tx) => nextIds(tx, table, some.length));
      some.forEach((id, index) => work.mapper.set(table, id, fresh[index]));
    }
  }

  /** One transaction of the import, while its space is there to be filled, and now and then a sign that it goes on. */
  private batch<T>({ spaceId, note, options }: ImportWork, work: (tx: ScopedTx) => Promise<T>): Promise<T> {
    options.signal?.throwIfAborted();
    return this.inSpace(spaceId, async (tx) => {
      if ((await tx.space.count({ where: { id: spaceId, status: SpaceStatus.IMPORTING, deletedAt: null } })) === 0) {
        throw new Error(`El espacio ${spaceId} ya no se está importando: otro proceso dio esta importación por terminada.`);
      }
      if (Date.now() - note.beat > BEAT_MS) {
        note.beat = Date.now();
        await tx.instanceSetting.update({ where: { key: noteKey(spaceId) }, data: { value: noteValue(note) } });
      }
      return work(tx);
    });
  }

  /** One transaction in the space `spaceId`, as the console: the accounts, the state of the space and its notes are only of the console. */
  private inSpace<T>(spaceId: number, work: (tx: ScopedTx) => Promise<T>): Promise<T> {
    return withSpace(spaceId, () => this.prisma.tenantTransaction(work, { timeout: BATCH_TIMEOUT_MS }), { console: true });
  }
}

/** The system roles of the source are the ones of the new space, and the ones its team made are made again. */
async function roles(tx: ScopedTx, spaceId: number, mapper: RowMapper, plan: ImportPlan, inspection: Inspection): Promise<void> {
  const own = await tx.spaceRole.findMany({ where: { spaceId }, select: { id: true, systemKey: true } });
  const system = new Map(own.map(({ id, systemKey }) => [systemKey, id]));
  for (const { id, systemKey } of inspection.roles) if (systemKey) mapper.set('SpaceRole', id, system.get(systemKey)!);
  if (!plan.roles.length) return;
  const ids = await nextIds(tx, 'SpaceRole', plan.roles.length);
  plan.roles.forEach((role, index) => mapper.set('SpaceRole', role.sourceId, ids[index]));
  await tx.spaceRole.createMany({
    data: plan.roles.map(({ name, nameKey, permissions }, index) => ({ id: ids[index], spaceId, name, nameKey, permissions: permissions.map(permissionValue) })),
  });
}

/**
 * Makes the accounts of the plan, and answers their ids. None is ever a superadmin, whatever the source says, and
 * the only assistant is the one that was chosen for the new space (docs/multi-tenant.md 6.2).
 */
async function accounts(tx: ScopedTx, mapper: RowMapper, users: readonly PlannedUser[], facts: SourceFacts): Promise<number[]> {
  for (const { source, linked } of users) if (linked) mapper.set('User', source.id, linked.id);
  const made = users.filter(({ linked }) => !linked);
  if (!made.length) return [];
  const ids = await nextIds(tx, 'User', made.length);
  const data = made.map((user, index): Prisma.UserCreateManyInput => {
    const { source, username, assistant } = user;
    const passwordHash = passwordOf(user, facts);
    mapper.set('User', source.id, ids[index]);
    return {
      id: ids[index],
      username: username!,
      name: source.name.trim() || username!,
      passwordHash,
      isSuperadmin: false,
      isAssistant: assistant,
      // Whoever gives a password to one without it gives them the first one.
      mustChangePassword: !assistant && (passwordHash === null || source.mustChangePassword),
      createdAt: new Date(source.createdAt),
    };
  });
  await tx.user.createMany({ data });
  return ids;
}

/** Who is in the new space, and as what (`UserAction`). */
async function memberships(tx: ScopedTx, spaceId: number, mapper: RowMapper, users: readonly PlannedUser[], inspection: Inspection): Promise<void> {
  const agent = await tx.spaceRole.findUniqueOrThrow({ where: { spaceId_systemKey: { spaceId, systemKey: SystemRole.AGENT } }, select: { id: true } });
  const data = users.flatMap(({ source, action, assistant, linked }): Prisma.MembershipCreateManyInput[] => {
    const had = inspection.memberships.get(source.id);
    // The name of a superadmin shows in every space: one who only wrote in it does not have to be put in it.
    if (linked?.superadmin && !had) return [];
    // Who was taken out of the space stays out of it, unless they are made to be used.
    const removedAt = action !== 'create' && had?.removedAt ? new Date(had.removedAt) : null;
    const was = had !== undefined && had.active && (removedAt !== null || (action === 'link' && source.active));
    return [
      {
        userId: mapper.id('User', source.id),
        spaceId,
        roleId: had && !assistant ? mapper.id('SpaceRole', had.roleId) : agent.id,
        active: action === 'create' || was,
        removedAt,
        createdAt: new Date(had?.createdAt ?? source.createdAt),
      },
    ];
  });
  if (data.length) await tx.membership.createMany({ data });
}

/** A row as Prisma writes it (`RowMapper.row`). */
type Row = Record<string, unknown>;

/** The tables whose ids the rows of other tables name. */
const NAMED: ReadonlySet<TableName> = new Set(['User', 'SpaceRole', 'Company', 'Assignee', 'SupportType', 'SystemModule', 'Ticket']);

/** What this needs of a model of the client. */
interface Model {
  createMany(args: { data: Record<string, unknown>[] }): Promise<unknown>;
}

async function insert(tx: ScopedTx, table: TableName, data: Record<string, unknown>[]): Promise<void> {
  const model = tx[`${table[0].toLowerCase()}${table.slice(1)}` as Uncapitalize<TableName>] as unknown as Model;
  await model.createMany({ data });
}

/** `count` ids of the sequence of `table`, in order. */
async function nextIds(tx: ScopedTx, table: TableName, count: number): Promise<number[]> {
  const ids = await tx.$queryRaw<{ id: number }[]>`
    SELECT nextval(pg_get_serial_sequence(${`"${table}"`}, 'id'))::int AS id FROM generate_series(1, ${count}::int) ORDER BY 1`;
  return ids.map(({ id }) => id);
}

/**
 * The hash of the password a user arrives with, when it is one of bcrypt with a cost a login can pay, and null
 * otherwise: whoever it is of is given another password. Only a package that says it has them, which is encrypted,
 * gives any, and none to the assistant, whose password is made in the console.
 */
function passwordOf({ source: { passwordHash }, assistant }: PlannedUser, facts: SourceFacts): string | null {
  if (assistant || !facts.passwords) return null;
  const cost = Number(/^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/.exec(passwordHash ?? '')?.[1] ?? 0);
  return cost >= 10 && cost <= 13 ? passwordHash : null;
}
