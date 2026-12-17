import * as ts from 'typescript';
import { parseSource, readSource, sources } from './testing';

// Who may leave the space of the context (docs/multi-tenant.md 3.5). `allSpaces` reads every space,
// `forUser` the memberships of a user anywhere, `asConsole` and `withSpace(…, { console: true })` change
// any user and who is a superadmin: the policies of the database open for whoever says one of them, so
// what keeps them to their few uses is this list. `detached` leaves the request behind, and `inOtherSpace`
// the space of a transaction. A new caller is a decision: it goes here with its reason, or it runs in the
// space it has.

/** The helpers of space-context.ts and of tenant-prisma.ts that are counted, and `withSpace` when it asks for the console. */
const HELPERS = ['allSpaces', 'asConsole', 'forUser', 'detached', 'inOtherSpace'] as const;
type Use = (typeof HELPERS)[number] | 'withSpace console' | 'spaceContext.run';

/** The files that may use each one, relative to src, with why. The tests are not counted. */
const CALLERS: Record<Use, Record<string, string>> = {
  allSpaces: {
    'auth/auth.service.ts': 'the login looks for a user by name before it knows who it is',
    'tickets/upload-dir.ts': 'the mover of the attachments finds which space each file is of',
    'admin/admin-spaces.service.ts': 'the list of the console counts the members and the cases of each space',
    'admin/admin-users.service.ts': 'the list of the console has every user, with the spaces they are in, and the audit of a new password goes to each of them',
    'admin/admin-assistants.service.ts': 'the list of the console has the assistant of each space',
    'audit/audit-reader.ts': 'the console shows the audit of every space and of none',
    'alerts/alert.service.ts': 'an alert just stored is read again, of whatever space it is, to tell of it',
    'alerts/alert-reader.ts': 'the console shows the alerts of every space and of none',
    'spaces/import/import-plan.ts': 'the preview of an import says which usernames of the file are taken here, of users of any space',
    'spaces/space-commands.ts': 'the command that imports finds the account, of any space, that a user of the file is linked to',
  },
  asConsole: {
    'seed.service.ts': 'the start looks at the spaces, and at whether there are users',
    'spaces/boot-checks.ts': 'the start looks at the spaces, and at the role the API connects as, before anything else',
    'admin/admin-users.service.ts': 'the console changes the account of a user, which is of no space, and who is a superadmin',
    'audit/audit-reader.ts': 'the size of the table of the audit, which is of no space',
    'spaces/import/space-importer.ts': 'the id of the space it is about to make, from the command line too, which has no request',
  },
  forUser: {
    'auth/auth.service.ts': 'the spaces of who logs in, to tell the audit of each',
    'common/auth.ts': 'JwtGuard reads the user of a session, with their memberships, before there is a space, and so does the list of the spaces to choose from',
  },
  detached: {
    'audit/audit.service.ts': 'the rows of what is not a change, written after the answer',
    'auth/login-audit.ts': 'the summary of a minute of failed logins, written by a timer',
    'admin/space-purge.service.ts': 'what a deleted space had goes after the answer, with nothing of the request that deleted it',
    'alerts/alert.service.ts': 'the browsers and the webhook are told of an alert once its transaction is over',
    'spaces/import/space-imports.ts': 'the start undoes the import that a stop left halfway',
  },
  inOtherSpace: {
    'audit/audit.service.ts': 'the copies, in the spaces of a user, of what the console does to their account',
  },
  'withSpace console': {
    'seed.service.ts': 'the superadmin and the assistant are marked with their memberships, in one transaction',
    'admin/admin-spaces.service.ts': 'the console writes in the space it manages, and puts in it users who are in none of its own',
    'admin/space-purge.service.ts': 'the purge empties a deleted space, its memberships of users of other spaces too',
    'admin/admin-users.service.ts': 'the console makes a user and puts them in a space, in one transaction',
    'admin/admin-assistants.service.ts': 'the assistant of a space is marked as it goes in to it, in one transaction',
    'spaces/export/space-exporter.ts': 'a package has who wrote in the space, and some are in it no more',
    'spaces/import/space-importer.ts': 'an import makes the users of its space, marks the assistant, and takes them away when it fails',
  },
  'spaceContext.run': {
    'spaces/space-context.ts': 'the middleware and the helpers',
    'spaces/tenant-prisma.ts': 'the same store with its transaction (tenantTransaction), and that transaction in another space (inOtherSpace)',
    'spaces/space-context.interceptor.ts': 'the store of the request again, after multer',
  },
};

const isTest = (file: string): boolean => /(\.spec|\.db-spec|(^|\/)testing)\.ts$/.test(file);

const namesHelpers = (from: ts.Expression | undefined): boolean => !!from && ts.isStringLiteral(from) && /(^|\/)(space-context|tenant-prisma)$/.test(from.text);

/**
 * What the code of `text` uses of them, each once. A helper is used where it is imported, or exported
 * again, under any name; the whole module (`import * as context`) counts as all of them. `withSpace`
 * asks for the console when it is called with options, whatever they are.
 */
function usesIn(file: string, text: string): Use[] {
  const found = new Set<Use>();
  const names = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): void => {
    for (const { name, propertyName } of elements) {
      const helper = HELPERS.find((known) => known === (propertyName ?? name).text);
      if (helper) found.add(helper);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && namesHelpers(node.moduleSpecifier)) {
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) names(bindings.elements);
      else HELPERS.forEach((helper) => found.add(helper));
    }
    if (ts.isExportDeclaration(node) && namesHelpers(node.moduleSpecifier)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) names(node.exportClause.elements);
      else HELPERS.forEach((helper) => found.add(helper));
    }
    if (ts.isCallExpression(node)) {
      const called = node.expression;
      if (ts.isIdentifier(called) && called.text === 'withSpace' && node.arguments.length > 2) found.add('withSpace console');
      if (ts.isPropertyAccessExpression(called) && ts.isIdentifier(called.expression) && called.expression.text === 'spaceContext' && called.name.text !== 'getStore') {
        found.add('spaceContext.run');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parseSource(file, text));
  return [...found].sort();
}

/** The files of the API that use `use`, without the tests. */
const usersOf = (use: Use): string[] =>
  sources()
    .filter((file) => !isTest(file) && file !== 'spaces/space-context.ts')
    .filter((file) => usesIn(file, readSource(file)).includes(use))
    .sort();

describe('who may leave the space of the context', () => {
  it.each(Object.keys(CALLERS) as Use[])('%s is used by the files that may, and by every one of them', (use) => {
    const allowed = Object.keys(CALLERS[use]).filter((file) => file !== 'spaces/space-context.ts');

    expect(usersOf(use)).toEqual(allowed.sort());
  });

  // docs/multi-tenant.md 3.5 and 3.8: the logo of a space is served without a session.
  it('the logos never read every space: each is read in its own', () => {
    expect(usesIn('branding/branding.service.ts', readSource('branding/branding.service.ts'))).toEqual([]);
  });

  // The checks above are only as good as what they read.
  it('is found in the code, under another name too, and not in comments, texts or fields', () => {
    const found = (code: string): Use[] => usesIn('x.ts', code);

    expect(found("import { allSpaces as everything, withSpace } from './spaces/space-context';")).toEqual(['allSpaces']);
    expect(found("import { forUser, asConsole } from '../spaces/space-context';")).toEqual(['asConsole', 'forUser']);
    expect(found("export { detached as apart } from './space-context';")).toEqual(['detached']);
    expect(found("import { TenantPrisma, inOtherSpace } from '../spaces/tenant-prisma';")).toEqual(['inOtherSpace']);
    expect(found("import * as context from './space-context';")).toEqual([...HELPERS].sort());
    expect(found('await withSpace(id, work, { console: true });')).toEqual(['withSpace console']);
    expect(found('await withSpace(id, work, options);')).toEqual(['withSpace console']);
    expect(found('spaceContext.enterWith(store);')).toEqual(['spaceContext.run']);
    expect(
      found(
        [
          "import { currentSpaceId } from './spaces/current-space';",
          "import type { SpaceStore } from './spaces/space-context';",
          '// allSpaces, asConsole',
          "const text = 'forUser';",
          'const store = { allSpaces: true, console: false };',
          'if (store.allSpaces) return;',
          'await withSpace(id, work);',
          'const here = spaceContext.getStore();',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});
