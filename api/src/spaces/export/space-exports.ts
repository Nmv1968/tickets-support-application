import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import { spaceOf } from '../../admin/admin-spaces.service';
import type { TokenPayload } from '../../common/session-token';
import { exportsDir } from '../../tickets/attachment-files';
import { lockSuperadmins } from '../../users/admins';
import { failureText, isTold } from '../package/failure';
import { TenantPrisma } from '../tenant-prisma';
import { refuseWeakPassphrase } from './passphrase';
import { SpaceExporter } from './space-exporter';
import type { ExportProgress, ExportedPackage } from './space-exporter';

/** How long a package waits to be downloaded. It has everything of a space: it is not left there for ever. */
export const READY_MS = 60 * 60_000;

/** How long the API waits, as it stops, for the export in progress to let go of its file. */
const STOP_MS = 3_000;

/** An export of the console. It lives in the memory of the API: a restart forgets it, and takes its file away. */
export interface ExportJob {
  id: string;
  /** `preparing` the package, `ready` to be downloaded until `expiresAt`, or `failed`, with its `error`. */
  state: 'preparing' | 'ready' | 'failed';
  space: { id: number; slug: string; name: string };
  encrypted: boolean;
  /** With the hashes of the passwords of its users. */
  passwords: boolean;
  startedAt: string;
  endedAt: string | null;
  expiresAt: string | null;
  /** Only while it is being prepared. */
  progress: ExportProgress | null;
  /** Once it is ready. */
  file: { name: string; bytes: number; cases: number; attachments: number; missingFiles: number } | null;
  error: string | null;
}

/** What the console asks for. */
export interface ExportRequest {
  spaceId: number;
  passphrase?: string;
  passwords?: boolean;
}

interface Entry {
  job: ExportJob;
  stop: AbortController;
  path: string | null;
  expiry: NodeJS.Timeout | null;
}

/**
 * The exports of the console (docs/multi-tenant.md 6.2): each one is prepared in the background, in a file of
 * its own (`exportsDir`), and then downloaded, so that the transaction that reads the space never waits for a
 * slow connection. One at a time for the installation: each reads a whole space and compresses it.
 */
@Injectable()
export class SpaceExports implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(SpaceExports.name);
  private readonly entries = new Map<string, Entry>();
  private running: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: TenantPrisma,
    private readonly exporter: SpaceExporter,
  ) {}

  /** Nobody can ask for the packages of the process before this one. */
  async onApplicationBootstrap(): Promise<void> {
    await rm(exportsDir(), { recursive: true, force: true }).catch((error: unknown) => this.logger.warn(`No se pudo vaciar la carpeta de las exportaciones: ${String(error)}`));
  }

  async beforeApplicationShutdown(): Promise<void> {
    for (const { stop, expiry } of this.entries.values()) {
      stop.abort();
      if (expiry) clearTimeout(expiry);
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise((resolve) => (timer = setTimeout(resolve, STOP_MS)))]);
    clearTimeout(timer);
  }

  /** The exports there are, the last one first. */
  list(): ExportJob[] {
    return [...this.entries.values()].map(({ job }) => job).reverse();
  }

  get(id: string): ExportJob {
    return this.entry(id).job;
  }

  /**
   * Begins to prepare the package of a space, for the superadmin of `session`, who has to be one still when it
   * is ready. 404 for a space that is not there, 409 when there is another export in progress, and 400 for a
   * passphrase that is easy to guess, or for passwords without one.
   */
  async start({ spaceId, passphrase, passwords = false }: ExportRequest, session: TokenPayload): Promise<ExportJob> {
    if (passphrase !== undefined) refuseWeakPassphrase(passphrase);
    if (passwords && passphrase === undefined) throw new BadRequestException('Para incluir las contraseñas, el paquete tiene que ir cifrado con una frase de paso.');
    const space = await this.prisma.tenantTransaction((tx) => spaceOf(tx, spaceId));
    if ([...this.entries.values()].some(({ job }) => job.state === 'preparing')) throw new ConflictException('Ya se está preparando una exportación. Espera a que termine, o cancélala.');
    const job: ExportJob = {
      id: randomUUID(),
      state: 'preparing',
      space: { id: spaceId, slug: space.slug, name: space.name },
      encrypted: passphrase !== undefined,
      passwords,
      startedAt: new Date().toISOString(),
      endedAt: null,
      expiresAt: null,
      progress: null,
      file: null,
      error: null,
    };
    const entry: Entry = { job, stop: new AbortController(), path: null, expiry: null };
    this.entries.set(job.id, entry);
    this.running = this.prepare(entry, { passphrase, passwords, session });
    return job;
  }

  /** The file of the export `id`, to send it. 409 while it is not ready. */
  file(id: string): { path: string; name: string; bytes: number } {
    const { job, path } = this.entry(id);
    if (!job.file || !path) throw new ConflictException(job.error ?? 'La exportación todavía se está preparando.');
    return { path, name: job.file.name, bytes: job.file.bytes };
  }

  /** Cancels the export `id`, or takes its package away. */
  async remove(id: string): Promise<void> {
    const entry = this.entry(id);
    this.entries.delete(id);
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.stop.abort();
    if (entry.job.state === 'preparing') await this.running;
    await this.clear(id);
  }

  /** Once the export in progress is over, done or failed. */
  async settled(): Promise<void> {
    await this.running;
  }

  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new NotFoundException('Esa exportación ya no está. Vuelve a exportar el espacio.');
    return entry;
  }

  private async prepare(entry: Entry, { passphrase, passwords, session }: { passphrase?: string; passwords: boolean; session: TokenPayload }): Promise<void> {
    const { job, stop } = entry;
    try {
      const done = await this.exporter.export(job.space.id, {
        folder: join(exportsDir(), job.id),
        passphrase,
        passwords,
        signal: stop.signal,
        onProgress: (progress) => (job.progress = progress),
        authorize: (tx) => lockSuperadmins(tx, session),
      });
      // Cancelled when it was already done: nobody is left to download it, nor to take it away.
      stop.signal.throwIfAborted();
      this.ready(entry, done);
    } catch (error) {
      if (!stop.signal.aborted && !isTold(error)) this.logger.error(`No se pudo exportar el espacio «${job.space.name}».`, error instanceof Error ? error.stack : String(error));
      job.state = 'failed';
      job.error = failureText(error, 'No se pudo exportar el espacio. El registro del servidor dice por qué.');
      await this.clear(job.id);
    }
    job.progress = null;
    job.endedAt = new Date().toISOString();
  }

  private ready(entry: Entry, { path, name, bytes, cases, attachments, missingFiles }: ExportedPackage): void {
    const { job } = entry;
    entry.path = path;
    job.file = { name, bytes, cases, attachments, missingFiles };
    job.state = 'ready';
    job.expiresAt = new Date(Date.now() + READY_MS).toISOString();
    entry.expiry = setTimeout(() => void this.remove(job.id).catch(() => undefined), READY_MS);
    // It does not keep the process from ending.
    entry.expiry.unref();
  }

  /** The folder of an export. A file somebody is downloading goes once they are done with it, or with the next start. */
  private async clear(id: string): Promise<void> {
    await rm(join(exportsDir(), id), { recursive: true, force: true }).catch(() => undefined);
  }
}
