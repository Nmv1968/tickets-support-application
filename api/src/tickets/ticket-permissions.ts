import type { PermissionKey } from '../common/permissions';
import type { TicketInput } from './ticket-input';
import type { StoredTicket } from './ticket-mappers';

// Which permissions a write of a case asks for, field by field (docs/multi-tenant.md 4). The one answer for
// everything that writes one from a `TicketInput` or from something that says the same: the registration, the
// edit, and each row of an imported sheet.

type Case = Pick<StoredTicket, 'status' | 'archivedAt'>;
type Sent = Partial<TicketInput>;

/** Whether a value was sent. Null is "not sent", but in a field where it is a value: it empties it (`TicketInput`). */
const given = (value: unknown): boolean => value !== undefined && value !== null;
const sent = (value: unknown): boolean => value !== undefined;

const resolves = (before: Case, dto: Sent): boolean => dto.status === 'RESOLVED' && before.status !== 'RESOLVED';

/** A new case, before anything of it is said: pending, and not put away. */
const NEW_CASE: Case = { status: 'PENDING', archivedAt: null };

/** What sending each field asks for, besides what the others do: null for nothing. A field added to `TicketInput` does not compile until it is here. */
const ASKED: Readonly<Record<keyof TicketInput, (dto: Sent, before: Case) => PermissionKey | null>> = {
  date: ({ date }) => (given(date) ? 'casos.editar' : null),
  time: ({ time }) => (sent(time) ? 'casos.editar' : null),
  companyId: ({ companyId }) => (given(companyId) ? 'casos.editar' : null),
  description: ({ description }) => (given(description) ? 'casos.editar' : null),
  // To resolve a case or to open it again is to close it or to undo that; from pending to not solved is one more edit.
  status: ({ status }, before) => {
    if (!given(status) || status === before.status) return null;
    return status === 'RESOLVED' || before.status === 'RESOLVED' ? 'casos.cerrar' : 'casos.editar';
  },
  assigneeIds: ({ assigneeIds }) => (given(assigneeIds) ? 'casos.editar' : null),
  supportTypeIds: ({ supportTypeIds }) => (given(supportTypeIds) ? 'casos.editar' : null),
  archived: ({ archived }, before) => (given(archived) && archived !== (before.archivedAt !== null) ? 'casos.archivar' : null),
  priority: ({ priority }) => (sent(priority) ? 'casos.editar' : null),
  estimatedMinutes: ({ estimatedMinutes }) => (sent(estimatedMinutes) ? 'casos.editar' : null),
  spentMinutes: ({ spentMinutes }) => (given(spentMinutes) ? 'casos.editar' : null),
  moduleId: ({ moduleId }) => (sent(moduleId) ? 'casos.editar' : null),
  promisedDate: ({ promisedDate }) => (sent(promisedDate) ? 'casos.editar' : null),
  // Who closes a case tells the client so: `cerrar_caso` of the MCP server sends both at once.
  customerReply: (dto, before) => (sent(dto.customerReply) && !resolves(before, dto) ? 'casos.editar' : null),
  // Of a new case alone: an edit ignores them, and still asks for what they would be.
  note: ({ note }) => (given(note) ? 'casos.editar' : null),
  aiGenerated: ({ aiGenerated }) => (given(aiGenerated) ? 'casos.editar' : null),
};

/**
 * The permissions that writing `dto` on the case `before` asks for, all of them; null for a new case, which
 * always asks for 'casos.editar'. It looks at what is sent: a field sent as the case has it is an edit like any
 * other, but for the status and the archive, where only a change is one.
 */
export function requiredTicketPermissions(before: Case | null, dto: Sent): PermissionKey[] {
  const asked = (Object.keys(ASKED) as (keyof TicketInput)[]).flatMap((field) => ASKED[field](dto, before ?? NEW_CASE) ?? []);
  return [...new Set<PermissionKey>(before ? asked : ['casos.editar', ...asked])];
}
