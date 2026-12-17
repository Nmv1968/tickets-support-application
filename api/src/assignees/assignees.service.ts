import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { MAX_ID } from '../common/id.pipe';
import { searchKey } from '../common/labels';
import { NamedCatalogService, entryDto, namedTable } from '../common/named-catalog';
import type { CountedEntry, NamedCatalogRules, NamedEntryDto } from '../common/named-catalog';
import { tooLong } from '../common/validation';
import { EventsService } from '../events/events.service';
import { dropUnlinkedNotices } from '../notices/assignment-notices';
import { currentSpaceId } from '../spaces/current-space';
import { lockEdit } from '../spaces/edit-lock';
import { TenantPrisma } from '../spaces/tenant-prisma';
import type { ScopedTx } from '../spaces/tenant-prisma';

export const ASSIGNEE_NAME_MAX = 80;

/** The 400 of a user id that cannot be one. */
const NO_USER = { message: 'El usuario no existe' };

/** Used for both create and update. Create additionally requires the name. */
export class AssigneeInput {
  @IsOptional()
  @IsString()
  @MaxLength(ASSIGNEE_NAME_MAX, tooLong('El nombre', ASSIGNEE_NAME_MAX))
  name?: string;

  @IsOptional() @IsBoolean() active?: boolean;

  /** The user of the space who is this responsible (`GET /users`). Null takes the link away; left out, it stays as it is. */
  @IsOptional() @IsInt() @Min(1, NO_USER) @Max(MAX_ID, NO_USER) userId?: number | null;
}

/** A responsible, with the number of the cases assigned to them. */
export interface AssigneeDto extends NamedEntryDto {
  /** The user who is this responsible, null for none. Also one who is no longer in the space, or deactivated: the link stays. */
  userId: number | null;
  /** Their name, null with `userId`. */
  userName: string | null;
}

/**
 * Words the "Responsable" of a case already uses for something else, as `searchKey` leaves them:
 * the assistants read both as nobody.
 */
const RESERVED = new Set(['ninguno', 'sin asignar']);

/** True for a word that, written as the responsible of a case, means that it has none. */
export function meansNobody(name: string): boolean {
  return RESERVED.has(searchKey(name));
}

/** What a responsible is read with besides its columns: the name of the user it is linked to. */
const LINKED_USER = { membership: { select: { user: { select: { name: true } } } } } satisfies Prisma.AssigneeInclude;

/** A responsible as the catalog reads it. */
export type AssigneeRow = CountedEntry & Prisma.AssigneeGetPayload<{ select: { userId: true } & typeof LINKED_USER }>;

/** The name of the user `row` is linked to, null for none. */
const userNameOf = ({ userId, membership }: AssigneeRow): string | null => (userId === null ? null : (membership?.user.name ?? null));

/** The 400 of a user who cannot be a responsible: they are not in the space to attend its cases. */
export const NOT_A_MEMBER = 'Ese usuario no puede ser responsable: no es un miembro activo de este espacio.';

/** The 400 of the user of the MCP server, who attends no case. */
export const ASSISTANT_REFUSED = 'El usuario asistente no puede ser responsable.';

/**
 * Refuses to link a responsible to `userId`, in the transaction `tx` of the write, when it cannot be: who
 * is not an active member of the space (out of it, deactivated there or everywhere), the assistant, and who
 * is another responsible already. Answers the name of the user, for the audit. Under the lock of the edits
 * of that user: two links of the same user wait for each other, and the second one finds the first, as a
 * removal from the space waits for the link or the link for it. It comes after the lock of the responsible
 * (`NamedCatalogService.update`), and nothing that holds a user waits for a responsible. The other
 * responsible is looked for here, before the write: under row-level security a refusal of the unique index
 * would not say which one refused it (`violatesUnique`).
 */
async function linkable(tx: ScopedTx, userId: number): Promise<string> {
  const spaceId = currentSpaceId();
  await lockEdit(tx, 'user', userId);
  const member = await tx.membership.findUnique({
    where: { userId_spaceId: { userId, spaceId } },
    select: { active: true, removedAt: true, user: { select: { name: true, active: true, isAssistant: true } } },
  });
  if (!member || member.removedAt !== null || !member.active || !member.user.active) throw new BadRequestException(NOT_A_MEMBER);
  if (member.user.isAssistant) throw new BadRequestException(ASSISTANT_REFUSED);
  const other = await tx.assignee.findFirst({ where: { spaceId, userId }, select: { name: true } });
  if (other) throw new ConflictException(`Ese usuario ya es el responsable «${other.name}».`);
  return member.user.name;
}

/**
 * The people a case can be assigned to. A catalog of names, apart from the users of the app: a
 * responsible does not log in. A responsible may be linked to one member of the space, the person
 * who attends its cases ("Mis casos", and the notice of the bell when somebody else gives them one);
 * each member is one responsible at most. "Cliente" is one more name here, for the teams that leave
 * cases in the hands of the client.
 */
export const ASSIGNEES = {
  model: 'Assignee',
  table: (db) => namedTable(db.assignee),
  key: 'nameKey',
  // A name, with its key, and the user it is linked to if the request says one. The import of a sheet gives only the name.
  newEntry: (name: string, input?: AssigneeInput): Prisma.AssigneeCreateManyInput => ({ name, nameKey: searchKey(name), userId: input?.userId ?? undefined }),
  // A null `userId` takes the link away, unlike the name and the state.
  edit: (name: string | null, input: AssigneeInput): Prisma.AssigneeUncheckedUpdateInput => ({
    nameKey: name === null ? undefined : searchKey(name),
    userId: input.userId,
  }),
  toDto: (row: AssigneeRow): AssigneeDto => entryDto(row, { userId: row.userId, userName: userNameOf(row) }),
  include: LINKED_USER,
  // The same user again is no change, and is not checked again: they may have left the space since.
  checkWrite: async (tx, { userId }, before) =>
    userId === undefined || userId === null || userId === before?.userId ? undefined : { membership: { user: { name: await linkable(tx, userId) } } },
  reserved: { means: meansNobody, refusal: (name: string) => `"${name}" no puede ser el nombre de un responsable: en un caso ya significa otra cosa` },
  audit: { entity: 'assignee', own: (row: AssigneeRow) => ({ userId: row.userId, userName: userNameOf(row) }) },
  messages: {
    missing: 'El responsable no existe',
    taken: 'Ya existe un responsable con ese nombre',
    takenInactive: 'Ya existe un responsable con ese nombre, pero está inactivo. Actívalo en Configuración > Responsables.',
    inUse: (name: string, cases: number) =>
      `${name} tiene ${cases} ${cases === 1 ? 'caso asignado' : 'casos asignados'}. ` +
      'Desactívalo para que no aparezca en los casos nuevos, o reasigna sus casos antes de eliminarlo.',
  },
} satisfies NamedCatalogRules<AssigneeRow, AssigneeDto, AssigneeInput>;

/**
 * What an edit of a responsible owes to the bell of the user it stops being, for another user or for none: the
 * notices of its cases that they had not read go (`dropUnlinkedNotices`), and once the edit is committed their
 * streams hear of it, if one went. A rename, a change of state or the same user again takes nobody off. After the
 * write of the responsible, which changes a column of a unique index and so locks its row against a new case of it
 * (the key of a `TicketAssignee`): a write that gives it a case at the same moment waits for the edit and tells
 * the new user, or the edit waits for it and finds the notice it left the old one.
 */
function unlinkedNotices(events: EventsService): NonNullable<NamedCatalogRules<AssigneeRow, AssigneeDto, AssigneeInput>['afterEdit']> {
  return async (tx, before, after) => {
    const { id, userId } = before;
    if (userId === null || after.userId === userId) return undefined;
    const spaceId = currentSpaceId();
    return (await dropUnlinkedNotices(tx, id, userId)) ? () => events.noticesChanged({ spaceId, userId }) : undefined;
  };
}

@Injectable()
export class AssigneesService extends NamedCatalogService<AssigneeRow, AssigneeDto, AssigneeInput> {
  constructor(prisma: TenantPrisma, audit: AuditService, events: EventsService) {
    super(prisma, audit, { ...ASSIGNEES, afterEdit: unlinkedNotices(events) });
  }
}
