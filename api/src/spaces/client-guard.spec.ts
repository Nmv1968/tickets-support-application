import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import * as ts from 'typescript';

// The clients of the database a file may name (docs/multi-tenant.md 3.2 and 3.3). PrismaService is
// the root: it runs a query of any space, and its transactions open without the context. Only the
// files below may name it, PrismaClient, Prisma.TransactionClient or ScopedPrisma; the rest of the
// API asks for TenantPrisma, and a function that receives a client by parameter for ScopedClient or
// ScopedTx (spaces/tenant-prisma.ts). No file calls a query fluently (`findUnique(…).notes()`).
// Comments and texts do not count: only the code.

/**
 * The names that reach the root client, its pool, or a transaction opened outside tenantTransaction:
 * the `$transaction` of ScopedPrisma opens without `set_config`, and the calls of TenantPrisma made
 * inside it would go to another connection.
 */
const ROOT_NAMES = new Set(['PrismaService', 'PrismaClient', 'TransactionClient', 'ScopedPrisma']);

/** The files that may name them, relative to src, with why. */
const ALLOWED = new Map<string, string>([
  ['prisma.service.ts', 'the root client, its pool'],
  ['prisma.service.spec.ts', 'the tests of the root client'],
  ['prisma.module.ts', 'builds TenantPrisma and ScopedPrisma over the root'],
  ['spaces/tenant-prisma.ts', 'the clients of the spaces and their types'],
  ['spaces/prisma-extension.ts', 'the hooks of the clients of the spaces'],
  ['spaces/prisma-extension.spec.ts', 'the tests of the hooks, over a client that never connects'],
  ['db-roles.ts', 'checks the roles of the database as the API starts, before any space'],
  ['db-roles.spec.ts', 'the tests of db-roles.ts'],
  ['health/health.service.ts', 'reads its own role in pg_roles, a catalog with no data of the spaces; no tenant table'],
  ['health/health.spec.ts', 'the tests of the health check'],
  ['app.module.spec.ts', 'checks that PrismaModule is the one that provides PrismaService and the clients of the spaces, and keeps ScopedPrisma'],
  ['database/testing.ts', 'the owner and the API role of the tests against PostgreSQL'],
  ['common/testing.ts', 'withFakeDatabase puts the fake tables of a test in place of the root client and of ScopedPrisma too'],
]);

/** Whether `file` (relative to src, with /) may name the root client. */
const allowed = (file: string): boolean => ALLOWED.has(file) || /^database\/[^/]+\.db-spec\.ts$/.test(file);

/** The syntax tree of `text`. */
const parse = (file: string, text: string): ts.SourceFile => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);

/** The names of ROOT_NAMES that the code of `text` uses, each once: identifiers only, never comments or strings. */
function rootNamesIn(file: string, text: string): string[] {
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && ROOT_NAMES.has(node.text)) found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(parse(file, text));
  return [...found].sort();
}

/** The models of the client as the code names them: `company`, `ticket`... */
const MODEL_KEYS = new Set(Prisma.dmmf.datamodel.models.map((model) => model.name.charAt(0).toLowerCase() + model.name.slice(1)));

/** The methods of a model that answer one row, and so take a fluent call after them. */
const ONE_ROW_METHODS = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'create', 'update', 'upsert', 'delete']);

/** The methods of a promise: what may follow a query without making it fluent. */
const PROMISE_METHODS = new Set(['then', 'catch', 'finally']);

/** The files that may call a query fluently, relative to src, with why. */
const FLUENT_ALLOWED = new Map<string, string>([['spaces/prisma-extension.spec.ts', 'checks that TenantPrisma refuses a fluent call when it runs']]);

/** `expression` without the parentheses, `!` and `as` around it. */
function bare(expression: ts.Expression): ts.Expression {
  let inner = expression;
  while (ts.isParenthesizedExpression(inner) || ts.isNonNullExpression(inner) || ts.isAsExpression(inner)) inner = inner.expression;
  return inner;
}

/**
 * The fluent calls of the code of `text`, as `ticket.findUnique(…).notes()`: a method other than
 * then, catch or finally, called on what a one-row method of a model gives. Sent to the transaction
 * of `tenantTransaction`, such a call answers the wrapper `{ notes: […] }` instead of the list (spike
 * S1); TenantPrisma also refuses it when it runs (prisma-extension.ts), and this finds it before.
 */
function fluentCallsIn(file: string, text: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && !PROMISE_METHODS.has(node.expression.name.text)) {
      const query = bare(node.expression.expression);
      if (ts.isCallExpression(query) && ts.isPropertyAccessExpression(query.expression) && ONE_ROW_METHODS.has(query.expression.name.text)) {
        const owner = bare(query.expression.expression);
        const model = ts.isPropertyAccessExpression(owner) ? owner.name.text : ts.isIdentifier(owner) ? owner.text : undefined;
        if (model !== undefined && MODEL_KEYS.has(model)) found.push(`${model}.${query.expression.name.text}(…).${node.expression.name.text}()`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, text));
  return found;
}

/** Every .ts file of src, relative to it, with /. */
const sources = (): string[] =>
  readdirSync(join(__dirname, '..'), { recursive: true, encoding: 'utf8' })
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'));

/** The text of `file`, relative to src. */
const read = (file: string): string => readFileSync(join(__dirname, '..', file), 'utf8');

describe('the clients of the database', () => {
  it('reach the root client only from the files that may', () => {
    const byFolder = new Map<string, string[]>();
    for (const file of sources().filter((name) => !allowed(name))) {
      const names = rootNamesIn(file, read(file));
      if (names.length === 0) continue;
      const folder = file.includes('/') ? file.slice(0, file.indexOf('/')) : '.';
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), `${file}: ${names.join(', ')}`]);
    }

    // By folder, so that the message says which part of the API still asks for the root.
    expect(Object.fromEntries([...byFolder].sort(([a], [b]) => a.localeCompare(b)))).toEqual({});
  });

  it('are never called fluently: include or select instead', () => {
    const fluent = sources()
      .filter((file) => !FLUENT_ALLOWED.has(file))
      .flatMap((file) => fluentCallsIn(file, read(file)).map((call) => `${file}: ${call}`));

    expect(fluent).toEqual([]);
  });

  // The checks above are only as good as what they read.
  it('are found in the code and not in comments or texts', () => {
    const code = [
      "import type { PrismaService } from '../prisma.service';",
      '// PrismaClient in a comment',
      "const text = 'Prisma.TransactionClient in a text';",
      'type Tx = Prisma.TransactionClient;',
      'const error = new Prisma.PrismaClientKnownRequestError(text, { code, clientVersion });',
      'constructor(private readonly scoped: ScopedPrisma) {}',
    ].join('\n');

    expect(rootNamesIn('x.ts', code)).toEqual(['PrismaService', 'ScopedPrisma', 'TransactionClient']);
    expect(sources()).toEqual(expect.arrayContaining(['prisma.service.ts', 'spaces/tenant-prisma.ts', 'tickets/tickets.service.ts']));
    for (const file of [...ALLOWED.keys(), ...FLUENT_ALLOWED.keys()]) expect({ file, exists: sources().includes(file) }).toEqual({ file, exists: true });
  });

  it('find a fluent call of a model, and not a method of its promise or of anything else', () => {
    const code = [
      'const notes = await this.prisma.ticket.findUnique({ where: { id } }).notes();',
      'const author = (await tx.ticketNote.findFirst()) ?? (tx.ticketNote.findFirstOrThrow({ where }))!.author({ select: { name: true } });',
      'const one = await this.prisma.ticket.findUnique({ where: { id } }).then((row) => row);',
      'await tx.company.update({ where, data }).catch(() => null);',
      "const hash = createHash('sha256').update(bytes).digest('hex');",
      'cache.delete(key).toString();',
      '// prisma.ticket.findUnique(…).notes() in a comment',
      "const text = 'prisma.ticket.findUnique().notes()';",
    ].join('\n');

    expect(fluentCallsIn('x.ts', code)).toEqual(['ticket.findUnique(…).notes()', 'ticketNote.findFirstOrThrow(…).author()']);
    // The one of the spec of the extension is found, and so the check reads that kind of call.
    expect(fluentCallsIn('spaces/prisma-extension.spec.ts', read('spaces/prisma-extension.spec.ts'))).toEqual(['ticket.findUnique(…).notes()']);
  });
});
