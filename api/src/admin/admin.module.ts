import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { SpacesModule } from '../spaces/spaces.module';
import { AdminAssistantsController } from './admin-assistants.controller';
import { AdminAssistantsService } from './admin-assistants.service';
import { AdminSpacesController, DefaultSpaceController } from './admin-spaces.controller';
import { AdminSpacesService } from './admin-spaces.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';
import { PasswordLimit } from './password-limit';
import { SpacePurge } from './space-purge.service';

/** The console of the superadmin (docs/multi-tenant.md, phases 2 and 3): the spaces of the installation and who is in each, its users, and the assistant of each space. */
@Module({
  imports: [EventsModule, SpacesModule],
  controllers: [AdminSpacesController, DefaultSpaceController, AdminUsersController, AdminAssistantsController],
  providers: [AdminSpacesService, SpacePurge, AdminUsersService, AdminAssistantsService, PasswordLimit],
})
export class AdminModule {}
