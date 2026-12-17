import { TEST_ROWS } from '../package/testing';
import { RowMapper } from './row-mapper';

describe('RowMapper', () => {
  const mapper = (): RowMapper => {
    const ids = new RowMapper(9);
    ids.set('Ticket', 100, 5001);
    ids.set('Company', 7, 71);
    ids.set('SystemModule', 30, 301);
    ids.set('SystemModule', 31, 302);
    ids.set('User', 10, 1001);
    return ids;
  };

  it('gives a case the new ids, its space and its times, and leaves its number as it was', () => {
    const [ticket] = TEST_ROWS.Ticket;
    expect(mapper().row('Ticket', { ...ticket, dueAt: '2026-03-02T10:00:00.123Z', promisedDate: '2026-03-05' })).toEqual({
      ...ticket,
      id: 5001,
      spaceId: 9,
      companyId: 71,
      moduleId: 301,
      createdById: 1001,
      date: new Date('2026-03-01T00:00:00.000Z'),
      promisedDate: new Date('2026-03-05T00:00:00.000Z'),
      dueAt: new Date('2026-03-02T10:00:00.123Z'),
      createdAt: new Date(ticket.createdAt),
      lastActivityAt: new Date(ticket.lastActivityAt),
      updatedAt: new Date(ticket.updatedAt),
    });
  });

  it('follows a reference to its own table, and keeps the empty ones', () => {
    const [outer, inner] = TEST_ROWS.SystemModule;
    expect(mapper().row('SystemModule', outer)).toMatchObject({ id: 302, parentId: null });
    expect(mapper().row('SystemModule', inner)).toMatchObject({ id: 301, parentId: 302 });
    expect(mapper().row('Ticket', { ...TEST_ROWS.Ticket[0], createdById: null, moduleId: null })).toMatchObject({ createdById: null, moduleId: null });
  });

  // The id of the source is of some other row here: of another space, most likely.
  it('never lets an id of the source through', () => {
    const ids = mapper();
    expect(() => ids.row('Ticket', { ...TEST_ROWS.Ticket[0], companyId: 71 })).toThrow('The row 71 of Company has no new id');
    expect(() => ids.row('TicketNote', TEST_ROWS.TicketNote[0])).toThrow('The row 1 of TicketNote');
    ids.forget('Ticket');
    expect(() => ids.id('Ticket', 100)).toThrow('The row 100 of Ticket');
  });

  it('writes the permissions as the database names them', () => {
    const ids = mapper();
    ids.set('SpaceRole', 4, 40);
    expect(ids.row('SpaceRole', { ...TEST_ROWS.SpaceRole[0], permissions: ['casos.ver'] })).toMatchObject({ id: 40, permissions: ['CASOS_VER'], spaceId: 9 });
  });
});
