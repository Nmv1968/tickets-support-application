import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { BeforeApplicationShutdown, OnApplicationBootstrap } from '@nestjs/common';
import type { TokenPayload } from '../../common/session-token';
import { importsDir } from '../../tickets/attachment-files';
import { lockSuperadmins } from '../../users/admins';
import { failureText, isTold } from '../package/failure';
import { PackageError } from '../package/package-format';
import { detached } from '../space-context';
import { inspect } from './import-inspection';
import type { Inspection, InspectionProgress } from './import-inspection';
import { ImportPlanner } from './import-plan';
import type { ImportAnswers, ImportPreview } from './import-plan';
import type { ImportSource } from './import-source';
import { SourceOpener } from './source-opener';
import { ImportStopped, ONE_AT_A_TIME_MESSAGE, SpaceImporter } from './space-importer';
import type { ImportProgress, ImportResult } from './space-importer';
import { removeDeadFolders } from './work-folder';

/** How long a file waits for its passphrase or for the answers: nobody else can import meanwhile. */
export const ANSWER_MS = 24 * 60 * 60_000;

/** How often the API looks for an import of the command line that died: its space takes the turn of any other. */
export const LOOK_MS = 5 * 60_000;

/** How long the API waits, as it stops, for the batch in progress. */
const STOP_MS = 3_000;

/**
 * Where an import is:
 * - `checking`: the whole file is being read, and everything in it checked.
 * - `locked`: the file is encrypted, and waits for its passphrase (`SpaceImports.unlock`). `error` says whether it has none yet or the one given is not it.
 * - `ready`: it is right, and waits for the answers to its `preview` (`SpaceImports.start`).
 * - `importing`: the space is being filled.
 * - `done`, with its `result`, or `failed`, with its `error`: there is nothing left of it but this.
 */
export type ImportState = 'checking' | 'locked' | 'ready' | 'importing' | 'done' | 'failed';

/** The import of the console. It lives in the memory of the API: a restart forgets it, and undoes what it had done. */
export interface ImportJob {
  id: string;
  state: ImportState;
  /** The file it reads: one that was uploaded, or one of the folder of the server. */
  source: { kind: 'upload' | 'folder'; name: string };
  startedAt: string;
  endedAt: string | null;
  /** In `checking` and in `importing`. `total` is null when it is not known. */
  progress: InspectionProgress | ImportProgress | null;
  /** From `ready` on. */
  preview: ImportPreview | null;
  result: ImportResult | null;
  /** In `locked` and in `failed`. */
  error: { message: string; code: 'PASSPHRASE_REQUIRED' | 'PASSPHRASE_WRONG' | null } | null;
}

/** The file to import. */
export interface ImportFile {
  kind: 'upload' | 'folder';
  /** As the person knows it. */
  name: string;
  /** Where it is. */
  path: string;
  passphrase?: string;
  /** Called once nothing reads the file any more: an upload goes then. */
  release?: () => Promise<void>;
}

interface Entry {
  job: ImportJob;
  file: ImportFile;
  stop: AbortController;
  source: ImportSource | null;
  inspection: Inspection | null;
  expiry: NodeJS.Timeout | null;
}

const CANCELLED = 'Se canceló la importación.';

/**
 * The imports of the console (docs/multi-tenant.md 6.2), one at a time for the installation, each in the
 * background: the console asks how it goes. A file is read and checked whole before anybody is asked anything,
 * and nothing is written before the answers. The folder of the work (`importsDir`) is only of this process.
 */
@Injectable()
export class SpaceImports implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(SpaceImports.name);
  private entry: Entry | null = null;
  /** What goes on in the background, the undoing of the last start included. It never fails. */
  private running: Promise<void> = Promise.resolve();
  private looking: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(
    private readonly opener: SourceOpener,
    private readonly planner: ImportPlanner,
    private readonly importer: SpaceImporter,
  ) {}

  /**
   * Undoes the import a stop left halfway. Not awaited: the API takes requests meanwhile, and another import waits
   * for its turn. One of the command line may die at any time, so the API goes on looking.
   */
  onApplicationBootstrap(): void {
    this.run(() => this.clearWork().catch((error: unknown) => this.logger.error('No se pudo vaciar la carpeta de trabajo de las importaciones.', stackOf(error))));
    this.run(() => this.recover({ console: true }));
    this.looking = setInterval(() => {
      // With one in progress there is no other, and one that begins looks by itself.
      if (!this.entry || isOver(this.entry.job)) this.run(() => this.recover({ console: false }));
    }, LOOK_MS);
    this.looking.unref();
  }

  /** The API stops: no other batch begins, and the one in progress gets a moment. What there is of the space goes as the next one starts. */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    if (this.looking) clearInterval(this.looking);
    if (this.entry?.expiry) clearTimeout(this.entry.expiry);
    this.entry?.stop.abort(new ImportStopped());
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.running, new Promise((resolve) => (timer = setTimeout(resolve, STOP_MS)))]);
    clearTimeout(timer);
  }

  /** The import there is, in progress or just over, or null. */
  current(): ImportJob | null {
    return this.entry?.job ?? null;
  }

  get(id: string): ImportJob {
    return this.of(id).job;
  }

  /** Begins to read `file`. 409 while there is another import that is not over: that one has to end, or be cancelled (`remove`). */
  open(file: ImportFile): ImportJob {
    if (this.entry && !isOver(this.entry.job)) throw new ConflictException(ONE_AT_A_TIME_MESSAGE);
    const job: ImportJob = {
      id: randomUUID(),
      state: 'checking',
      source: { kind: file.kind, name: file.name },
      startedAt: new Date().toISOString(),
      endedAt: null,
      progress: null,
      preview: null,
      result: null,
      error: null,
    };
    const entry: Entry = { job, file, stop: new AbortController(), source: null, inspection: null, expiry: null };
    this.entry = entry;
    this.run(() => this.check(entry, file.passphrase));
    return job;
  }

  /** Tries `passphrase` with the encrypted file of an import that is `locked`. */
  unlock(id: string, passphrase: string): ImportJob {
    const entry = this.of(id);
    if (entry.job.state !== 'locked') throw new ConflictException('Esta importación no espera una frase de paso.');
    if (entry.expiry) clearTimeout(entry.expiry);
    Object.assign(entry.job, { state: 'checking', error: null } satisfies Partial<ImportJob>);
    this.run(() => this.check(entry, passphrase));
    return entry.job;
  }

  /**
   * Begins to import what was read, for the superadmin of `session`. Answers once the space is there to be filled:
   * what cannot be done with the answers is a 400 or a 409 of this call, and the import is still `ready` for others.
   */
  async start(id: string, answers: ImportAnswers, session: TokenPayload): Promise<ImportJob> {
    const entry = this.of(id);
    const { job, source, inspection, stop } = entry;
    if (job.state !== 'ready' || !source || !inspection) throw new ConflictException(job.state === 'importing' ? 'La importación ya empezó.' : 'Esta importación no espera respuestas.');
    job.state = 'importing';
    try {
      // One of the command line that died has the turn until somebody undoes it.
      await this.recover({ console: false });
      const work = await this.importer.begin({
        source,
        inspection,
        answers,
        origin: 'console',
        authorize: (tx) => lockSuperadmins(tx, session),
        signal: stop.signal,
        onProgress: (progress) => (job.progress = progress),
      });
      if (entry.expiry) clearTimeout(entry.expiry);
      this.run(() => this.fill(entry, work));
    } catch (error) {
      // Nothing was written.
      if (stop.signal.aborted) {
        await this.fail(entry, error, CANCELLED);
        throw new ConflictException(CANCELLED);
      }
      job.state = 'ready';
      throw error;
    }
    return job;
  }

  /**
   * Cancels the import `id` and, when it is over, forgets it. One that is filling its space goes on being there,
   * `failed`, while what it wrote is undone.
   */
  async remove(id: string): Promise<void> {
    const entry = this.of(id);
    entry.stop.abort(new Error(CANCELLED));
    if (entry.job.state === 'importing') return;
    this.entry = null;
    await this.running;
    await this.close(entry);
  }

  /** Once what goes on in the background is over, done or failed. */
  async settled(): Promise<void> {
    let seen: Promise<void> | undefined;
    while (seen !== this.running) await (seen = this.running);
  }

  private of(id: string): Entry {
    if (this.entry?.job.id !== id) throw new NotFoundException('Esa importación ya no está. Empieza otra.');
    return this.entry;
  }

  /** `work` after what there was: the undoing of the last start, or a file that is still being closed. */
  private run(work: () => Promise<void>): void {
    this.running = this.running.then(() => (this.stopping ? undefined : work()));
  }

  /** Undoes what the imports that died left (`SpaceImporter.recover`), their folders too. It does not fail: whoever calls goes on. */
  private async recover(options: { console: boolean }): Promise<void> {
    try {
      await removeDeadFolders();
      await detached(null, () => this.importer.recover(options));
    } catch (error) {
      this.logger.error('No se pudo deshacer una importación que quedó a medias. Se intenta otra vez en unos minutos, o en el próximo arranque.', stackOf(error));
    }
  }

  /** Reads the whole of the file, and what the preview says of it. */
  private async check(entry: Entry, passphrase?: string): Promise<void> {
    const { job, file, stop } = entry;
    const { signal } = stop;
    try {
      await this.clearWork();
      entry.source = await this.opener.open(file.path, { workFolder: join(workDir(), job.id), passphrase, onServer: file.kind === 'folder', signal });
      entry.inspection = await inspect(entry.source, { signal, onProgress: (progress) => (job.progress = progress) });
      // Before the preview: the usernames of an import that died are free again.
      await this.recover({ console: false });
      job.preview = await this.planner.preview(entry.source.facts, entry.inspection);
      signal.throwIfAborted();
      Object.assign(job, { state: 'ready', progress: null } satisfies Partial<ImportJob>);
      this.expire(entry);
    } catch (error) {
      if (error instanceof PackageError && error.code && !signal.aborted) {
        Object.assign(job, { state: 'locked', progress: null, error: { message: error.message, code: error.code } } satisfies Partial<ImportJob>);
        this.expire(entry);
        return;
      }
      await this.fail(entry, error, 'No se pudo leer el archivo. El registro del servidor dice por qué.');
    }
  }

  /** An import that waits for somebody does not do it for ever. */
  private expire(entry: Entry): void {
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.expiry = setTimeout(() => void this.remove(entry.job.id).catch(() => undefined), ANSWER_MS);
    // It does not keep the process from ending.
    entry.expiry.unref();
  }

  private async fill(entry: Entry, work: Awaited<ReturnType<SpaceImporter['begin']>>): Promise<void> {
    const { job } = entry;
    try {
      const result = await this.importer.fill(work);
      await this.close(entry);
      Object.assign(job, { state: 'done', progress: null, result, endedAt: new Date().toISOString() } satisfies Partial<ImportJob>);
    } catch (error) {
      await this.fail(entry, error, 'No se pudo terminar la importación, y se deshizo. El registro del servidor dice por qué.');
    }
  }

  private async fail(entry: Entry, error: unknown, otherwise: string): Promise<void> {
    const { job, stop } = entry;
    if (!stop.signal.aborted && !isTold(error)) this.logger.error(`No se pudo importar «${job.source.name}».`, stackOf(error));
    await this.close(entry);
    const message = stop.signal.aborted ? CANCELLED : failureText(error, otherwise);
    Object.assign(job, { state: 'failed', progress: null, error: { message, code: null }, endedAt: new Date().toISOString() } satisfies Partial<ImportJob>);
  }

  /** Lets go of the file and of what was written to read it. It may be called again. */
  private async close(entry: Entry): Promise<void> {
    const { source, file, expiry } = entry;
    entry.source = null;
    entry.inspection = null;
    if (expiry) clearTimeout(expiry);
    await source?.close().catch(() => undefined);
    await this.clearWork();
    const { release } = file;
    file.release = undefined;
    await release?.().catch((error: unknown) => this.logger.warn(`No se pudo borrar el archivo de una importación: ${String(error)}`));
  }

  private async clearWork(): Promise<void> {
    await rm(workDir(), { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Where an import writes what it reads: the dump of a .zip, and the rows of v1 as the ones of a package. */
const workDir = (): string => join(importsDir(), 'work');

const isOver = ({ state }: ImportJob): boolean => state === 'done' || state === 'failed';

const stackOf = (error: unknown): string => (error instanceof Error ? (error.stack ?? error.message) : String(error));
