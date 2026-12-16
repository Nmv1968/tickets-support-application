import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

/** The users of the space of the request, and the roles they may have there. The edits of a user tell their live streams what changed for them (`EventsService`). */
@Module({ imports: [EventsModule], controllers: [UsersController, RolesController], providers: [UsersService, RolesService] })
export class UsersModule {}
