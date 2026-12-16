import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

// What the tests that read the code of the API share (client-guard.spec.ts, context-callers.spec.ts).
// Only tests load this file: the build leaves it out (tsconfig.build.json).

const SRC = join(__dirname, '..');

/** Every .ts file of src, relative to it, with /. */
export const sources = (): string[] =>
  readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replace(/\\/g, '/'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'));

/** The text of `file`, relative to src. */
export const readSource = (file: string): string => readFileSync(join(SRC, file), 'utf8');

/** The syntax tree of `text`. */
export const parseSource = (file: string, text: string): ts.SourceFile => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
