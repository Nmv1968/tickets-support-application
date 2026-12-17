import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Logger } from '@nestjs/common';
import { PgRestore } from './pg-restore';
import type { PgRestoreLimits } from './pg-restore';

/** Runs `program`, some JavaScript, in the place of pg_restore: what matters here is what is done with it. */
class Instead extends PgRestore {
  args: string[] = [];
  child: ChildProcessWithoutNullStreams | undefined;

  constructor(
    private readonly program: string,
    limits: Partial<PgRestoreLimits> = {},
  ) {
    super();
    this.limits = { ...this.limits, ...limits };
  }

  protected override start(args: readonly string[], path: string): ChildProcessWithoutNullStreams {
    this.args = [...args, '--', path];
    return (this.child = this.spawn(process.execPath, ['-e', this.program]));
  }
}

const FOREVER = 'setInterval(() => process.stdout.write("x".repeat(1000)), 5)';

describe('PgRestore', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)));
  afterEach(() => jest.restoreAllMocks());

  const read = async (one: PgRestore, options?: Parameters<PgRestore['read']>[1]): Promise<string> => {
    const parts: Buffer[] = [];
    for await (const part of one.read('C:/respaldo; rm -rf.dump', options)) parts.push(part);
    return Buffer.concat(parts).toString('utf8');
  };
  const ended = ({ child }: Instead): Promise<unknown> => new Promise((resolve) => (child!.exitCode !== null || child!.signalCode !== null ? resolve(null) : child!.once('exit', resolve)));

  it('answers what the program writes, and asks only for the rows, as arguments and with no shell', async () => {
    const one = new Instead('process.stdout.write("COPY\\n"); process.stdout.write("fin")');
    expect(await read(one, { tables: ['User', 'Ticket'] })).toBe('COPY\nfin');
    expect(one.args).toEqual(['--data-only', '--no-owner', '--no-privileges', '--table=User', '--table=Ticket', '--file=-', '--', 'C:/respaldo; rm -rf.dump']);
  });

  it('gives the program nothing of the environment of the API', async () => {
    process.env.APP_SECRET = 'un-secreto-inventado';
    try {
      const given = JSON.parse(await read(new Instead('process.stdout.write(JSON.stringify(Object.keys(process.env)))'))) as string[];
      expect(given.map((name) => name.toUpperCase()).filter((name) => /SECRET|DATABASE|PASSWORD|PG|KEY|TOKEN/.test(name))).toEqual([]);
      expect(given).toContain('LC_ALL');
    } finally {
      delete process.env.APP_SECRET;
    }
  });

  it('stops one that takes too long', async () => {
    const one = new Instead('setInterval(() => undefined, 1000)', { timeoutMs: 300 });
    await expect(read(one)).rejects.toThrow('tardó demasiado');
    await ended(one);
  });

  it('has the time it is given', async () => {
    const one = new Instead(FOREVER);
    await expect(read(one, { timeoutMs: 300 })).rejects.toThrow('tardó demasiado');
    await ended(one);
  });

  // With one damaged byte, pg_restore may read the same part of the dump for ever.
  it.each(['', 'process.stdout.write("COPY");'])('stops one that does not write anything else: %s', async (first) => {
    const one = new Instead(`${first} setInterval(() => undefined, 1000)`, { silenceMs: 800 });
    await expect(read(one)).rejects.toMatchObject({ name: 'PackageError', message: expect.stringContaining('está dañado') as string });
    expect(warn).toHaveBeenCalled();
    await ended(one);
  });

  it('does not stop one that waits for who reads it', async () => {
    const one = new Instead('for (let part = 0; part < 20; part++) process.stdout.write("x".repeat(50_000))', { silenceMs: 1500 });
    let bytes = 0;
    for await (const part of one.read('a')) {
      if (!bytes) await new Promise((resolve) => setTimeout(resolve, 2000));
      bytes += part.length;
    }
    expect(bytes).toBe(1_000_000);
  });

  it('stops one that writes without an end', async () => {
    const one = new Instead(FOREVER, { outputBytes: 50_000 });
    await expect(read(one)).rejects.toThrow('más datos de los permitidos');
    await ended(one);
  });

  it('stops it when nobody goes on reading, and when the import is cancelled', async () => {
    const left = new Instead(FOREVER);
    for await (const part of left.read('a')) if (part) break;
    await ended(left);

    const stop = new AbortController();
    const cancelled = new Instead(FOREVER);
    const done = read(cancelled, { signal: stop.signal });
    setTimeout(() => stop.abort(new Error('se canceló')), 300);
    await expect(done).rejects.toThrow('se canceló');
    await ended(cancelled);
  });

  it.each([
    ['pg_restore: error: input file does not appear to be a valid archive', 'no es un archivo de PostgreSQL, o está dañado'],
    ['pg_restore: error: unsupported version (1.99) in file header', 'una versión de PostgreSQL más nueva'],
  ])('says what is wrong with the dump: %s', async (said, text) => {
    const one = new Instead(`process.stderr.write(${JSON.stringify(said)}); process.exitCode = 1`);
    await expect(read(one)).rejects.toMatchObject({ name: 'PackageError', message: expect.stringContaining(text) as string });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(said));
  });

  it('says that the server does not have it', async () => {
    class Missing extends PgRestore {
      protected override start(args: readonly string[]): ChildProcessWithoutNullStreams {
        return this.spawn('no-hay-ningun-pg-restore', args);
      }
    }
    await expect(read(new Missing())).rejects.toThrow('no tiene pg_restore');
  });
});
