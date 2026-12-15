import { Module } from '@nestjs/common';
import { EventsModule } from '../events/events.module';
import { RolesController } from './roles.controller';
import { RolesService } from './roles.service';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

/** The users of the space of the request, and the roles they may have there. An edit that ends the sessions of a user tells the live streams so (`EventsService`). */
@Module({ imports: [EventsModule], controllers: [UsersController, RolesController], providers: [UsersService, RolesService] })
export class UsersModule {}
