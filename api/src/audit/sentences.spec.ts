import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIT_SCOPES } from './actions';

// The viewer is of the web, and the actions are of the API: an action that is added here and has no sentence
// there would be shown by its code. Nothing else of the two projects is compiled together, so this reads the
// file. The type of `AUDIT_SCOPES` has every action there is.

const SENTENCES = join(__dirname, '../../../web/src/app/core/audit-sentences.ts');

/** The entries of `ACTIONS` in the file: the code of each action, and whether it is only of the installation. */
function entries(): Map<string, boolean> {
  const source = readFileSync(SENTENCES, 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('const ACTIONS:');
  const body = source.slice(start, source.indexOf('\n};\n', start));
  // Each one until the next: its `installation` may be on a line of its own.
  return new Map(body.split(/\n(?= {2}'[\w.]+': \{)/).flatMap((entry) => {
    const code = /^ {2}'([\w.]+)': \{/.exec(entry)?.[1];
    return code ? [[code, /\binstallation: true\b/.test(entry)] as const] : [];
  }));
}

describe('The sentences of the audit in the web', () => {
  it('has one for each action, and none of an action there is not', () => {
    expect([...entries().keys()].sort()).toEqual(Object.keys(AUDIT_SCOPES).sort());
  });

  // What the filter of a space offers. The two global ones a space gets a copy of: `LoginAudit` and `AdminUsersService`.
  it('knows which ones a space never has', () => {
    const copied = ['auth.login_failed', 'user.password_reset'];
    const installation = Object.entries(AUDIT_SCOPES).flatMap(([action, scope]) => (scope === 'global' && !copied.includes(action) ? [action] : []));
    expect([...entries()].flatMap(([action, only]) => (only ? [action] : [])).sort()).toEqual(installation.sort());
  });
});
