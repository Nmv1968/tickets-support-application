import { Module } from '@nestjs/common';
import { SpacePurgeModule } from '../../admin/space-purge.module';
import { EventsModule } from '../../events/events.module';
import { SpacesModule } from '../spaces.module';
import { ImportFolder } from './import-folder';
import { ImportPlanner } from './import-plan';
import { ImportUploads } from './import-uploads';
import { PgRestore } from './pg-restore';
import { SourceOpener } from './source-opener';
import { SpaceImporter } from './space-importer';
import { SpaceImports } from './space-imports';

/** The spaces made from a package or from a backup of v1 (docs/multi-tenant.md 6.2), for the console. The command line (cli.ts) has the same without `SpaceImports` and `ImportUploads`. */
@Module({
  imports: [EventsModule, SpacesModule, SpacePurgeModule],
  providers: [ImportFolder, ImportPlanner, ImportUploads, PgRestore, SourceOpener, SpaceImporter, SpaceImports],
  exports: [ImportFolder, ImportUploads, SpaceImports],
})
export class ImportModule {}
