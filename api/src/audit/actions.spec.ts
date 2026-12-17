import { AUDIT_SCOPES } from './actions';
import type { AuditEvent, NamedCatalogEntity } from './actions';

/** Takes only what the audit records: each `@ts-expect-error` below fails the build (`tsc`) if its line starts to compile. */
const event = (value: AuditEvent): AuditEvent => value;

describe('the events of the audit', () => {
  it('have the shape of their action, and no other compiles', () => {
    expect(event({ action: 'ticket.deleted', target: { type: 'ticket', id: 7 }, details: { code: 'SOP-00007' } }).action).toBe('ticket.deleted');
    expect(event({ action: 'auth.password_changed' }).details).toBeUndefined();

    // @ts-expect-error an action that does not exist
    event({ action: 'ticket.deleteed', details: { code: 'SOP-00007' } });
    // @ts-expect-error the details of another action
    event({ action: 'ticket.deleted', details: { username: 'ana' } });
    // @ts-expect-error a detail more than the action has
    event({ action: 'ticket.deleted', details: { code: 'SOP-00007', description: 'Texto del caso' } });
    // @ts-expect-error an action with details, without them
    event({ action: 'ticket.deleted' });
    // @ts-expect-error details for an action that has none
    event({ action: 'auth.password_changed', details: { password: 'x' } });
    // @ts-expect-error nor the password the console gave a user
    event({ action: 'user.password_reset', details: { username: 'ana', password: 'x' } });
    // @ts-expect-error nothing of a key of an AI provider
    event({ action: 'config.ai.updated', details: { provider: 'openai', before: {}, after: {}, keyChange: 'set', deactivatedProvider: null, keyHint: '…abcd' } });
  });

  // NamedCatalogService is one for the three catalogs: it makes the action from the one it serves.
  it('take the action of a catalog of names that is only known as it runs', () => {
    const deleted = (entity: NamedCatalogEntity): AuditEvent =>
      event({ action: `catalog.${entity}.deleted`, target: { type: entity, id: 3 }, details: { name: 'Acme', active: true } });

    expect(deleted('company').action).toBe('catalog.company.deleted');
  });

  it('go to the space of the work, but those of the sessions, of the start-up and of the accounts, which are of the whole installation', () => {
    const global = Object.entries(AUDIT_SCOPES).filter(([, scope]) => scope === 'global');

    const others = global.map(([action]) => action).filter((action) => !/^(auth|seed)\./.test(action));
    expect(others).toEqual([
      'user.created',
      'user.updated',
      'user.password_reset',
      'user.deactivated',
      'user.reactivated',
      'superadmin.granted',
      'superadmin.revoked',
      // Its space is gone by then.
      'space.purged',
    ]);
    // Who goes in a space is for the administrators of that space to see.
    const ofASpace = Object.keys(AUDIT_SCOPES).filter((action) => /^(auth|seed)\./.test(action) && AUDIT_SCOPES[action as keyof typeof AUDIT_SCOPES] === 'space');
    expect(ofASpace).toEqual(['auth.space_entered']);
    // What is done to a space from the console is of the installation, and its administrators see it too.
    const both = Object.entries(AUDIT_SCOPES).filter(([, scope]) => scope === 'both');
    expect(both.map(([action]) => action)).toEqual([
      'space.created',
      'space.renamed',
      'space.suspended',
      'space.reactivated',
      'space.default_changed',
      'space.deleted',
      'space.exported',
      'space.import_started',
      'space.import_completed',
      'space.import_failed',
    ]);
  });
});
