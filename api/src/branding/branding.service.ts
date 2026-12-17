import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { SpaceStatus } from '@prisma/client';
import { createHash } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { OPEN_SPACE } from '../spaces/access';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import { withSpace } from '../spaces/space-context';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';

/** The logo is shown small (menu, login, browser tab); the web shrinks it before sending it. */
export const LOGO_MAX_BYTES = 512 * 1024;

/** The setting of the logo of a space. */
export const LOGO_SETTING = 'logo';
const KEY = LOGO_SETTING;

/**
 * Image formats accepted for the logo, told by the first bytes of the file and not by the name or
 * the type the browser declares. SVG is left out on purpose: it can carry scripts, and the logo is
 * served to everyone, also to people who have not logged in.
 */
const FORMATS: { mime: string; matches: (file: Buffer) => boolean }[] = [
  { mime: 'image/png', matches: (file) => file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/jpeg', matches: (file) => file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff },
  { mime: 'image/webp', matches: (file) => file.subarray(0, 4).toString('latin1') === 'RIFF' && file.subarray(8, 12).toString('latin1') === 'WEBP' },
];

/** The image type of `file`, or null when it is not one of the accepted formats. */
export function imageType(file: Buffer): string | null {
  return FORMATS.find((format) => format.matches(file))?.mime ?? null;
}

export interface Logo {
  mime: string;
  data: Buffer;
  /**
   * Changes with the image: the first 16 hex digits of its sha256. The web puts it in the address of
   * the logo, so browsers can keep each one for good. It is also the `logoHash` of its space, which
   * that address finds the space by (`logoByHash`).
   */
  version: string;
}

/** What a version of a logo looks like (`Logo.version`): anything else in the address finds no space. */
const LOGO_VERSION = /^[0-9a-f]{16}$/;

interface StoredLogo {
  mime: string;
  version: string;
  /** The image, base64. */
  data: string;
}

/**
 * The look a space gives itself: for now, the company logo that takes the place of the default
 * icon. It lives in the settings table of the space, so it travels with the database and its backups.
 * Its version is kept on the space too (`Space.logoHash`), for the public address of the logo to find
 * the space without knowing it (docs/multi-tenant.md 3.1 and 3.8).
 *
 * The routes of the login page that read it are public: they have no session, and so no space of their
 * own. Each read names the space it is of (`withSpace`): the only one in use, or the one the version of
 * the logo finds.
 */
@Injectable()
export class BrandingService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BrandingService.name);

  /**
   * Read on every page load of every visitor, so it is kept in memory, by space. A space that is not
   * here has not been read yet; null, a space without a logo.
   */
  private readonly cached = new Map<number, Logo | null>();

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly audit: AuditService,
    events: EventsService,
  ) {
    // Of a deleted space nothing stays: its logo would go on being served by its address.
    events.spaceClosed$.subscribe((spaceId) => this.cached.delete(spaceId));
  }

  /**
   * The logo of the space `spaceId`, read in that space (`withSpace`) whatever space the caller is
   * in: a public route has none. Not inside `tenantTransaction`, where `withSpace` is refused.
   */
  async logo(spaceId: number): Promise<Logo | null> {
    const cached = this.cached.get(spaceId);
    if (cached !== undefined) return cached;
    const row = await withSpace(spaceId, () => this.prisma.setting.findUnique({ where: { spaceId_key: { spaceId, key: KEY } } }));
    const logo = row ? readLogo(row.value) : null;
    this.cached.set(spaceId, logo);
    return logo;
  }

  /**
   * The logo for who has no space yet: what the login page shows before anyone has a session
   * (`GET /branding`). The one of the space while a single one is in use; with more, none, and the web
   * shows the icon of the product: no team is the owner of the login page they all share
   * (docs/multi-tenant.md, Q13).
   */
  async defaultLogo(): Promise<Logo | null> {
    const inUse = await this.prisma.space.findMany({ where: { status: SpaceStatus.ACTIVE, deletedAt: null }, select: { id: true }, take: 2 });
    return inUse.length === 1 ? await this.logo(inUse[0].id) : null;
  }

  /**
   * The logo whose version is `hash` (`?v=` of its public address), of whichever space has it
   * (`Space.logoHash`, a global table: found without a space). Without one, or for a hash no space
   * has (an address from before a change of the logo), the one of the login page (`defaultLogo`).
   */
  async logoByHash(hash: unknown): Promise<Logo | null> {
    if (typeof hash === 'string' && LOGO_VERSION.test(hash)) {
      for (const logo of this.cached.values()) if (logo?.version === hash) return logo;
      const space = await this.prisma.space.findFirst({ where: { logoHash: hash, ...OPEN_SPACE }, select: { id: true } });
      const logo = space ? await this.logo(space.id) : null;
      if (logo?.version === hash) return logo;
    }
    return this.defaultLogo();
  }

  /**
   * Fills in `Space.logoHash` as the API starts, from the logo each space has: the migration
   * 20261209120000_spaces leaves it empty (docs/multi-tenant.md 6.1), and a hand edit of the settings
   * table could leave it behind. A failure is logged and the start goes on: with a single space, the
   * public address of the logo still finds its logo.
   */
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.fillLogoHashes();
    } catch (error) {
      this.logger.error(`No se pudo completar el hash del logo de los espacios: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * `Space.logoHash` of each open space (`OPEN_SPACE`): the version of its logo, or null without one.
   * Writes only what changed. Space is a global table, read and written without a space; the logo of
   * each space is read in that space (`withSpace`).
   */
  private async fillLogoHashes(): Promise<void> {
    const spaces = await this.prisma.space.findMany({ where: OPEN_SPACE, select: { id: true, logoHash: true }, orderBy: { id: 'asc' } });
    for (const space of spaces) {
      // One space at a time: a logo can weigh up to 512 KB, and none is kept in memory here.
      const row = await withSpace(space.id, () =>
        this.prisma.setting.findUnique({ where: { spaceId_key: { spaceId: space.id, key: KEY } }, select: { value: true } }),
      );
      const hash = (row && readLogo(row.value)?.version) ?? null;
      if (hash !== space.logoHash) await this.prisma.space.update({ where: { id: space.id }, data: { logoHash: hash } });
    }
  }

  async setLogo(file: Buffer): Promise<Logo> {
    const mime = imageType(file);
    if (!mime) throw new BadRequestException('El logo debe ser una imagen PNG, JPG o WebP.');
    if (file.length > LOGO_MAX_BYTES) {
      throw new BadRequestException(`El logo no puede pesar más de ${LOGO_MAX_BYTES / 1024} KB. Usa una imagen más pequeña.`);
    }
    const spaceId = currentSpaceId();
    const logo: Logo = { mime, data: file, version: versionOf(file) };
    const value = JSON.stringify({ mime, version: logo.version, data: file.toString('base64') } satisfies StoredLogo);
    // The logo and its hash on the space, in one transaction: the public address never finds a space
    // by a version it does not have.
    await this.prisma.tenantTransaction(async (tx) => {
      await lockEdit(tx, 'logo', spaceId);
      await tx.setting.upsert({ where: { spaceId_key: { spaceId, key: KEY } }, create: { spaceId, key: KEY, value }, update: { value } });
      const before = await swapHash(tx, spaceId, logo.version);
      // The same image again is not a change.
      if (before !== logo.version) await this.audit.record(tx, { action: 'config.branding.logo_changed', details: { before, after: logo.version } });
    });
    this.cached.set(spaceId, logo);
    return logo;
  }

  async removeLogo(): Promise<void> {
    const spaceId = currentSpaceId();
    await this.prisma.tenantTransaction(async (tx) => {
      await lockEdit(tx, 'logo', spaceId);
      await tx.setting.deleteMany({ where: { spaceId, key: KEY } });
      const before = await swapHash(tx, spaceId, null);
      // Without a logo there was nothing to remove.
      if (before) await this.audit.record(tx, { action: 'config.branding.logo_removed', details: { before } });
    });
    this.cached.set(spaceId, null);
  }
}

/** Writes `logoHash` on the space and answers the one it had: the version of the logo before this one. Under the lock of the logo (`lockEdit`). */
async function swapHash(tx: ScopedTx, spaceId: number, logoHash: string | null): Promise<string | null> {
  const space = await tx.space.findUniqueOrThrow({ where: { id: spaceId }, select: { logoHash: true } });
  await tx.space.update({ where: { id: spaceId }, data: { logoHash } });
  return space.logoHash;
}

/** See `Logo.version`. */
const versionOf = (image: Buffer): string => createHash('sha256').update(image).digest('hex').slice(0, 16);

/**
 * The version of the logo in `value`, a setting that came from another installation (SpaceImporter), or null when
 * it is not one `setLogo` would have kept: another kind of file, too big, or with the version of some other image.
 */
export function usableLogo(value: string): string | null {
  const logo = readLogo(value);
  const usable = logo && logo.data.length <= LOGO_MAX_BYTES && imageType(logo.data) === logo.mime && versionOf(logo.data) === logo.version;
  return usable ? logo.version : null;
}

/** A stored value that cannot be read counts as no logo: the default icon shows instead of an error. */
function readLogo(value: string): Logo | null {
  try {
    const stored = JSON.parse(value) as Partial<StoredLogo>;
    if (typeof stored.mime !== 'string' || typeof stored.version !== 'string' || typeof stored.data !== 'string') return null;
    return { mime: stored.mime, version: stored.version, data: Buffer.from(stored.data, 'base64') };
  } catch {
    return null;
  }
}
