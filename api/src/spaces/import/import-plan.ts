import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { SystemRole } from '@prisma/client';
import { refuseSeededUsername } from '../../admin/admin-users.service';
import { SLUG, SLUG_RULE } from '../../admin/admin.dto';
import { searchKey, ticketCode } from '../../common/labels';
import { requiredName, tidyName } from '../../common/named-catalog';
import { normalizePermissions } from '../../common/permissions';
import type { PermissionKey } from '../../common/permissions';
import { plainText } from '../../common/plain-text';
import { loginName, seededUsernames } from '../../users/credentials';
import { MAX_ROLES, ROLE_NAME_MAX } from '../../users/roles.service';
import { USERNAME } from '../../users/users.service';
import { PackageError } from '../package/package-format';
import type { RowOf } from '../package/package-format';
import { allSpaces } from '../space-context';
import { SYSTEM_ROLE_NAMES } from '../space-provisioner';
import { TenantPrisma } from '../tenant-prisma';
import type { ScopedTx } from '../tenant-prisma';
import type { Inspection } from './import-inspection';
import type { SourceFacts } from './import-source';

/** The longest username there may be (`USERNAME`), and the longest name of a space (`CreateSpaceDto`). */
const USERNAME_LENGTH = 40;
const SLUG_LENGTH = 40;

/**
 * What is done with a user of the source: `create`, an account that can be used in the new space; `link`, the
 * membership and all they wrote go to an account of this installation; `createInactive`, an account that only
 * gives a name to what they wrote, deactivated in the new space.
 */
export type UserAction = 'create' | 'link' | 'createInactive';

/** A user of the source, as the preview shows them. */
export interface PreviewUser {
  /** Their id in the source, which the answer names them by. */
  sourceId: number;
  username: string;
  name: string;
  /** `active` and `inactive`: members, who could use the space or not. `removed`: taken out of it. `author`: never a member, they only wrote in it. */
  state: 'active' | 'inactive' | 'removed' | 'author';
  /** The name of their role, null for who has no membership. */
  role: string | null;
  /** The user of the MCP server: the one a package says, and in a backup of v1 the one called as MCP_USERNAME is by default. */
  assistant: boolean;
  /**
   * The account of this installation that has their username. They may be the same person or not: nobody but who
   * imports can say. One of an `assistant` cannot be linked: it is of its own space.
   */
  taken: { id: number; username: string; name: string; active: boolean; superadmin: boolean; assistant: boolean } | null;
  /**
   * What the console starts with. `action` null when their username is taken: it has to be chosen. `username`:
   * theirs, or the nearest one that is free.
   */
  suggestion: { action: 'create' | 'createInactive' | null; username: string };
}

/** What the superadmin sees before anything is written (docs/multi-tenant.md, Q9). */
export interface ImportPreview {
  kind: SourceFacts['kind'];
  /** The version of the application the data is of. */
  app: string;
  madeAt: string | null;
  /** The space of a package, null for v1. `suggestedSlug` and `suggestedName` are free here, and empty for v1: there is nothing to take them from. */
  space: { slug: string; name: string } | null;
  suggestedSlug: string;
  suggestedName: string;
  counts: {
    cases: number;
    notes: number;
    history: number;
    companies: number;
    assignees: number;
    supportTypes: number;
    modules: number;
    users: number;
    preferences: number;
  };
  /**
   * `missing`: the attachments whose file is not in the source. They stay in their cases, without it. `damaged`: the
   * ones whose file does not weigh what it did when it was stored, as of a copy that was cut. They arrive as they are.
   */
  attachments: { found: number; bytes: number; missing: number; damaged: number };
  /** The code of the next case the new space will register. */
  nextCode: string;
  users: PreviewUser[];
  /** The roles the team made, which the new space gets. */
  roles: { name: string; permissions: PermissionKey[] }[];
  /** The providers of AI that arrive, inactive and without a key. */
  aiProviders: string[];
  /** Whether the users arrive with their passwords. Without them, a superadmin gives each one a password in the console. */
  passwords: boolean;
}

/** What the superadmin answers for one user of the preview. */
export interface UserAnswer {
  sourceId: number;
  action: UserAction;
  /** For `create` and `createInactive`. */
  username?: string | null;
  /** For `link`: an account of this installation. */
  userId?: number | null;
}

export interface ImportAnswers {
  slug: string;
  name: string;
  /** One for each user of the preview. */
  users: UserAnswer[];
  /** The user of the source who is the assistant (MCP) of the new space, one that is created; null for none. */
  assistantSourceId: number | null;
}

/** A user of the source with what is to be done, checked. */
export interface PlannedUser {
  source: RowOf<'User'>;
  action: UserAction;
  /** Of the account that is made. */
  username: string | null;
  /** Of the account that is linked. */
  linked: { id: number; username: string; superadmin: boolean } | null;
  assistant: boolean;
}

/** The answers, checked against the source and against this installation. */
export interface ImportPlan {
  slug: string;
  name: string;
  users: PlannedUser[];
  roles: CustomRole[];
}

/** A role the team made, as it is written in the new space. */
export interface CustomRole {
  sourceId: number;
  name: string;
  nameKey: string;
  permissions: PermissionKey[];
}

const ACCOUNT = { id: true, username: true, name: true, active: true, isSuperadmin: true, isAssistant: true } as const;

/** What the importer asks of this installation: what the preview suggests, and whether the answers can be done. */
@Injectable()
export class ImportPlanner {
  constructor(private readonly prisma: TenantPrisma) {}

  async preview(facts: SourceFacts, inspection: Inspection): Promise<ImportPreview> {
    const { counts, files, memberships } = inspection;
    const roles = new Map(inspection.roles.map((role) => [role.id, role]));
    const [accounts, spaces] = await Promise.all([
      allSpaces(() => this.prisma.user.findMany({ select: ACCOUNT })),
      this.prisma.space.findMany({ select: { slug: true, name: true, deletedAt: true } }),
    ]);
    const slugs = new Set(spaces.map(({ slug }) => slug));
    const suggestedSlug = facts.space && SLUG.test(facts.space.slug) ? firstFree(numbered(facts.space.slug, '-', SLUG_LENGTH), (slug) => slugs.has(slug)) : '';
    const names = new Set(spaces.filter(({ deletedAt }) => !deletedAt).map(({ name }) => searchKey(name)));
    const suggestedName = facts.space ? firstFree(numbered(tidyName(facts.space.name), ' ', 80), (name) => names.has(searchKey(name))) : '';

    const byUsername = new Map(accounts.map((account) => [account.username, account]));
    // No two rows are given the same one, nor one that the start of the API gives.
    const used = new Set([...byUsername.keys(), ...Object.values(seededUsernames(process.env))]);
    const assistant = assistantOf(facts, inspection);
    // Where the numbers of each name go: with thousands that want the same one, none tries again the ones before.
    const going = new Map<string, Iterator<string>>();
    const free = (wanted: string): string => {
      const base = USERNAME.test(wanted) ? wanted : 'usuario';
      const names = going.get(base) ?? numbered(base, '-', USERNAME_LENGTH);
      going.set(base, names);
      const username = firstFree(names, (one) => used.has(one));
      used.add(username);
      return username;
    };
    const users = inspection.users.map((user): PreviewUser => {
      const membership = memberships.get(user.id);
      const state = !membership ? 'author' : membership.removedAt ? 'removed' : membership.active && user.active ? 'active' : 'inactive';
      const role = membership && roles.get(membership.roleId);
      const account = byUsername.get(loginName(user.username));
      const isAssistant = user.id === assistant?.id;
      return {
        sourceId: user.id,
        username: user.username,
        name: user.name,
        state,
        role: role ? roleName(role) : null,
        assistant: isAssistant,
        taken: account
          ? { id: account.id, username: account.username, name: account.name, active: account.active, superadmin: account.isSuperadmin, assistant: account.isAssistant }
          : null,
        suggestion: {
          // The assistant gets a username of its own: nobody types it but once, in the .env of its MCP server.
          action: account && !isAssistant ? null : state === 'active' ? 'create' : 'createInactive',
          username: free(isAssistant && suggestedSlug ? `asistente-${suggestedSlug}`.slice(0, USERNAME_LENGTH).replace(/-+$/, '') : loginName(user.username)),
        },
      };
    });

    return {
      kind: facts.kind,
      app: facts.app,
      madeAt: facts.madeAt?.toISOString() ?? null,
      space: facts.space,
      suggestedSlug,
      suggestedName,
      counts: {
        cases: counts.Ticket,
        notes: counts.TicketNote,
        history: counts.TicketHistory,
        companies: counts.Company,
        assignees: counts.Assignee,
        supportTypes: counts.SupportType,
        modules: counts.SystemModule,
        users: counts.User,
        preferences: counts.UserPreference,
      },
      attachments: files,
      nextCode: ticketCode(Math.max(facts.lastTicketNumber, inspection.lastNumber) + 1),
      users,
      roles: customRoles(inspection.roles).map(({ name, permissions }) => ({ name, permissions })),
      aiProviders: inspection.providers,
      passwords: facts.passwords,
    };
  }

  /**
   * The plan of `answers`, or the 400 or 409 of what cannot be done, with everything that decides it read in
   * `tx`, which makes the space: nobody takes a username or deletes an account in between that the database
   * does not refuse.
   */
  async plan(tx: ScopedTx, inspection: Inspection, answers: ImportAnswers): Promise<ImportPlan> {
    if (!SLUG.test(answers.slug)) throw new BadRequestException(SLUG_RULE.message);
    const name = requiredName(answers.name);
    const given = new Map(answers.users.map((answer) => [answer.sourceId, answer]));
    if (given.size !== answers.users.length || given.size !== inspection.users.length) throw unanswered();

    const usernames = new Set<string>();
    const linked = new Set<number>();
    const users = inspection.users.map((source): { source: RowOf<'User'>; answer: UserAnswer; username: string | null } => {
      const answer = given.get(source.id);
      if (!answer) throw unanswered();
      if (answer.action === 'link') {
        if (answer.userId == null) throw new BadRequestException(`Elige a qué usuario se vincula ${named(source)}.`);
        if (linked.has(answer.userId)) throw new BadRequestException(`Dos usuarios del archivo no se pueden vincular a la misma cuenta. Cambia lo que se hace con ${named(source)}.`);
        linked.add(answer.userId);
        return { source, answer, username: null };
      }
      const username = loginName(answer.username ?? '');
      if (!USERNAME.test(username)) throw new BadRequestException(`El nombre de usuario de ${named(source)} debe tener de 3 a 40 caracteres: solo letras, números, punto, guion y guion bajo.`);
      if (usernames.has(username)) throw new BadRequestException(`El nombre de usuario «${username}» está dos veces. Cambia uno.`);
      refuseSeededUsername(username);
      usernames.add(username);
      return { source, answer, username };
    });

    const { assistantSourceId } = answers;
    const assistant = assistantSourceId === null ? null : users.find(({ source }) => source.id === assistantSourceId);
    if (assistant === undefined) throw new BadRequestException('El usuario elegido como asistente no está en el archivo.');
    if (assistant?.answer.action === 'link') throw new BadRequestException('El asistente del espacio nuevo tiene que ser un usuario que se crea: no se puede vincular a una cuenta que ya existe.');

    const there = await tx.user.findMany({ where: { OR: [{ username: { in: [...usernames] } }, { id: { in: [...linked] } }] }, select: ACCOUNT });
    const taken = there.filter(({ username }) => usernames.has(username)).map(({ username }) => `«${username}»`);
    if (taken.length) throw new ConflictException(`Ya hay usuarios con estos nombres: ${taken.slice(0, 10).join(', ')}. Elige otros, o vincula esas cuentas.`);
    const accounts = new Map(there.map((account) => [account.id, account]));
    return {
      slug: answers.slug,
      name,
      users: users.map(({ source, answer, username }) => {
        const account = answer.action === 'link' ? accounts.get(answer.userId!) : undefined;
        if (answer.action === 'link' && !account) throw new BadRequestException(`El usuario al que se vincula ${named(source)} no existe.`);
        // An assistant is of one space (docs/multi-tenant.md, phase 3).
        if (account?.isAssistant) throw new ConflictException(`«${account.username}» es el asistente de otro espacio: no se puede vincular a él.`);
        return {
          source,
          action: answer.action,
          username,
          linked: account ? { id: account.id, username: account.username, superadmin: account.isSuperadmin } : null,
          assistant: source.id === assistantSourceId,
        };
      }),
      roles: customRoles(inspection.roles),
    };
  }
}

/** A user of the file, in a message. */
const named = ({ username }: RowOf<'User'>): string => `«${plainText(username, 80)}»`;

const unanswered = (): BadRequestException => new BadRequestException('Di qué se hace con cada usuario del archivo, una sola vez.');

const roleName = ({ systemKey, name }: RowOf<'SpaceRole'>): string => (systemKey ? SYSTEM_ROLE_NAMES[systemKey] : name);

/** The user of the MCP server of the source: the member a package marks, and in v1 the agent with the name every installation started with. */
function assistantOf({ kind }: SourceFacts, { users, memberships }: Inspection): RowOf<'User'> | undefined {
  const inside = users.filter(({ id }) => memberships.get(id)?.removedAt === null);
  return inside.find(({ isAssistant, username }) => (kind === 'v1' ? username === 'claude' : isAssistant));
}

/** `wanted`, and then with a number after it, from 2 on, each cut to what fits. */
function* numbered(wanted: string, separator: string, length: number): Generator<string, never> {
  for (let number = 1; ; number++) {
    const end = number === 1 ? '' : `${separator}${number}`;
    yield wanted.slice(0, length - end.length).replace(/[-\s]+$/, '') + end;
  }
}

/** The next of `names`, which never end, that is not taken. */
function firstFree(names: Iterator<string>, taken: (name: string) => boolean): string {
  let name = names.next().value as string;
  while (taken(name)) name = names.next().value as string;
  return name;
}

/**
 * The roles the team of the source made, checked as `RolesService` checks one (docs/multi-tenant.md, phase 4):
 * a name that fits, of no other role, capitals and accents aside; permissions there are, with the ones they imply;
 * and as many as a space may have. Throws `PackageError` for one that the application could not have made.
 */
export function customRoles(roles: readonly RowOf<'SpaceRole'>[]): CustomRole[] {
  const keys = new Set(Object.values(SystemRole).map((systemKey) => searchKey(SYSTEM_ROLE_NAMES[systemKey])));
  const custom = roles.filter(({ systemKey }) => systemKey === null);
  if (custom.length + keys.size > MAX_ROLES) throw new PackageError(`El archivo tiene más de los ${MAX_ROLES} roles que puede tener un espacio. No se importa.`);
  return custom.map((role) => {
    const name = tidyName(role.name);
    const nameKey = searchKey(name);
    if (!name || name.length > ROLE_NAME_MAX) throw new PackageError('El archivo tiene un rol con un nombre que no vale. No se importa.');
    if (keys.has(nameKey)) throw new PackageError(`El archivo tiene dos roles con el nombre «${plainText(name)}». No se importa.`);
    keys.add(nameKey);
    const permissions = normalizePermissions(role.permissions);
    if (!permissions.length || permissions.length !== new Set(role.permissions).size) throw new PackageError(`El rol «${plainText(name)}» del archivo tiene permisos que no van juntos. No se importa.`);
    return { sourceId: role.id, name, nameKey, permissions };
  });
}
