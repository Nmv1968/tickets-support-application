import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { SpacePurge } from './admin/space-purge.service';
import { CliModule } from './cli.module';
import { withFakeDatabase } from './common/testing';
import { SpaceExporter } from './spaces/export/space-exporter';
import { ImportPlanner } from './spaces/import/import-plan';
import { SourceOpener } from './spaces/import/source-opener';
import { SpaceImporter } from './spaces/import/space-importer';

// The package is only for ES modules, which Jest does not load, and reading the .env is not for a test.
jest.mock('@nestjs/config', () => ({ ConfigModule: { forRoot: () => ({ module: class Env {} }) } }));

describe('CliModule', () => {
  it('has what the commands need, and does not go on with the purges of the API', async () => {
    const saved = { ...process.env };
    const folder = await mkdtemp(join(tmpdir(), 'soporte-cli-'));
    Object.assign(process.env, { UPLOAD_DIR: folder, JWT_SECRET: 'un secreto inventado para esta prueba' });
    const asked = jest.fn(() => Promise.resolve([]));
    try {
      const moduleRef = await withFakeDatabase(Test.createTestingModule({ imports: [CliModule] }), { space: { findMany: asked } }).compile();
      for (const service of [SpaceExporter, SourceOpener, ImportPlanner, SpaceImporter]) expect(moduleRef.get(service)).toBeInstanceOf(service);
      expect(moduleRef.get(SpacePurge).onApplicationBootstrap()).toBeUndefined();
      expect(asked).not.toHaveBeenCalled();
    } finally {
      process.env = saved;
      await rm(folder, { recursive: true, force: true });
    }
  });
});
