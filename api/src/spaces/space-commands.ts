import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { PROVIDERS } from '../ai/types';
import { SYSTEM_ACTOR } from '../audit/actions';
import { plainText } from '../common/plain-text';
import { loginName } from '../users/credentials';
import { refuseWeakPassphrase } from './export/passphrase';
import type { SpaceExporter } from './export/space-exporter';
import { inspect } from './import/import-inspection';
import type { ImportPlanner, ImportPreview, UserAnswer } from './import/import-plan';
import type { SourceOpener } from './import/source-opener';
import type { SpaceImporter } from './import/space-importer';
import { removeDeadFolders, withWorkFolder } from './import/work-folder';
import { failureText, isTold } from './package/failure';
import { allSpaces } from './space-context';
import type { TenantPrisma } from './tenant-prisma';

/** The variable with the passphrase of a package. Never an argument: the list of processes shows those, and the history of the terminal keeps them. */
export const PASSPHRASE_VARIABLE = 'PACKAGE_PASSPHRASE';

/** What a command ends with: 1 when it could not be done, and 2 when what was asked is not right. */
export const EXIT = { done: 0, failed: 1, usage: 2 } as const;

export const HELP = `Exporta e importa espacios desde la terminal del servidor. Hace lo mismo que la consola, con los mismos archivos.

Uso: node dist/cli.js <comando> [opciones]

Comandos:
  space:list
      Muestra los espacios de la instalación.

  space:export <identificador> [--out <carpeta>] [--encrypt] [--passwords]
      Guarda en un archivo todo lo que tiene un espacio: casos, notas, historial, adjuntos, catálogos y usuarios.
        --out <carpeta>      Dónde guardarlo. La carpeta actual si no se indica.
        --encrypt            Cifra el archivo con una frase de paso.
        --passwords          Incluye las contraseñas de los usuarios. Solo con --encrypt.

  space:import <ruta> [--slug <identificador> --name <nombre>] [opciones]
      Crea un espacio nuevo con un paquete (.zip o .zip.cifrado) o con el respaldo de una instalación 1.0.0: un archivo
      .dump, la carpeta donde está junto a adjuntos/, o un .zip con las dos cosas. Sin --slug solo muestra qué contiene.
        --slug <identificador>       El identificador del espacio nuevo: minúsculas, números y guiones.
        --name <nombre>              Su nombre.
        --link <usuario>=<cuenta>    Lo que hizo ese usuario del archivo pasa a ser de una cuenta que ya existe aquí.
        --rename <usuario>=<nombre>  Crea ese usuario con otro nombre de usuario.
        --inactive <usuario>         Crea ese usuario sin acceso, solo como autor de lo que hizo.
        --assistant <usuario>        El usuario que será el asistente (MCP) del espacio. "ninguno" para que no tenga.
      --link, --rename e --inactive se pueden repetir.

  Con las dos: --passphrase-stdin lee la frase de paso de la entrada estándar. También puede ir en la variable de entorno
  ${PASSPHRASE_VARIABLE}. Nunca va como argumento.

Termina con 0 si se hizo, con 1 si no se pudo y con 2 si el comando está mal escrito o falta decidir algo.`;

/** What the commands need of the process. */
export interface Terminal {
  out(text: string): void;
  /** For what is not the answer: how it goes, and what went wrong. */
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  /** All of the standard input. */
  input(): Promise<string>;
  /** Aborted when somebody interrupts the command. */
  signal: AbortSignal;
}

/** What the commands need of the API. */
export interface SpaceServices {
  prisma: Pick<TenantPrisma, 'space' | 'user'>;
  exporter: Pick<SpaceExporter, 'export'>;
  opener: Pick<SourceOpener, 'open'>;
  planner: Pick<ImportPlanner, 'preview'>;
  importer: Pick<SpaceImporter, 'import' | 'recover' | 'refuseAnother'>;
}

/** A command that is not right. */
class UsageError extends Error {}

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  out: { type: 'string' },
  encrypt: { type: 'boolean' },
  passwords: { type: 'boolean' },
  'passphrase-stdin': { type: 'boolean' },
  slug: { type: 'string' },
  name: { type: 'string' },
  link: { type: 'string', multiple: true },
  rename: { type: 'string', multiple: true },
  inactive: { type: 'string', multiple: true },
  assistant: { type: 'string' },
} as const;

type Options = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

/** The options of each command. Another one is a mistake, and not something to pass over: `--encrypt` in the wrong one would leave a file that is not encrypted. */
const ALLOWED: Readonly<Record<string, readonly (keyof Options)[]>> = {
  'space:list': [],
  'space:export': ['out', 'encrypt', 'passwords', 'passphrase-stdin'],
  'space:import': ['slug', 'name', 'link', 'rename', 'inactive', 'assistant', 'passphrase-stdin'],
};

/** Runs the command of `args`, and answers what the process ends with. `connect` gives the services once there is something to do with them. */
export async function runCommand(args: readonly string[], terminal: Terminal, connect: () => Promise<SpaceServices>): Promise<number> {
  try {
    const { command, operands, options } = parsed(args);
    if (options.help || !command) {
      terminal.out(HELP);
      return options.help ? EXIT.done : EXIT.usage;
    }
    if (command === 'space:list') {
      if (operands.length) throw new UsageError('space:list no lleva nada más.');
      await list(terminal, await connect());
      return EXIT.done;
    }
    const [operand] = operands;
    if (operands.length !== 1) throw new UsageError(command === 'space:export' ? 'Indica el identificador del espacio.' : 'Indica la ruta del archivo.');
    return command === 'space:export' ? await exportSpace(operand, options, terminal, connect) : await importSpace(operand, options, terminal, connect);
  } catch (error) {
    if (error instanceof UsageError) {
      terminal.err(`${error.message}\nUsa --help para ver cómo se escribe.`);
      return EXIT.usage;
    }
    if (terminal.signal.aborted) terminal.err('Se interrumpió. No quedó nada a medias.');
    else terminal.err(failureText(error, `No se pudo: ${error instanceof Error ? error.message : String(error)}`));
    if (!terminal.signal.aborted && !isTold(error) && error instanceof Error && error.stack) terminal.err(error.stack);
    return EXIT.failed;
  }
}

function parsed(args: readonly string[]): { command: string | undefined; operands: string[]; options: Options } {
  let read: { values: Options; positionals: string[] };
  try {
    read = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true });
  } catch {
    throw new UsageError('Hay una opción que no existe, o a la que le falta su valor.');
  }
  const [command, ...operands] = read.positionals;
  if (command && !read.values.help) {
    if (!Object.hasOwn(ALLOWED, command)) throw new UsageError(`El comando «${command}» no existe.`);
    const other = (Object.keys(read.values) as (keyof Options)[]).find((option) => !ALLOWED[command].includes(option));
    if (other) throw new UsageError(`${command} no tiene la opción --${other}.`);
  }
  return { command, operands, options: read.values };
}

const STATUS = { ACTIVE: 'activo', SUSPENDED: 'suspendido', IMPORTING: 'importándose' } as const;

async function list(terminal: Terminal, { prisma }: SpaceServices): Promise<void> {
  const spaces = await prisma.space.findMany({ where: { deletedAt: null }, select: { slug: true, name: true, status: true }, orderBy: { id: 'asc' } });
  for (const { slug, name, status } of spaces) terminal.out(`${slug}\t${plainText(name)}\t${STATUS[status]}`);
}

async function exportSpace(slug: string, options: Options, terminal: Terminal, connect: () => Promise<SpaceServices>): Promise<number> {
  if (options.passwords && !options.encrypt) throw new UsageError('--passwords solo va con --encrypt: las contraseñas no salen en un archivo que cualquiera puede leer.');
  const given = await passphraseOf(options, terminal);
  if (options.encrypt && !given) throw new UsageError(`Falta la frase de paso: usa --passphrase-stdin, o la variable de entorno ${PASSPHRASE_VARIABLE}.`);
  if (given && !options.encrypt) throw new UsageError('Hay una frase de paso, pero no se pidió cifrar el archivo. Agrega --encrypt.');
  if (given) refuseWeakPassphrase(given);
  const { prisma, exporter } = await connect();
  const space = await prisma.space.findFirst({ where: { slug, deletedAt: null }, select: { id: true } });
  if (!space) throw new UsageError(`No hay ningún espacio con el identificador «${slug}». space:list los muestra.`);
  const { path, bytes, cases, attachments, missingFiles } = await exporter.export(space.id, {
    folder: resolve(options.out ?? '.'),
    passphrase: given,
    passwords: options.passwords,
    // Nobody logged in: it is whoever can enter the server.
    actor: SYSTEM_ACTOR,
    signal: terminal.signal,
  });
  terminal.err(`Casos: ${cases}. Adjuntos: ${attachments}${missingFiles ? ` (${missingFiles} sin su archivo, que no estaba)` : ''}. Tamaño: ${weight(bytes)}.`);
  terminal.out(path);
  return EXIT.done;
}

async function importSpace(path: string, options: Options, terminal: Terminal, connect: () => Promise<SpaceServices>): Promise<number> {
  const { slug, name, link, rename, inactive, assistant } = options;
  if (name && !slug) throw new UsageError('--name va con --slug.');
  if (slug && !name) throw new UsageError('Falta --name, el nombre del espacio nuevo.');
  if (!slug && (link || rename || inactive || assistant)) throw new UsageError('Para importar falta --slug, el identificador del espacio nuevo.');
  const passphrase = await passphraseOf(options, terminal);
  const { prisma, opener, planner, importer } = await connect();
  const { signal } = terminal;
  // Before anything is asked: an import that died has the turn of this one, and its accounts the usernames of the file.
  await removeDeadFolders();
  await importer.recover({ console: false });
  if (slug) await importer.refuseAnother();
  return withWorkFolder(async (workFolder) => {
    const source = await opener.open(resolve(path), { workFolder, passphrase, onServer: true, signal });
    try {
      terminal.err('Revisando el archivo…');
      const inspection = await inspect(source, { signal });
      const preview = await planner.preview(source.facts, inspection);
      const second = (await prisma.space.count()) === 1;
      if (!slug || !name) {
        terminal.out(described(preview, second));
        return EXIT.done;
      }
      const decided = answersOf(preview, options);
      const users = await Promise.all(decided.map((answer) => withAccount(answer, prisma)));
      if (second) terminal.err(SECOND_SPACE);
      terminal.err('Importando…');
      const result = await importer.import({
        source,
        inspection,
        answers: { slug, name, users, assistantSourceId: assistantOf(preview, options) },
        origin: 'cli',
        actor: SYSTEM_ACTOR,
        signal,
      });
      const { created, createdInactive, linked, withoutPassword } = result.users;
      terminal.err(`Casos: ${result.cases}. Adjuntos: ${result.attachments}${result.missingFiles ? ` (${result.missingFiles} sin su archivo, que no estaba)` : ''}.${damagedNote(result.damagedFiles)}`);
      terminal.err(`Usuarios creados: ${created}. Creados sin acceso: ${createdInactive}. Vinculados: ${linked}.`);
      if (withoutPassword.length) terminal.err(`Sin contraseña todavía, se pone en la consola: ${withoutPassword.join(', ')}.`);
      if (preview.aiProviders.length) terminal.err(aiNote(preview));
      terminal.out(result.space.slug);
      return EXIT.done;
    } finally {
      await source.close();
    }
  });
}

/** The passphrase, of the standard input when that is asked, or of the environment. Only the end of the line is not a part of it. */
async function passphraseOf(options: Options, terminal: Terminal): Promise<string | undefined> {
  if (!options['passphrase-stdin']) return terminal.env[PASSPHRASE_VARIABLE] || undefined;
  const given = (await terminal.input()).replace(/\r?\n$/, '');
  if (!given) throw new UsageError('La entrada estándar no tiene ninguna frase de paso.');
  return given;
}

/** An answer with the username of the account it links to, whose id is not known yet. */
type NamedAnswer = UserAnswer & { linkTo?: string };

/** What is done with each user of `preview`: what `options` say, and for the rest what the preview suggests. */
function answersOf({ users }: ImportPreview, options: Options): NamedAnswer[] {
  const names = new Set(users.map(({ username }) => username));
  const said = new Map<string, Omit<NamedAnswer, 'sourceId'>>();
  const say = (option: string, username: string, answer: Omit<NamedAnswer, 'sourceId'>) => {
    if (!names.has(username)) throw new UsageError(`--${option}: el archivo no tiene ningún usuario «${username}».`);
    if (said.has(username)) throw new UsageError(`«${username}» está en más de una opción. Decide una sola cosa.`);
    said.set(username, answer);
  };
  for (const [from, to] of pairs('link', options.link)) say('link', from, { action: 'link', linkTo: to });
  for (const [from, to] of pairs('rename', options.rename)) say('rename', from, { action: 'create', username: to });
  for (const username of options.inactive ?? []) say('inactive', username, { action: 'createInactive' });

  const undecided = users.filter(({ username, suggestion }) => !said.has(username) && !suggestion.action).map(({ username }) => plainText(username));
  if (undecided.length) {
    throw new UsageError(
      `Aquí ya hay usuarios con estos nombres: ${undecided.join(', ')}. Di de cada uno si es la misma persona (--link ${undecided[0]}=${undecided[0]}) o no (--rename ${undecided[0]}=<otro nombre>).`,
    );
  }
  return users.map(({ sourceId, username, suggestion }) => {
    const answer = said.get(username) ?? { action: suggestion.action! };
    return { sourceId, ...answer, ...(answer.action !== 'link' && { username: answer.username ?? suggestion.username }) };
  });
}

function assistantOf({ users }: ImportPreview, { assistant }: Options): number | null {
  if (assistant === 'ninguno') return null;
  const chosen = users.find((user) => (assistant === undefined ? user.assistant : user.username === assistant));
  if (assistant !== undefined && !chosen) throw new UsageError(`--assistant: el archivo no tiene ningún usuario «${assistant}».`);
  return chosen?.sourceId ?? null;
}

/** `answer` with the id of the account it links to. */
async function withAccount({ linkTo, ...answer }: NamedAnswer, prisma: SpaceServices['prisma']): Promise<UserAnswer> {
  if (linkTo === undefined) return answer;
  const account = await allSpaces(() => prisma.user.findUnique({ where: { username: loginName(linkTo) }, select: { id: true } }));
  if (!account) throw new UsageError(`--link: aquí no hay ningún usuario «${linkTo}».`);
  return { ...answer, userId: account.id };
}

const pairs = (option: string, values: readonly string[] = []): [string, string][] =>
  values.map((value) => {
    const [from, to, ...more] = value.split('=');
    if (!from || !to || more.length) throw new UsageError(`--${option} se escribe ${option === 'link' ? '<usuario>=<cuenta>' : '<usuario>=<nombre>'}.`);
    return [from, to];
  });

const MB = 1024 * 1024;
const weight = (bytes: number): string => (bytes < MB ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / MB).toLocaleString('es', { maximumFractionDigits: 1 })} MB`);

/** What changes for good with the second space, as the console says it. */
const SECOND_SPACE =
  'Será el segundo espacio de la instalación: cada espacio numera sus casos por su cuenta, y eso no vuelve atrás, tampoco si la importación falla. Un servidor MCP de la versión 1 podría cambiar un caso por otro: actualiza antes el de cada persona que lo use.';

const aiNote = ({ aiProviders }: ImportPreview): string => {
  const names = aiProviders.map((provider) => PROVIDERS.find(({ id }) => id === provider)?.label ?? plainText(provider));
  return `La IA llega apagada y sin su clave (${names.join(', ')}): escríbela otra vez en Configuración > IA del espacio.`;
};

/** The files that do not weigh what they did when they were uploaded, as the console says it. Nothing without any. */
const damagedNote = (files: number): string =>
  files ? ` ${files === 1 ? '1 adjunto tiene' : `${files} adjuntos tienen`} el archivo incompleto o dañado: no pesa lo que pesaba al subirlo.` : '';

/** A preview, for a terminal. `second`: there is one space. What the file says is written by whoever made it: none of it gives orders to the terminal, nor makes a line of its own. */
function described(preview: ImportPreview, second: boolean): string {
  const { counts, attachments, users, space, roles, aiProviders } = preview;
  const state = { active: 'activo', inactive: 'inactivo', removed: 'quitado del espacio', author: 'solo autor' };
  return [
    preview.kind === 'package' && space ? `Paquete del espacio «${plainText(space.name)}» (${plainText(space.slug)}), de la versión ${preview.app}.` : 'Respaldo de una instalación 1.0.0.',
    `Casos: ${counts.cases}. Notas: ${counts.notes}. Empresas: ${counts.companies}. Responsables: ${counts.assignees}. Tipos de soporte: ${counts.supportTypes}. Módulos: ${counts.modules}.`,
    `Adjuntos: ${attachments.found} (${weight(attachments.bytes)})${attachments.missing ? `. Sin su archivo: ${attachments.missing}` : ''}.${damagedNote(attachments.damaged)}`,
    `El próximo caso será ${preview.nextCode}.`,
    `Contraseñas: ${preview.passwords ? 'sí, las de quien está en el espacio y no es superadministrador' : 'no'}.`,
    ...(aiProviders.length ? [aiNote(preview)] : []),
    ...(roles.length ? ['Roles propios del equipo:', ...roles.map(({ name, permissions }) => `  ${plainText(name)}: ${permissions.join(', ')}`)] : []),
    'Usuarios:',
    ...users.map((user) => {
      const notes = [user.role && plainText(user.role), state[user.state], user.assistant && 'asistente', user.taken && 'su nombre ya existe aquí'].filter(Boolean);
      return `  ${plainText(user.username)} (${plainText(user.name)}): ${notes.join(', ')}`;
    }),
    ...(second ? [SECOND_SPACE] : []),
    'No se importó nada. Para importarlo, agrega --slug y --name.',
  ].join('\n');
}
