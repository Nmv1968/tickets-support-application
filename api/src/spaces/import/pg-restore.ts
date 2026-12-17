import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Injectable, Logger } from '@nestjs/common';
import { PackageError } from '../package/package-format';

/** How long it may take to read a whole dump: one of 50,000 cases takes seconds. */
const TIMEOUT_MS = 30 * 60_000;

/** How long it may go without writing anything. With one damaged byte in a dump it may read the same again and again, for ever. */
const SILENCE_MS = 60_000;

/** The most it may write: the text of the rows of an installation of v1, whose files are not in the dump. */
const MAX_OUTPUT_BYTES = 8 * 1024 ** 3;

/** What it says when it fails goes to the log, not all of it. */
const MAX_ERROR_BYTES = 4_000;

export interface PgRestoreLimits {
  timeoutMs: number;
  silenceMs: number;
  outputBytes: number;
}

const UNREADABLE = 'El respaldo no se puede leer: no es un archivo de PostgreSQL, o está dañado. Copia el archivo otra vez e inténtalo de nuevo.';

/**
 * Reads the rows of a dump of PostgreSQL (`pg_dump -Fc`) with `pg_restore --data-only`, which writes them as text
 * and touches no database (docs/multi-tenant.md 6.2). It runs on its own: an argument list and no shell, nothing
 * of the environment of the API but where to find it, and limits: of time, of time without a word, and of what it
 * writes.
 */
@Injectable()
export class PgRestore {
  private readonly logger = new Logger(PgRestore.name);

  /** For a test: a program that is slow, or that writes without an end. */
  limits: PgRestoreLimits = { timeoutMs: TIMEOUT_MS, silenceMs: SILENCE_MS, outputBytes: MAX_OUTPUT_BYTES };

  /**
   * The text of the rows of the dump in `path`, or only of `tables`, in `timeoutMs` at most. Whoever stops reading
   * stops the program. Fails with `PackageError` for a dump that it cannot read, and for one over the limits.
   */
  async *read(path: string, { tables = [], timeoutMs = this.limits.timeoutMs, signal }: { tables?: readonly string[]; timeoutMs?: number; signal?: AbortSignal } = {}): AsyncGenerator<Buffer> {
    signal?.throwIfAborted();
    const args = ['--data-only', '--no-owner', '--no-privileges', ...tables.map((table) => `--table=${table}`), '--file=-'];
    const child = this.start(args, path);
    let said = '';
    /** Why it was stopped, for who chose the file. */
    let stopped: string | null = null;
    const kill = () => void child.kill('SIGKILL');
    const stopIn = (ms: number, why: string) =>
      setTimeout(() => {
        stopped ??= why;
        kill();
      }, ms);
    const timer = stopIn(timeoutMs, 'El respaldo tardó demasiado en leerse. No se importa.');
    let silence = stopIn(this.limits.silenceMs, UNREADABLE);
    signal?.addEventListener('abort', kill, { once: true });
    const ended = new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, error }));
      child.once('close', (code) => resolve({ code }));
    });
    child.stderr.on('data', (part: Buffer) => {
      if (said.length < MAX_ERROR_BYTES) said += part.toString('utf8');
    });
    let bytes = 0;
    try {
      for await (const part of child.stdout as AsyncIterable<Buffer>) {
        // Only its own silence counts: whoever reads may take as long as the disk does.
        clearTimeout(silence);
        bytes += part.length;
        if (bytes > this.limits.outputBytes) throw new PackageError('El respaldo tiene más datos de los permitidos. No se importa.');
        yield part;
        silence = stopIn(this.limits.silenceMs, UNREADABLE);
      }
      const { code, error } = await ended;
      signal?.throwIfAborted();
      if (stopped) {
        this.logger.warn('Se detuvo pg_restore, que no terminaba de leer un respaldo.');
        throw new PackageError(stopped);
      }
      if (error || code !== 0) throw this.failure(error, said);
    } finally {
      clearTimeout(timer);
      clearTimeout(silence);
      signal?.removeEventListener('abort', kill);
      kill();
    }
  }

  /** Starts the program over the dump in `path`. Apart for the tests, which run the one of a container. */
  protected start(args: readonly string[], path: string): ChildProcessWithoutNullStreams {
    return this.spawn('pg_restore', [...args, '--', path]);
  }

  /** `command` with what it needs to run and nothing else: none of the secrets of the API, nor the address of its database. */
  protected spawn(command: string, args: readonly string[]): ChildProcessWithoutNullStreams {
    const { PATH, SystemRoot } = process.env;
    return spawn(command, args, { env: { PATH, ...(SystemRoot && { SystemRoot }), LC_ALL: 'C' }, shell: false, windowsHide: true });
  }

  private failure(error: NodeJS.ErrnoException | undefined, said: string): Error {
    if (error?.code === 'ENOENT') return new PackageError('Este servidor no tiene pg_restore, el programa que lee los respaldos de la versión 1.0.0. Actualiza la imagen de la aplicación.');
    if (error) return error;
    this.logger.warn(`pg_restore no pudo leer un respaldo: ${said.trim().slice(0, MAX_ERROR_BYTES)}`);
    if (/unsupported version/i.test(said)) return new PackageError('El respaldo se hizo con una versión de PostgreSQL más nueva que la que este servidor lee. No se importa.');
    return new PackageError(UNREADABLE);
  }
}
