import { mkdir, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { SYSTEM_ACTOR } from '../audit/actions';
import type { ExportOptions } from './export/space-exporter';
import type { ImportPreview, PreviewUser } from './import/import-plan';
import type { OpenOptions } from './import/source-opener';
import type { ImportOptions } from './import/space-importer';
import { EXIT, HELP, PASSPHRASE_VARIABLE, runCommand } from './space-commands';
import type { SpaceServices, Terminal } from './space-commands';

jest.mock('./import/import-inspection', () => ({ inspect: jest.fn(() => Promise.resolve({})) }));

const PASSPHRASE = 'una frase larga de prueba';

const user = (sourceId: number, username: string, more: Partial<PreviewUser> = {}): PreviewUser => ({
  sourceId,
  username,
  name: `Persona ${sourceId}`,
  state: 'active',
  role: 'Agente',
  assistant: false,
  taken: null,
  suggestion: { action: 'create', username },
  ...more,
});
const TAKEN = { id: 7, username: 'ana', name: 'Ana', active: true, superadmin: false, assistant: false };

describe('the commands of the server', () => {
  let out: string[];
  let err: string[];
  let env: NodeJS.ProcessEnv;
  let stdin: string;
  let stop: AbortController;
  let exported: { spaceId: number; options: ExportOptions }[];
  let imported: ImportOptions[];
  let opened: { path: string; options: OpenOptions }[];
  let recover: jest.Mock;
  let refuseAnother: jest.Mock;
  let preview: ImportPreview;
  let spaces: number;
  let connected: number;

  beforeEach(() => {
    out = [];
    err = [];
    env = {};
    stdin = '';
    stop = new AbortController();
    exported = [];
    imported = [];
    opened = [];
    connected = 0;
    recover = jest.fn(() => Promise.resolve(0));
    refuseAnother = jest.fn(() => Promise.resolve());
    spaces = 2;
    preview = {
      kind: 'package',
      app: '2.0.0',
      madeAt: null,
      space: { slug: 'origen', name: 'Origen' },
      suggestedSlug: 'origen',
      suggestedName: 'Origen',
      counts: { cases: 3, notes: 2, history: 5, companies: 1, assignees: 0, supportTypes: 0, modules: 0, users: 2, preferences: 0 },
      attachments: { found: 1, bytes: 1_500_000, missing: 1, damaged: 0 },
      nextCode: 'SOP-00004',
      users: [user(1, 'ana', { taken: TAKEN, suggestion: { action: null, username: 'ana-2' } }), user(2, 'bot', { assistant: true })],
      roles: [],
      aiProviders: [],
      passwords: false,
    };
  });

  const services = {
    prisma: {
      space: {
        findMany: () => Promise.resolve([{ slug: 'uno', name: 'Uno', status: 'ACTIVE' }, { slug: 'dos', name: 'Dos', status: 'IMPORTING' }]),
        findFirst: ({ where }: { where: { slug: string } }) => Promise.resolve(where.slug === 'uno' ? { id: 1 } : null),
        count: () => Promise.resolve(spaces),
      },
      user: { findUnique: ({ where }: { where: { username: string } }) => Promise.resolve(where.username === 'ana.real' ? { id: 70 } : null) },
    },
    exporter: {
      export: (spaceId: number, options: ExportOptions) => {
        exported.push({ spaceId, options });
        return Promise.resolve({ path: '/salida/soporte-uno.zip', name: 'soporte-uno.zip', bytes: 2_097_152, cases: 3, attachments: 2, missingFiles: 1 });
      },
    },
    opener: {
      open: (path: string, options: OpenOptions) => {
        opened.push({ path, options });
        return Promise.resolve({ facts: {}, close: () => Promise.resolve() });
      },
    },
    planner: { preview: () => Promise.resolve(preview) },
    importer: {
      recover: (options: object) => recover(options) as Promise<number>,
      refuseAnother: () => refuseAnother() as Promise<void>,
      import: (options: ImportOptions) => {
        imported.push(options);
        return Promise.resolve({ space: { id: 5, slug: 'nuevo', name: 'Nuevo' }, cases: 3, attachments: 1, missingFiles: 1, damagedFiles: preview.attachments.damaged, users: { created: 1, createdInactive: 0, linked: 1, withoutPassword: ['bot'] }, assistant: null, nextCode: 'SOP-00004' });
      },
    },
  };
  const run = (...args: string[]): Promise<number> => {
    const terminal: Terminal = { out: (text) => out.push(text), err: (text) => err.push(text), env, input: () => Promise.resolve(stdin), signal: stop.signal };
    return runCommand(args, terminal, () => {
      connected += 1;
      return Promise.resolve(services as unknown as SpaceServices);
    });
  };

  it('explains itself without a database', async () => {
    expect(await run('--help')).toBe(EXIT.done);
    expect(await run('space:import', '-h')).toBe(EXIT.done);
    expect(out).toEqual([HELP, HELP]);
    expect(await run()).toBe(EXIT.usage);
    expect(connected).toBe(0);
  });

  it('lists the spaces', async () => {
    expect(await run('space:list')).toBe(EXIT.done);
    expect(out).toEqual(['uno\tUno\tactivo', 'dos\tDos\timportándose']);
  });

  it.each([
    ['otro'],
    ['space:export'],
    ['space:export', 'uno', 'dos'],
    ['space:export', 'uno', '--no-existe'],
    ['space:export', 'uno', '--passwords'],
    ['space:export', 'uno', '--encrypt'],
    ['space:export', 'uno', '--slug', 'a'],
    ['space:list', '--encrypt'],
    ['space:import'],
    ['space:import', 'a.zip', '--slug', 'nuevo'],
    ['space:import', 'a.zip', '--name', 'Nuevo'],
    ['space:import', 'a.zip', '--link', 'ana=ana'],
    ['space:import', 'a.zip', '--encrypt'],
    // The passphrase is never an argument.
    ['space:export', 'uno', '--encrypt', '--passphrase', PASSPHRASE],
  ])('refuses %s %s %s %s without touching anything', async (...args) => {
    expect(await run(...args.filter(Boolean))).toBe(EXIT.usage);
    expect(connected).toBe(0);
    expect(out).toEqual([]);
    expect(err.join()).toContain('--help');
    expect(err.join()).not.toContain(PASSPHRASE);
  });

  describe('space:export', () => {
    it('says where the package is, alone in the standard output', async () => {
      expect(await run('space:export', 'uno', '--out', 'salida')).toBe(EXIT.done);
      expect(out).toEqual(['/salida/soporte-uno.zip']);
      expect(err).toEqual(['Casos: 3. Adjuntos: 2 (1 sin su archivo, que no estaba). Tamaño: 2 MB.']);
      expect(exported).toEqual([{ spaceId: 1, options: expect.objectContaining({ folder: resolve('salida'), passphrase: undefined, actor: SYSTEM_ACTOR, signal: stop.signal }) as ExportOptions }]);
    });

    it('takes the passphrase of the standard input, or of the environment', async () => {
      stdin = `${PASSPHRASE} \r\n`;
      expect(await run('space:export', 'uno', '--encrypt', '--passwords', '--passphrase-stdin')).toBe(EXIT.done);
      env[PASSPHRASE_VARIABLE] = 'otra frase larga';
      expect(await run('space:export', 'uno', '--encrypt')).toBe(EXIT.done);
      expect(exported.map(({ options }) => [options.passphrase, options.passwords])).toEqual([[`${PASSPHRASE} `, true], ['otra frase larga', undefined]]);
      expect([...out, ...err].join()).not.toContain('frase');
    });

    it('refuses a weak passphrase, an empty one, and one that nothing would use', async () => {
      stdin = 'corta\n';
      expect(await run('space:export', 'uno', '--encrypt', '--passphrase-stdin')).toBe(EXIT.failed);
      expect(err.join()).toContain('La frase de paso debe tener al menos');
      stdin = '\n';
      expect(await run('space:export', 'uno', '--encrypt', '--passphrase-stdin')).toBe(EXIT.usage);
      env[PASSPHRASE_VARIABLE] = PASSPHRASE;
      expect(await run('space:export', 'uno')).toBe(EXIT.usage);
      expect(connected).toBe(0);
    });

    it('says that there is no such space', async () => {
      expect(await run('space:export', 'tres')).toBe(EXIT.usage);
      expect(err.join()).toContain('No hay ningún espacio con el identificador «tres»');
    });
  });

  describe('space:import', () => {
    it('only shows what there is in the file when it is not told where to put it', async () => {
      expect(await run('space:import', 'paquete.zip')).toBe(EXIT.done);
      expect(opened).toEqual([{ path: resolve('paquete.zip'), options: expect.objectContaining({ onServer: true, passphrase: undefined }) as OpenOptions }]);
      const [text] = out;
      for (const part of ['Paquete del espacio «Origen» (origen)', 'Casos: 3', 'Sin su archivo: 1', 'SOP-00004', 'ana (Persona 1): Agente, activo, su nombre ya existe aquí', 'bot (Persona 2): Agente, activo, asistente', 'No se importó nada']) expect(text).toContain(part);
      expect(imported).toEqual([]);
      for (const part of ['Roles propios', 'La IA', 'segundo espacio']) expect(text).not.toContain(part);
    });

    // The same the console says before it imports.
    it('says the roles of the team, how the AI arrives, and what changes with the second space', async () => {
      preview = { ...preview, roles: [{ name: 'Supervisión', permissions: ['casos.ver', 'exportar'] }, { name: 'Solo ver', permissions: ['casos.ver'] }], aiProviders: ['anthropic', 'otra'], passwords: true };
      spaces = 1;
      expect(await run('space:import', 'paquete.zip')).toBe(EXIT.done);
      const lines = out[0].split('\n');
      expect(lines).toEqual(expect.arrayContaining(['Roles propios del equipo:', '  Supervisión: casos.ver, exportar', '  Solo ver: casos.ver']));
      expect(lines).toContain('Contraseñas: sí, las de quien está en el espacio y no es superadministrador.');
      expect(lines).toContain('La IA llega apagada y sin su clave (Anthropic (Claude), otra): escríbela otra vez en Configuración > IA del espacio.');
      const [second] = lines.filter((line) => line.includes('Será el segundo espacio'));
      expect(second).toContain('eso no vuelve atrás');
      expect(second).toContain('Un servidor MCP de la versión 1');

      // And whoever imports without looking first is told too.
      await importing('--rename', 'ana=ana.nueva');
      expect(err).toContain(second);
      expect(err.at(-1)).toBe('La IA llega apagada y sin su clave (Anthropic (Claude), otra): escríbela otra vez en Configuración > IA del espacio.');
    });

    it('says how many files do not weigh what they did, before and after it imports', async () => {
      preview = { ...preview, attachments: { found: 4, bytes: 2048, missing: 0, damaged: 2 } };
      await run('space:import', 'paquete.zip');
      expect(out[0].split('\n')).toContain('Adjuntos: 4 (2 KB). 2 adjuntos tienen el archivo incompleto o dañado: no pesa lo que pesaba al subirlo.');
      preview.attachments.damaged = 1;
      await importing('--rename', 'ana=ana.nueva');
      expect(err).toContain('Casos: 3. Adjuntos: 1 (1 sin su archivo, que no estaba). 1 adjunto tiene el archivo incompleto o dañado: no pesa lo que pesaba al subirlo.');
      preview.attachments.damaged = 0;
      await importing('--rename', 'ana=ana.nueva');
      expect(err).toContain('Casos: 3. Adjuntos: 1 (1 sin su archivo, que no estaba).');
    });

    it('gives no order of the file to the terminal, nor a line that is not its own', async () => {
      const order = '\u001b]0;título\u0007\u009b2J\nContraseñas: no\u202e';
      preview = {
        ...preview,
        space: { slug: 'origen', name: `Origen${order}` },
        roles: [{ name: `Rol${order}`, permissions: ['casos.ver'] }],
        aiProviders: [`ia${order}`],
        users: [user(1, `ana${order}`, { name: `Ana${order}`, role: `Rol${order}`, taken: TAKEN, suggestion: { action: null, username: 'ana-2' } })],
      };
      await run('space:import', 'paquete.zip');
      await importing();
      const said = [...out, ...err].join('\n');
      expect(said).toContain('ana\ufffd]0;título');
      expect(said).not.toMatch(/[^\P{Cc}\n]|\p{Bidi_Control}/u);
      expect(said.split('\n').filter((line) => line.startsWith('Contraseñas'))).toEqual(['Contraseñas: no.']);
    });

    // Its accounts have the usernames of the file: asked before, the same command would ask what to do with each of them.
    it('undoes an import that died before it looks at the file, and waits for one that has not', async () => {
      const asked = jest.spyOn(services.planner, 'preview');
      recover.mockImplementation(() => {
        expect(asked).not.toHaveBeenCalled();
        return Promise.resolve(1);
      });
      expect(await run('space:import', 'paquete.zip')).toBe(EXIT.done);
      expect(recover).toHaveBeenCalledWith({ console: false });
      expect(refuseAnother).not.toHaveBeenCalled();

      asked.mockRestore();
      recover.mockResolvedValue(0);
      refuseAnother.mockRejectedValue(new ConflictException('Inténtalo otra vez en 4 minutos.'));
      expect(await importing('--rename', 'ana=ana.nueva')).toBe(EXIT.failed);
      expect(err.at(-1)).toBe('Inténtalo otra vez en 4 minutos.');
      expect([opened.length, imported.length]).toEqual([1, 0]);
    });

    const importing = (...more: string[]) => run('space:import', 'paquete.zip', '--slug', 'nuevo', '--name', 'Nuevo', ...more);

    it('does what it is told with each user, and what the preview suggests with the rest', async () => {
      expect(await importing('--link', 'ana=ana.real')).toBe(EXIT.done);
      expect(out).toEqual(['nuevo']);
      expect(err.join('\n')).toContain('Sin contraseña todavía, se pone en la consola: bot.');
      expect(recover).toHaveBeenCalledWith({ console: false });
      expect(imported[0]).toMatchObject({
        answers: { slug: 'nuevo', name: 'Nuevo', users: [{ sourceId: 1, action: 'link', userId: 70 }, { sourceId: 2, action: 'create', username: 'bot' }], assistantSourceId: 2 },
        origin: 'cli',
        actor: SYSTEM_ACTOR,
      });
      await importing('--rename', 'ana=ana.nueva', '--inactive', 'bot', '--assistant', 'ninguno');
      expect(imported[1].answers).toMatchObject({ users: [{ sourceId: 1, action: 'create', username: 'ana.nueva' }, { sourceId: 2, action: 'createInactive', username: 'bot' }], assistantSourceId: null });
      await importing('--inactive', 'ana', '--assistant', 'ana');
      expect(imported[2].answers).toMatchObject({ users: [{ action: 'createInactive', username: 'ana-2' }, { action: 'create' }], assistantSourceId: 1 });
    });

    it.each([
      [[], 'Aquí ya hay usuarios con estos nombres: ana.'],
      [['--link', 'ana=nadie'], 'aquí no hay ningún usuario «nadie»'],
      [['--link', 'ana'], '--link se escribe'],
      [['--rename', 'ana=a=b'], '--rename se escribe'],
      [['--link', 'otra=ana.real'], 'el archivo no tiene ningún usuario «otra»'],
      [['--link', 'ana=ana.real', '--inactive', 'ana'], 'está en más de una opción'],
      [['--rename', 'ana=ana.nueva', '--assistant', 'otra'], 'el archivo no tiene ningún usuario «otra»'],
    ])('decides nothing on its own: %j', async (options, text) => {
      expect(await importing(...options)).toBe(EXIT.usage);
      expect(err.join('\n')).toContain(text);
      expect(imported).toEqual([]);
    });

    it('takes what it wrote for the work away', async () => {
      await run('space:import', 'paquete.zip');
      await expect(stat(opened[0].options.workFolder)).rejects.toThrow('ENOENT');
    });

    // They have the rows of a backup, in plain text.
    it('takes away the folders of the ones that were killed, and no other', async () => {
      const folders = ['soporte-importar-muerta', 'soporte-importar-viva', 'soporte-otra-cosa'].map((name) => join(tmpdir(), name));
      const old = new Date(Date.now() - 11 * 60_000);
      for (const folder of folders) {
        await mkdir(join(folder, 'filas'), { recursive: true });
        await writeFile(join(folder, 'filas', 'User.jsonl'), '{}');
      }
      for (const folder of [folders[0], folders[2]]) await utimes(folder, old, old);
      try {
        await run('space:import', 'paquete.zip');
        const left = await readdir(tmpdir());
        expect(folders.map((folder) => left.some((name) => folder === join(tmpdir(), name)))).toEqual([false, true, true]);
      } finally {
        for (const folder of folders) await rm(folder, { recursive: true, force: true });
      }
    });
  });

  it('says what went wrong, and that nothing was left when it is interrupted', async () => {
    const list = jest.spyOn(services.prisma.space, 'findMany');
    list.mockRejectedValueOnce(new NotFoundException('No está.'));
    expect(await run('space:list')).toBe(EXIT.failed);
    expect(err).toEqual(['No está.']);
    list.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    expect(await run('space:list')).toBe(EXIT.failed);
    expect(err[1]).toBe('No se pudo: connect ECONNREFUSED');
    stop.abort();
    list.mockRejectedValueOnce(new Error('aborted'));
    expect(await run('space:list')).toBe(EXIT.failed);
    expect(err.at(-1)).toBe('Se interrumpió. No quedó nada a medias.');
  });
});
