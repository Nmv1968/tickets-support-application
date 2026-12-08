// @ts-check
import eslint from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier/flat';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// ESLint checks the code, not its layout. Prettier does not run through it: much of the code is
// laid out by hand, and `npm run format` stays a manual step. eslint-config-prettier turns off the
// rules about layout, so they never fight that formatter.
export default tseslint.config(
  {
    ignores: ['eslint.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  eslintConfigPrettier,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      // SQL written by hand goes through the tagged templates of Prisma ($queryRaw`…`,
      // $executeRaw`…`), which send each value as a parameter of the statement. The Unsafe variants
      // take the SQL as a string, and a value joined into that string is how an injection gets in:
      // with the spaces of docs/multi-tenant.md, one in the statement that sets the space of a
      // transaction (set_config) would let a request read another space. Forbidden on any object
      // (the client, a transaction, a destructured method), in the code and in the tests alike
      // (multi-tenant.md, 10.6). Prisma.raw opens the same door inside the templates: its text goes
      // into the statement as it is, not as a parameter. The one place that needs it (an identifier,
      // which a statement cannot take as a parameter, in src/database/testing.ts) turns the rule off
      // for that line and says why. So does src/database/migrations.db-spec.ts, which runs with
      // $queryRawUnsafe the SQL file e2e/scripts/upgrade-invariants.sql of the repository, a query
      // that takes no value.
      'no-restricted-properties': [
        'error',
        ...['$queryRawUnsafe', '$executeRawUnsafe'].map((property) => ({
          property,
          message: `${property} takes the SQL as a string: write it with the template of $queryRaw or $executeRaw, which passes each value as a parameter.`,
        })),
        {
          object: 'Prisma',
          property: 'raw',
          message:
            'Prisma.raw puts its text into the SQL as it is: pass the value inside the template of $queryRaw or $executeRaw, which sends it as a parameter.',
        },
      ],
    },
  },
);
