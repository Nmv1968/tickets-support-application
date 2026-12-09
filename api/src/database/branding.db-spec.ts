import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { BrandingService } from '../branding/branding.service';
import type { PrismaService } from '../prisma.service';
import { setCurrentSpaceId } from '../spaces/current-space';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The hash of the logo on its space (`Space.logoHash`, docs/multi-tenant.md 3.8 and 6.1, phase 1B)
// over a real PostgreSQL: the migration 20261209120000_spaces leaves it empty, the start of the API
// fills it in from the logo the space has, and the public address of the logo finds the space by it.
// Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('logo de la empresa')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('otro logo')]);

describeDatabase(__filename, 'the hash of the logo of each space', () => {
  let db: TestDatabase | undefined;
  let client: PrismaClient;
  const service = (): BrandingService => new BrandingService(client as unknown as PrismaService);
  const hashes = async (): Promise<{ id: number; logoHash: string | null }[]> =>
    client.space.findMany({ select: { id: true, logoHash: true }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    db = await createTestDatabase('branding');
    const deployed = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (deployed.status !== 0) throw new Error(`prisma migrate deploy falló (código de salida ${deployed.status}):\n${deployed.output}`);
    client = new PrismaClient({ datasourceUrl: db.url });
    await client.space.create({ data: { id: 2, slug: 'espacio-2', name: 'Espacio 2', lastTicketNumber: 0 } });
    await client.$executeRaw`SELECT setval(pg_get_serial_sequence('"Space"', 'id'), 2)`;
  }, SLOW_MS);

  afterAll(async () => {
    setCurrentSpaceId(undefined);
    await client?.$disconnect();
    await db?.drop();
  }, SLOW_MS);

  beforeEach(() => setCurrentSpaceId(1));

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

    await service().onApplicationBootstrap();

    expect(await hashes()).toEqual([
      { id: 1, logoHash: version },
      { id: 2, logoHash: null },
    ]);
    // Asked from space 2, as a person who has not logged in would ask: the hash finds space 1.
    setCurrentSpaceId(2);
    expect(await service().logoByHash(version)).toEqual({ mime: 'image/png', version, data: PNG });
  });

  it('keeps the hash with each new logo and clears it with the logo, in the same transaction', async () => {
    setCurrentSpaceId(2);
    const logo = await service().setLogo(JPEG);
    expect((await hashes()).find((space) => space.id === 2)?.logoHash).toBe(logo.version);

    setCurrentSpaceId(1);
    expect(await service().logoByHash(logo.version)).toEqual(logo);

    setCurrentSpaceId(2);
    await service().removeLogo();
    expect((await hashes()).find((space) => space.id === 2)?.logoHash).toBeNull();
    expect(await client.setting.findUnique({ where: { spaceId_key: { spaceId: 2, key: 'logo' } } })).toBeNull();
  });

  it('clears a hash left behind by a hand edit of the settings, and ignores a deleted space', async () => {
    await client.space.update({ where: { id: 2 }, data: { logoHash: 'aaaaaaaaaaaaaaaa' } });
    await client.space.create({ data: { id: 3, slug: 'espacio-3', name: 'Espacio 3', lastTicketNumber: 0, deletedAt: new Date(), logoHash: 'bbbbbbbbbbbbbbbb' } });

    await service().onApplicationBootstrap();

    expect((await hashes()).map((space) => space.logoHash)).toEqual([expect.stringMatching(/^[0-9a-f]{16}$/), null, 'bbbbbbbbbbbbbbbb']);
  });
});
