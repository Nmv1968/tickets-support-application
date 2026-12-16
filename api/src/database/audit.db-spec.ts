import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import type { AuditLog } from '@prisma/client';
import { SYSTEM_ACTOR } from '../audit/actions';
import { AuditService } from '../audit/audit.service';
import { testStore } from '../common/testing';
import { ensureDbRoles } from '../db-roles';
import { spaceContext } from '../spaces/space-context';
import type { SpaceStore } from '../spaces/space-context';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx, TenantPrisma } from '../spaces/tenant-prisma';
import {
  SCHEMA,
  createTestDatabase,
  describeDatabase,
  dropTestRoles,
  expectTriggerRefusal,
  failureOf,
  pgDump,
  pgRestore,
  prismaCli,
  testName,
  urlAs,
  withClient,
  withSettings,
} from './testing';
import type { TestDatabase } from './testing';

// The audit (docs/multi-tenant.md 2, 5 and phase 1E) on a real PostgreSQL: a row stays as it was
// written, whoever asks, the owner of the table included; the rows of the whole installation enter only
// through audit_insert_global, which only the role of the API may call, also after a backup is
// restored; and AuditService writes both through that role. What it writes of each event is in
// audit/audit.service.spec.ts. Run with `npm run test:db` (see database/testing.ts).

/** Creating the databases, applying every migration and the restore can take a while. */
const SLOW_MS = 300_000;

/** A secret as an installation has one, only for these tests. */
const APP_SECRET = 'secreto-de-prueba-de-auditoria-'.padEnd(48, 'x');

/** The image of the backups of an installation, as the fixture of v1 says it. */
const { postgres } = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'e2e', 'fixtures', 'v1', 'fixture.json'), 'utf8')) as { postgres: { image: string } };

const IMMUTABLE = (operation: string) => `La auditoría no se puede cambiar ni borrar (${operation} en "AuditLog").`;

describeDatabase(__filename, 'the audit', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables, a superuser. */
  let owner: PrismaClient;
  /** The role the API connects as, and TenantPrisma over it. */
  let app: PrismaClient;
  let appUrl: string;
  let prisma: TenantPrisma;
  let audit: AuditService;
  const APP = testName('auditapp');
  /** Another user of the same server, with nothing to do with the API. */
  const OTHER = testName('auditother');

  beforeAll(async () => {
    db = await createTestDatabase('audit');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);

    appUrl = await ensureDbRoles({ DIRECT_DATABASE_URL: db.url, APP_DB_USER: APP, APP_SECRET });
    await dropTestRoles([OTHER]);
    await withSettings(
      db.url,
      { role: OTHER },
      (admin) => admin.$executeRaw`
      DO $$ BEGIN EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', current_setting('test.role'), 'clave-del-otro'); END $$`,
    );
    owner = new PrismaClient({ datasourceUrl: db.url });
    app = new PrismaClient({ datasourceUrl: appUrl });
    prisma = createTenantPrisma(app, createScopedPrisma(app));
    audit = new AuditService(prisma);
  }, SLOW_MS);

  // The roles of the server go last: one with grants in a database cannot be dropped while it exists.
  afterAll(async () => {
    await Promise.all([owner, app].map((client) => client?.$disconnect()));
    await db?.drop();
    await dropTestRoles([APP, OTHER]);
  }, SLOW_MS);

  afterEach(() => jest.restoreAllMocks());

  /** Every row of the audit, the last one first. Nothing deletes them between two tests: each looks at the ones it wrote. */
  const last = async (count: number): Promise<AuditLog[]> => owner.auditLog.findMany({ orderBy: { id: 'desc' }, take: count });
  const rows = (): Promise<number> => owner.auditLog.count();

  /** A row of the space 1, as a role with INSERT writes it. */
  const row = { spaceId: 1, spaceSlug: 'principal', actorUsername: 'ana', action: 'ticket.deleted', details: { code: 'SOP-00007' } };
  const added = (): Promise<AuditLog> => owner.auditLog.create({ data: row });

  /** Calls the function of the global rows on `client`, as AuditService does. */
  const insertGlobal = (client: Pick<PrismaClient, '$executeRaw'>, action: string, dedupeKey: string | null = null) =>
    client.$executeRaw`SELECT audit_insert_global(NULL, NULL, 'system', false, ${action}::text, NULL, NULL, '{"a": 1}'::jsonb, NULL, NULL, ${dedupeKey}::text)`;

  /** The SQLSTATE of PostgreSQL a raw statement failed with. */
  const sqlState = async (work: Promise<unknown>): Promise<unknown> => ((await failureOf(work)).meta as { code?: string } | undefined)?.code;

  /** Runs `work` as a request of Ana, in the space 1. */
  const asAna = <T>(work: () => T | Promise<T>, more: Partial<SpaceStore> = {}): Promise<T> => {
    const actor = { id: 2, username: 'ana', asSuperadmin: false };
    return spaceContext.run(testStore(1, { userId: 2, actor, ip: '10.0.0.7', userAgent: 'Navegador/1.0', ...more }), async () => await work());
  };

  describe('a row', () => {
    // The role of the API has no right to try (db-roles.ts); the owner, who has every right, meets the trigger.
    it('is not changed, deleted nor truncated by the role of the API', async () => {
      const { id } = await added();

      for (const statement of [
        Prisma.sql`UPDATE "AuditLog" SET "actorUsername" = 'otro' WHERE "id" = ${id}`,
        Prisma.sql`DELETE FROM "AuditLog" WHERE "id" = ${id}`,
        Prisma.sql`TRUNCATE "AuditLog"`,
      ]) {
        expect(await sqlState(app.$executeRaw(statement))).toBe('42501');
      }

      expect(await owner.auditLog.findUniqueOrThrow({ where: { id } })).toMatchObject(row);
    });

    it('is not changed, deleted nor truncated by the owner of the table either', async () => {
      const { id } = await added();

      await expectTriggerRefusal(owner.auditLog.update({ where: { id }, data: { actorUsername: 'otro' } }), IMMUTABLE('UPDATE'));
      await expectTriggerRefusal(owner.auditLog.deleteMany({ where: { id } }), IMMUTABLE('DELETE'));
      expect(await failureOf(owner.$executeRaw`TRUNCATE "AuditLog" CASCADE`)).toMatchObject({ meta: { code: '23514', message: `ERROR: ${IMMUTABLE('TRUNCATE')}` } });

      expect(await owner.auditLog.findUniqueOrThrow({ where: { id } })).toMatchObject(row);
    });

    // What a restore or a replication sets to skip the triggers, which a superuser may.
    it('is not either with session_replication_role = replica, which skips the triggers that are only enabled', async () => {
      const { id } = await added();
      const asReplica = (statement: Prisma.Sql) => owner.$transaction([owner.$executeRaw`SET LOCAL session_replication_role = replica`, owner.$executeRaw(statement)]);

      for (const statement of [
        Prisma.sql`UPDATE "AuditLog" SET "actorUsername" = 'otro' WHERE "id" = ${id}`,
        Prisma.sql`DELETE FROM "AuditLog" WHERE "id" = ${id}`,
        Prisma.sql`TRUNCATE "AuditLog"`,
      ]) {
        expect(await sqlState(asReplica(statement))).toBe('23514');
      }
      expect(await owner.auditLog.count({ where: { id } })).toBe(1);

      const triggers = await owner.$queryRaw`
        SELECT tgname AS name, tgenabled::text AS enabled FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND NOT tgisinternal ORDER BY 1`;
      expect(triggers).toEqual([
        { name: 'AuditLog_global_row', enabled: 'A' },
        { name: 'AuditLog_immutable', enabled: 'A' },
        { name: 'AuditLog_no_truncate', enabled: 'A' },
      ]);
    });

    // No foreign keys: a space or a user that goes away neither takes its rows nor waits for them.
    it('stays, with the names it had, when its space and its user go away', async () => {
      const space = await owner.space.create({ data: { id: 77, slug: 'se-va', name: 'Se va', lastTicketNumber: 0 } });
      const user = await owner.user.create({ data: { username: 'se-va', name: 'Se va' } });
      const { id } = await owner.auditLog.create({ data: { ...row, spaceId: space.id, spaceSlug: space.slug, actorUserId: user.id, actorUsername: user.username } });

      await owner.space.delete({ where: { id: space.id } });
      await owner.user.delete({ where: { id: user.id } });

      expect(await owner.auditLog.findUnique({ where: { id } })).toMatchObject({ spaceId: 77, spaceSlug: 'se-va', actorUserId: user.id, actorUsername: 'se-va' });
    });
  });

  describe('a row of the whole installation', () => {
    it('is refused to the role of the API by itself, with every way to write one', async () => {
      const before = await rows();

      expect(await sqlState(app.$executeRaw`INSERT INTO "AuditLog" ("actorUsername", "action") VALUES ('ana', 'seed.superadmin_restored')`)).toBe('42501');
      expect(JSON.stringify(await failureOf(app.auditLog.createMany({ data: [{ ...row, spaceId: null }, row] })))).toContain('solo entra por audit_insert_global');

      expect(await rows()).toBe(before);
    });

    it('enters through audit_insert_global, once for each dedupeKey', async () => {
      const before = await rows();

      await insertGlobal(app, 'seed.superadmin_restored');
      for (let i = 0; i < 2; i++) await insertGlobal(app, 'seed.assistant_reset', 'una-vez');

      expect(await rows()).toBe(before + 2);
      const [once, first] = await last(2);
      expect(first).toMatchObject({ spaceId: null, spaceSlug: null, actorUserId: null, actorUsername: 'system', action: 'seed.superadmin_restored', details: { a: 1 } });
      expect(once).toMatchObject({ action: 'seed.assistant_reset', dedupeKey: 'una-vez' });
      // In UTC, as Prisma writes every date, whatever the time zone of the server is.
      expect(Math.abs(first.createdAt.getTime() - Date.now())).toBeLessThan(60_000);
    });

    it('is dated in UTC in a session with another time zone', async () => {
      await app.$transaction([app.$executeRaw`SET LOCAL TIME ZONE 'America/Guayaquil'`, insertGlobal(app, 'seed.superadmin_restored')]);

      expect(Math.abs((await last(1))[0].createdAt.getTime() - Date.now())).toBeLessThan(60_000);
    });

    // SECURITY DEFINER: it runs with the rights of the owner, on the table of the installation and no other.
    it('goes to the real table, although who calls it puts another AuditLog before it', async () => {
      const before = await rows();

      const inTheirs = await app.$transaction(async (tx) => {
        await tx.$executeRaw`CREATE TEMPORARY TABLE "AuditLog" (LIKE public."AuditLog" INCLUDING ALL) ON COMMIT DROP`;
        await insertGlobal(tx, 'seed.superadmin_restored');
        return tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM pg_temp."AuditLog"`;
      });

      expect(inTheirs).toEqual([{ count: 0 }]);
      expect(await rows()).toBe(before + 1);
    });
  });

  describe('AuditService, through the role of the API', () => {
    it('writes the row of a change with the slug of its space, who did it and where from, in its transaction', async () => {
      const company = await asAna(() =>
        prisma.tenantTransaction(async (tx) => {
          const made = await tx.company.create({ data: { name: 'Acme', sortKey: 'acme' } });
          await audit.record(tx, { action: 'catalog.company.created', target: { type: 'company', id: made.id }, details: { name: 'Acme', active: true } });
          return made;
        }),
      );

      const { slug } = await owner.space.findUniqueOrThrow({ where: { id: 1 } });
      expect(await last(1)).toEqual([
        {
          id: expect.any(BigInt) as bigint,
          createdAt: expect.any(Date) as Date,
          spaceId: 1,
          spaceSlug: slug,
          actorUserId: 2,
          actorUsername: 'ana',
          asSuperadmin: false,
          action: 'catalog.company.created',
          targetType: 'company',
          targetId: String(company.id),
          details: { name: 'Acme', active: true },
          ip: '10.0.0.7',
          userAgent: 'Navegador/1.0',
          dedupeKey: null,
        },
      ]);
    });

    // Both or neither, also for a row of the whole installation, which the function writes as the owner.
    it('leaves no row of a change that is undone', async () => {
      const before = await rows();

      const undone = asAna(() =>
        prisma.tenantTransaction(async (tx) => {
          await audit.record(tx, { action: 'ticket.deleted', details: { code: 'SOP-00007' } });
          await audit.record(tx, { action: 'auth.password_changed' });
          await tx.company.create({ data: { name: 'Beta', sortKey: 'beta' } });
          // The name is taken: a 409.
          await tx.company.create({ data: { name: 'Beta', sortKey: 'beta' } });
        }),
      );

      await expect(undone).rejects.toMatchObject({ code: 'P2002' });
      expect(await rows()).toBe(before);
      expect(await owner.company.count({ where: { sortKey: 'beta' } })).toBe(0);
    });

    it('writes a row with a dedupeKey once, in a space too', async () => {
      const before = await rows();

      for (let i = 0; i < 2; i++) {
        await asAna(() => prisma.tenantTransaction((tx) => audit.record(tx, { action: 'ticket.deleted', details: { code: 'SOP-00008' }, dedupeKey: 'borrado-8' })));
      }

      expect(await rows()).toBe(before + 1);
    });

    it('writes what is not a change after the request, with its copies in the spaces of the user', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await owner.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
      const before = await rows();

      await asAna(() => {
        const event = { action: 'auth.login_failed', target: { type: 'user', id: 2 }, details: { username: 'ana', reason: 'wrong_password' } } as const;
        audit.recordDetached({ ...event, actor: SYSTEM_ACTOR }, () => Promise.resolve([1, 2]));
      });
      await audit.onApplicationShutdown();

      expect(error).not.toHaveBeenCalled();
      expect(await rows()).toBe(before + 3);
      const written = (await last(3)).reverse();
      expect(written.map(({ spaceId, spaceSlug, ip }) => ({ spaceId, spaceSlug, ip }))).toEqual([
        { spaceId: null, spaceSlug: null, ip: '10.0.0.7' },
        { spaceId: 1, spaceSlug: (await owner.space.findUniqueOrThrow({ where: { id: 1 } })).slug, ip: '10.0.0.7' },
        { spaceId: 2, spaceSlug: 'espacio-2', ip: '10.0.0.7' },
      ]);
    });

    // What a superadmin does to a user from the console, from no space: the administrators of each of their spaces see it.
    it('writes a change of no space with a copy in each space it is told, all of them or none, and goes on in none', async () => {
      const before = await rows();
      const console = testStore(null, { console: true, userId: 2, actor: { id: 2, username: 'ana', asSuperadmin: true }, ip: '10.0.0.7' });
      const reset = (after: (tx: ScopedTx) => Promise<unknown>): Promise<unknown> =>
        spaceContext.run(console, async () =>
          prisma.tenantTransaction(async (tx) => {
            await audit.record(tx, { action: 'user.password_reset', target: { type: 'user', id: 7 }, details: { username: 'beto' } }, [1, 2]);
            return after(tx);
          }),
        );

      const left = await reset(async (tx) => ({
        store: spaceContext.getStore()?.spaceId,
        database: await tx.$queryRaw`SELECT current_setting('app.space_id', true) AS space, current_setting('app.console', true) AS console`,
      }));
      expect(left).toEqual({ store: null, database: [{ space: '', console: 'on' }] });
      expect(await rows()).toBe(before + 3);
      const written = (await last(3)).reverse();
      const row = { action: 'user.password_reset', actorUsername: 'ana', asSuperadmin: true, targetId: '7', details: { username: 'beto' }, ip: '10.0.0.7' };
      for (const copy of written) expect(copy).toMatchObject(row);
      expect(written.map(({ spaceId, spaceSlug }) => [spaceId, spaceSlug])).toEqual([
        [null, null],
        [1, (await owner.space.findUniqueOrThrow({ where: { id: 1 } })).slug],
        [2, 'espacio-2'],
      ]);

      await expect(reset(() => Promise.reject(new Error('la cuenta no se guardó')))).rejects.toThrow('la cuenta no se guardó');
      expect(await rows()).toBe(before + 3);
    });

    // TenantPrisma filters them like any table of a space (spaces/prisma-extension.ts).
    it('reads only the rows of the space of the context', async () => {
      const found = await asAna(() => prisma.auditLog.findMany({ select: { spaceId: true } }));

      expect(found.length).toBeGreaterThan(0);
      expect(new Set(found.map(({ spaceId }) => spaceId))).toEqual(new Set([1]));
    });
  });

  // A backup does not keep who may call a function (--no-privileges), and PostgreSQL lets every role call
  // a new one: another user of the server could write rows in the audit of the installation.
  describe('audit_insert_global after restoring a backup', () => {
    let restored: TestDatabase | undefined;

    beforeAll(async () => {
      const dump = pgDump(db!, postgres.image);
      restored = await createTestDatabase('auditrestored');
      await withClient(restored.url, async (owning) => {
        await owning.$executeRaw`DROP SCHEMA public CASCADE`;
        await owning.$executeRaw`CREATE SCHEMA public`;
        // As the schema public of a new database, which every role may use.
        await owning.$executeRaw`GRANT USAGE ON SCHEMA public TO PUBLIC`;
      });
      const run = pgRestore(dump, restored, postgres.image);
      if (run.status !== 0) throw new Error(`pg_restore no pudo restaurar el respaldo (código de salida ${run.status}):\n${run.output}`);
    }, SLOW_MS);

    afterAll(() => restored?.drop(), SLOW_MS);

    const publicMay = (client: PrismaClient) =>
      client.$queryRaw<{ name: string }[]>`
        SELECT p.proname AS name FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'audit%' AND has_function_privilege('public', p.oid, 'EXECUTE') ORDER BY 1`;

    it('is for nobody but the role of the API once the API starts', async () => {
      const url = restored!.url;
      const otherUrl = urlAs(url, OTHER, 'clave-del-otro');
      const before = await withClient(url, (owning) => owning.auditLog.count());
      // Between the restore and the start, anybody: this is what the start has to mend.
      expect(await withClient(url, publicMay)).toContainEqual({ name: 'audit_insert_global' });
      await withClient(otherUrl, (other) => insertGlobal(other, 'seed.superadmin_restored'));
      expect(await withClient(url, (owning) => owning.auditLog.count())).toBe(before + 1);

      const restoredAppUrl = await ensureDbRoles({ DIRECT_DATABASE_URL: url, APP_DB_USER: APP, APP_SECRET });

      expect(await withClient(url, publicMay)).toEqual([]);
      expect(await withClient(otherUrl, (other) => sqlState(insertGlobal(other, 'seed.superadmin_restored')))).toBe('42501');
      await withClient(restoredAppUrl, (restoredApp) => insertGlobal(restoredApp, 'seed.superadmin_restored'));
      expect(await withClient(url, (owning) => owning.auditLog.count())).toBe(before + 2);
    });

    it('still runs on the table of the installation, whose rows still do not change', async () => {
      await withClient(restored!.url, async (owning) => {
        const [{ config }] = await owning.$queryRaw<{ config: string[] }[]>`SELECT proconfig AS config FROM pg_proc WHERE proname = 'audit_insert_global'`;
        expect(config).toEqual(['search_path=pg_catalog, public, pg_temp']);
        await expectTriggerRefusal(owning.auditLog.deleteMany(), IMMUTABLE('DELETE'));
      });
    });
  });
});
