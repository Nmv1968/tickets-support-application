import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AiKeysUpgrade, aiKeyPlace } from '../ai/ai-keys';
import { AiService } from '../ai/ai.service';
import { AuditService } from '../audit/audit.service';
import { decryptSecret } from '../common/crypto';
import { inSpace } from '../common/testing';
import { createScopedPrisma, createTenantPrisma } from '../spaces/tenant-prisma';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import type { TicketsService } from '../tickets/tickets.service';
import { SCHEMA, createTestDatabase, describeDatabase, prismaCli } from './testing';
import type { TestDatabase } from './testing';

// The keys of the AI providers, tied to their space and their provider (docs/multi-tenant.md, phase 3), on
// a real PostgreSQL, as the role the API connects as: the ones of v1 encrypted again as the API starts, and
// one that somebody copied to another space. Run with `npm run test:db` (see database/testing.ts).

/** Creating the database and applying every migration can take a while. */
const SLOW_MS = 300_000;

describeDatabase(__filename, 'the keys of the AI providers', () => {
  let db: TestDatabase | undefined;
  /** The owner of the tables: prepares the data, and reads past any filter. */
  let owner: PrismaClient;
  let root: PrismaClient;
  let prisma: TenantPrisma;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const saved = process.env.APP_SECRET;
  const actor = { id: 900, username: 'ana', asSuperadmin: false };

  /** A key as v1 stored it: `iv.tag.ciphertext`, tied to nothing. Written out here, as the API no longer writes one. */
  const storedByV1 = (plain: string, secret = process.env.APP_SECRET!): string => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', scryptSync(secret, 'support-tickets-ai-keys', 32), iv, { authTagLength: 16 });
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), data].map((part) => part.toString('base64')).join('.');
  };

  const start = (): Promise<void> => new AiKeysUpgrade(prisma).onApplicationBootstrap();
  const ai = () => new AiService(prisma, {} as TicketsService, new AuditService(prisma));
  /** The providers of the space whose key the settings can read, with its end. */
  const hintsOf = async (spaceId: number) => (await inSpace(spaceId, () => ai().config())).filter(({ hasKey }) => hasKey).map(({ id, keyHint }) => [id, keyHint]);
  /** Every row as it is, with the transaction that wrote it. */
  const rows = () =>
    owner.$queryRaw<{ spaceId: number; provider: string; apiKeyEnc: string | null; updatedAt: Date; xmin: string }[]>`
      SELECT "spaceId", "provider", "apiKeyEnc", "updatedAt", xmin::text FROM "AiProviderConfig" ORDER BY "spaceId", "provider"`;

  beforeAll(async () => {
    process.env.APP_SECRET = 'un-secreto-de-prueba-para-cifrar-las-claves';
    db = await createTestDatabase('aikeys');
    const run = prismaCli(['migrate', 'deploy', '--schema', SCHEMA], db.url);
    if (run.status !== 0) throw new Error(run.output);
    owner = new PrismaClient({ datasourceUrl: db.url });
    root = new PrismaClient({ datasourceUrl: await db.apiUrl() });
    prisma = createTenantPrisma(root, createScopedPrisma(root));
    await owner.space.createMany({
      data: [2, 3].map((id) => ({ id, slug: `espacio-${id}`, name: `Espacio ${id}`, lastTicketNumber: 0, deletedAt: id === 3 ? new Date() : null })),
    });
  }, SLOW_MS);

  afterAll(async () => {
    if (saved === undefined) delete process.env.APP_SECRET;
    else process.env.APP_SECRET = saved;
    await Promise.all([owner, root].map((client) => client?.$disconnect()));
    await db?.drop();
  }, SLOW_MS);

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const updatedAt = new Date('2026-12-01T10:00:00Z');
    await owner.aiProviderConfig.deleteMany();
    await owner.aiProviderConfig.createMany({
      data: [
        { spaceId: 1, provider: 'anthropic', apiKeyEnc: storedByV1('sk-falsa-del-1-aaaa'), active: true, updatedAt },
        { spaceId: 1, provider: 'openai', apiKeyEnc: storedByV1('sk-ilegible', 'otro-secreto-que-ya-no-esta-en-el-env'), updatedAt },
        { spaceId: 1, provider: 'compatible', apiKeyEnc: null, baseUrl: 'http://ia.example/v1', updatedAt },
        { spaceId: 2, provider: 'anthropic', apiKeyEnc: storedByV1('sk-falsa-del-2-bbbb'), updatedAt },
        { spaceId: 3, provider: 'anthropic', apiKeyEnc: storedByV1('sk-de-un-espacio-eliminado'), updatedAt },
      ],
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('of v1 are tied to their space and their provider as the API starts, once, and the ones nobody can read stay', async () => {
    const before = await rows();
    expect([await hintsOf(1), await hintsOf(2)]).toEqual([[['anthropic', '…aaaa']], [['anthropic', '…bbbb']]]);

    await start();

    const after = await rows();
    const changed = after.filter((row, index) => row.xmin !== before[index].xmin);
    expect(changed.map(({ spaceId, provider }) => [spaceId, provider])).toEqual([
      [1, 'anthropic'],
      [2, 'anthropic'],
    ]);
    expect(changed.map(({ apiKeyEnc, spaceId, provider }) => decryptSecret(apiKeyEnc!, aiKeyPlace(spaceId, provider)))).toEqual([
      'sk-falsa-del-1-aaaa',
      'sk-falsa-del-2-bbbb',
    ]);
    for (const { apiKeyEnc } of changed) expect(apiKeyEnc).toMatch(/^v2\./);
    // Nobody edited them.
    expect(after.map(({ updatedAt }) => updatedAt)).toEqual(before.map(({ updatedAt }) => updatedAt));
    expect([await hintsOf(1), await hintsOf(2)]).toEqual([[['anthropic', '…aaaa']], [['anthropic', '…bbbb']]]);
    expect(warn.mock.calls).toEqual([
      [
        'La API key de «openai» del espacio «Espacio 1» no se puede leer (¿cambió APP_SECRET?) y se queda como está. Un administrador debe escribirla de nuevo en Configuración > IA.',
      ],
    ]);
    expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toMatch(/sk-/);

    await start();
    expect(await rows()).toEqual(after);
  });

  // Whoever can write in the database, and not read the .env, cannot lend a team the key of another one.
  it('do not read in another space, nor for another provider, once they are tied', async () => {
    await start();
    const { apiKeyEnc } = await owner.aiProviderConfig.findUniqueOrThrow({ where: { spaceId_provider: { spaceId: 1, provider: 'anthropic' } } });
    await owner.aiProviderConfig.update({ where: { spaceId_provider: { spaceId: 2, provider: 'anthropic' } }, data: { apiKeyEnc } });
    await owner.aiProviderConfig.create({ data: { spaceId: 2, provider: 'openai', apiKeyEnc } });

    expect([await hintsOf(1), await hintsOf(2)]).toEqual([[['anthropic', '…aaaa']], []]);
    await expect(inSpace(2, () => ai().models('anthropic', {}))).rejects.toThrow('La API key guardada ya no se puede leer');
  });

  it('are the ones last saved, also when an administrator saves one as the API starts', async () => {
    for (let round = 0; round < 10; round++) {
      await owner.aiProviderConfig.update({
        where: { spaceId_provider: { spaceId: 1, provider: 'anthropic' } },
        data: { apiKeyEnc: storedByV1('sk-falsa-de-antes') },
      });

      await Promise.all([start(), inSpace(1, () => ai().save('anthropic', { apiKey: `sk-falsa-nueva-${round}` }), { userId: 900, actor })]);

      const { apiKeyEnc } = await owner.aiProviderConfig.findUniqueOrThrow({ where: { spaceId_provider: { spaceId: 1, provider: 'anthropic' } } });
      expect(decryptSecret(apiKeyEnc!, aiKeyPlace(1, 'anthropic'))).toBe(`sk-falsa-nueva-${round}`);
    }
  });

  it('keep the API from nothing when they cannot be stored again: it goes on, and the next start tries', async () => {
    const before = await rows();
    const failing = jest.spyOn(prisma, 'tenantTransaction').mockRejectedValue(new Error('la base de datos no responde'));

    await expect(start()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('El próximo arranque lo intenta de nuevo: la base de datos no responde'));
    expect(await rows()).toEqual(before);
    failing.mockRestore();
    await start();
    expect((await rows())[0].apiKeyEnc).toMatch(/^v2\./);
  });
});
