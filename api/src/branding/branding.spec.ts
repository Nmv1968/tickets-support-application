import { BadRequestException, Logger, NotFoundException, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import type { PrismaService } from '../prisma.service';
import { setCurrentSpaceId } from '../spaces/current-space';
import { BrandingController } from './branding.controller';
import { BrandingService, LOGO_MAX_BYTES, imageType } from './branding.service';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('datos de la imagen')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('datos')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.from('datos')]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

// The space of the requests of these tests, unless one says otherwise.
beforeEach(() => setCurrentSpaceId(1));
afterEach(() => setCurrentSpaceId(undefined));

/** A row of the table of the spaces, with what BrandingService reads and writes of it. */
interface SpaceRow {
  id: number;
  logoHash: string | null;
  deletedAt: Date | null;
}

/**
 * The settings table, in memory: each row under "<space>/<key>", as its primary key is the pair. And
 * the spaces, 1 and 2 to begin with, with the hash of their logo (`Space.logoHash`).
 */
function database(): { prisma: PrismaService; rows: Map<string, string>; spaces: Map<number, SpaceRow>; reads: () => number; spaceReads: () => number } {
  const rows = new Map<string, string>();
  const spaces = new Map<number, SpaceRow>([1, 2].map((id) => [id, { id, logoHash: null, deletedAt: null }]));
  let reads = 0;
  let spaceReads = 0;
  const at = ({ spaceId, key }: { spaceId: number; key: string }): string => `${spaceId}/${key}`;
  type Unique = { spaceId_key: { spaceId: number; key: string } };
  // The select of a read is ignored: the fake gives the whole row.
  const setting = {
    findUnique: ({ where }: { where: Unique }) => {
      reads++;
      const value = rows.get(at(where.spaceId_key));
      return Promise.resolve(value === undefined ? null : { ...where.spaceId_key, value });
    },
    upsert: ({ where, create, update }: { where: Unique; create: { spaceId: number; key: string; value: string }; update: { value: string } }) => {
      // The new row is created where it is looked for.
      expect(at(create)).toBe(at(where.spaceId_key));
      rows.set(at(where.spaceId_key), rows.has(at(where.spaceId_key)) ? update.value : create.value);
      return Promise.resolve({});
    },
    deleteMany: ({ where }: { where: { spaceId: number; key: string } }) => {
      rows.delete(at(where));
      return Promise.resolve({ count: 1 });
    },
  };
  const space = {
    findMany: ({ where }: { where: { deletedAt: null } }) => {
      expect(where).toEqual({ deletedAt: null });
      return Promise.resolve([...spaces.values()].filter((row) => row.deletedAt === null).map(({ id, logoHash }) => ({ id, logoHash })));
    },
    findFirst: ({ where }: { where: { logoHash: string; deletedAt: null } }) => {
      spaceReads++;
      const found = [...spaces.values()].find((row) => row.logoHash === where.logoHash && row.deletedAt === where.deletedAt);
      return Promise.resolve(found ? { id: found.id } : null);
    },
    update: jest.fn(({ where, data }: { where: { id: number }; data: { logoHash: string | null } }) => {
      const row = spaces.get(where.id);
      if (!row) return Promise.reject(new Error(`No space ${where.id}`));
      row.logoHash = data.logoHash;
      return Promise.resolve({ ...row });
    }),
  };
  // Each write of the batch is applied as it is made: enough for these tests, which never make one fail.
  const $transaction = (writes: Promise<unknown>[]) => Promise.all(writes);
  return { prisma: { setting, space, $transaction } as unknown as PrismaService, rows, spaces, reads: () => reads, spaceReads: () => spaceReads };
}

describe('imageType', () => {
  it('tells the accepted formats by the first bytes of the file', () => {
    expect(imageType(PNG)).toBe('image/png');
    expect(imageType(JPEG)).toBe('image/jpeg');
    expect(imageType(WEBP)).toBe('image/webp');
  });

  // An SVG can carry scripts, and the logo is served to people who have not logged in.
  it('accepts nothing else: not an SVG, not a page, not an empty file', () => {
    expect(imageType(SVG)).toBeNull();
    expect(imageType(Buffer.from('<html><script>alert(1)</script></html>'))).toBeNull();
    expect(imageType(Buffer.from('GIF89a'))).toBeNull();
    expect(imageType(Buffer.alloc(0))).toBeNull();
  });
});

describe('BrandingService', () => {
  it('has no logo until one is saved', async () => {
    expect(await new BrandingService(database().prisma).logo()).toBeNull();
  });

  it('stores the logo with its type and a version that changes with the image', async () => {
    const { prisma, rows } = database();
    const service = new BrandingService(prisma);

    const first = await service.setLogo(PNG);
    expect(first).toMatchObject({ mime: 'image/png', data: PNG });
    expect(first.version).toMatch(/^[0-9a-f]{16}$/);
    expect(await service.logo()).toEqual(first);
    // Stored in the settings table, so it travels with the database and its backups.
    expect(JSON.parse(rows.get('1/logo') ?? '{}')).toEqual({ mime: 'image/png', version: first.version, data: PNG.toString('base64') });

    const second = await service.setLogo(JPEG);
    expect(second.mime).toBe('image/jpeg');
    expect(second.version).not.toBe(first.version);
    // The same image again has the same version: browsers keep the copy they have.
    expect((await service.setLogo(PNG)).version).toBe(first.version);
  });

  it('reads a stored logo back after a restart', async () => {
    const { prisma } = database();
    const saved = await new BrandingService(prisma).setLogo(WEBP);

    expect(await new BrandingService(prisma).logo()).toEqual(saved);
  });

  it('reads the database once, not on every page load', async () => {
    const { prisma, reads } = database();
    const service = new BrandingService(prisma);
    await service.logo();
    await service.logo();
    await service.setLogo(PNG);
    await service.logo();

    expect(reads()).toBe(1);
  });

  it('refuses a file that is not an accepted image, whatever it is called, and keeps the logo it had', async () => {
    const { prisma } = database();
    const service = new BrandingService(prisma);
    const saved = await service.setLogo(PNG);

    await expect(service.setLogo(SVG)).rejects.toThrow(new BadRequestException('El logo debe ser una imagen PNG, JPG o WebP.'));
    expect(await service.logo()).toEqual(saved);
  });

  it('refuses an image over the size limit', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES)]);

    await expect(new BrandingService(database().prisma).setLogo(big)).rejects.toThrow('El logo no puede pesar más de 512 KB. Usa una imagen más pequeña.');
  });

  it('removes the logo', async () => {
    const { prisma, rows } = database();
    const service = new BrandingService(prisma);
    await service.setLogo(PNG);

    await service.removeLogo();

    expect(await service.logo()).toBeNull();
    expect(rows.has('1/logo')).toBe(false);
  });

  it('takes a stored value it cannot read as no logo', async () => {
    const { prisma, rows } = database();
    rows.set('1/logo', 'esto no es JSON');
    expect(await new BrandingService(prisma).logo()).toBeNull();

    rows.set('1/logo', JSON.stringify({ mime: 'image/png' }));
    expect(await new BrandingService(prisma).logo()).toBeNull();
  });

  // Each space has its logo, and the one kept in memory is the one of its space: a space never
  // shows the logo of another, nor the lack of one.
  it('keeps the logo of each space apart, also in memory', async () => {
    const { prisma, rows } = database();
    const service = new BrandingService(prisma);
    expect(await service.logo()).toBeNull();
    const own = await service.setLogo(PNG);

    setCurrentSpaceId(2);
    expect(await service.logo()).toBeNull();
    const other = await service.setLogo(JPEG);
    expect(await service.logo(1)).toEqual(own);

    setCurrentSpaceId(1);
    expect(await service.logo()).toEqual(own);
    expect(await service.logo(2)).toEqual(other);
    await service.removeLogo();
    expect(await service.logo()).toBeNull();
    expect(await service.logo(2)).toEqual(other);
    expect([...rows.keys()]).toEqual(['2/logo']);
  });
});

/**
 * The hash of the logo on its space (`Space.logoHash`, docs/multi-tenant.md 3.8): the public address
 * of the logo finds the space by it, as someone who has not logged in has no space.
 */
describe('BrandingService, the hash of the logo', () => {
  it('keeps the version of the logo on its space, and clears it with the logo', async () => {
    const { prisma, spaces } = database();
    const service = new BrandingService(prisma);

    const logo = await service.setLogo(PNG);
    expect(spaces.get(1)?.logoHash).toBe(logo.version);
    expect(spaces.get(2)?.logoHash).toBeNull();

    await service.removeLogo();
    expect(spaces.get(1)?.logoHash).toBeNull();
  });

  it('finds the logo of whichever space has the hash, and reads it from memory once known', async () => {
    const { prisma, spaceReads } = database();
    const writer = new BrandingService(prisma);
    const own = await writer.setLogo(PNG);
    setCurrentSpaceId(2);
    const other = await writer.setLogo(JPEG);
    setCurrentSpaceId(1);

    // A service that has read nothing yet, as after a restart.
    const service = new BrandingService(prisma);
    expect(await service.logoByHash(other.version)).toEqual(other);
    expect(await service.logoByHash(own.version)).toEqual(own);
    expect(spaceReads()).toBe(2);
    expect(await service.logoByHash(other.version)).toEqual(other);
    expect(spaceReads()).toBe(2);
  });

  // An address from before a change of the logo, or none: the logo of the space of the request, as
  // the address served before there was more than one space.
  it.each([
    ['no hash', undefined],
    ['a hash no space has', 'ffffffffffffffff'],
    ['a text that is no hash', "'; DROP TABLE"],
    ['a list', ['a', 'b']],
  ])('answers the logo of the space of the request for %s', async (_case, hash) => {
    const { prisma, spaceReads } = database();
    const service = new BrandingService(prisma);
    const own = await service.setLogo(WEBP);
    setCurrentSpaceId(2);
    await service.setLogo(PNG);
    setCurrentSpaceId(1);
    const reads = spaceReads();

    expect(await service.logoByHash(hash)).toEqual(own);
    if (typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash)) expect(spaceReads()).toBe(reads);
  });

  it('fills in the hash of each space as the API starts, from the logo it has, and writes only what changed', async () => {
    const { prisma, rows, spaces } = database();
    const saved = await new BrandingService(prisma).setLogo(PNG);
    // As the migration leaves them: no hash. Space 2 with a logo it cannot read, space 3 deleted.
    for (const row of spaces.values()) row.logoHash = null;
    rows.set('2/logo', 'esto no es JSON');
    spaces.set(2, { id: 2, logoHash: 'aaaaaaaaaaaaaaaa', deletedAt: null });
    spaces.set(3, { id: 3, logoHash: null, deletedAt: new Date() });
    rows.set('3/logo', rows.get('1/logo') ?? '');
    const service = new BrandingService(prisma);
    const update = (prisma.space.update as unknown as jest.Mock).mockClear();

    await service.onApplicationBootstrap();

    expect([...spaces.values()].map(({ id, logoHash }) => ({ id, logoHash }))).toEqual([
      { id: 1, logoHash: saved.version },
      { id: 2, logoHash: null },
      { id: 3, logoHash: null },
    ]);
    expect(update).toHaveBeenCalledTimes(2);

    update.mockClear();
    await service.onApplicationBootstrap();
    expect(update).not.toHaveBeenCalled();
  });

  // The logo is no reason for the API not to start.
  it('logs a database it cannot read as it starts, and starts anyway', async () => {
    const failing = { space: { findMany: () => Promise.reject(new Error('sin conexión')) } } as unknown as PrismaService;
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(new BrandingService(failing).onApplicationBootstrap()).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith('No se pudo completar el hash del logo de los espacios: sin conexión');
    logged.mockRestore();
  });
});

describe('BrandingController', () => {
  const setup = (): { controller: BrandingController; service: BrandingService; res: { set: jest.Mock } } => {
    const service = new BrandingService(database().prisma);
    return { controller: new BrandingController(service), service, res: { set: jest.fn() } };
  };

  it('says there is no logo, and answers 404 for the image', async () => {
    const { controller, res } = setup();

    expect(await controller.info()).toEqual({ logoVersion: null });
    await expect(controller.logo(res as unknown as Response)).rejects.toBeInstanceOf(NotFoundException);
    expect(res.set).not.toHaveBeenCalled();
  });

  it('serves the logo as the image it was checked to be, for browsers to keep', async () => {
    const { controller, res } = setup();
    const { logoVersion } = await controller.setLogo({ buffer: PNG } as Express.Multer.File);

    expect(await controller.info()).toEqual({ logoVersion });
    expect(await controller.logo(res as unknown as Response)).toBeInstanceOf(StreamableFile);
    expect(res.set).toHaveBeenCalledWith({
      'Content-Type': 'image/png',
      'Content-Length': String(PNG.length),
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    });
  });

  it('serves the logo the version in the address names, which the space of the request may not have', async () => {
    const { controller, service, res } = setup();
    setCurrentSpaceId(2);
    const other = await service.setLogo(JPEG);
    setCurrentSpaceId(1);
    const own = await service.setLogo(PNG);

    expect(await controller.logo(res as unknown as Response, other.version)).toBeInstanceOf(StreamableFile);
    expect(res.set).toHaveBeenLastCalledWith(expect.objectContaining({ 'Content-Type': 'image/jpeg', 'Content-Length': String(JPEG.length) }));
    await controller.logo(res as unknown as Response, own.version);
    expect(res.set).toHaveBeenLastCalledWith(expect.objectContaining({ 'Content-Type': 'image/png' }));
  });

  it('refuses a request without a file', async () => {
    await expect(setup().controller.setLogo(undefined)).rejects.toThrow('No se recibió ninguna imagen');
  });

  it('removes the logo', async () => {
    const { controller } = setup();
    await controller.setLogo({ buffer: PNG } as Express.Multer.File);

    await controller.removeLogo();

    expect(await controller.info()).toEqual({ logoVersion: null });
  });

  // The login page and the browser tab icon ask before there is a session; changing the logo needs one.
  it('lets anyone read the logo, and only a logged-in person change it', () => {
    const isPublic = (method: keyof BrandingController): boolean =>
      Reflect.getMetadata('isPublic', (BrandingController.prototype as Record<keyof BrandingController, object>)[method]) === true;

    expect(isPublic('info')).toBe(true);
    expect(isPublic('logo')).toBe(true);
    expect(isPublic('setLogo')).toBe(false);
    expect(isPublic('removeLogo')).toBe(false);
  });
});
