import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { ExportModule } from '../spaces/export/export.module';
import { ImportModule } from '../spaces/import/import.module';
import { SpacesModule } from '../spaces/spaces.module';
import { AdminAssistantsController } from './admin-assistants.controller';
import { AdminAssistantsService } from './admin-assistants.service';
import { AdminExportsController } from './admin-exports.controller';
import { AdminImportsController } from './admin-imports.controller';
import { AdminImportsService } from './admin-imports.service';
import { AdminSpacesController, DefaultSpaceController } from './admin-spaces.controller';
import { AdminSpacesService } from './admin-spaces.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';
import { PasswordLimit } from './password-limit';
import { SpacePurgeModule } from './space-purge.module';

/** The console of the superadmin (docs/multi-tenant.md, phases 2, 3 and 6): the spaces of the installation and who is in each, its users, the assistant of each space, and the export and the import of a space. */
@Module({
  imports: [EventsModule, SpacesModule, SpacePurgeModule, ExportModule, ImportModule],
  controllers: [AdminSpacesController, DefaultSpaceController, AdminUsersController, AdminAssistantsController, AdminExportsController, AdminImportsController],
  providers: [AdminSpacesService, AdminUsersService, AdminAssistantsService, AdminImportsService, PasswordLimit],
})
export class AdminModule {}
