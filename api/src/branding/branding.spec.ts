import { BadRequestException, Logger, NotFoundException, StreamableFile } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SpaceStatus } from '@prisma/client';
import type { Response } from 'express';
import { isPublicRoute } from '../common/auth';
import { fakeAudit, fakeTenantPrisma, inRequest, inSpace } from '../common/testing';
import type { FakeAudit, FakeTenantPrisma } from '../common/testing';
import { EventsService } from '../events/events.service';
import { spaceContext } from '../spaces/space-context';
import type { TenantPrisma } from '../spaces/tenant-prisma';
import { BrandingController } from './branding.controller';
import { BrandingService, LOGO_MAX_BYTES, imageType } from './branding.service';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('datos de la imagen')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('datos')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.from('datos')]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

/** The space of the requests of these tests that have a session: 1, unless a test moves to another. */
let requestSpace = 1;
beforeEach(() => {
  requestSpace = 1;
});

/** Runs `work` as a request of `requestSpace` once `JwtGuard` let it in: what the settings screen does. */
const asRequest = <T>(work: () => T | Promise<T>): Promise<T> => inSpace(requestSpace, work);

/** `target` with each of its methods run by `context`, chosen for each call by the name of the method. */
function calledWithin<T extends object>(target: T, context: (method: string) => <R>(work: () => R | Promise<R>) => Promise<R>): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value: unknown = Reflect.get(object, property, receiver);
      if (typeof value !== 'function' || typeof property !== 'string') return value;
      const method = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => context(property)(() => method.apply(object, args));
    },
  });
}

/** A BrandingService over `prisma`, with the audit a test looks at, if it does. */
const serviceOn = (prisma: TenantPrisma, audit: FakeAudit = fakeAudit(), events = new EventsService()): BrandingService => new BrandingService(prisma, audit.service, events);

/** The same, each call made from a request of `requestSpace`. */
const inRequests = (prisma: TenantPrisma, audit?: FakeAudit): BrandingService => calledWithin(serviceOn(prisma, audit), () => asRequest);

/** Whether the route `method` of the controller is @Public(), as the guards read it. */
const isPublic = (method: string): boolean =>
  isPublicRoute(new Reflector(), {
    getHandler: () => (BrandingController.prototype as unknown as Record<string, object>)[method],
    getClass: () => BrandingController,
  } as unknown as ExecutionContext);

/**
 * `controller` as requests reach it: a public route without a session, and so without a space
 * (`JwtGuard` leaves before giving one), and the others from a request of `requestSpace`.
 */
const asRoutes = (controller: BrandingController): BrandingController =>
  calledWithin(controller, (method) => (isPublic(method) ? inRequest : asRequest));

/** A row of the table of the spaces, with what BrandingService reads and writes of it. */
interface SpaceRow {
  id: number;
  status: SpaceStatus;
  logoHash: string | null;
  deletedAt: Date | null;
}

/** The row of the space `id`, in use and without a logo unless `overrides` says. */
type StatusFilter = SpaceStatus | { not: SpaceStatus };
const hasStatus = (row: SpaceRow, filter: StatusFilter): boolean => (typeof filter === 'object' ? row.status !== filter.not : row.status === filter);

const spaceRow = (id: number, overrides: Partial<SpaceRow> = {}): SpaceRow => ({ id, status: SpaceStatus.ACTIVE, logoHash: null, deletedAt: null, ...overrides });

/** The space a query of the settings runs in, as TenantPrisma takes it from the context: without one, it throws. */
function contextSpace(): number {
  const spaceId = spaceContext.getStore()?.spaceId;
  if (spaceId === undefined || spaceId === null) throw new Error('Setting sin el contexto de un espacio');
  return spaceId;
}

/**
 * The settings table, in memory: each row under "<space>/<key>", as its primary key is the pair. And
 * the spaces, 1 and 2 in use to begin with, with the hash of their logo (`Space.logoHash`). Like
 * TenantPrisma, a query of the settings needs a space in its context, and finds and writes rows only
 * in that one; the spaces are a global table, read and written without one.
 */
function database(): {
  prisma: TenantPrisma;
  transactions: FakeTenantPrisma['tenantTransaction'];
  rows: Map<string, string>;
  spaces: Map<number, SpaceRow>;
  reads: () => number;
  spaceReads: () => number;
} {
  const rows = new Map<string, string>();
  const spaces = new Map<number, SpaceRow>([1, 2].map((id) => [id, spaceRow(id)]));
  let reads = 0;
  let spaceReads = 0;
  const at = ({ spaceId, key }: { spaceId: number; key: string }): string => `${spaceId}/${key}`;
  type Unique = { spaceId_key: { spaceId: number; key: string } };
  // The select of a read is ignored: the fake gives the whole row.
  const setting = {
    findUnique: ({ where }: { where: Unique }) => {
      reads++;
      // The space of the context goes into the where: a key of another space finds nothing.
      if (where.spaceId_key.spaceId !== contextSpace()) return Promise.resolve(null);
      const value = rows.get(at(where.spaceId_key));
      return Promise.resolve(value === undefined ? null : { ...where.spaceId_key, value });
    },
    upsert: ({ where, create, update }: { where: Unique; create: { spaceId: number; key: string; value: string }; update: { value: string } }) => {
      // The new row is created where it is looked for, in the space of the context.
      expect(at(create)).toBe(at(where.spaceId_key));
      expect(create.spaceId).toBe(contextSpace());
      rows.set(at(where.spaceId_key), rows.has(at(where.spaceId_key)) ? update.value : create.value);
      return Promise.resolve({});
    },
    deleteMany: ({ where }: { where: { spaceId: number; key: string } }) => {
      if (where.spaceId === contextSpace()) rows.delete(at(where));
      return Promise.resolve({ count: 1 });
    },
  };
  const space = {
    findMany: ({ where, take }: { where: { status: StatusFilter; deletedAt: null }; take?: number }) => {
      expect(where).toHaveProperty('deletedAt', null);
      const found = [...spaces.values()].filter((row) => row.deletedAt === null && hasStatus(row, where.status));
      return Promise.resolve(found.slice(0, take).map(({ id, logoHash }) => ({ id, logoHash })));
    },
    findFirst: ({ where }: { where: { logoHash: string; deletedAt: null; status: StatusFilter } }) => {
      spaceReads++;
      const found = [...spaces.values()].find((row) => row.logoHash === where.logoHash && row.deletedAt === where.deletedAt && hasStatus(row, where.status));
      return Promise.resolve(found ? { id: found.id } : null);
    },
    findUniqueOrThrow: ({ where }: { where: { id: number } }) => {
      const row = spaces.get(where.id);
      return row ? Promise.resolve({ logoHash: row.logoHash }) : Promise.reject(new Error(`No space ${where.id}`));
    },
    update: jest.fn(({ where, data }: { where: { id: number }; data: { logoHash: string | null } }) => {
      const row = spaces.get(where.id);
      if (!row) return Promise.reject(new Error(`No space ${where.id}`));
      row.logoHash = data.logoHash;
      return Promise.resolve({ ...row });
    }),
  };
  // Each write of a transaction is applied as it is made: enough for these tests, which never make one fail.
  const db = fakeTenantPrisma({ setting, space });
  return { prisma: db.client, transactions: db.tenantTransaction, rows, spaces, reads: () => reads, spaceReads: () => spaceReads };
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
    expect(await inRequests(database().prisma).logo(1)).toBeNull();
  });

  it('stores the logo with its type and a version that changes with the image', async () => {
    const { prisma, rows } = database();
    const service = inRequests(prisma);

    const first = await service.setLogo(PNG);
    expect(first).toMatchObject({ mime: 'image/png', data: PNG });
    expect(first.version).toMatch(/^[0-9a-f]{16}$/);
    expect(await service.logo(1)).toEqual(first);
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
    const saved = await inRequests(prisma).setLogo(WEBP);

    expect(await inRequests(prisma).logo(1)).toEqual(saved);
  });

  it('reads the database once, not on every page load', async () => {
    const { prisma, reads } = database();
    const service = inRequests(prisma);
    await service.logo(1);
    await service.logo(1);
    await service.setLogo(PNG);
    await service.logo(1);

    expect(reads()).toBe(1);
  });

  it('refuses a file that is not an accepted image, whatever it is called, and keeps the logo it had', async () => {
    const { prisma } = database();
    const service = inRequests(prisma);
    const saved = await service.setLogo(PNG);

    await expect(service.setLogo(SVG)).rejects.toThrow(new BadRequestException('El logo debe ser una imagen PNG, JPG o WebP.'));
    expect(await service.logo(1)).toEqual(saved);
  });

  it('refuses an image over the size limit', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES)]);

    await expect(inRequests(database().prisma).setLogo(big)).rejects.toThrow('El logo no puede pesar más de 512 KB. Usa una imagen más pequeña.');
  });

  it('removes the logo', async () => {
    const { prisma, rows } = database();
    const service = inRequests(prisma);
    await service.setLogo(PNG);

    await service.removeLogo();

    expect(await service.logo(1)).toBeNull();
    expect(rows.has('1/logo')).toBe(false);
  });

  it('takes a stored value it cannot read as no logo', async () => {
    const { prisma, rows } = database();
    rows.set('1/logo', 'esto no es JSON');
    expect(await inRequests(prisma).logo(1)).toBeNull();

    rows.set('1/logo', JSON.stringify({ mime: 'image/png' }));
    expect(await inRequests(prisma).logo(1)).toBeNull();
  });

  // Each space has its logo, and the one kept in memory is the one of its space: a space never
  // shows the logo of another, nor the lack of one.
  it('keeps the logo of each space apart, also in memory', async () => {
    const { prisma, rows } = database();
    const service = inRequests(prisma);
    expect(await service.logo(1)).toBeNull();
    const own = await service.setLogo(PNG);

    requestSpace = 2;
    expect(await service.logo(2)).toBeNull();
    const other = await service.setLogo(JPEG);
    expect(await service.logo(1)).toEqual(own);

    requestSpace = 1;
    expect(await service.logo(1)).toEqual(own);
    expect(await service.logo(2)).toEqual(other);
    await service.removeLogo();
    expect(await service.logo(1)).toBeNull();
    expect(await service.logo(2)).toEqual(other);
    expect([...rows.keys()]).toEqual(['2/logo']);
  });

  // The public routes have no space of their own (docs/multi-tenant.md 3.1): the read names the
  // space of the logo, and finds it from a request of another space, or from no request at all.
  it('reads the logo of a space in that space, whatever space the caller is in', async () => {
    const { prisma } = database();
    requestSpace = 2;
    const other = await inRequests(prisma).setLogo(JPEG);

    requestSpace = 1;
    expect(await inRequests(prisma).logo(2)).toEqual(other);
    expect(await inRequest(() => serviceOn(prisma).logo(2))).toEqual(other);
    expect(await serviceOn(prisma).logo(2)).toEqual(other);
  });

  // The logo and the hash the public address finds the space by change together, or not at all.
  it('writes each change of the logo in one transaction', async () => {
    const { prisma, transactions } = database();
    const service = inRequests(prisma);

    await service.setLogo(PNG);
    await service.removeLogo();

    expect(transactions).toHaveBeenCalledTimes(2);
    expect(transactions.mock.calls.map(([, options]) => options)).toEqual([undefined, undefined]);
  });

  describe('in the audit', () => {
    it('leaves one row for each change of the logo, with the versions and never the image', async () => {
      const audit = fakeAudit();
      const service = inRequests(database().prisma, audit);

      const first = await service.setLogo(PNG);
      const second = await service.setLogo(JPEG);
      await service.removeLogo();

      expect(audit.events).toEqual([
        { action: 'config.branding.logo_changed', details: { before: null, after: first.version }, spaceId: 1 },
        { action: 'config.branding.logo_changed', details: { before: first.version, after: second.version }, spaceId: 1 },
        { action: 'config.branding.logo_removed', details: { before: second.version }, spaceId: 1 },
      ]);
    });

    it('leaves none for the same image again, for a logo that was not there, nor for a file that is refused', async () => {
      const audit = fakeAudit();
      const service = inRequests(database().prisma, audit);
      await service.setLogo(PNG);

      await service.setLogo(PNG);
      await expect(service.setLogo(SVG)).rejects.toBeInstanceOf(BadRequestException);
      requestSpace = 2;
      await service.removeLogo();

      expect(audit.events.map(({ action, spaceId }) => [action, spaceId])).toEqual([['config.branding.logo_changed', 1]]);
    });

    // What is in memory changes only once the change is in: the visitors keep the logo there is.
    it('fails with its row: the logo in memory stays as it was', async () => {
      const audit = fakeAudit();
      const service = inRequests(database().prisma, audit);
      const saved = await service.setLogo(PNG);

      audit.record.mockRejectedValue(new Error('sin auditoría'));
      await expect(service.setLogo(JPEG)).rejects.toThrow('sin auditoría');
      await expect(service.removeLogo()).rejects.toThrow('sin auditoría');

      expect(await service.logo(1)).toEqual(saved);
      expect(audit.events).toHaveLength(1);
    });
  });
});

/**
 * The hash of the logo on its space (`Space.logoHash`, docs/multi-tenant.md 3.8): the public address
 * of the logo finds the space by it, as someone who has not logged in has no space.
 */
describe('BrandingService, the hash of the logo', () => {
  /** A BrandingService over `prisma` as the public routes call it: from a request with no space. */
  const forVisitors = (prisma: TenantPrisma): BrandingService => calledWithin(serviceOn(prisma), () => inRequest);

  it('keeps the version of the logo on its space, and clears it with the logo', async () => {
    const { prisma, spaces } = database();
    const service = inRequests(prisma);

    const logo = await service.setLogo(PNG);
    expect(spaces.get(1)?.logoHash).toBe(logo.version);
    expect(spaces.get(2)?.logoHash).toBeNull();

    await service.removeLogo();
    expect(spaces.get(1)?.logoHash).toBeNull();
  });

  it('finds the logo of whichever space has the hash, and reads it from memory once known', async () => {
    const { prisma, spaceReads } = database();
    const writer = inRequests(prisma);
    const own = await writer.setLogo(PNG);
    requestSpace = 2;
    const other = await writer.setLogo(JPEG);
    requestSpace = 1;

    // A service that has read nothing yet, as after a restart.
    const service = forVisitors(prisma);
    expect(await service.logoByHash(other.version)).toEqual(other);
    expect(await service.logoByHash(own.version)).toEqual(own);
    expect(spaceReads()).toBe(2);
    expect(await service.logoByHash(other.version)).toEqual(other);
    expect(spaceReads()).toBe(2);
  });

  // What the memory has of it would go on being served by the address of its logo, to anybody.
  it('forgets the logo of a space that is deleted, and no other', async () => {
    const { prisma, rows, spaces } = database();
    const events = new EventsService();
    const service = calledWithin(serviceOn(prisma, undefined, events), () => asRequest);
    const own = await service.setLogo(PNG);
    requestSpace = 2;
    const other = await service.setLogo(JPEG);
    expect(await service.logoByHash(other.version)).toEqual(other);

    spaces.set(2, { ...spaces.get(2)!, deletedAt: new Date() });
    rows.delete('2/logo');
    events.spaceClosed(2);

    expect(await service.logo(2)).toBeNull();
    // The one of the login page, which is of the only space left.
    expect(await service.logoByHash(other.version)).toEqual(own);
  });

  // An address from before a change of the logo, or none: the logo of the login page.
  it.each([
    ['no hash', undefined],
    ['a hash no space has', 'ffffffffffffffff'],
    ['a text that is no hash', "'; DROP TABLE"],
    ['a list', ['a', 'b']],
  ])('answers the logo of the login page for %s', async (_case, hash) => {
    const { prisma, spaces, spaceReads } = database();
    spaces.delete(2);
    const own = await inRequests(prisma).setLogo(WEBP);
    const service = forVisitors(prisma);
    const reads = spaceReads();

    expect(await service.logoByHash(hash)).toEqual(own);
    if (typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash)) expect(spaceReads()).toBe(reads);

    // With another team in the installation, the address of no logo answers none, not the one of a team.
    spaces.set(2, spaceRow(2));
    expect(await service.logoByHash(hash)).toBeNull();
  });

  describe('the logo of the login page', () => {
    it('is the one of the only space in use, whichever it is', async () => {
      const { prisma, spaces } = database();
      const writer = inRequests(prisma);
      await writer.setLogo(WEBP);
      requestSpace = 2;
      const other = await writer.setLogo(PNG);
      spaces.get(1)!.status = SpaceStatus.SUSPENDED;
      spaces.set(3, spaceRow(3, { deletedAt: new Date() }));

      expect(await forVisitors(prisma).defaultLogo()).toEqual(other);
    });

    it('is none with more than one space in use, though only one has a logo, nor with none', async () => {
      const { prisma, spaces } = database();
      await inRequests(prisma).setLogo(PNG);
      const visitors = forVisitors(prisma);

      expect(await visitors.defaultLogo()).toBeNull();
      for (const row of spaces.values()) row.status = SpaceStatus.SUSPENDED;
      expect(await visitors.defaultLogo()).toBeNull();
    });

    // The second team comes while the API runs: the login page stops showing the logo of the first at once.
    it('follows the spaces there are, without a restart', async () => {
      const { prisma, spaces } = database();
      spaces.delete(2);
      const own = await inRequests(prisma).setLogo(PNG);
      const visitors = forVisitors(prisma);
      expect(await visitors.defaultLogo()).toEqual(own);

      spaces.set(2, spaceRow(2));

      expect(await visitors.defaultLogo()).toBeNull();
    });
  });

  it('fills in the hash of each space as the API starts, from the logo it has, and writes only what changed', async () => {
    const { prisma, rows, spaces } = database();
    const saved = await inRequests(prisma).setLogo(PNG);
    // As the migration leaves them: no hash. Space 2 with a logo it cannot read, space 3 deleted, space 4 of an import cut short.
    for (const row of spaces.values()) row.logoHash = null;
    rows.set('2/logo', 'esto no es JSON');
    spaces.set(2, spaceRow(2, { logoHash: 'aaaaaaaaaaaaaaaa' }));
    spaces.set(3, spaceRow(3, { deletedAt: new Date() }));
    spaces.set(4, spaceRow(4, { status: SpaceStatus.IMPORTING }));
    for (const id of [3, 4]) rows.set(`${id}/logo`, rows.get('1/logo') ?? '');
    // As the API starts: outside any request, with no context.
    const service = serviceOn(prisma);
    const update = (prisma.space.update as unknown as jest.Mock).mockClear();

    await service.onApplicationBootstrap();

    expect([...spaces.values()].map(({ id, logoHash }) => ({ id, logoHash }))).toEqual([
      { id: 1, logoHash: saved.version },
      { id: 2, logoHash: null },
      { id: 3, logoHash: null },
      { id: 4, logoHash: null },
    ]);
    expect(update).toHaveBeenCalledTimes(2);

    update.mockClear();
    await service.onApplicationBootstrap();
    expect(update).not.toHaveBeenCalled();
  });

  // The logo is no reason for the API not to start.
  it('logs a database it cannot read as it starts, and starts anyway', async () => {
    const failing = { space: { findMany: () => Promise.reject(new Error('sin conexión')) } } as unknown as TenantPrisma;
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    await expect(serviceOn(failing).onApplicationBootstrap()).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledWith('No se pudo completar el hash del logo de los espacios: sin conexión');
    logged.mockRestore();
  });
});

describe('BrandingController', () => {
  /**
   * The controller as requests reach it (`asRoutes`), and its service as a request of `requestSpace`
   * calls it, in an installation with a single space unless a test asks for two.
   */
  const setup = (teams: 1 | 2 = 1): { controller: BrandingController; service: BrandingService; res: { set: jest.Mock } } => {
    const { prisma, spaces } = database();
    if (teams === 1) spaces.delete(2);
    const service = serviceOn(prisma);
    return { controller: asRoutes(new BrandingController(service)), service: calledWithin(service, () => asRequest), res: { set: jest.fn() } };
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

  it('serves the logo the version in the address names, of whichever space has it', async () => {
    const { controller, service, res } = setup(2);
    requestSpace = 2;
    const other = await service.setLogo(JPEG);
    requestSpace = 1;
    const own = await service.setLogo(PNG);

    expect(await controller.logo(res as unknown as Response, other.version)).toBeInstanceOf(StreamableFile);
    expect(res.set).toHaveBeenLastCalledWith(expect.objectContaining({ 'Content-Type': 'image/jpeg', 'Content-Length': String(JPEG.length) }));
    await controller.logo(res as unknown as Response, own.version);
    expect(res.set).toHaveBeenLastCalledWith(expect.objectContaining({ 'Content-Type': 'image/png' }));
  });

  // The login page they share is of no team; each one sees its own once it is in.
  it('tells the login page of no logo with two teams, and each team of its own inside', async () => {
    const { controller, service, res } = setup(2);
    const own = await service.setLogo(PNG);
    requestSpace = 2;
    expect(await controller.spaceInfo()).toEqual({ logoVersion: null });
    const other = await service.setLogo(JPEG);

    expect(await controller.spaceInfo()).toEqual({ logoVersion: other.version });
    expect(await controller.info()).toEqual({ logoVersion: null });
    await expect(controller.logo(res as unknown as Response)).rejects.toBeInstanceOf(NotFoundException);
    requestSpace = 1;
    expect(await controller.spaceInfo()).toEqual({ logoVersion: own.version });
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
    expect(isPublic('info')).toBe(true);
    expect(isPublic('logo')).toBe(true);
    expect(isPublic('spaceInfo')).toBe(false);
    expect(isPublic('setLogo')).toBe(false);
    expect(isPublic('removeLogo')).toBe(false);
  });
});
