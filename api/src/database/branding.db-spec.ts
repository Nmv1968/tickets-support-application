import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { BrandingService } from '../branding/branding.service';
import { inRequest, inSpace } from '../common/testing';
import { EventsService } from '../events/events.service';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The hash of the logo on its space (`Space.logoHash`, docs/multi-tenant.md 3.8 and 6.1, phase 1B)
// over a real PostgreSQL: the migration 20261209120000_spaces leaves it empty, the start of the API
// fills it in from the logo the space has, and the public address of the logo finds the space by it.
// Through TenantPrisma, as the API runs it (phase 1C): the public routes have no space, and each read
// names the space it is of. Each change of the logo leaves its row in the audit. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('logo de la empresa')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('otro logo')]);

describeDatabase(__filename, 'the hash of the logo of each space', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and looks at what was written past any policy. */
  let client: PrismaClient;
  /** The API: its role of the database, which the policies hold. */
  let api: PrismaClient;
  let prisma: TenantPrisma;
  const service = (): BrandingService => new BrandingService(prisma, new AuditService(prisma), new EventsService());
  /** Who changes the logo in space 2: the audit asks for a name. */
  const asAna = { actor: { id: 2, username: 'ana', asSuperadmin: false } };
  const hashes = async (): Promise<{ id: number; logoHash: string | null }[]> =>
    client.space.findMany({ select: { id: true, logoHash: true }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    db = await createTestDatabase('branding');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });
    api = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(api, createScopedPrisma(api));
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
  }, SLOW_MS);

  afterAll(async () => {
    await Promise.all([client, api].map((each) => each?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  // As an installation updated from v1 has it: the logo in the settings of space 1, written by v1,
  // and no hash on the space.
  it('fills in the hash of the logo v1 stored as the API starts, and finds the logo by it', async () => {
    const version = createHash('sha256').update(PNG).digest('hex').slice(0, 16);
    const value = JSON.stringify({ mime: 'image/png', version, data: PNG.toString('base64') });
    await client.setting.create({ data: { spaceId: 1, key: 'logo', value } });
    expect(await hashes()).toEqual([
      { id: 1, logoHash: null },
      { id: 2, logoHash: null },
    ]);

    // As the API starts: outside any request.
    await service().onApplicationBootstrap();

    expect(await hashes()).toEqual([
      { id: 1, logoHash: version },
      { id: 2, logoHash: null },
    ]);
    // Asked as a person who has not logged in would ask, with no space: the hash finds space 1.
    expect(await inRequest(() => service().logoByHash(version))).toEqual({ mime: 'image/png', version, data: PNG });
  });

  it('keeps the hash with each new logo and clears it with the logo, in the same transaction', async () => {
    const logo = await inSpace(2, () => service().setLogo(JPEG), asAna);
    expect((await hashes()).find((space) => space.id === 2)?.logoHash).toBe(logo.version);

    // The public address, with no space: the hash finds space 2.
    expect(await inRequest(() => service().logoByHash(logo.version))).toEqual(logo);

    await inSpace(2, () => service().removeLogo(), asAna);
    expect((await hashes()).find((space) => space.id === 2)?.logoHash).toBeNull();
    expect(await client.setting.findUnique({ where: { spaceId_key: { spaceId: 2, key: 'logo' } } })).toBeNull();
    // Both changes, with the versions only.
    expect(await client.auditLog.findMany({ select: { spaceId: true, actorUsername: true, action: true, details: true }, orderBy: { id: 'asc' } })).toEqual([
      { spaceId: 2, actorUsername: 'ana', action: 'config.branding.logo_changed', details: { before: null, after: logo.version } },
      { spaceId: 2, actorUsername: 'ana', action: 'config.branding.logo_removed', details: { before: logo.version } },
    ]);
  });

  // The logo, its hash and its row of the audit go in together, or none of them does.
  it('stores nothing of a change whose row of the audit cannot be written', async () => {
    const rows = await client.auditLog.count();

    // Without anyone to answer for it, the audit refuses the row.
    await expect(inSpace(2, () => service().setLogo(PNG))).rejects.toThrow();

    expect((await hashes()).find((space) => space.id === 2)?.logoHash).toBeNull();
    expect(await client.setting.findUnique({ where: { spaceId_key: { spaceId: 2, key: 'logo' } } })).toBeNull();
    expect(await client.auditLog.count()).toBe(rows);
  });

  // What the login page asks before there is a session (GET /branding), with no space of its own.
  it('gives the login page the logo of the only space in use, and none with more', async () => {
    const own = await inSpace(1, () => service().logo(1));
    expect(own?.mime).toBe('image/png');
    const logo = await inSpace(2, () => service().setLogo(JPEG), asAna);
    const set = (id: number, status: 'ACTIVE' | 'SUSPENDED') => client.space.update({ where: { id }, data: { status } });

    expect(await inRequest(() => service().defaultLogo())).toBeNull();
    await set(2, 'SUSPENDED');
    expect(await inRequest(() => service().defaultLogo())).toEqual(own);
    // Whichever it is: not the first one, nor the default one of the installation.
    await set(1, 'SUSPENDED');
    await set(2, 'ACTIVE');
    expect(await inRequest(() => service().defaultLogo())).toEqual(logo);
    await set(1, 'ACTIVE');
    // The one of each space, for who is in it, whatever the login page shows.
    expect(await service().logo(2)).toEqual(logo);
  });

  it('clears a hash left behind by a hand edit of the settings, and ignores a deleted space', async () => {
    await client.space.update({ where: { id: 2 }, data: { logoHash: 'aaaaaaaaaaaaaaaa' } });
    await client.setting.deleteMany({ where: { spaceId: 2 } });
    await client.space.create({ data: { id: 3, slug: 'espacio-3', name: 'Espacio 3', lastTicketNumber: 0, deletedAt: new Date(), logoHash: 'bbbbbbbbbbbbbbbb' } });

    await service().onApplicationBootstrap();

    expect((await hashes()).map((space) => space.logoHash)).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/), null, 'bbbbbbbbbbbbbbbb']);
  });
});
