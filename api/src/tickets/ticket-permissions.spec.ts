import { getMetadataStorage } from 'class-validator';
import type { PermissionKey } from '../common/permissions';
import { stored } from './testing';
import { TicketInput } from './ticket-input';
import { requiredTicketPermissions } from './ticket-permissions';

const ARCHIVED_AT = new Date('2026-11-05T12:00:00.000Z');
const pending = stored();
const resolved = stored({ status: 'RESOLVED', resolvedAt: ARCHIVED_AT });
const archived = stored({ archivedAt: ARCHIVED_AT });

/** What a body may carry: a null where a field takes none is "not sent". */
type Body = { [Field in keyof TicketInput]?: TicketInput[Field] | null };
const asked = (before: Parameters<typeof requiredTicketPermissions>[0], body: Body): PermissionKey[] => requiredTicketPermissions(before, body as TicketInput);

const EDIT: PermissionKey[] = ['casos.editar'];

/**
 * Every field of `TicketInput`, alone, on a pending case that is not archived: a value that changes the case, what
 * it asks for, and what a null asks for, which empties some fields and is "not sent" in the others.
 */
const FIELDS: Record<keyof TicketInput, [value: unknown, asks: PermissionKey[], asNull: PermissionKey[]]> = {
  date: ['2026-11-01', EDIT, []],
  time: ['08:30', EDIT, EDIT],
  companyId: [3, EDIT, []],
  description: ['Otra falla', EDIT, []],
  status: ['RESOLVED', ['casos.cerrar'], []],
  assigneeIds: [[], EDIT, []],
  supportTypeIds: [[4], EDIT, []],
  archived: [true, ['casos.archivar'], []],
  priority: ['HIGH', EDIT, EDIT],
  estimatedMinutes: [0, EDIT, EDIT],
  spentMinutes: [0, EDIT, []],
  moduleId: [5, EDIT, EDIT],
  promisedDate: ['2026-12-01', EDIT, EDIT],
  customerReply: ['Buen día.', EDIT, EDIT],
  note: ['Se revisó', EDIT, []],
  aiGenerated: [false, EDIT, []],
};

describe('requiredTicketPermissions', () => {
  // docs/multi-tenant.md 4: a field that asks for nothing would be written by anybody who may close or archive.
  it('has an answer in this table for every field that a body may carry', () => {
    const fields = getMetadataStorage()
      .getTargetValidationMetadatas(TicketInput, '', false, false)
      .map(({ propertyName }) => propertyName);

    expect(Object.keys(FIELDS).sort()).toEqual([...new Set(fields)].sort());
  });

  it.each(Object.entries(FIELDS))('asks for each field alone: %s', (field, [value, asks, asNull]) => {
    expect(asked(pending, { [field]: value })).toEqual(asks);
    expect(asked(pending, { [field]: null })).toEqual(asNull);
    expect(asked(pending, { [field]: undefined })).toEqual([]);
  });

  it.each([
    ['closes a case', pending, { status: 'RESOLVED' }, ['casos.cerrar']],
    ['closes a case not solved', stored({ status: 'UNRESOLVED' }), { status: 'RESOLVED' }, ['casos.cerrar']],
    ['opens a case again', resolved, { status: 'PENDING' }, ['casos.cerrar']],
    ['leaves a closed case as not solved', resolved, { status: 'UNRESOLVED' }, ['casos.cerrar']],
    ['moves a case between the two states of an open one', pending, { status: 'UNRESOLVED' }, ['casos.editar']],
    ['sends the state the case has', resolved, { status: 'RESOLVED' }, []],
    // `cerrar_caso` of the MCP server (docs/multi-tenant.md 7).
    ['closes a case and tells the client', pending, { status: 'RESOLVED', customerReply: 'Buen día.' }, ['casos.cerrar']],
    ['closes a case and edits it', pending, { status: 'RESOLVED', customerReply: 'Buen día.', spentMinutes: 20 }, ['casos.cerrar', 'casos.editar']],
    ['writes to the client of a closed case', resolved, { status: 'RESOLVED', customerReply: 'Buen día.' }, ['casos.editar']],
    ['opens a case again and writes to the client', resolved, { status: 'PENDING', customerReply: null }, ['casos.cerrar', 'casos.editar']],
    ['archives a case', resolved, { archived: true }, ['casos.archivar']],
    ['brings a case back', archived, { archived: false }, ['casos.archivar']],
    ['sends the archive as it is', archived, { archived: true }, []],
    ['archives a case and edits it', pending, { archived: true, description: 'Otra' }, ['casos.editar', 'casos.archivar']],
    ['closes and archives a case', pending, { status: 'RESOLVED', archived: true }, ['casos.cerrar', 'casos.archivar']],
    ['changes nothing', pending, {}, []],
    // As the case has it: the form that sends a field wants it so, and nobody looks at what it was.
    ['sends a field as the case has it', pending, { description: pending.description }, ['casos.editar']],
  ] as [string, typeof pending, TicketInput, PermissionKey[]][])('asks of an edit that %s for exactly its permissions', (_case, before, dto, permissions) => {
    expect(requiredTicketPermissions(before, dto)).toEqual(expect.arrayContaining(permissions));
    expect(requiredTicketPermissions(before, dto)).toHaveLength(permissions.length);
  });

  it.each([
    ['any', { companyId: 1, description: 'No imprime' }, ['casos.editar']],
    ['one with nothing in it', {}, ['casos.editar']],
    ['an open one, said or not', { status: 'PENDING', archived: false }, ['casos.editar']],
    ['one not solved', { status: 'UNRESOLVED' }, ['casos.editar']],
    ['one already closed', { description: 'No imprime', status: 'RESOLVED', customerReply: 'Buen día.' }, ['casos.editar', 'casos.cerrar']],
    ['one already archived', { description: 'No imprime', archived: true }, ['casos.editar', 'casos.archivar']],
    ['one closed and archived', { status: 'RESOLVED', archived: true }, ['casos.editar', 'casos.cerrar', 'casos.archivar']],
  ] as [string, TicketInput, PermissionKey[]][])('asks of a new case to register it, and to close or archive it when it is born so: %s', (_case, dto, permissions) => {
    expect(requiredTicketPermissions(null, dto)).toEqual(permissions);
  });
});
