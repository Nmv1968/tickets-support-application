import { fakeTenantPrisma, inSpace } from '../common/testing';
import { spaceContext } from '../spaces/space-context';
import { AuditReader, DEFAULT_PAGE, MAX_PAGE, parseAuditQuery } from './audit-reader';

const EVERYTHING = { from: null, to: null, actor: null, actions: null, before: null, limit: DEFAULT_PAGE, space: null };

describe('parseAuditQuery', () => {
  it('reads what the viewer sends', () => {
    expect(parseAuditQuery({})).toEqual(EVERYTHING);
    expect(
      parseAuditQuery({
        from: '2026-12-01T05:00:00.000Z',
        to: '2026-12-02T00:00:00-05:00',
        actor: '7',
        action: 'ticket.deleted,catalog.supportType.created',
        before: '9007199254740993',
        limit: '20',
        space: '3',
      }),
    ).toEqual({
      from: new Date('2026-12-01T05:00:00.000Z'),
      to: new Date('2026-12-02T05:00:00.000Z'),
      actor: 7,
      actions: ['ticket.deleted', 'catalog.supportType.created'],
      // Past what a number of JavaScript holds exactly.
      before: 9007199254740993n,
      limit: 20,
      space: 3,
    });
    expect(parseAuditQuery({ actor: 'system', space: 'none' })).toMatchObject({ actor: 'system', space: 'none' });
    expect(parseAuditQuery({ actor: 'anonymous' })).toMatchObject({ actor: 'anonymous' });
  });

  it('counts as not sent what is not valid, and never asks the database for it', () => {
    for (const query of [
      { from: '2026-12-01', to: 'ayer', actor: 'ana', before: '-1', limit: '0', space: 'norte' },
      { from: '2026-13-45T00:00:00Z', actor: '0', action: ',,', before: '1e3', limit: 'todo', space: '99999999999' },
      { from: { gte: '2026-12-01T00:00:00Z' }, actor: { not: '7' }, action: { startsWith: 'a' }, before: '9999999999999999999', space: '2147483648' },
      { action: "x' OR 1=1", actor: ' ' },
      // Out of the years of four digits once in UTC.
      { from: '0000-01-01T00:00:00+23:59', to: '9999-12-31T23:59:59-23:59' },
      { from: '0000-12-31T23:59:59Z' },
    ]) {
      expect(parseAuditQuery(query)).toEqual(EVERYTHING);
    }
    expect(parseAuditQuery({ limit: '5000' }).limit).toBe(MAX_PAGE);
    expect(parseAuditQuery({ actor: ['7', '8'] }).actor).toBe(7);
    const whole = { from: '0001-01-01T00:00:00Z', to: '9999-12-31T23:59:59.999Z' };
    expect(parseAuditQuery(whole)).toMatchObject({ from: new Date(whole.from), to: new Date(whole.to) });
  });
});

describe('AuditReader', () => {
  const row = (id: number, more: object = {}) => ({
    id: BigInt(id),
    createdAt: new Date(0),
    spaceId: 1,
    spaceSlug: 'espacio-1',
    actorUserId: 2,
    actorUsername: 'ana',
    asSuperadmin: false,
    action: 'ticket.deleted',
    targetType: 'ticket',
    targetId: '7',
    details: { code: 'SOP-00007' },
    ip: '10.0.0.7',
    userAgent: 'Navegador/1.0',
    ...more,
  });

  function setup(...rows: ReturnType<typeof row>[]) {
    const findMany = jest.fn(({ take }: { take: number }) => Promise.resolve(rows.slice(0, take)));
    const contexts: unknown[] = [];
    const db = fakeTenantPrisma({
      auditLog: {
        findMany,
        groupBy: jest.fn(() =>
          Promise.resolve([
            { actorUserId: 2, actorUsername: 'ana.nueva', _max: { id: 9n } },
            { actorUserId: null, actorUsername: 'system', _max: { id: 8n } },
            { actorUserId: 2, actorUsername: 'ana', _max: { id: 3n } },
            { actorUserId: null, actorUsername: 'anonymous', _max: { id: 1n } },
          ]),
        ),
      },
      company: { findMany: jest.fn(() => Promise.resolve([{ id: 4, name: 'Ferretería Andina' }])) },
      space: { findMany: jest.fn(() => Promise.resolve([{ id: 1, slug: 'espacio-1', name: 'Nombre de ahora' }])) },
      $queryRaw: jest.fn(() => {
        contexts.push(spaceContext.getStore());
        return Promise.resolve([{ bytes: 8192n }]);
      }),
    });
    return { reader: new AuditReader(db.client), db, findMany, contexts };
  }

  it('answers a page with the cursor of the next one, and no cursor on the last', async () => {
    const { reader, findMany } = setup(row(9), row(8), row(7));

    const first = await inSpace(1, () => reader.page(parseAuditQuery({ limit: '2', before: '10', action: 'ticket.deleted', actor: 'anonymous' })));
    const all = await inSpace(1, () => reader.page(parseAuditQuery({ limit: '3' })));

    expect(first.items.map(({ id }) => id)).toEqual(['9', '8']);
    expect(first.next).toBe('8');
    expect(all.next).toBeNull();
    expect(findMany.mock.calls[0][0]).toMatchObject({
      where: { id: { lt: 10n }, action: { in: ['ticket.deleted'] }, actorUserId: null, actorUsername: 'anonymous' },
      orderBy: { id: 'desc' },
      take: 3,
    });
  });

  it('gives a row whole, but for the hash of a name nobody has and what is of the space', async () => {
    const unknown = row(8, { action: 'auth.login_failed', actorUserId: null, details: { usernameHash: 'abc', usernameLength: 8, reason: 'unknown_user' }, targetType: null, targetId: null });
    const { reader } = setup(row(9), unknown, row(7, { details: null }));

    const { items } = await inSpace(1, () => reader.page(parseAuditQuery({})));

    expect(items[0]).toEqual({
      id: '9',
      createdAt: new Date(0),
      action: 'ticket.deleted',
      actor: { id: 2, username: 'ana', asSuperadmin: false },
      target: { type: 'ticket', id: '7', name: null },
      details: { code: 'SOP-00007' },
      ip: '10.0.0.7',
      userAgent: 'Navegador/1.0',
    });
    expect(items[1]).toMatchObject({ target: null, details: { usernameLength: 8, reason: 'unknown_user' } });
    expect(JSON.stringify(items)).not.toContain('usernameHash');
    expect(items[2].details).toBeNull();
  });

  // An edit keeps only what changed: without it, nobody could say which company was deactivated.
  it('says what an entry of a catalog is called now, and nothing of one that is gone', async () => {
    const edited = { action: 'catalog.company.updated', targetType: 'company', details: { before: { active: true }, after: { active: false } } };
    const { reader } = setup(row(9, { ...edited, targetId: '4' }), row(8, { ...edited, targetId: '5' }));

    const { items } = await inSpace(1, () => reader.page(parseAuditQuery({})));

    expect(items.map(({ target }) => target)).toEqual([
      { type: 'company', id: '4', name: 'Ferretería Andina' },
      { type: 'company', id: '5', name: null },
    ]);
  });

  it('tells the console the space of each row by the name it has now, or by its slug once it is gone, and what the table takes', async () => {
    const { reader, contexts, findMany } = setup(row(9), row(8, { spaceId: null, spaceSlug: null }), row(7, { spaceId: 5, spaceSlug: 'sur' }));

    const page = await inSpace(null, () => reader.consolePage(parseAuditQuery({ space: 'none' })), { superadmin: true });

    expect(page.items.map(({ space }) => space)).toEqual([{ id: 1, slug: 'espacio-1', name: 'Nombre de ahora' }, null, { id: 5, slug: 'sur', name: 'sur' }]);
    expect(page.tableBytes).toBe(8192);
    expect(findMany.mock.calls[0][0]).toMatchObject({ where: { spaceId: null } });
    expect(contexts).toMatchObject([{ console: true, spaceId: null }]);
  });

  it('lists who has rows once each, by the last name they had, with the two that are no user', async () => {
    const { reader } = setup();

    expect(await inSpace(1, () => reader.actors())).toEqual([
      { id: 2, username: 'ana.nueva' },
      { id: null, username: 'anonymous' },
      { id: null, username: 'system' },
    ]);
  });
});
